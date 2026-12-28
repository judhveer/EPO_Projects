// ═══════════════════════════════════════════════════════════════════════════
//  MIS design and approval budget events (step 3.4b part 1, decided 26 Dec 2026)
//
//  Pure: no database. Works on the stage budget rows of step 3.2.
//
//  One item per round (first design and every redesign round; every approval
//  round). A round may have several budget rows (one per delivery date
//  version); it is late if ANY of them went past its due time — a miss is never
//  removed. Late = failure 1.0, dated at the moment it became late. On time =
//  failure 0, dated at completion. Cancelled before the due time: no item.
//
//  Design: every miss (one per late version) belongs to the designer who held
//  the round at that moment; a miss before anyone was assigned belongs to
//  nobody (rules: no designer present). Per designer, at most one item:
//    - a miss while holding it                      → failure 1.0 (at the miss)
//    - handed it over after the first 10% of the round's designer budget,
//      having received it with time left           → failure 1.0 (at the transfer)
//    - handed it over within the first 10%          → no item
//    - finished it, the final version on time       → failure 0 (at completion)
//    - received it already late and nothing changed → no item
//
//  Approval rounds: the handling CRM (job.order_handled_by_id).
// ═══════════════════════════════════════════════════════════════════════════

import { addWorkingMs, workingMsBetween } from "../workingClock.js";
import { heldMsWithin } from "../stageBudgetPlan.js";

export const TRANSFER_FREE_SHARE = 0.1; // first 10% of the designer budget
const LATE_THRESHOLD_MS = 1000; // DATETIME keeps whole seconds

const ms = (v) => (v == null ? null : v instanceof Date ? v.getTime() : typeof v === "number" ? v : new Date(v).getTime());
const iso = (v) => (v == null ? null : new Date(ms(v)).toISOString());

/**
 * The moment a stage becomes late: one working second past its due time,
 * not counting holds that start after the due time. null = not decided yet
 * (the job is on hold since before that moment).
 *
 * @param {Date|number} dueAt
 * @param {{ heldAt: number, unheldAt: number|null }[]} holds sorted by heldAt
 */
export function lateMoment(dueAt, holds, clock, calendar) {
  let t = ms(dueAt);
  let remaining = LATE_THRESHOLD_MS;
  for (const h of holds) {
    const end = h.unheldAt;
    if (end !== null && end <= t) continue;
    if (h.heldAt > t) {
      const workBefore = workingMsBetween(t, h.heldAt, clock, calendar);
      if (workBefore >= remaining) return addWorkingMs(t, remaining, clock, calendar);
      remaining -= workBefore;
    }
    if (end === null) return null;
    t = Math.max(t, end);
  }
  return addWorkingMs(t, remaining, clock, calendar);
}

/**
 * State of one round from its budget rows (all versions).
 *
 * @returns {{ lateAt: Date|null, misses: object[], finalOnTime: boolean, completedAt: Date|null, cancelledAt: Date|null, open: boolean, rows: object[] }}
 *          lateAt = earliest moment any version went late (null = never late so far);
 *          misses = every version that went late, in time order;
 *          finalOnTime = completed, and the version it was completed in was not late
 */
export function roundState(rows, holds, now, calendar) {
  const sorted = [...rows].sort((a, b) => a.version_no - b.version_no);
  const misses = []; // { version_no, at } one per version that went late
  for (const r of sorted) {
    const end = r.ended_at ? ms(r.ended_at) : ms(now);
    const at = lateMoment(r.due_at, holds, r.clock, calendar);
    if (at && at.getTime() <= end) misses.push({ version_no: r.version_no, at, receivedMs: ms(r.received_at), endMs: r.ended_at ? ms(r.ended_at) : null });
  }
  misses.sort((a, b) => a.at - b.at);
  const last = sorted[sorted.length - 1];
  const lastMiss = last ? misses.find((m) => m.version_no === last.version_no) : null;
  return {
    lateAt: misses.length ? misses[0].at : null,
    misses,
    finalOnTime: last?.end_reason === "completed" && !lastMiss,
    completedAt: last?.end_reason === "completed" ? new Date(ms(last.ended_at)) : null,
    cancelledAt: last?.end_reason === "cancelled" ? new Date(ms(last.ended_at)) : null,
    open: !!last && !last.end_reason,
    rows: sorted,
  };
}

