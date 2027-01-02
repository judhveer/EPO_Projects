// ═══════════════════════════════════════════════════════════════════════════
//  MIS per-job bonus points (step 3.6a, decided 2 Jan 2027)
//
//  Pure: no database. Points from calc doc section 7.
//
//  J1  Job on time: done (shipment Delivered / pickup Ready to Dispatch) by
//      the FIRST deadline (version 1, exact time), no stage budget row of any
//      version or round over budget, no missed deadline, not cancelled.
//  J2  Out-Bound jobs: no job bonus until the outbound dashboard tracks their
//      stages (they can still earn the EPO bonus).
//  J3  Who (one job bonus per person per job):
//        Designer            completed a design assignment of the job      2
//        Production Worker   pressed Done on an assignment of the job      2
//        (anyone)            confirmed a delivery of the job               2
//        Process Coordinator every active one                              3
//        Production Coord.   every active one, if the job reached
//                            production                                    3
//        Handling CRM        only if the bill was on time too (a
//                            complimentary job needs no bill)              2
//        Accounts            every active one, only if the bill was on
//                            time (none for a complimentary job)           2
//  J4  An error cancels the job bonus only for the person who made it:
//      job card edit (the writer), suspicious Done (that worker), missed
//      2-hour handoff (the coordinators who got the minus), late date update
//      (the handling CRM), idle breach on a day the worker had an assignment
//      of this job open.
//  J5  EPO on time (1): every active Process Coordinator, when every design
//      and approval budget row (all rounds, all versions) was on time; at the
//      end of the approval. None for direct-to-production jobs.
//  J6  MM on time (1): every active Production Coordinator, when every
//      production and dispatch budget row was on time (pickup: production
//      only); at the end of the last of them.
//  J7  Payment on time (1): the handling CRM, at paid_at (the ledger's
//      on-time payment).
//  J8  Transferred design finished in time (2): the designer who received a
//      round by transfer and finished it by the round's due (the ledger's
//      on-time design event of that assignment).
//  J9  Defect caught at Quality Check (2): the QC worker, per defect report
//      that is not suspicious.
//  J10 Added for rework (1): a worker on a rework round (rework_round 1+) of
//      a stage who was not on that stage in the round checked before, when
//      they press Done (not suspicious).
//  J11 Dates: as above; the CRM's and Accounts' job bonus at the later of the
//      job's completion and the bill.
// ═══════════════════════════════════════════════════════════════════════════

import { isPickupDelivery } from "../../../utils/jobFms/productionTransitions.js";
import { istDayKey } from "../scorePeriods.js";
import { jobDoneAt, deadlineOutcomes } from "./deadlineMisses.js";
import { billOutcomes, isComplimentary } from "./moneyEvents.js";
import { workedSeconds, SUSPICIOUS_DONE_SECONDS } from "./productionWorkerEvents.js";
import { istTimeOnDay } from "./attendanceEvents.js";

export const BONUS_POINTS = Object.freeze({
  job: 2,
  jobCoordinator: 3,
  epo: 1,
  mm: 1,
  payment: 1,
  transfer: 2,
  qcDefect: 2,
  rework: 1,
});

const ERROR_EVENT_TYPES = Object.freeze(["job_card_edit", "production_done", "handoff_first_assignment", "handoff_next_stage", "forced_date_update"]);
const COORDINATORS = new Set(["Process Coordinator", "Production Coordinator"]);

const ms = (v) => (v == null ? null : v instanceof Date ? v.getTime() : typeof v === "number" ? v : new Date(v).getTime());
const iso = (v) => (v == null ? null : new Date(v).toISOString());

export const bonusScopeKey = (jobNo) => `job:${jobNo}:bonus`;

/** Was this stage budget row over its budget (ended late, or still open past its due)? */
export function rowOver(row, nowMs) {
  if (Number(row.overrun_ms) > 0) return true;
  if (row.ended_at != null) return row.overrun_ms == null && ms(row.ended_at) > ms(row.due_at);
  return ms(row.due_at) < nowMs;
}

