// ═══════════════════════════════════════════════════════════════════════════
//  MIS design and approval budget event sweep (step 3.4b part 1)
//
//  Looks only at jobs whose design / approval rounds can still change the
//  ledger: a round still open, or a budget row that ended or changed since the
//  start of last week, or ledger events of last week or this week. Budget rows
//  exist only for jobs created on or after MIS_START_DATE (step 3.2), so older
//  jobs never get events. The stage budget sweep runs just before this one in
//  the same tick, so due times are fresh.
// ═══════════════════════════════════════════════════════════════════════════

import { Op } from "sequelize";
import db from "../../models/index.js";
import { getMisStartDate } from "./stageBudget.service.js";
import { getCompanyHolidayCalendar } from "./holidayCalendar.service.js";
import { istWeekStart } from "./scorePeriods.js";
import { scopeNeedsSync } from "./scoreEventRules.js";
import { syncScopeEvents } from "./scoreLedger.service.js";
import { buildJobDesignApprovalEvents, designScopeKey, approvalScopeKey } from "./generators/designApprovalEvents.js";

const { JobCard, JobAssignment, JobHold, User, MisJobStageBudget, MisScoreEvent } = db;

const DAY_MS = 24 * 60 * 60 * 1000;
const SCOPE_RE = /^job:(\d+):(design|approval)$/;
const BATCH = 200;

const emptySummary = () => ({ jobs: 0, scopes: 0, unchanged: 0, synced: 0, inserted: 0, updated: 0, restored: 0, voided: 0, skippedLocked: 0, skippedDecision: 0, failed: 0 });

/** Job numbers whose design / approval events may still change. */
async function jobsToCheck(since) {
  const fromBudgets = await MisJobStageBudget.findAll({
    attributes: [[db.sequelize.fn("DISTINCT", db.sequelize.col("job_no")), "job_no"]],
    where: {
      stage: { [Op.in]: ["design", "approval"] },
      [Op.or]: [{ end_reason: null }, { ended_at: { [Op.gte]: since } }, { updated_at: { [Op.gte]: since } }],
    },
    raw: true,
  });
  const fromLedger = await MisScoreEvent.findAll({
    attributes: ["scope_key"],
    where: {
      [Op.or]: [{ scope_key: { [Op.like]: "job:%:design" } }, { scope_key: { [Op.like]: "job:%:approval" } }],
      event_at: { [Op.gte]: since },
    },
    group: ["scope_key"],
    raw: true,
  });
  const set = new Set(fromBudgets.map((r) => Number(r.job_no)));
  for (const r of fromLedger) {
    const m = SCOPE_RE.exec(r.scope_key);
    if (m) set.add(Number(m[1]));
  }
  return [...set].sort((a, b) => a - b);
}

/**
 * @param {{ now?: Date, jobNos?: number[] }} [options] jobNos: check only these (tests)
 */
export async function runJobBudgetEventSweep({ now = new Date(), jobNos } = {}) {
  const summary = emptySummary();
  if (!getMisStartDate()) return summary;
  const since = new Date(istWeekStart(now).getTime() - 7 * DAY_MS);
  const all = jobNos ?? (await jobsToCheck(since));
  if (!all.length) return summary;
  const calendar = await getCompanyHolidayCalendar();

  for (let i = 0; i < all.length; i += BATCH) {
    const batch = all.slice(i, i + BATCH);
    const [jobs, budgetRows, assignments, holds, ledgerRows] = await Promise.all([
      JobCard.findAll({ where: { job_no: { [Op.in]: batch } }, attributes: ["job_no", "order_handled_by_id"], raw: true }),
      MisJobStageBudget.findAll({ where: { job_no: { [Op.in]: batch }, stage: { [Op.in]: ["design", "approval"] } }, raw: true }),
      JobAssignment.findAll({ where: { job_no: { [Op.in]: batch } }, attributes: ["id", "job_no", "designer_id", "assigned_at", "status", "instance"], raw: true }),
      JobHold.findAll({ where: { job_no: { [Op.in]: batch } }, attributes: ["job_no", "held_at", "unheld_at"], raw: true }),
      MisScoreEvent.findAll({ where: { scope_key: { [Op.in]: batch.flatMap((n) => [designScopeKey(n), approvalScopeKey(n)]) } } }),
    ]);

    const userIds = new Set();
    for (const j of jobs) if (j.order_handled_by_id) userIds.add(j.order_handled_by_id);
    for (const a of assignments) if (a.designer_id) userIds.add(a.designer_id);
    const users = userIds.size ? await User.findAll({ where: { id: { [Op.in]: [...userIds] } }, attributes: ["id", "department"], raw: true }) : [];
    const usersById = new Map(users.map((u) => [u.id, u]));

    const group = (rows, key = "job_no") => {
      const m = new Map();
      for (const r of rows) {
        const k = Number(r[key]);
        const list = m.get(k) ?? [];
        list.push(r);
        m.set(k, list);
      }
      return m;
    };
    const budgetsByJob = group(budgetRows);
    const assignmentsByJob = group(assignments);
    const holdsByJob = group(holds);
    const ledgerByScope = new Map();
    for (const row of ledgerRows) {
      const list = ledgerByScope.get(row.scope_key) ?? [];
      list.push(row);
      ledgerByScope.set(row.scope_key, list);
    }
    const jobByNo = new Map(jobs.map((j) => [Number(j.job_no), j]));

    for (const jobNo of batch) {
      summary.jobs += 1;
      const job = jobByNo.get(jobNo);
      let built;
      try {
        built = job
          ? buildJobDesignApprovalEvents({
              job,
              budgetRows: budgetsByJob.get(jobNo) ?? [],
              assignments: assignmentsByJob.get(jobNo) ?? [],
              usersById,
              holdRows: holdsByJob.get(jobNo) ?? [],
              calendar,
              now,
            })
          : { design: [], approval: [] };
      } catch (err) {
        summary.failed += 1;
        console.error(`[misJobBudgetEvents] Job ${jobNo} failed:`, err.message);
        continue;
      }
      for (const [scopeKey, events] of [[designScopeKey(jobNo), built.design], [approvalScopeKey(jobNo), built.approval]]) {
        summary.scopes += 1;
        try {
          if (!scopeNeedsSync(ledgerByScope.get(scopeKey) ?? [], events, now)) {
            summary.unchanged += 1;
            continue;
          }
          const r = await syncScopeEvents({ scopeKey, events, now });
          summary.synced += 1;
          for (const k of ["inserted", "updated", "restored", "voided", "skippedLocked", "skippedDecision"]) summary[k] += r[k];
        } catch (err) {
          summary.failed += 1;
          console.error(`[misJobBudgetEvents] ${scopeKey} failed:`, err.message);
        }
      }
    }
  }
  return summary;
}