// ═══════════════════════════════════════════════════════════════════════════
//  MIS missed deadlines (step 3.4d part 1, decided 30 Dec 2026)
//
//  Pure: no database.
//
//  D1  Every delivery date version is a deadline. It is
//        met       — the job was done (shipment: Delivered; pickup: Ready to
//                    Dispatch) by it, while it was the date in effect;
//        missed    — it passed while it was the date in effect, the job not
//                    done, not on hold and not cancelled at that moment;
//        no item   — the date was changed before it passed, the job was on
//                    hold or cancelled at that moment, or the version was set
//                    after the job was already done.
//  D2  Over budget at the miss: each stage budget row of that version that was
//      late by the deadline. Overrun = working time past its due until the
//      deadline (or until the stage ended, if earlier), holds excluded, as a
//      share of its own budget (a budget under 1 hour counts as 1 hour).
//  D3  Production overrun is split: time while some worker held an assignment
//      (assigned → Done) is the workers' part; the rest is waiting for the
//      Production Coordinator.
//  D13 Waiting part: the Production Coordinators responsible are the ones
//      present at any time during each waiting stretch that ran into the
//      extra time, counted from the stretch's start (the previous Done, or
//      production receiving the job) until the deadline.
//      Out for Delivery at the miss: the delivery person is over only if late
//      by their own rule (11:59 PM); that is known at their due time, so the
//      miss waits until then. Their share of time: lateness ÷ (out for
//      delivery → their due).
// ═══════════════════════════════════════════════════════════════════════════

import { workingMsBetween, IST_OFFSET_MS } from "../workingClock.js";
import { heldMsWithin } from "../stageBudgetPlan.js";
import { istDayKey } from "../scorePeriods.js";
import { lateMoment } from "./designApprovalEvents.js";
import { normalize, intersect, subtract } from "./idleEvents.js";
import { deliveryDateAt, isSystemOverride } from "./deliveryEvents.js";
import { workedSeconds, SUSPICIOUS_DONE_SECONDS, SCORED_STAGES } from "./productionWorkerEvents.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const MIN_BUDGET_FOR_SHARE_MS = HOUR_MS;

const ms = (v) => (v == null ? null : v instanceof Date ? v.getTime() : typeof v === "number" ? v : new Date(v).getTime());

/** When the job was done for deadline purposes: pickup → first Ready to Dispatch (or Delivered); shipment → first Delivered. */
export function jobDoneAt(trail, isPickup) {
  const first = (name) => {
    const t = trail.filter((r) => r.stage_name === name).map((r) => ms(r.started_at));
    return t.length ? Math.min(...t) : null;
  };
  const delivered = first("delivered") ?? first("completed");
  if (!isPickup) return delivered;
  const rtd = first("ready_to_dispatch");
  return [rtd, delivered].filter((x) => x !== null).sort((a, b) => a - b)[0] ?? null;
}

/**
 * D1: the outcome of every delivery date version.
 *
 * @param {{ version_no, delivery_date, changed_at }[]} history
 * @param {{ doneAt: number|null, cancelledAt: number|null, holds: {heldAt, unheldAt}[], nowMs: number }} ctx
 * @returns {{ version_no, deadline: number, outcome: "missed"|"met"|"pending"|"none", at: number|null }[]}
 */
export function deadlineOutcomes(history, { doneAt, cancelledAt, holds, nowMs }) {
  const versions = [...history].sort((a, b) => a.version_no - b.version_no);
  return versions.map((v, i) => {
    const deadline = ms(v.delivery_date);
    const from = ms(v.changed_at);
    const next = versions[i + 1] ? ms(versions[i + 1].changed_at) : Infinity;
    const base = { version_no: v.version_no, deadline };
    if (doneAt !== null && doneAt < from) return { ...base, outcome: "none", at: null }; // set after the job was done
    if (doneAt !== null && doneAt < next && doneAt <= deadline) return { ...base, outcome: "met", at: Math.max(doneAt, from) };
    if (deadline >= next) return { ...base, outcome: "none", at: null }; // changed before it passed
    if (deadline > nowMs) return { ...base, outcome: "pending", at: null };
    if (cancelledAt !== null && cancelledAt <= deadline) return { ...base, outcome: "none", at: null };
    if (holds.some((h) => h.heldAt <= deadline && (h.unheldAt === null || deadline < h.unheldAt))) return { ...base, outcome: "none", at: null };
    if (doneAt !== null && doneAt <= deadline) return { ...base, outcome: "met", at: Math.max(doneAt, from) };
    return { ...base, outcome: "missed", at: deadline };
  });
}

