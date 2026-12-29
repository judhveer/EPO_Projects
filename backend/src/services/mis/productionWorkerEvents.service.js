// ═══════════════════════════════════════════════════════════════════════════
//  MIS production worker event sweep (step 3.4c-1)
//
//  Looks only at jobs created on or after MIS_START_DATE whose worker
//  assignments or production budget can still change the ledger: an
//  assignment still open, or created / finished / cancelled / changed since the
//  start of last week, a production budget row open or changed since then, or
//  ledger events of last week or this week.
// ═══════════════════════════════════════════════════════════════════════════

import { Op } from "sequelize";
import db from "../../models/index.js";
import { getMisStartDate } from "./stageBudget.service.js";
import { getCompanyHolidayCalendar } from "./holidayCalendar.service.js";
import { istWeekStart } from "./scorePeriods.js";
import { scopeNeedsSync } from "./scoreEventRules.js";
import { syncScopeEvents } from "./scoreLedger.service.js";
import { buildProductionWorkerEvents, productionScopeKey } from "./generators/productionWorkerEvents.js";

const { JobCard, JobHold, User, JobProductionStageWorker, MisJobStageBudget, MisScoreEvent } = db;

const DAY_MS = 24 * 60 * 60 * 1000;
const SCOPE_RE = /^job:(\d+):production$/;
const BATCH = 200;

const emptySummary = () => ({ jobs: 0, scopes: 0, unchanged: 0, synced: 0, inserted: 0, updated: 0, restored: 0, voided: 0, skippedLocked: 0, skippedDecision: 0, failed: 0 });

/** Job numbers whose production worker events may still change. */
async function jobsToCheck(since, misStart) {
  const [assignments, budgets, ledger] = await Promise.all([
    JobProductionStageWorker.findAll({
      attributes: ["job_no"],
      where: {
        [Op.or]: [
          { status: { [Op.in]: ["assigned", "in_progress", "paused"] } },
          { created_at: { [Op.gte]: since } },
          { completed_at: { [Op.gte]: since } },
          { cancelled_at: { [Op.gte]: since } },
          { updated_at: { [Op.gte]: since } },
        ],
      },
      group: ["job_no"],
      raw: true,
    }),
    MisJobStageBudget.findAll({
      attributes: ["job_no"],
      where: { stage: "production", [Op.or]: [{ end_reason: null }, { ended_at: { [Op.gte]: since } }, { updated_at: { [Op.gte]: since } }] },
      group: ["job_no"],
      raw: true,
    }),
    MisScoreEvent.findAll({
      attributes: ["scope_key"],
      where: { scope_key: { [Op.like]: "job:%:production" }, event_at: { [Op.gte]: since } },
      group: ["scope_key"],
      raw: true,
    }),
  ]);
  const candidates = new Set([...assignments, ...budgets].map((r) => Number(r.job_no)));
  const fromLedger = new Set();
  for (const r of ledger) {
    const m = SCOPE_RE.exec(r.scope_key);
    if (m) fromLedger.add(Number(m[1]));
  }
  const set = new Set(fromLedger);
  if (candidates.size) {
    // Only jobs created on or after MIS_START_DATE; a job with ledger events is always kept
    const jobs = await JobCard.findAll({ where: { job_no: { [Op.in]: [...candidates] }, created_at: { [Op.gte]: misStart } }, attributes: ["job_no"], raw: true });
    for (const j of jobs) set.add(Number(j.job_no));
  }
  return [...set].sort((a, b) => a - b);
}

/**
 * @param {{ now?: Date, jobNos?: number[] }} [options] jobNos: check only these (tests)
 */
export async function runProductionWorkerEventSweep({ now = new Date(), jobNos } = {}) {
  const summary = emptySummary();
  const misStart = getMisStartDate();
  if (!misStart) return summary;
  const since = new Date(istWeekStart(now).getTime() - 7 * DAY_MS);
  const all = jobNos ?? (await jobsToCheck(since, misStart));
  if (!all.length) return summary;
  const calendar = await getCompanyHolidayCalendar();

  for (let i = 0; i < all.length; i += BATCH) {
    const batch = all.slice(i, i + BATCH);
    const [jobs, assignments, budgetRows, holds, ledgerRows] = await Promise.all([
      JobCard.findAll({ where: { job_no: { [Op.in]: batch } }, attributes: ["job_no", "createdAt"], raw: true }),
      JobProductionStageWorker.findAll({
        where: { job_no: { [Op.in]: batch } },
        attributes: ["id", "job_no", "stage_name", "worker_id", "status", "started_at", "total_pause_duration_seconds", "completed_at", "caused_rework", "rework_round", "createdAt"],
        raw: true,
      }),
      MisJobStageBudget.findAll({ where: { job_no: { [Op.in]: batch }, stage: "production" }, raw: true }),
      JobHold.findAll({ where: { job_no: { [Op.in]: batch } }, attributes: ["job_no", "held_at", "unheld_at"], raw: true }),
      MisScoreEvent.findAll({ where: { scope_key: { [Op.in]: batch.map((n) => productionScopeKey(n)) } } }),
    ]);

    const workerIds = [...new Set(assignments.map((a) => a.worker_id).filter(Boolean))];
    const users = workerIds.length ? await User.findAll({ where: { id: { [Op.in]: workerIds } }, attributes: ["id", "department"], raw: true }) : [];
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
    const budgetsByJob = group(budgetRows);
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
      summary.scopes += 1;
      const job = jobByNo.get(jobNo);
      const scopeKey = productionScopeKey(jobNo);
      try {
        // A job created before MIS_START_DATE never gets events (an old one is voided while unlocked)
        const events =
          job && new Date(job.createdAt) >= misStart
            ? buildProductionWorkerEvents({
                jobNo,
                assignments: assignmentsByJob.get(jobNo) ?? [],
                productionRows: budgetsByJob.get(jobNo) ?? [],
                usersById,
                holdRows: holdsByJob.get(jobNo) ?? [],
                calendar,
                now,
              })
            : [];
        if (!scopeNeedsSync(ledgerByScope.get(scopeKey) ?? [], events, now)) {
          summary.unchanged += 1;
          continue;
        }
        const r = await syncScopeEvents({ scopeKey, events, now });
        summary.synced += 1;
        for (const k of ["inserted", "updated", "restored", "voided", "skippedLocked", "skippedDecision"]) summary[k] += r[k];
      } catch (err) {
        summary.failed += 1;
        console.error(`[misProductionWorkerEvents] ${scopeKey} failed:`, err.message);
      }
    }
  }
  return summary;
}