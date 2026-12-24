// ═══════════════════════════════════════════════════════════════════════════
//  MIS score periods and locking (calculation doc section 5; decisions of 24 Dec 2026)
//
//  Pure functions, no database access. Every period is India time (IST):
//    day    00:00 – 24:00 IST
//    week   Monday 00:00 – next Monday 00:00 IST ("Monday to Sunday")
//    month  calendar month, year  January – December
//
//  Lock rule (decided 24 Dec 2026, option c):
//    An event is locked once the week it belongs to has ended (Monday 00:00 IST),
//    EXCEPT while it can still be appealed (appealable_until in the future) or an
//    appeal about it is still pending. Locked events never change again — not
//    even when HR corrects attendance or old data is fixed later.
// ═══════════════════════════════════════════════════════════════════════════

import { IST_OFFSET_MS, istDayStartMs, istDateKey } from "./workingClock.js";

const DAY_MS = 24 * 60 * 60 * 1000;

const toMs = (value, name) => {
  // null / undefined would silently become 1 Jan 1970 — reject them
  if (value === null || value === undefined) throw new TypeError(`scorePeriods: ${name} is required.`);
  const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : new Date(value).getTime();
  if (!Number.isFinite(ms)) throw new TypeError(`scorePeriods: ${name} must be a valid date.`);
  return ms;
};

/** Monday 00:00 IST of the week that contains `value`. */
export function istWeekStart(value) {
  const day = istDayStartMs(toMs(value, "date"));
  const weekday = new Date(day + IST_OFFSET_MS).getUTCDay(); // 0 = Sunday
  const sinceMonday = (weekday + 6) % 7;
  return new Date(day - sinceMonday * DAY_MS);
}

/** Next Monday 00:00 IST: the moment the week of `value` ends. */
export function istWeekEnd(value) {
  return new Date(istWeekStart(value).getTime() + 7 * DAY_MS);
}

/** "YYYY-MM" of the IST month that contains `value`. */
export function istMonthKey(value) {
  return istDateKey(toMs(value, "date")).slice(0, 7);
}

/** "YYYY-MM-DD" of the IST day that contains `value`. */
export function istDayKey(value) {
  return istDateKey(toMs(value, "date"));
}

/**
 * Is a score event locked (can never change again)?
 *
 * @param {{ event_at: Date|string, appealable_until?: Date|string|null }} event
 * @param {Date} [now]
 * @param {{ appealPending?: boolean }} [options] appealPending: an appeal about this event awaits Sir's decision
 */
export function isEventLocked(event, now = new Date(), { appealPending = false } = {}) {
  const nowMs = toMs(now, "now");
  if (nowMs < istWeekEnd(event.event_at).getTime()) return false; // its week is still running
  if (appealPending) return false;
  if (event.appealable_until && nowMs <= toMs(event.appealable_until, "appealable_until")) return false;
  return true;
}