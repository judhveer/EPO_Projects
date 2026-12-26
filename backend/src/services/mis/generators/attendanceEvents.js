// ═══════════════════════════════════════════════════════════════════════════
//  MIS attendance events (step 3.4a, decided 25 Dec 2026)
//
//  Pure: no database. One event per working day per covered employee,
//  component "attendance", items = 1, failure = day penalty:
//    LATE                                   0.25
//    ABSENT                                 0.5
//    early departure (check-out < 5 PM IST)  +0.25  (not on an auto check-out day)
//    forgotten check-out (AUTO_CHECKOUT)     +0.25
//    one day loses at most 0.5
//  No event for LEAVE / HOLIDAY / WEEK_OFF, for Sundays, or for the
//  employee's holidays even if they came in (that work earns a bonus, 3.6).
//  A day is scored only once the attendance system has closed it
//  (next day 6 AM IST, after the auto check-out) and it is not UNRESOLVED.
// ═══════════════════════════════════════════════════════════════════════════

import { IST_OFFSET_MS } from "../workingClock.js";

export const ATTENDANCE_PENALTY = Object.freeze({ late: 0.25, absent: 0.5, early_departure: 0.25, forgotten_checkout: 0.25, day_max: 0.5 });
export const EARLY_DEPARTURE_HOUR_IST = 17; // check-out before 5 PM

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

/** IST instant of a clock time on a "YYYY-MM-DD" day. */
export function istTimeOnDay(dateKey, hour, minute = 0, second = 0) {
  if (!DAY_KEY.test(dateKey)) throw new TypeError(`attendanceEvents: bad day "${dateKey}".`);
  const [y, m, d] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, hour, minute, second) - IST_OFFSET_MS);
}

/** Is a "YYYY-MM-DD" day a Sunday? (The calendar date itself, no time zone involved.) */
export function isSundayKey(dateKey) {
  if (!DAY_KEY.test(dateKey)) throw new TypeError(`attendanceEvents: bad day "${dateKey}".`);
  const [y, m, d] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 0;
}

export const attendanceScopeKey = (userId, dateKey) => `att:${userId}:${dateKey}`;

/**
 * Does a holiday apply to this employee? Same matching as the attendance system:
 * ALL, the employee's office, department, or the employee personally.
 *
 * @param {{ scope_type: string, scope_ref_id: string|null }[]} applicability
 * @param {{ id: string, office: string|null, department: string|null }} user
 */
export function holidayAppliesTo(applicability, user) {
  return applicability.some((a) =>
    a.scope_type === "ALL" ||
    (a.scope_type === "OFFICE" && a.scope_ref_id != null && a.scope_ref_id === user.office) ||
    (a.scope_type === "DEPARTMENT" && a.scope_ref_id != null && a.scope_ref_id === user.department) ||
    (a.scope_type === "INDIVIDUAL" && a.scope_ref_id != null && a.scope_ref_id === user.id),
  );
}

/**
 * Builds the attendance events of one employee for one day.
 *
 * @param {object} input
 * @param {{ id, employee_id, shift_date, status, check_in_time, check_out_time, late_minutes, is_manual_override }|null} input.record
 *        the attendance row of that day (null = no row)
 * @param {{ id: string, department: string }} input.user
 * @param {string} input.dateKey        "YYYY-MM-DD"
 * @param {boolean} input.isHoliday     the day is a holiday for this employee
 * @param {boolean} input.autoCheckout  the attendance system closed this shift itself (AUTO_CHECKOUT)
 * @param {string} input.lastClosedDay  latest day the attendance system has closed ("YYYY-MM-DD")
 * @returns {{ events: object[], pending: boolean }} pending = the day is not final yet; leave the ledger alone
 */
export function buildAttendanceDayEvents({ record, user, dateKey, isHoliday, autoCheckout, lastClosedDay }) {
  if (dateKey > lastClosedDay) return { events: [], pending: true };
  if (!record) return { events: [], pending: false };
  if (record.status === "UNRESOLVED") return { events: [], pending: true };
  if (record.check_in_time && !record.check_out_time) return { events: [], pending: true }; // auto check-out not run yet
  if (!["PRESENT", "LATE", "ABSENT"].includes(record.status)) return { events: [], pending: false };
  if (isSundayKey(dateKey) || isHoliday) return { events: [], pending: false };

  const penalties = [];
  if (record.status === "LATE") penalties.push({ reason: "late", value: ATTENDANCE_PENALTY.late, late_minutes: record.late_minutes ?? null });
  if (record.status === "ABSENT") penalties.push({ reason: "absent", value: ATTENDANCE_PENALTY.absent });
  if (record.status !== "ABSENT") {
    if (autoCheckout) {
      penalties.push({ reason: "forgotten_checkout", value: ATTENDANCE_PENALTY.forgotten_checkout });
    } else if (record.check_out_time && new Date(record.check_out_time) < istTimeOnDay(dateKey, EARLY_DEPARTURE_HOUR_IST)) {
      penalties.push({ reason: "early_departure", value: ATTENDANCE_PENALTY.early_departure });
    }
  }
  const total = penalties.reduce((s, p) => s + p.value, 0);
  const failure = Math.min(total, ATTENDANCE_PENALTY.day_max);

  const scopeKey = attendanceScopeKey(user.id, dateKey);
  return {
    pending: false,
    events: [
      {
        event_key: `${scopeKey}:day`,
        scope_key: scopeKey,
        user_id: user.id,
        department: user.department,
        component: "attendance",
        event_type: "attendance_day",
        items: 1,
        failure,
        event_at: istTimeOnDay(dateKey, 23, 59, 59),
        job_no: null,
        version_no: null,
        details: {
          shift_date: dateKey,
          status: record.status,
          check_in: record.check_in_time ? new Date(record.check_in_time).toISOString() : null,
          check_out: record.check_out_time ? new Date(record.check_out_time).toISOString() : null,
          auto_checkout: !!autoCheckout,
          manual_override: !!record.is_manual_override,
          penalties,
          capped: total > failure,
        },
        appealable_until: null,
        appeal_ref_id: null,
      },
    ],
  };
}