/** Working time of the clock inside the given intervals, holds excluded. */
function clockMs(intervals, holds, clock, calendar, nowMs) {
  let sum = 0;
  for (const [a, b] of intervals) sum += workingMsBetween(a, b, clock, calendar) - heldMsWithin(a, b, holds, clock, calendar, nowMs);
  return Math.max(0, sum);
}

/** 11:59:59 PM IST of the day containing `t`. */
const endOfIstDay = (t) => {
  const [y, m, d] = istDayKey(new Date(t)).split("-").map(Number);
  return Date.UTC(y, m - 1, d) - IST_OFFSET_MS + DAY_MS - 1000;
};

/**
 * D2/D3: what was over budget at a missed deadline.
 *
 * @param {object} input
 * @param {number} input.versionNo
 * @param {number} input.deadline
 * @param {object[]} input.rows                 stage budget rows of the job (every stage and version)
 * @param {{ heldAt, unheldAt }[]} input.holds  sorted by heldAt
 * @param {object[]} input.designAssignments    designer assignments (instance = round)
 * @param {object[]} input.productionAssignments production stage worker rows (created_at, completed_at, cancelled_at)
 * @param {object[]} input.deliveryAssignments  delivery assignments (created_at, status, confirmed_at, overridden_at, override_reason)
 * @param {object[]} input.dateHistory
 * @param {object} input.calendar
 * @param {number} input.nowMs
 * @returns {{ decided: boolean, parts: object[] }}  decided = false while a delivery person's own due is still ahead
 */
