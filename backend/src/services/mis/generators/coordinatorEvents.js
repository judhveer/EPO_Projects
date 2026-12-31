// ═══════════════════════════════════════════════════════════════════════════
//  MIS Production Coordinator events (step 3.4c-3, decided 29 Dec 2026)
//
//  Pure: no database.
//
//  Handoffs (Discipline, items = 1 per coordinator who had the chance):
//    first assignment — from the job reaching Ready for Production until the
//                       first production stage starts;
//    next stage       — from the last worker's Done on a stage (a suspicious
//                       Done counts) until the job moves forward (another
//                       production stage or Ready to Dispatch). A move made
//                       before every worker pressed Done had no wait: on time.
//    A revert is not a handoff.
//    The 2-hour clock runs only while a Production Coordinator is checked in,
//    not over lunch (1:30–2:30 PM), and not while the job is on hold or
//    deadline-blocked. Every coordinator checked in at some time during the
//    wait has the chance; those checked in when the 2 hours ran out get
//    failure 1 (dated then), the others failure 0 (dated at the move).
//
//  Out for delivery (Time): the dispatch budget of step 3.2 (Ready to
//    Dispatch → Out for Delivery, delivery 10%). Late at any version →
//    failure 1 (when it went late), else failure 0 (when assigned). The
//    coordinators checked in at some time from Ready to Dispatch until it went
//    late (or was assigned) are responsible; nobody checked in → all of them.
//    A client collection at Ready to Dispatch gives no item.
// ═══════════════════════════════════════════════════════════════════════════

import { IST_OFFSET_MS } from "../workingClock.js";
import { roundState } from "./designApprovalEvents.js";
import { normalize, intersect, subtract } from "./idleEvents.js";

export const HANDOFF_LIMIT_MS = 2 * 60 * 60 * 1000;
export const PRODUCTION_STAGES = ["printing", "binding", "quality_check", "packaging"];
const FORWARD_ORDER = { printing: 1, binding: 2, quality_check: 3, packaging: 4, ready_to_dispatch: 5 };
const DAY_MS = 24 * 60 * 60 * 1000;

const ms = (v) => (v == null ? null : v instanceof Date ? v.getTime() : typeof v === "number" ? v : new Date(v).getTime());
const iso = (v) => (v == null ? null : new Date(ms(v)).toISOString());

export const handoffScopeKey = (jobNo) => `job:${jobNo}:handoff`;
export const dispatchScopeKey = (jobNo) => `job:${jobNo}:dispatch`;

/** Lunch 1:30–2:30 PM IST of every day touching [from, to). */
export function lunchIntervals(from, to) {
  const out = [];
  let day = Math.floor((from + IST_OFFSET_MS) / DAY_MS) * DAY_MS - IST_OFFSET_MS;
  for (; day < to; day += DAY_MS) out.push([day + 13.5 * 3600000, day + 14.5 * 3600000]);
  return out;
}

/**
 * The moment the 2-hour handoff clock runs out, counting from `start` up to
 * `horizon`: only time a coordinator is checked in, without lunch, and not
 * while the job cannot be worked (hold / deadline block). null = not run out.
 */
export function handoffRunOut(start, horizon, presence, unworkable) {
  if (horizon <= start) return null;
  const window = [[start, horizon]];
  const clock = subtract(subtract(intersect(window, presence), lunchIntervals(start, horizon)), unworkable);
  let left = HANDOFF_LIMIT_MS;
  for (const [a, b] of clock) {
    if (b - a >= left) return a + left;
    left -= b - a;
  }
  return null;
}

/** Coordinators checked in at some time during [from, to], and those checked in at `at`. */
function presentDuring(coordinators, from, to) {
  return coordinators.filter((c) => c.intervals.some(([a, b]) => a <= to && b >= from));
}
function presentAt(coordinators, at) {
  return coordinators.filter((c) => c.intervals.some(([a, b]) => a <= at && at <= b));
}

/**
 * The waits of one job: first assignment after Ready for Production, and each
 * next-stage wait after the last Done on a production stage.
 *
 * @param {{ id, stage_name, started_at, ended_at }[]} trail  stage tracking rows of the job
 * @param {{ stage_name, status, created_at, completed_at }[]} assignments  production stage worker rows
 * @param {number} nowMs
 * @returns {{ kind, key, startMs, endMs: number|null, fromStage, toStage: string|null, noWait?: boolean }[]}
 */
export function jobWaits(trail, assignments, nowMs) {
  const rows = [...trail].sort((a, b) => ms(a.started_at) - ms(b.started_at));
  const nextOf = (r) => rows.find((x) => x !== r && r.ended_at && ms(x.started_at) === ms(r.ended_at)) ?? null;
  const waits = [];
  for (const r of rows) {
    const next = nextOf(r);
    if (r.stage_name === "ready_for_production") {
      if (r.ended_at && !(next && PRODUCTION_STAGES.includes(next.stage_name))) continue; // left without production
      waits.push({ kind: "first", key: r.id, startMs: ms(r.started_at), endMs: r.ended_at ? ms(r.ended_at) : null, fromStage: r.stage_name, toStage: next?.stage_name ?? null });
      continue;
    }
    if (!PRODUCTION_STAGES.includes(r.stage_name)) continue;
    const forward = next && FORWARD_ORDER[next.stage_name] > FORWARD_ORDER[r.stage_name];
    if (r.ended_at && !forward) continue; // revert or cancel: not a handoff
    const from = ms(r.started_at);
    const to = r.ended_at ? ms(r.ended_at) : nowMs;
    const mine = assignments.filter((a) => a.stage_name === r.stage_name && a.status !== "cancelled" && ms(a.created_at) >= from && ms(a.created_at) <= to);
    if (!mine.length) continue;
    const allDone = mine.every((a) => (a.status === "completed" || a.status === "defect_reported") && a.completed_at && ms(a.completed_at) <= to);
    if (!allDone) {
      // moved on before every worker pressed Done: no wait (on time); still working: nothing yet
      if (r.ended_at) waits.push({ kind: "next", key: r.id, startMs: ms(r.ended_at), endMs: ms(r.ended_at), fromStage: r.stage_name, toStage: next.stage_name, noWait: true });
      continue;
    }
    const lastDone = Math.max(...mine.map((a) => ms(a.completed_at)));
    waits.push({ kind: "next", key: r.id, startMs: Math.max(lastDone, from), endMs: r.ended_at ? ms(r.ended_at) : null, fromStage: r.stage_name, toStage: next?.stage_name ?? null });
  }
  return waits;
}