/**
 * J5/J6: the result of a group of stages.
 * @returns {{ rows: number, over: boolean, allEnded: boolean, lastEndMs: number|null, lastReason: string|null }}
 */
export function stagesResult(rows, stages, nowMs) {
  const list = rows.filter((r) => stages.includes(r.stage));
  const ended = list.filter((r) => r.ended_at != null).sort((a, b) => ms(a.ended_at) - ms(b.ended_at));
  const last = ended[ended.length - 1] ?? null;
  return {
    rows: list.length,
    over: list.some((r) => rowOver(r, nowMs)),
    allEnded: list.length > 0 && ended.length === list.length,
    lastEndMs: last ? ms(last.ended_at) : null,
    lastReason: last ? last.end_reason : null,
  };
}

/** J1: is the job on time? Returns the moment it was done, or null. */
export function jobOnTimeAt({ job, history, trail, holds, rows, nowMs }) {
  if (job.status === "cancelled" || trail.some((r) => r.stage_name === "cancelled")) return null;
  const versions = [...history].sort((a, b) => a.version_no - b.version_no);
  if (!versions.length) return null;
  const doneAt = jobDoneAt(trail, isPickupDelivery(job.delivery_location));
  if (doneAt === null || doneAt > ms(versions[0].delivery_date)) return null;
  if (rows.some((r) => rowOver(r, nowMs))) return null;
  const outcomes = deadlineOutcomes(versions, { doneAt, cancelledAt: null, holds, nowMs });
  if (outcomes.some((o) => o.outcome === "missed")) return null;
  return doneAt;
}

/** The person's assignments of this job that were open on an IST day. */
const openOnDay = (assignments, dateKey, nowMs) => {
  const from = istTimeOnDay(dateKey, 0).getTime();
  const to = from + 24 * 60 * 60 * 1000;
  return assignments.some((a) => ms(a.created_at) < to && (ms(a.completed_at) ?? ms(a.cancelled_at) ?? nowMs) >= from);
};

/**
 * Every bonus of one job.
 *
 * @param {object} input
 * @param {object} input.job
 * @param {object[]} input.history        delivery date versions
 * @param {object[]} input.trail          stage tracking rows (stage_name, started_at, ended_at)
 * @param {{ heldAt, unheldAt }[]} input.holds
 * @param {object[]} input.rows           stage budget rows (every stage, version, round)
 * @param {object[]} input.designAssignments
 * @param {object[]} input.productionAssignments
 * @param {object[]} input.deliveryAssignments
 * @param {object[]} input.ledger         active score events of this job
 * @param {Map<string, string[]>} input.idleDays  worker id → IST days with an idle breach
 * @param {Map<string, { id, department, active }>} input.usersById  covered users
 * @param {number} input.nowMs
 */