const rowSummary = (rows) =>
  rows.map((r) => ({
    version_no: r.version_no,
    rule: r.budget_rule,
    received_at: iso(r.received_at),
    budget_ms: Number(r.budget_ms),
    due_at: iso(r.due_at),
    ended_at: iso(r.ended_at),
    end_reason: r.end_reason ?? null,
  }));

const baseEvent = ({ scopeKey, key, user, component, type, failure, at, jobNo, versionNo, details }) => ({
  event_key: key,
  scope_key: scopeKey,
  user_id: user.id,
  department: user.department,
  component,
  event_type: type,
  items: 1,
  failure,
  event_at: at,
  job_no: jobNo,
  version_no: versionNo,
  details,
  appealable_until: null,
  appeal_ref_id: null,
});

export const designScopeKey = (jobNo) => `job:${jobNo}:design`;
export const approvalScopeKey = (jobNo) => `job:${jobNo}:approval`;

/**
 * Events of one design round.
 *
 * @param {object} input
 * @param {number} input.jobNo
 * @param {number} input.round
 * @param {object[]} input.rows         budget rows of this round (stage "design")
 * @param {{ id, designer_id, assigned_at, status }[]} input.assignments  designer assignments of this round (any status)
 * @param {Map<string, { id, department }>} input.usersById
 * @param {{ heldAt, unheldAt }[]} input.holds sorted by heldAt
 * @param {object} input.calendar
 * @param {Date} input.now
 * @returns {object[]} events (only for designers in the Designer department)
 */
export function buildDesignRoundEvents({ jobNo, round, rows, assignments, usersById, holds, calendar, now }) {
  if (!rows.length) return [];
  const state = roundState(rows, holds, now, calendar);
  const first = state.rows[0];
  const startMs = ms(first.received_at);
  const freeMs = Number(first.budget_ms) * TRANSFER_FREE_SHARE;
  const versionNo = state.rows[state.rows.length - 1].version_no;
  const scopeKey = designScopeKey(jobNo);
  const chain = [...assignments].sort((a, b) => ms(a.assigned_at) - ms(b.assigned_at) || String(a.id).localeCompare(String(b.id)));
  if (!chain.length) return [];

  const common = {
    round,
    budget: rowSummary(state.rows),
    misses: state.misses.map((m) => ({ version_no: m.version_no, at: iso(m.at) })),
    completed_at: iso(state.completedAt),
  };
  // Was the version in effect at this moment already late? (received with no time left)
  const lateAtMoment = (t) =>
    state.misses.some((m) => m.receivedMs <= t && (m.endMs === null || t < m.endMs) && m.at.getTime() <= t);

  const events = [];
  for (let i = 0; i < chain.length; i += 1) {
    const a = chain[i];
    const user = usersById.get(a.designer_id);
    if (!user || user.department !== "Designer") continue;
    const fromMs = ms(a.assigned_at);
    const next = chain[i + 1];
    const toMs = next ? ms(next.assigned_at) : Infinity;
    const own = state.misses.filter((m) => m.at.getTime() >= fromMs && m.at.getTime() < toMs);
    const key = `${scopeKey}:r${round}:${a.id}`;
    const held = { assignment_id: a.id, received_at: iso(fromMs), handed_over_at: next ? iso(toMs) : null, to_designer_id: next?.designer_id ?? null };

    if (own.length) {
      events.push(baseEvent({ scopeKey, key, user, component: "time", type: "design_budget", failure: 1, at: own[0].at, jobNo, versionNo, details: { ...common, ...held, result: "late" } }));
      continue;
    }
    if (next) {
      if (lateAtMoment(fromMs)) continue; // received with no time left: the delay is not theirs
      const usedMs = workingMsBetween(startMs, toMs, "designer", calendar) - heldMsWithin(startMs, toMs, holds, "designer", calendar, ms(now));
      if (usedMs <= freeMs) continue; // handed over within the first 10%
      events.push(
        baseEvent({ scopeKey, key, user, component: "time", type: "design_transfer", failure: 1, at: new Date(toMs), jobNo, versionNo, details: { ...common, ...held, result: "late_transfer", used_ms: usedMs, free_ms: freeMs } }),
      );
      continue;
    }
    // The designer who holds the round at the end
    if (state.finalOnTime) {
      events.push(baseEvent({ scopeKey, key, user, component: "time", type: "design_budget", failure: 0, at: state.completedAt, jobNo, versionNo, details: { ...common, ...held, result: "on_time" } }));
    }
    // still open and not late yet, cancelled before its due time, or received already late: no item
  }
  return events;
}

