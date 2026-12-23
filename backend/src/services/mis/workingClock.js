// ═══════════════════════════════════════════════════════════════════════════
//  MIS working clock (approved MIS rules, section 3)
//
//  One shared calculation of "working time" for every stage budget, handoff
//  timer and lateness check. Pure functions: no database access. Holidays come
//  in through a `calendar` object (see holidayCalendar.service.js), so the same
//  code is used by the engine and by the tests.
//
//  Rules (decided 22 Dec 2026):
//    - Every time is India time (IST, UTC+05:30, no daylight saving).
//    - Sundays are never counted, on any clock.
//    - Company holidays (holiday applicability "ALL") are never counted, on any clock.
//    - Lunch 1:30 PM to 2:30 PM is not counted on the designer, CRM and production clocks.
//    - Outside a clock's hours nothing is counted: a job created at 8 AM starts
//      counting at 10 AM; one created at 7:05 PM starts at 10 AM on the next working day.
//    - Budgets are calculated once, when a stage receives the job, and saved;
//      a holiday added later does not change a saved budget (done by the caller).
// ═══════════════════════════════════════════════════════════════════════════

export const IST_OFFSET_MS = 330 * 60 * 1000; // +05:30
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

// Never scan more than ~10 years of days: protects against a bad input
// (e.g. a year-3000 date) turning into an endless loop.
const MAX_DAYS_SCANNED = 3660;

const LUNCH_START = 13 * 60 + 30; // 1:30 PM
const LUNCH_END = 14 * 60 + 30; //   2:30 PM

/**
 * Counting windows of each clock, in minutes after midnight (IST).
 * Windows are sorted and do not overlap.
 */
export const CLOCKS = Object.freeze({
  // 10:00 AM – 7:00 PM, without lunch
  designer: Object.freeze([[10 * 60, LUNCH_START], [LUNCH_END, 19 * 60]]),
  // 10:00 AM – 7:00 PM, without lunch
  crm: Object.freeze([[10 * 60, LUNCH_START], [LUNCH_END, 19 * 60]]),
  // 10:00 AM – 10:00 PM, without lunch
  production: Object.freeze([[10 * 60, LUNCH_START], [LUNCH_END, 22 * 60]]),
  // All 24 hours (deliveries also happen at night); lunch is counted
  delivery: Object.freeze([[0, 24 * 60]]),
});

export const CLOCK_NAMES = Object.freeze(Object.keys(CLOCKS));

/** A calendar with no holidays (Sundays are still skipped). */
export const NO_HOLIDAYS = Object.freeze({ isHoliday: () => false });

// ── helpers ─────────────────────────────────────────────────────────────────

function toMs(value, name) {
  const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : NaN;
  if (!Number.isFinite(ms)) {
    throw new TypeError(`workingClock: ${name} must be a valid Date.`);
  }
  return ms;
}

function windowsOf(clock) {
  const windows = CLOCKS[clock];
  if (!windows) {
    throw new RangeError(`workingClock: unknown clock "${clock}". Use one of: ${CLOCK_NAMES.join(", ")}.`);
  }
  return windows;
}

function checkCalendar(calendar) {
  if (!calendar || typeof calendar.isHoliday !== "function") {
    throw new TypeError("workingClock: calendar must have an isHoliday(dateKey) function.");
  }
  return calendar;
}

/** Start of the IST day (00:00 IST) that contains `ms`, as epoch milliseconds. */
export function istDayStartMs(ms) {
  return Math.floor((ms + IST_OFFSET_MS) / DAY_MS) * DAY_MS - IST_OFFSET_MS;
}