export function overBudgetParts({ versionNo, deadline, rows, holds, designAssignments, productionAssignments, deliveryAssignments, dateHistory, calendar, nowMs }) {
  const parts = [];
  // production received the job (first version that has a production row)
  const productionStarts = rows.filter((x) => x.stage === "production").map((x) => ms(x.received_at)).filter((x) => x !== null);
  const productionStart = productionStarts.length ? Math.min(...productionStarts) : null;
  for (const r of rows.filter((x) => x.version_no === versionNo)) {
    const due = ms(r.due_at);
    const cut = Math.min(r.ended_at ? ms(r.ended_at) : Infinity, deadline);
    if (cut <= due) continue;
    const overMs = clockMs([[due, cut]], holds, r.clock, calendar, nowMs);
    if (overMs <= 0) continue;
    const budgetMs = Math.max(Number(r.budget_ms), MIN_BUDGET_FOR_SHARE_MS);
    const window = { from: due, to: cut };

    if (r.stage === "design") {
      const at = lateMoment(due, holds, r.clock, calendar);
      const holder = [...designAssignments]
        .filter((a) => Number(a.instance ?? 1) === Number(r.round) && at && ms(a.assigned_at) <= at.getTime())
        .sort((a, b) => ms(b.assigned_at) - ms(a.assigned_at))[0];
      parts.push({ kind: "design", round: r.round, overMs, budgetMs, pct: overMs / budgetMs, designerId: holder?.designer_id ?? null, window });
    } else if (r.stage === "approval") {
      parts.push({ kind: "approval", round: r.round, overMs, budgetMs, pct: overMs / budgetMs, window });
    } else if (r.stage === "production") {
      const open = normalize(
        productionAssignments
          .filter((a) => SCORED_STAGES.includes(a.stage_name))
          .map((a) => [ms(a.created_at), ms(a.completed_at) ?? ms(a.cancelled_at) ?? nowMs]),
      );
      const held = intersect([[due, cut]], open);
      const waiting = subtract([[due, cut]], open);
      const workerMs = clockMs(held, holds, r.clock, calendar, nowMs);
      const waitMs = clockMs(waiting, holds, r.clock, calendar, nowMs);
      if (workerMs > 0) {
        // the workers who held the extra time
        const workerIds = [
          ...new Set(
            productionAssignments
              .filter((a) => SCORED_STAGES.includes(a.stage_name))
              .filter((a) => clockMs(intersect([[due, cut]], [[ms(a.created_at), ms(a.completed_at) ?? ms(a.cancelled_at) ?? nowMs]]), holds, r.clock, calendar, nowMs) > 0)
              .map((a) => a.worker_id),
          ),
        ];
        parts.push({ kind: "production_worker", overMs: workerMs, budgetMs, pct: workerMs / budgetMs, workerIds, window });
      }
      if (waitMs > 0) {
        // D13: each waiting stretch that ran into the extra time, from its start
        const stretches = subtract([[Math.min(productionStart ?? due, due), cut]], open).filter(([a, b]) => b > due && clockMs(intersect([[a, b]], [[due, cut]]), holds, r.clock, calendar, nowMs) > 0);
        parts.push({ kind: "production_wait", overMs: waitMs, budgetMs, pct: waitMs / budgetMs, window, presenceWindows: stretches.map(([a, b]) => ({ from: a, to: b })) });
      }
    } else if (r.stage === "dispatch") {
      parts.push({ kind: "dispatch", overMs, budgetMs, pct: overMs / budgetMs, window });
    }
  }

  // Out for Delivery at the miss: the delivery person is over only if late by their own rule
  const out = deliveryAssignments.filter((a) => {
    if (a.status === "overridden" && isSystemOverride(a.override_reason)) return false;
    const start = ms(a.created_at);
    const end = a.status === "confirmed" ? ms(a.confirmed_at) : a.status === "overridden" ? ms(a.overridden_at) : null;
    return start <= deadline && (end === null || end > deadline);
  });
  for (const a of out) {
    const start = ms(a.created_at);
    const dl = deliveryDateAt(dateHistory, start, null);
    const dueAt = endOfIstDay(Math.max(dl ? dl.date.getTime() : deadline, start));
    const end = a.status === "confirmed" ? ms(a.confirmed_at) : a.status === "overridden" ? ms(a.overridden_at) : null;
    if (end === null && nowMs <= dueAt) return { decided: false, parts }; // wait for their due time
    const doneMs = end ?? nowMs;
    if (doneMs <= dueAt) continue;
    const lateMs = doneMs - dueAt;
    const budgetMs = Math.max(dueAt - start, MIN_BUDGET_FOR_SHARE_MS);
    parts.push({ kind: "delivery", overMs: lateMs, budgetMs, pct: lateMs / budgetMs, deliveryWorkerId: a.worker_id, window: { from: dueAt, to: doneMs } });
  }
  return { decided: true, parts };
}

/**
 * D4: workers on the stage at the moment of the miss who had not completed it
 * (still open, never started, or a suspicious Done). Workers added after the
 * deadline are not on it.
 *
 * @param {object[]} trail stage tracking rows
 * @param {object[]} productionAssignments
 * @param {number} deadline
 */
export function workersNotCompletedAt(trail, productionAssignments, deadline) {
  const stageRow = trail.find((r) => SCORED_STAGES.includes(r.stage_name) && ms(r.started_at) <= deadline && (r.ended_at === null || r.ended_at === undefined || ms(r.ended_at) > deadline));
  if (!stageRow) return [];
  const from = ms(stageRow.started_at);
  const ids = new Set();
  for (const a of productionAssignments) {
    if (a.stage_name !== stageRow.stage_name) continue;
    const created = ms(a.created_at);
    if (created < from || created > deadline) continue;
    const finishedAt = ms(a.completed_at);
    const cancelledAt = ms(a.cancelled_at);
    if (cancelledAt !== null && cancelledAt <= deadline) continue;
    const doneByThen = finishedAt !== null && finishedAt <= deadline && (a.status === "completed" || a.status === "defect_reported");
    const suspicious = doneByThen && (workedSeconds(a) ?? Infinity) < SUSPICIOUS_DONE_SECONDS;
    if (!doneByThen || suspicious) ids.add(a.worker_id);
  }
  return [...ids];
}