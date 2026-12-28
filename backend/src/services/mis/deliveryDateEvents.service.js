// ═══════════════════════════════════════════════════════════════════════════
//  MIS delivery and forced date update event sweep (step 3.4b part 2)
//
//  Looks only at jobs created on or after MIS_START_DATE whose delivery
//  assignments or deadline blocks can still change the ledger: still pending /
//  still blocked, or created / finished since the start of last week, or with
//  ledger events of last week or this week.
// ═══════════════════════════════════════════════════════════════════════════

import { Op } from "sequelize";
import db from "../../models/index.js";
import { getMisStartDate } from "./stageBudget.service.js";
import { getCompanyHolidayCalendar } from "./holidayCalendar.service.js";
import { istWeekStart } from "./scorePeriods.js";
import { scopeNeedsSync } from "./scoreEventRules.js";
import { syncScopeEvents } from "./scoreLedger.service.js";
import { buildDeliveryEvents, deliveryScopeKey } from "./generators/deliveryEvents.js";
import { buildForcedDateUpdateEvents, dateUpdateScopeKey } from "./generators/forcedDateUpdateEvents.js";

const { JobCard, JobHold, User, DeliveryAssignment, DeliveryDateHistory, DeadlineBlock, MisScoreEvent } = db;

const DAY_MS = 24 * 60 * 60 * 1000;
const SCOPE_RE = /^job:(\d+):(delivery|date_update)$/;
const BATCH = 200;

const emptySummary = () => ({ jobs: 0, scopes: 0, unchanged: 0, synced: 0, inserted: 0, updated: 0, restored: 0, voided: 0, skippedLocked: 0, skippedDecision: 0, failed: 0 });

/** Job numbers whose delivery / date update events may still change. */
async function jobsToCheck(since, misStart) {
  const [deliveries, blocks, ledger] = await Promise.all([
    DeliveryAssignment.findAll({
      attributes: ["job_no"],
      where: {
        [Op.or]: [{ status: "pending" }, { created_at: { [Op.gte]: since } }, { confirmed_at: { [Op.gte]: since } }, { overridden_at: { [Op.gte]: since } }],
      },
      group: ["job_no"],
      raw: true,
    }),
    DeadlineBlock.findAll({
      attributes: ["job_no"],
      where: { [Op.or]: [{ cleared_at: null }, { cleared_at: { [Op.gte]: since } }, { blocked_at: { [Op.gte]: since } }] },
      group: ["job_no"],
      raw: true,
    }),
    MisScoreEvent.findAll({
      attributes: ["scope_key"],
      where: {
        [Op.or]: [{ scope_key: { [Op.like]: "job:%:delivery" } }, { scope_key: { [Op.like]: "job:%:date_update" } }],
        event_at: { [Op.gte]: since },
      },
      group: ["scope_key"],
      raw: true,
    }),
  ]);
  const candidates = new Set([...deliveries, ...blocks].map((r) => Number(r.job_no)));
  for (const r of ledger) {
    const m = SCOPE_RE.exec(r.scope_key);
    if (m) candidates.add(Number(m[1]));
  }
  if (!candidates.size) return [];
  // Only jobs created on or after MIS_START_DATE (Q15); a job with ledger events is always kept
  const jobs = await JobCard.findAll({ where: { job_no: { [Op.in]: [...candidates] }, created_at: { [Op.gte]: misStart } }, attributes: ["job_no"], raw: true });
  const set = new Set(jobs.map((j) => Number(j.job_no)));
  for (const r of ledger) {
    const m = SCOPE_RE.exec(r.scope_key);
    if (m) set.add(Number(m[1]));
  }
  return [...set].sort((a, b) => a - b);
}

/**
 * @param {{ now?: Date, jobNos?: number[] }} [options] jobNos: check only these (tests)
 */