/** "YYYY-MM-DD" of the IST day that contains `value`. */
export function istDateKey(value) {
  const d = new Date(toMs(value, "date") + IST_OFFSET_MS);
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${d.getUTCFullYear()}-${m}-${day}`;
}

/** 0 = Sunday … 6 = Saturday, for the IST day that contains `ms`. */
function istWeekday(ms) {
  return new Date(ms + IST_OFFSET_MS).getUTCDay();
}

/**
 * Is this IST day counted at all? (not a Sunday, not a company holiday)
 * @param {Date|number} value any moment inside the day
 * @param {{ isHoliday: (dateKey: string) => boolean }} [calendar]
 */
export function isWorkingDay(value, calendar = NO_HOLIDAYS) {
  const ms = toMs(value, "date");
  checkCalendar(calendar);
  if (istWeekday(ms) === 0) return false;
  return !calendar.isHoliday(istDateKey(ms));
}

// ── main functions ──────────────────────────────────────────────────────────

/**
 * Working time between two moments on one clock, in milliseconds.
 * 0 when end is not after start.
 *
 * @param {Date|number} start
 * @param {Date|number} end
 * @param {"designer"|"crm"|"production"|"delivery"} clock
 * @param {{ isHoliday: (dateKey: string) => boolean }} [calendar]
 * @returns {number}
 */
export function workingMsBetween(start, end, clock, calendar = NO_HOLIDAYS) {
  const startMs = toMs(start, "start");
  const endMs = toMs(end, "end");
  const windows = windowsOf(clock);
  checkCalendar(calendar);
  if (endMs <= startMs) return 0;

  const firstDay = istDayStartMs(startMs);
  const lastDay = istDayStartMs(endMs);
  if ((lastDay - firstDay) / DAY_MS > MAX_DAYS_SCANNED) {
    throw new RangeError("workingClock: the period is longer than 10 years.");
  }

  let total = 0;
  for (let day = firstDay; day <= lastDay; day += DAY_MS) {
    if (!isWorkingDay(day, calendar)) continue;
    for (const [from, to] of windows) {
      const a = Math.max(day + from * MINUTE_MS, startMs);
      const b = Math.min(day + to * MINUTE_MS, endMs);
      if (b > a) total += b - a;
    }
  }
  return total;
}

/**
 * Working time between two moments on one clock, in minutes (may have decimals).
 * @see workingMsBetween
 */
export function workingMinutesBetween(start, end, clock, calendar = NO_HOLIDAYS) {
  return workingMsBetween(start, end, clock, calendar) / MINUTE_MS;
}

/**
 * The moment when `ms` of working time on `clock` has passed after `start`.
 * Ends exactly at a window's end when the time runs out there (a budget
 * ending at 7:00 PM ends at 7:00 PM, not at 10 AM the next working day).
 * Adding 0 returns `start` unchanged.
 *
 * @param {Date|number} start
 * @param {number} ms working milliseconds to add (>= 0)
 * @param {"designer"|"crm"|"production"|"delivery"} clock
 * @param {{ isHoliday: (dateKey: string) => boolean }} [calendar]
 * @returns {Date}
 */
export function addWorkingMs(start, ms, clock, calendar = NO_HOLIDAYS) {
  const startMs = toMs(start, "start");
  const windows = windowsOf(clock);
  checkCalendar(calendar);
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    throw new RangeError("workingClock: the time to add must be a number >= 0.");
  }
  if (ms === 0) return new Date(startMs);

  let remaining = ms;
  let day = istDayStartMs(startMs);
  for (let i = 0; i <= MAX_DAYS_SCANNED; i += 1, day += DAY_MS) {
    if (!isWorkingDay(day, calendar)) continue;
    for (const [from, to] of windows) {
      const a = Math.max(day + from * MINUTE_MS, startMs);
      const b = day + to * MINUTE_MS;
      if (b <= a) continue;
      const available = b - a;
      if (remaining <= available) return new Date(a + remaining);
      remaining -= available;
    }
  }
  throw new RangeError("workingClock: the result is more than 10 years after start.");
}

/**
 * The moment when `minutes` of working time on `clock` has passed after `start`.
 * Minutes may have decimals; the result is rounded to the millisecond.
 * @see addWorkingMs
 */
export function addWorkingMinutes(start, minutes, clock, calendar = NO_HOLIDAYS) {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes < 0) {
    throw new RangeError("workingClock: minutes must be a number >= 0.");
  }
  return addWorkingMs(start, Math.round(minutes * MINUTE_MS), clock, calendar);
}

/**
 * The point that is `fraction` of the way through the working time between
 * `windowStart` and `windowEnd` on `clock` — e.g. the end of a 40% budget.
 * Returns `windowStart` when the window has no working time.
 *
 * @param {Date|number} windowStart
 * @param {Date|number} windowEnd
 * @param {number} fraction between 0 and 1
 * @param {"designer"|"crm"|"production"|"delivery"} clock
 * @param {{ isHoliday: (dateKey: string) => boolean }} [calendar]
 * @returns {{ at: Date, budgetMs: number, windowMs: number }}
 */
export function fractionPoint(windowStart, windowEnd, fraction, clock, calendar = NO_HOLIDAYS) {
  if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
    throw new RangeError("workingClock: fraction must be between 0 and 1.");
  }
  const windowMs = workingMsBetween(windowStart, windowEnd, clock, calendar);
  const budgetMs = Math.round(windowMs * fraction);
  return { at: addWorkingMs(windowStart, budgetMs, clock, calendar), budgetMs, windowMs };
}