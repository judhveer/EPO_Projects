// ═══════════════════════════════════════════════════════════════════════════
//  MIS idle events (step 3.4c-2, decided 29 Dec 2026)
//
//  Pure: no database. Works on time intervals (ms) of one Production Worker:
//    present  = attendance check-in → check-out (an auto check-out counts)
//    pending  = an open assignment (assigned / in progress / paused) on a job
//               that is neither on hold nor deadline-blocked
//    timer    = a running work timer
//
//  A. Worker idle (Production Worker discipline), one chance per shift with
//     pending work while present:
//       idle = present AND pending AND no timer; a breach is a continuous idle
//       stretch of 2 hours. Lunch: the first idle stretch of the shift longer
//       than 1 hour has 1 hour taken off (so that one needs 3 hours).
//       Any breach → failure 1, dated when the first one was reached;
//       none → failure 0, dated at check-out.
//
//  B. Idle hours (Production Coordinator discipline), per worker per IST month:
//       idle hours = present AND nothing workable (no pending work) AND no
//       timer, with the same lunch rule on its own stretches.
//       Over 100 hours → failure 1 for every Production Coordinator checked in
//       that month, dated when the 100 hours were passed; not passed by the
//       end of the month → failure 0, dated at the last second of the month.
// ═══════════════════════════════════════════════════════════════════════════

import { IST_OFFSET_MS } from "../workingClock.js";

export const HOUR_MS = 60 * 60 * 1000;
export const WORKER_IDLE_LIMIT_MS = 2 * HOUR_MS;
export const LUNCH_MS = HOUR_MS;
export const MONTHLY_IDLE_LIMIT_MS = 100 * HOUR_MS;
// A month item is decided only once the month is over. A month that ends on a
// Sunday would already be locked at that moment (weeks lock Monday 00:00), so
// month items stay open one day past the month end (the ledger's
// appealable_until keeps an event open past its week).
export const MONTH_DECISION_GRACE_MS = 24 * HOUR_MS;

const ms = (v) => (v == null ? null : v instanceof Date ? v.getTime() : typeof v === "number" ? v : new Date(v).getTime());
const iso = (v) => (v == null ? null : new Date(ms(v)).toISOString());

// ── intervals: arrays of [start, end) in ms, end > start ────────────────────

/** Sorted, merged, without empty pieces. */
export function normalize(list) {
  const s = list.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of s) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

export function intersect(x, y) {
  const a = normalize(x);
  const b = normalize(y);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const s = Math.max(a[i][0], b[j][0]);
    const e = Math.min(a[i][1], b[j][1]);
    if (e > s) out.push([s, e]);
    if (a[i][1] < b[j][1]) i += 1;
    else j += 1;
  }
  return out;
}

export function subtract(x, y) {
  let out = normalize(x);
  for (const [s, e] of normalize(y)) {
    const next = [];
    for (const [a, b] of out) {
      if (e <= a || s >= b) next.push([a, b]);
      else {
        if (s > a) next.push([a, s]);
        if (e < b) next.push([e, b]);
      }
    }
    out = next;
  }
  return out;
}

const total = (list) => list.reduce((sum, [a, b]) => sum + (b - a), 0);

/** The stretches with the lunch hour taken off the first one longer than 1 hour. */
export function withLunch(stretches) {
  let lunchUsed = false;
  return stretches.map(([a, b]) => {
    const len = b - a;
    const lunch = !lunchUsed && len > LUNCH_MS;
    if (lunch) lunchUsed = true;
    return { start: a, end: b, length: len, lunch, counted: lunch ? len - LUNCH_MS : len };
  });
}

/**
 * Pending-work intervals of a worker: each open stretch of an assignment, minus
 * the times its job was on hold or deadline-blocked.
 *
 * @param {{ job_no, created_at, completed_at, cancelled_at }[]} assignments
 * @param {Map<number, [number, number][]>} unworkableByJob  hold + block intervals per job
 * @param {number} nowMs
 */
export function pendingIntervals(assignments, unworkableByJob, nowMs) {
  const out = [];
  for (const a of assignments) {
    const start = ms(a.created_at);
    const end = ms(a.completed_at) ?? ms(a.cancelled_at) ?? nowMs;
    out.push(...subtract([[start, end]], unworkableByJob.get(Number(a.job_no)) ?? []));
  }
  return normalize(out);
}

/**
 * Idle breakdown of one shift.
 *
 * @param {[number, number]} present  check-in → check-out (or now)
 * @param {[number, number][]} pending
 * @param {[number, number][]} timers
 */
export function shiftIdle(present, pending, timers) {
  const p = [present];
  const workerIdle = withLunch(subtract(intersect(p, pending), timers));
  const idleHours = withLunch(subtract(subtract(p, pending), timers));
  return {
    hadPending: intersect(p, pending).length > 0,
    workerIdle,
    idleHours,
    idleHoursMs: idleHours.reduce((s, x) => s + x.counted, 0),
  };
}

// ── A. worker idle ──────────────────────────────────────────────────────────

export const workerIdleScopeKey = (userId, dateKey) => `idle:${userId}:${dateKey}`;

