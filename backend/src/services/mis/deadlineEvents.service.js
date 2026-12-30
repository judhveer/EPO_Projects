// ═══════════════════════════════════════════════════════════════════════════
//  MIS missed deadline event sweep (step 3.4d)
//
//  Looks only at In-Bound jobs created on or after MIS_START_DATE that are
//  still running, or changed since the start of last week, or that have
//  deadline events of last week or this week.
// ═══════════════════════════════════════════════════════════════════════════

import { Op } from "sequelize";
import db from "../../models/index.js";
import { getMisStartDate } from "./stageBudget.service.js";
import { getCompanyHolidayCalendar } from "./holidayCalendar.service.js";
import { istWeekStart } from "./scorePeriods.js";
import { scopeNeedsSync } from "./scoreEventRules.js";
import { syncScopeEvents } from "./scoreLedger.service.js";
import { loadCoordinators } from "./coordinatorEvents.service.js";
import { isPickupDelivery } from "../../utils/jobFms/productionTransitions.js";
import { MIS_COVERED_DEPARTMENTS } from "../../models/misModels/MisScoreEvent.model.js";
import { SCORED_STAGES } from "./generators/productionWorkerEvents.js";
import { jobDoneAt, deadlineOutcomes, overBudgetParts, workersNotCompletedAt } from "./generators/deadlineMisses.js";
import { buildDeadlineEvents, deadlineScopeKey } from "./generators/deadlineShareEvents.js";

const {
  JobCard, JobHold, User, StageTracking, DeliveryDateHistory, MisJobStageBudget, JobAssignment,
  JobProductionStageWorker, DeliveryAssignment, MisScoreEvent,
} = db;

const DAY_MS = 24 * 60 * 60 * 1000;
const SCOPE_RE = /^job:(\d+):deadline$/;
const BATCH = 100;
const ms = (v) => (v == null ? null : new Date(v).getTime());

const emptySummary = () => ({ jobs: 0, scopes: 0, unchanged: 0, synced: 0, inserted: 0, updated: 0, restored: 0, voided: 0, skippedLocked: 0, skippedDecision: 0, failed: 0 });

async function jobsToCheck(since, misStart) {
  const [jobs, ledger] = await Promise.all([
    JobCard.findAll({
      attributes: ["job_no"],
      where: {
        created_at: { [Op.gte]: misStart },
        execution_location: { [Op.ne]: "Out-Bound" },
        [Op.or]: [{ status: { [Op.notIn]: ["delivered", "completed", "cancelled"] } }, { updated_at: { [Op.gte]: since } }],
      },
      raw: true,
    }),
    MisScoreEvent.findAll({ attributes: ["scope_key"], where: { scope_key: { [Op.like]: "job:%:deadline" }, event_at: { [Op.gte]: since } }, group: ["scope_key"], raw: true }),
  ]);
  const set = new Set(jobs.map((j) => Number(j.job_no)));
  for (const r of ledger) {
    const m = SCOPE_RE.exec(r.scope_key);
    if (m) set.add(Number(m[1]));
  }
  return [...set].sort((a, b) => a - b);
}

/** Users and coordinators shared by every job of one sweep. */
export async function loadDeadlineContext(misStart, now) {
  const [calendar, productionCoordinators, users] = await Promise.all([
    getCompanyHolidayCalendar(),
    loadCoordinators(misStart, now),
    User.findAll({ where: { department: { [Op.in]: MIS_COVERED_DEPARTMENTS } }, attributes: ["id", "department", "isActive"], raw: true }),
  ]);
  return {
    calendar,
    productionCoordinators,
    usersById: new Map(users.map((u) => [u.id, u])),
    processCoordinators: users
      .filter((u) => u.department === "Process Coordinator")
      .map((u) => ({ id: u.id, department: u.department, active: u.isActive !== false && u.isActive !== 0 })),
  };
}

const groupByJob = (rows) => {
  const m = new Map();
  for (const r of rows) {
    const k = Number(r.job_no);
    const list = m.get(k) ?? [];
    list.push(r);
    m.set(k, list);
  }
  return m;
};

