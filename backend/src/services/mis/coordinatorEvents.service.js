// ═══════════════════════════════════════════════════════════════════════════
//  MIS Production Coordinator event sweep (step 3.4c-3)
//
//  Looks only at jobs created on or after MIS_START_DATE that are not
//  Out-Bound, whose handoffs or dispatch budget can still change the ledger:
//  a production stage / Ready for Production still open or moved since the
//  start of last week, a worker Done since then, a dispatch budget row open or
//  changed since then, or ledger events of last week or this week.
// ═══════════════════════════════════════════════════════════════════════════

import { Op } from "sequelize";
import db from "../../models/index.js";
import { getMisStartDate } from "./stageBudget.service.js";
import { getCompanyHolidayCalendar } from "./holidayCalendar.service.js";
import { istDayKey, istWeekStart } from "./scorePeriods.js";
import { scopeNeedsSync } from "./scoreEventRules.js";
import { syncScopeEvents } from "./scoreLedger.service.js";
import { normalize } from "./generators/idleEvents.js";
import { SCORED_STAGES } from "./generators/productionWorkerEvents.js";
import { PRODUCTION_STAGES, buildHandoffEvents, buildDispatchEvents, handoffScopeKey, dispatchScopeKey } from "./generators/coordinatorEvents.js";

const { JobCard, JobHold, DeadlineBlock, User, Attendance, StageTracking, JobProductionStageWorker, MisJobStageBudget, ClientCollection, MisScoreEvent } = db;

const DAY_MS = 24 * 60 * 60 * 1000;
const SCOPE_RE = /^job:(\d+):(handoff|dispatch)$/;
const BATCH = 200;
const ms = (v) => (v == null ? null : new Date(v).getTime());

const emptySummary = () => ({ jobs: 0, scopes: 0, unchanged: 0, synced: 0, inserted: 0, updated: 0, restored: 0, voided: 0, skippedLocked: 0, skippedDecision: 0, failed: 0 });

/** Job numbers whose coordinator events may still change. */
async function jobsToCheck(since, misStart) {
  const recent = { [Op.or]: [{ ended_at: null }, { ended_at: { [Op.gte]: since } }, { started_at: { [Op.gte]: since } }] };
  const [stages, dones, budgets, ledger] = await Promise.all([
    StageTracking.findAll({ attributes: ["job_no"], where: { stage_name: { [Op.in]: ["ready_for_production", ...PRODUCTION_STAGES] }, ...recent }, group: ["job_no"], raw: true }),
    JobProductionStageWorker.findAll({ attributes: ["job_no"], where: { stage_name: { [Op.in]: SCORED_STAGES }, completed_at: { [Op.gte]: since } }, group: ["job_no"], raw: true }),
    MisJobStageBudget.findAll({
      attributes: ["job_no"],
      where: { stage: "dispatch", [Op.or]: [{ end_reason: null }, { ended_at: { [Op.gte]: since } }, { updated_at: { [Op.gte]: since } }] },
      group: ["job_no"],
      raw: true,
    }),
    MisScoreEvent.findAll({
      attributes: ["scope_key"],
      where: { [Op.or]: [{ scope_key: { [Op.like]: "job:%:handoff" } }, { scope_key: { [Op.like]: "job:%:dispatch" } }], event_at: { [Op.gte]: since } },
      group: ["scope_key"],
      raw: true,
    }),
  ]);
  const candidates = new Set([...stages, ...dones, ...budgets].map((r) => Number(r.job_no)));
  const set = new Set();
  for (const r of ledger) {
    const m = SCOPE_RE.exec(r.scope_key);
    if (m) set.add(Number(m[1]));
  }
  if (candidates.size) {
    const jobs = await JobCard.findAll({
      where: { job_no: { [Op.in]: [...candidates] }, created_at: { [Op.gte]: misStart }, execution_location: { [Op.ne]: "Out-Bound" } },
      attributes: ["job_no"],
      raw: true,
    });
    for (const j of jobs) set.add(Number(j.job_no));
  }
  return [...set].sort((a, b) => a - b);
}

/** Production Coordinators with their check-in intervals (from MIS_START_DATE). */
export async function loadCoordinators(misStart, now) {
  const users = await User.findAll({ where: { department: "Production Coordinator" }, attributes: ["id", "department", "isActive"], raw: true });
  if (!users.length) return [];
  const rows = await Attendance.findAll({
    where: { employee_id: { [Op.in]: users.map((u) => u.id) }, shift_date: { [Op.gte]: istDayKey(misStart) }, check_in_time: { [Op.ne]: null } },
    attributes: ["employee_id", "check_in_time", "check_out_time"],
    raw: true,
  });
  const nowMs = now.getTime();
  return users
    .map((u) => ({
      id: u.id,
      department: u.department,
      active: u.isActive !== false && u.isActive !== 0,
      intervals: normalize(
        rows
          .filter((r) => r.employee_id === u.id)
          .map((r) => {
            const out = ms(r.check_out_time);
            return [ms(r.check_in_time), out !== null && out <= nowMs ? out : nowMs];
          }),
      ),
    }))
    .filter((c) => c.active || c.intervals.length);
}