/**
 * @param {object} input
 * @param {{ id, department }} input.user        a Production Worker
 * @param {string} input.dateKey                 shift date "YYYY-MM-DD"
 * @param {[number, number]} input.present       check-in → check-out (or now)
 * @param {boolean} input.checkedOut             the shift has ended
 * @param {ReturnType<typeof shiftIdle>} input.idle
 */
export function buildWorkerIdleEvents({ user, dateKey, present, checkedOut, idle }) {
  if (user.department !== "Production Worker" || !idle.hadPending) return [];
  const breaches = idle.workerIdle
    .filter((s) => s.counted >= WORKER_IDLE_LIMIT_MS)
    .map((s) => ({ ...s, reachedAt: s.start + WORKER_IDLE_LIMIT_MS + (s.lunch ? LUNCH_MS : 0) }));
  if (!breaches.length && !checkedOut) return []; // still in the shift, nothing decided yet

  const scopeKey = workerIdleScopeKey(user.id, dateKey);
  return [
    {
      event_key: `${scopeKey}:day`,
      scope_key: scopeKey,
      user_id: user.id,
      department: user.department,
      component: "discipline",
      event_type: "worker_idle",
      items: 1,
      failure: breaches.length ? 1 : 0,
      event_at: new Date(breaches.length ? breaches[0].reachedAt : present[1]),
      job_no: null,
      version_no: null,
      details: {
        shift_date: dateKey,
        result: breaches.length ? "idle" : "ok",
        check_in: iso(present[0]),
        check_out: checkedOut ? iso(present[1]) : null,
        breaches: breaches.length,
        stretches: idle.workerIdle.map((s) => ({ from: iso(s.start), to: iso(s.end), minutes: Math.round(s.length / 60000), lunch: s.lunch })),
      },
      appealable_until: null,
      appeal_ref_id: null,
    },
  ];
}

// ── B. idle hours for the Production Coordinators ───────────────────────────

/** "YYYY-MM" → [first ms of the IST month, first ms of the next IST month). */
export function istMonthRange(monthKey) {
  const [y, m] = monthKey.split("-").map(Number);
  return [Date.UTC(y, m - 1, 1) - IST_OFFSET_MS, Date.UTC(y, m, 1) - IST_OFFSET_MS];
}

export const idleHoursScopeKey = (workerId, monthKey) => `idlehours:${workerId}:${monthKey}`;

/**
 * @param {object} input
 * @param {{ id }} input.worker                        a Production Worker
 * @param {string} input.monthKey                       "YYYY-MM"
 * @param {{ dateKey: string, idle: ReturnType<typeof shiftIdle> }[]} input.shifts  shifts of the month counted so far
 * @param {{ id, department }[]} input.coordinators     Production Coordinators checked in during the month
 * @param {number} input.countFromMs                    idle before this does not count (MIS_START_DATE)
 * @param {Date} input.now
 */
export function buildIdleHoursEvents({ worker, monthKey, shifts, coordinators, countFromMs, now }) {
  const [monthStart, monthEnd] = istMonthRange(monthKey);
  const from = Math.max(monthStart, countFromMs ?? monthStart);
  // Walk the counted idle in time order until it passes 100 hours
  const pieces = [];
  for (const s of shifts) {
    for (const st of s.idle.idleHours) {
      const start = Math.max(st.start, from);
      const end = Math.min(st.end, monthEnd);
      if (end <= start) continue;
      // the lunch hour is taken off the beginning of its stretch
      const countStart = st.lunch ? Math.min(end, start + LUNCH_MS) : start;
      if (end > countStart) pieces.push([countStart, end]);
    }
  }
  pieces.sort((a, b) => a[0] - b[0]);
  let sum = 0;
  let passedAt = null;
  for (const [a, b] of pieces) {
    if (sum + (b - a) > MONTHLY_IDLE_LIMIT_MS) {
      passedAt = a + (MONTHLY_IDLE_LIMIT_MS - sum) + 1000;
      break;
    }
    sum += b - a;
  }
  const idleMs = total(pieces);
  const monthOver = ms(now) >= monthEnd;
  if (passedAt === null && !monthOver) return []; // month still running, not over 100 hours yet

  const scopeKey = idleHoursScopeKey(worker.id, monthKey);
  return coordinators
    .filter((c) => c.department === "Production Coordinator")
    .map((c) => ({
      event_key: `${scopeKey}:${c.id}`,
      scope_key: scopeKey,
      user_id: c.id,
      department: c.department,
      component: "discipline",
      event_type: "worker_idle_hours",
      items: 1,
      failure: passedAt !== null ? 1 : 0,
      event_at: new Date(passedAt !== null ? passedAt : monthEnd - 1000),
      job_no: null,
      version_no: null,
      details: {
        worker_id: worker.id,
        month: monthKey,
        result: passedAt !== null ? "over_limit" : "ok",
        idle_hours: Math.round((idleMs / HOUR_MS) * 100) / 100,
        limit_hours: MONTHLY_IDLE_LIMIT_MS / HOUR_MS,
        passed_at: iso(passedAt),
        counted_from: iso(from),
      },
      appealable_until: new Date(monthEnd + MONTH_DECISION_GRACE_MS),
      appeal_ref_id: null,
    }));
}