export async function runDeliveryDateEventSweep({ now = new Date(), jobNos } = {}) {
  const summary = emptySummary();
  const misStart = getMisStartDate();
  if (!misStart) return summary;
  const since = new Date(istWeekStart(now).getTime() - 7 * DAY_MS);
  const all = jobNos ?? (await jobsToCheck(since, misStart));
  if (!all.length) return summary;
  const calendar = await getCompanyHolidayCalendar();

  for (let i = 0; i < all.length; i += BATCH) {
    const batch = all.slice(i, i + BATCH);
    const [jobs, assignments, history, blocks, holds, ledgerRows] = await Promise.all([
      JobCard.findAll({ where: { job_no: { [Op.in]: batch } }, attributes: ["job_no", "order_handled_by_id", "delivery_date", "createdAt"], raw: true }),
      DeliveryAssignment.findAll({
        where: { job_no: { [Op.in]: batch } },
        attributes: ["id", "job_no", "worker_id", "status", "confirmed_at", "overridden_at", "override_reason", "createdAt"],
        raw: true,
      }),
      DeliveryDateHistory.findAll({ where: { job_no: { [Op.in]: batch } }, attributes: ["job_no", "version_no", "delivery_date", "changed_at"], raw: true }),
      DeadlineBlock.findAll({
        where: { job_no: { [Op.in]: batch } },
        attributes: ["job_no", "block_no", "missed_delivery_date", "blocked_at", "cleared_at", "clear_type", "new_delivery_date"],
        raw: true,
      }),
      JobHold.findAll({ where: { job_no: { [Op.in]: batch } }, attributes: ["job_no", "held_at", "unheld_at"], raw: true }),
      MisScoreEvent.findAll({ where: { scope_key: { [Op.in]: batch.flatMap((n) => [deliveryScopeKey(n), dateUpdateScopeKey(n)]) } } }),
    ]);

    const userIds = new Set();
    for (const j of jobs) if (j.order_handled_by_id) userIds.add(j.order_handled_by_id);
    for (const a of assignments) if (a.worker_id) userIds.add(a.worker_id);
    const users = userIds.size ? await User.findAll({ where: { id: { [Op.in]: [...userIds] } }, attributes: ["id", "department"], raw: true }) : [];
    const usersById = new Map(users.map((u) => [u.id, u]));

    const group = (rows) => {
      const m = new Map();
      for (const r of rows) {
        const k = Number(r.job_no);
        const list = m.get(k) ?? [];
        list.push(r);
        m.set(k, list);
      }
      return m;
    };
    const assignmentsByJob = group(assignments.map((a) => ({ ...a, created_at: a.createdAt })));
    const historyByJob = group(history);
    const blocksByJob = group(blocks);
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
      // A job created before MIS_START_DATE never gets events (an old one is voided while unlocked)
      const inScope = !!job && new Date(job.createdAt) >= misStart;
      let built;
      try {
        built = inScope
          ? {
              delivery: buildDeliveryEvents({ job, assignments: assignmentsByJob.get(jobNo) ?? [], dateHistory: historyByJob.get(jobNo) ?? [], usersById, now }),
              dateUpdate: buildForcedDateUpdateEvents({
                jobNo,
                blocks: blocksByJob.get(jobNo) ?? [],
                crm: job.order_handled_by_id ? usersById.get(job.order_handled_by_id) ?? null : null,
                holdRows: holdsByJob.get(jobNo) ?? [],
                calendar,
                now,
              }),
            }
          : { delivery: [], dateUpdate: [] };
      } catch (err) {
        summary.failed += 1;
        console.error(`[misDeliveryDateEvents] Job ${jobNo} failed:`, err.message);
        continue;
      }
      for (const [scopeKey, events] of [[deliveryScopeKey(jobNo), built.delivery], [dateUpdateScopeKey(jobNo), built.dateUpdate]]) {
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
          console.error(`[misDeliveryDateEvents] ${scopeKey} failed:`, err.message);
        }
      }
    }
  }
  return summary;
}