/**
 * @param {{ now?: Date, jobNos?: number[] }} [options] jobNos: check only these (tests)
 */
export async function runCoordinatorEventSweep({ now = new Date(), jobNos } = {}) {
  const summary = emptySummary();
  const misStart = getMisStartDate();
  if (!misStart) return summary;
  const nowMs = now.getTime();
  const since = new Date(istWeekStart(now).getTime() - 7 * DAY_MS);
  const all = jobNos ?? (await jobsToCheck(since, misStart));
  if (!all.length) return summary;
  const [calendar, coordinators] = await Promise.all([getCompanyHolidayCalendar(), loadCoordinators(misStart, now)]);

  for (let i = 0; i < all.length; i += BATCH) {
    const batch = all.slice(i, i + BATCH);
    const [jobs, trail, assignments, holds, blocks, dispatchRows, collections, ledgerRows] = await Promise.all([
      JobCard.findAll({ where: { job_no: { [Op.in]: batch } }, attributes: ["job_no", "execution_location", "createdAt"], raw: true }),
      StageTracking.findAll({ where: { job_no: { [Op.in]: batch } }, attributes: ["id", "job_no", "stage_name", "started_at", "ended_at"], raw: true }),
      JobProductionStageWorker.findAll({
        where: { job_no: { [Op.in]: batch }, stage_name: { [Op.in]: SCORED_STAGES } },
        attributes: ["job_no", "stage_name", "status", "completed_at", "createdAt"],
        raw: true,
      }),
      JobHold.findAll({ where: { job_no: { [Op.in]: batch } }, attributes: ["job_no", "held_at", "unheld_at"], raw: true }),
      DeadlineBlock.findAll({ where: { job_no: { [Op.in]: batch } }, attributes: ["job_no", "blocked_at", "cleared_at"], raw: true }),
      MisJobStageBudget.findAll({ where: { job_no: { [Op.in]: batch }, stage: "dispatch" }, raw: true }),
      ClientCollection.findAll({ where: { job_no: { [Op.in]: batch } }, attributes: ["job_no"], raw: true }),
      MisScoreEvent.findAll({ where: { scope_key: { [Op.in]: batch.flatMap((n) => [handoffScopeKey(n), dispatchScopeKey(n)]) } } }),
    ]);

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
    const trailByJob = group(trail);
    const assignmentsByJob = group(assignments.map((a) => ({ ...a, created_at: a.createdAt })));
    const holdsByJob = group(holds);
    const blocksByJob = group(blocks);
    const dispatchByJob = group(dispatchRows);
    const collected = new Set(collections.map((c) => Number(c.job_no)));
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
      // Only jobs created on or after MIS_START_DATE, never Out-Bound (an old event is voided while unlocked)
      const inScope = !!job && new Date(job.createdAt) >= misStart && job.execution_location !== "Out-Bound";
      let built;
      try {
        const unworkable = [
          ...(holdsByJob.get(jobNo) ?? []).map((h) => [ms(h.held_at), ms(h.unheld_at) ?? nowMs]),
          ...(blocksByJob.get(jobNo) ?? []).map((b) => [ms(b.blocked_at), ms(b.cleared_at) ?? nowMs]),
        ];
        built = inScope
          ? {
              handoff: buildHandoffEvents({ jobNo, trail: trailByJob.get(jobNo) ?? [], assignments: assignmentsByJob.get(jobNo) ?? [], coordinators, unworkable, now }),
              dispatch: buildDispatchEvents({
                jobNo,
                dispatchRows: dispatchByJob.get(jobNo) ?? [],
                clientCollected: collected.has(jobNo),
                coordinators,
                holdRows: holdsByJob.get(jobNo) ?? [],
                calendar,
                now,
              }),
            }
          : { handoff: [], dispatch: [] };
      } catch (err) {
        summary.failed += 1;
        console.error(`[misCoordinatorEvents] Job ${jobNo} failed:`, err.message);
        continue;
      }
      for (const [scopeKey, events] of [[handoffScopeKey(jobNo), built.handoff], [dispatchScopeKey(jobNo), built.dispatch]]) {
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
          console.error(`[misCoordinatorEvents] ${scopeKey} failed:`, err.message);
        }
      }
    }
  }
  return summary;
}