/**
 * @param {object} input
 * @param {number} input.jobNo
 * @param {object[]} input.trail
 * @param {object[]} input.assignments
 * @param {{ id, department, intervals: [number, number][] }[]} input.coordinators  Production Coordinators with their check-in intervals
 * @param {[number, number][]} input.unworkable  hold + deadline-block intervals of the job
 * @param {Date} input.now
 */
export function buildHandoffEvents({ jobNo, trail, assignments, coordinators, unworkable, now }) {
  const nowMs = ms(now);
  const presence = normalize(coordinators.flatMap((c) => c.intervals));
  const scopeKey = handoffScopeKey(jobNo);
  const events = [];
  for (const w of jobWaits(trail, assignments, nowMs)) {
    const horizon = w.endMs ?? nowMs;
    const runOut = w.noWait ? null : handoffRunOut(w.startMs, horizon, presence, normalize(unworkable));
    const late = runOut !== null && (w.endMs === null || w.endMs > runOut);
    if (!late && w.endMs === null) continue; // still waiting, 2 hours not over yet
    const breached = late ? new Set(presentAt(coordinators, runOut).map((c) => c.id)) : new Set();
    // everyone checked in during the wait has the chance; for a wait still open only the breaches are known
    const chance = w.endMs === null ? coordinators.filter((c) => breached.has(c.id)) : presentDuring(coordinators, w.startMs, w.endMs);
    for (const c of chance) {
      const failure = breached.has(c.id) ? 1 : 0;
      events.push({
        event_key: `${scopeKey}:${w.kind}:${w.key}:${c.id}`,
        scope_key: scopeKey,
        user_id: c.id,
        department: c.department,
        component: "discipline",
        event_type: w.kind === "first" ? "handoff_first_assignment" : "handoff_next_stage",
        items: 1,
        failure,
        event_at: new Date(failure ? runOut : w.endMs),
        job_no: jobNo,
        version_no: null,
        details: {
          result: failure ? "late" : "on_time",
          from_stage: w.fromStage,
          to_stage: w.toStage,
          wait_started_at: iso(w.startMs),
          moved_at: iso(w.endMs),
          ran_out_at: iso(runOut),
          no_wait: !!w.noWait,
        },
        appealable_until: null,
        appeal_ref_id: null,
      });
    }
  }
  return events;
}

/**
 * @param {object} input
 * @param {number} input.jobNo
 * @param {object[]} input.dispatchRows  stage budget rows of stage "dispatch" (every version and round)
 * @param {boolean} input.clientCollected
 * @param {{ id, department, active, intervals }[]} input.coordinators  every Production Coordinator
 * @param {{ held_at, unheld_at }[]} input.holdRows
 * @param {object} input.calendar
 * @param {Date} input.now
 */
export function buildDispatchEvents({ jobNo, dispatchRows, clientCollected, coordinators, holdRows, calendar, now }) {
  if (!dispatchRows.length || clientCollected) return [];
  const holds = holdRows.map((h) => ({ heldAt: ms(h.held_at), unheldAt: h.unheld_at ? ms(h.unheld_at) : null })).sort((a, b) => a.heldAt - b.heldAt);
  const byRound = new Map();
  for (const r of dispatchRows) byRound.set(r.round, [...(byRound.get(r.round) ?? []), r]);
  const scopeKey = dispatchScopeKey(jobNo);
  const events = [];
  for (const [round, rows] of byRound) {
    const state = roundState(rows, holds, now, calendar);
    const start = ms(state.rows[0].received_at);
    let failure;
    let at;
    if (state.lateAt) {
      failure = 1;
      at = state.lateAt.getTime();
    } else if (state.completedAt) {
      failure = 0;
      at = state.completedAt.getTime();
    } else continue; // still waiting, or cancelled before it went late
    const responsible = presentDuring(coordinators, start, at);
    // nobody checked in the whole time (both on leave): both stay responsible
    for (const c of responsible.length ? responsible : coordinators.filter((x) => x.active !== false)) {
      events.push({
        event_key: `${scopeKey}:r${round}:${c.id}`,
        scope_key: scopeKey,
        user_id: c.id,
        department: c.department,
        component: "time",
        event_type: "out_for_delivery_assign",
        items: 1,
        failure,
        event_at: new Date(at),
        job_no: jobNo,
        version_no: state.rows[state.rows.length - 1].version_no,
        details: {
          result: failure ? "late" : "on_time",
          round: Number(round),
          ready_to_dispatch_at: iso(start),
          misses: state.misses.map((m) => ({ version_no: m.version_no, at: iso(m.at) })),
          assigned_at: iso(state.completedAt),
          nobody_checked_in: !responsible.length,
        },
        appealable_until: null,
        appeal_ref_id: null,
      });
    }
  }
  return events;
}