/**
 * Event of one approval round for the handling CRM.
 *
 * @param {object} input
 * @param {{ id, department }|null} input.crm  the handling CRM (null / not CRM → no event)
 */
export function buildApprovalRoundEvents({ jobNo, round, rows, crm, holds, calendar, now }) {
  if (!rows.length || !crm || crm.department !== "CRM") return [];
  const state = roundState(rows, holds, now, calendar);
  const versionNo = state.rows[state.rows.length - 1].version_no;
  const scopeKey = approvalScopeKey(jobNo);
  const details = { round, budget: rowSummary(state.rows), misses: state.misses.map((m) => ({ version_no: m.version_no, at: iso(m.at) })), completed_at: iso(state.completedAt) };
  const key = `${scopeKey}:r${round}:${crm.id}`;
  if (state.lateAt) {
    return [baseEvent({ scopeKey, key, user: crm, component: "time", type: "approval_budget", failure: 1, at: state.lateAt, jobNo, versionNo, details: { ...details, result: "late" } })];
  }
  if (state.completedAt) {
    return [baseEvent({ scopeKey, key, user: crm, component: "time", type: "approval_budget", failure: 0, at: state.completedAt, jobNo, versionNo, details: { ...details, result: "on_time" } })];
  }
  return [];
}

/**
 * All design and approval events of one job, grouped by scope.
 *
 * @param {object} input
 * @param {{ job_no, order_handled_by_id }} input.job
 * @param {object[]} input.budgetRows   design + approval budget rows of the job
 * @param {object[]} input.assignments  designer assignments of the job (with instance)
 * @param {Map<string, object>} input.usersById
 * @param {{ held_at, unheld_at }[]} input.holdRows
 * @returns {{ design: object[], approval: object[] }}
 */
export function buildJobDesignApprovalEvents({ job, budgetRows, assignments, usersById, holdRows, calendar, now }) {
  const holds = holdRows
    .map((h) => ({ heldAt: ms(h.held_at), unheldAt: h.unheld_at ? ms(h.unheld_at) : null }))
    .sort((a, b) => a.heldAt - b.heldAt);
  const byRound = (stage) => {
    const m = new Map();
    for (const r of budgetRows) {
      if (r.stage !== stage) continue;
      const list = m.get(r.round) ?? [];
      list.push(r);
      m.set(r.round, list);
    }
    return m;
  };
  const design = [];
  for (const [round, rows] of byRound("design")) {
    const roundAssignments = assignments.filter((a) => Number(a.instance ?? 1) === Number(round));
    design.push(...buildDesignRoundEvents({ jobNo: Number(job.job_no), round: Number(round), rows, assignments: roundAssignments, usersById, holds, calendar, now }));
  }
  const crm = job.order_handled_by_id ? usersById.get(job.order_handled_by_id) ?? null : null;
  const approval = [];
  for (const [round, rows] of byRound("approval")) {
    approval.push(...buildApprovalRoundEvents({ jobNo: Number(job.job_no), round: Number(round), rows, crm, holds, calendar, now }));
  }
  return { design, approval };
}