/** Everything one batch of jobs needs, grouped by job number. */
export async function loadDeadlineFacts(jobNos) {
  const where = { job_no: { [Op.in]: jobNos } };
  const [jobs, history, budgetRows, holds, trail, designA, productionA, deliveryA] = await Promise.all([
    JobCard.findAll({ where, attributes: ["job_no", "createdAt", "delivery_date", "delivery_location", "is_direct_to_production", "execution_location", "order_handled_by_id"], raw: true }),
    DeliveryDateHistory.findAll({ where, attributes: ["job_no", "version_no", "delivery_date", "changed_at"], raw: true }),
    MisJobStageBudget.findAll({ where, raw: true }),
    JobHold.findAll({ where, attributes: ["job_no", "held_at", "unheld_at"], raw: true }),
    StageTracking.findAll({ where, attributes: ["job_no", "stage_name", "started_at", "ended_at"], raw: true }),
    JobAssignment.findAll({ where, attributes: ["job_no", "designer_id", "assigned_at", "instance"], raw: true }),
    JobProductionStageWorker.findAll({
      where: { ...where, stage_name: { [Op.in]: SCORED_STAGES } },
      attributes: ["job_no", "stage_name", "worker_id", "status", "started_at", "total_pause_duration_seconds", "completed_at", "cancelled_at", "createdAt"],
      raw: true,
    }),
    DeliveryAssignment.findAll({ where, attributes: ["job_no", "worker_id", "status", "confirmed_at", "overridden_at", "override_reason", "createdAt"], raw: true }),
  ]);
  const by = {
    history: groupByJob(history),
    budgetRows: groupByJob(budgetRows),
    holds: groupByJob(holds),
    trail: groupByJob(trail),
    designA: groupByJob(designA),
    productionA: groupByJob(productionA.map((a) => ({ ...a, created_at: a.createdAt }))),
    deliveryA: groupByJob(deliveryA.map((a) => ({ ...a, created_at: a.createdAt }))),
  };
  const out = new Map();
  for (const job of jobs) {
    const n = Number(job.job_no);
    const facts = { job };
    for (const [k, m] of Object.entries(by)) facts[k] = m.get(n) ?? [];
    out.set(n, facts);
  }
  return out;
}

/** The deadline events of one job (pure once the facts are loaded). Not in the MIS → none. */
export function jobDeadlineEvents(facts, ctx, { misStart, nowMs }) {
  const job = facts?.job;
  if (!job || new Date(job.createdAt) < misStart || job.execution_location === "Out-Bound") return [];
  const jobNo = Number(job.job_no);
  const holds = facts.holds.map((h) => ({ heldAt: ms(h.held_at), unheldAt: ms(h.unheld_at) })).sort((a, b) => a.heldAt - b.heldAt);
  const cancelled = facts.trail.filter((r) => r.stage_name === "cancelled").map((r) => ms(r.started_at));
  const rtp = facts.trail.filter((r) => r.stage_name === "ready_for_production").map((r) => ms(r.started_at));
  const outcomes = deadlineOutcomes(facts.history, {
    doneAt: jobDoneAt(facts.trail, isPickupDelivery(job.delivery_location)),
    cancelledAt: cancelled.length ? Math.min(...cancelled) : null,
    holds,
    nowMs,
  });
  return buildDeadlineEvents({
    jobNo,
    outcomes,
    missFacts: (o) => {
      const r = overBudgetParts({
        versionNo: o.version_no,
        deadline: o.deadline,
        rows: facts.budgetRows,
        holds,
        designAssignments: facts.designA,
        productionAssignments: facts.productionA,
        deliveryAssignments: facts.deliveryA,
        dateHistory: facts.history,
        calendar: ctx.calendar,
        nowMs,
      });
      return { ...r, notCompleted: workersNotCompletedAt(facts.trail, facts.productionA, o.deadline) };
    },
    directToProduction: !!job.is_direct_to_production,
    reachedProductionBy: (t) => rtp.some((x) => x <= t) || facts.productionA.some((a) => ms(a.created_at) <= t),
    crmId: job.order_handled_by_id ?? null,
    processCoordinators: ctx.processCoordinators,
    productionCoordinators: ctx.productionCoordinators,
    usersById: ctx.usersById,
  });
}

/**
 * @param {{ now?: Date, jobNos?: number[] }} [options] jobNos: check only these (tests)
 */
export async function runDeadlineEventSweep({ now = new Date(), jobNos } = {}) {
  const summary = emptySummary();
  const misStart = getMisStartDate();
  if (!misStart) return summary;
  const nowMs = now.getTime();
  const since = new Date(istWeekStart(now).getTime() - 7 * DAY_MS);
  const all = jobNos ?? (await jobsToCheck(since, misStart));
  if (!all.length) return summary;
  const ctx = await loadDeadlineContext(misStart, now);

  for (let i = 0; i < all.length; i += BATCH) {
    const batch = all.slice(i, i + BATCH);
    const [factsByJob, ledgerRows] = await Promise.all([
      loadDeadlineFacts(batch),
      MisScoreEvent.findAll({ where: { scope_key: { [Op.in]: batch.map((n) => deadlineScopeKey(n)) } } }),
    ]);
    const ledgerByScope = new Map();
    for (const row of ledgerRows) {
      const list = ledgerByScope.get(row.scope_key) ?? [];
      list.push(row);
      ledgerByScope.set(row.scope_key, list);
    }
    for (const jobNo of batch) {
      summary.jobs += 1;
      summary.scopes += 1;
      const scopeKey = deadlineScopeKey(jobNo);
      try {
        const events = jobDeadlineEvents(factsByJob.get(jobNo), ctx, { misStart, nowMs });
        if (!scopeNeedsSync(ledgerByScope.get(scopeKey) ?? [], events, now)) {
          summary.unchanged += 1;
          continue;
        }
        const r = await syncScopeEvents({ scopeKey, events, now });
        summary.synced += 1;
        for (const k of ["inserted", "updated", "restored", "voided", "skippedLocked", "skippedDecision"]) summary[k] += r[k];
      } catch (err) {
        summary.failed += 1;
        console.error(`[misDeadlineEvents] ${scopeKey} failed:`, err.message);
      }
    }
  }
  return summary;
}