export function buildJobBonuses({ job, history, trail, holds, rows, designAssignments, productionAssignments, deliveryAssignments, ledger, idleDays, usersById, nowMs }) {
  const jobNo = Number(job.job_no);
  const scopeKey = bonusScopeKey(jobNo);
  const bonuses = [];
  const add = (user, type, sub, points, at, details) =>
    bonuses.push({
      bonus_key: `${scopeKey}:${type}${sub ? `:${sub}` : ""}:${user.id}`,
      scope_key: scopeKey,
      user_id: user.id,
      department: user.department,
      bonus_type: type,
      points,
      awarded_at: new Date(at),
      job_no: jobNo,
      details,
    });
  const activeIn = (dept) => [...usersById.values()].filter((u) => u.department === dept && u.active !== false);
  const user = (id) => (id ? usersById.get(id) ?? null : null);
  const outBound = job.execution_location === "Out-Bound";

  // ── J1–J4: job on time ──
  const doneAt = outBound ? null : jobOnTimeAt({ job, history, trail, holds, rows, nowMs });
  if (doneAt !== null) {
    const errorsBy = new Map();
    for (const e of ledger) {
      if (!ERROR_EVENT_TYPES.includes(e.event_type) || Number(e.failure) <= 0) continue;
      const list = errorsBy.get(e.user_id) ?? [];
      list.push(e.event_type);
      errorsBy.set(e.user_id, list);
    }
    for (const [workerId, days] of idleDays) {
      const mine = productionAssignments.filter((a) => a.worker_id === workerId);
      if (mine.length && days.some((d) => openOnDay(mine, d, nowMs))) {
        const list = errorsBy.get(workerId) ?? [];
        list.push("worker_idle");
        errorsBy.set(workerId, list);
      }
    }

    const earners = new Map(); // user id → { user, points, at, roles }
    const earn = (u, points, at, role) => {
      if (!u) return;
      const cur = earners.get(u.id) ?? { user: u, points: 0, at, roles: [] };
      cur.points = Math.max(cur.points, points);
      cur.at = Math.max(cur.at, at);
      cur.roles.push(role);
      earners.set(u.id, cur);
    };
    for (const a of designAssignments) if (a.status === "completed") earn(user(a.designer_id), BONUS_POINTS.job, doneAt, "designer");
    for (const a of productionAssignments) if (a.status === "completed" || a.status === "defect_reported") earn(user(a.worker_id), BONUS_POINTS.job, doneAt, "worker");
    for (const a of deliveryAssignments) if (a.status === "confirmed") earn(user(a.worker_id), BONUS_POINTS.job, doneAt, "delivery");
    for (const u of activeIn("Process Coordinator")) earn(u, BONUS_POINTS.jobCoordinator, doneAt, "process_coordinator");
    const reachedProduction = trail.some((r) => r.stage_name === "ready_for_production") || productionAssignments.length > 0;
    if (reachedProduction) for (const u of activeIn("Production Coordinator")) earn(u, BONUS_POINTS.jobCoordinator, doneAt, "production_coordinator");

    const complimentary = isComplimentary(job);
    const billAt = job.bill_created === "yes" ? ms(job.bill_created_at) : null;
    const billOnTime = !complimentary && billOutcomes(history, { billAt, cancelledAt: null, holds, nowMs }).some((o) => o.result === "on_time");
    const crm = user(job.order_handled_by_id);
    if (crm && crm.department === "CRM" && (billOnTime || complimentary)) earn(crm, BONUS_POINTS.job, complimentary ? doneAt : Math.max(doneAt, billAt), "crm");
    if (billOnTime) for (const u of activeIn("Accounts")) earn(u, BONUS_POINTS.job, Math.max(doneAt, billAt), "accounts");

    for (const e of earners.values()) {
      if (errorsBy.has(e.user.id)) continue; // J4: their own error
      const points = COORDINATORS.has(e.user.department) ? BONUS_POINTS.jobCoordinator : e.points;
      add(e.user, "job_on_time", null, points, e.at, { done_at: iso(doneAt), first_deadline: iso(ms([...history].sort((a, b) => a.version_no - b.version_no)[0].delivery_date)), roles: [...new Set(e.roles)], bill_at: iso(billAt), complimentary });
    }
  }

  // ── J5: EPO on time ──
  if (!job.is_direct_to_production) {
    const epo = stagesResult(rows, ["design", "approval"], nowMs);
    const approval = stagesResult(rows, ["approval"], nowMs);
    if (epo.rows && epo.allEnded && !epo.over && approval.rows && approval.lastReason === "completed") {
      for (const u of activeIn("Process Coordinator")) add(u, "epo_on_time", null, BONUS_POINTS.epo, approval.lastEndMs, { approval_done_at: iso(approval.lastEndMs), rows: epo.rows });
    }
  }

  // ── J6: MM on time ──
  const pickup = isPickupDelivery(job.delivery_location);
  const mm = stagesResult(rows, ["production", "dispatch"], nowMs);
  const dispatchRows = rows.filter((r) => r.stage === "dispatch").length;
  if (mm.rows && mm.allEnded && !mm.over && mm.lastReason === "completed" && (pickup || dispatchRows > 0)) {
    for (const u of activeIn("Production Coordinator")) add(u, "mm_on_time", null, BONUS_POINTS.mm, mm.lastEndMs, { mm_done_at: iso(mm.lastEndMs), rows: mm.rows });
  }

  // ── J7: payment on time ──
  for (const e of ledger) {
    if (e.event_type !== "payment" || Number(e.failure) !== 0) continue;
    const u = user(e.user_id);
    if (u) add(u, "payment_on_time", null, BONUS_POINTS.payment, ms(e.event_at), { paid_at: iso(e.event_at) });
  }

  // ── J8: transferred design finished in time ──
  const received = new Set();
  const byRound = new Map();
  for (const a of designAssignments) {
    const k = Number(a.instance ?? 1);
    const list = byRound.get(k) ?? [];
    list.push(a);
    byRound.set(k, list);
  }
  for (const list of byRound.values()) {
    list.sort((a, b) => ms(a.assigned_at) - ms(b.assigned_at) || String(a.id).localeCompare(String(b.id)));
    for (const a of list.slice(1)) received.add(a.id);
  }
  for (const e of ledger) {
    if (e.event_type !== "design_budget" || Number(e.failure) !== 0) continue;
    const assignmentId = e.details?.assignment_id;
    const u = user(e.user_id);
    if (!u || !received.has(assignmentId)) continue;
    add(u, "design_transfer_on_time", `r${e.details?.round ?? ""}`, BONUS_POINTS.transfer, ms(e.event_at), { assignment_id: assignmentId, round: e.details?.round ?? null });
  }

  // ── J9 / J10: Quality Check defect, rework ──
  const notSuspicious = (a) => (workedSeconds(a) ?? 0) >= SUSPICIOUS_DONE_SECONDS;
  for (const a of productionAssignments) {
    const u = user(a.worker_id);
    if (!u || !a.completed_at) continue;
    if (a.stage_name === "quality_check" && a.status === "defect_reported" && notSuspicious(a)) {
      add(u, "qc_defect_caught", a.id, BONUS_POINTS.qcDefect, ms(a.completed_at), { assignment_id: a.id, rework_round: Number(a.rework_round ?? 0) });
    }
    const round = Number(a.rework_round ?? 0);
    if (round >= 1 && (a.status === "completed" || a.status === "defect_reported") && notSuspicious(a)) {
      const wasOnCheckedRound = productionAssignments.some(
        (b) => b.worker_id === a.worker_id && b.stage_name === a.stage_name && Number(b.rework_round ?? 0) === round - 1 && b.status !== "cancelled",
      );
      if (!wasOnCheckedRound) add(u, "rework_added", a.id, BONUS_POINTS.rework, ms(a.completed_at), { assignment_id: a.id, stage: a.stage_name, rework_round: round });
    }
  }
  return bonuses;
}

/** Idle breach days (the shift day) per worker from the ledger's worker_idle events (failure 1). */
export function idleDaysByWorker(idleEvents) {
  const out = new Map();
  for (const e of idleEvents) {
    if (e.event_type !== "worker_idle" || Number(e.failure) <= 0) continue;
    const m = /^idle:[^:]+:(\d{4}-\d{2}-\d{2})$/.exec(e.scope_key ?? "");
    const day = m ? m[1] : istDayKey(e.event_at); // the shift day (an overnight breach can fall after midnight)
    const list = out.get(e.user_id) ?? [];
    if (!list.includes(day)) list.push(day);
    out.set(e.user_id, list);
  }
  return out;
}