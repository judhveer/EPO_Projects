import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAttendanceDayEvents, holidayAppliesTo, isSundayKey, istTimeOnDay } from "../../src/services/mis/generators/attendanceEvents.js";
import { scopeNeedsSync } from "../../src/services/mis/scoreEventRules.js";

const USER = { id: "2ce72b25-e6cd-4eb7-8706-8ad6a76a5818", department: "Designer", office: "EPO" };
const ist = (s) => new Date(`${s}+05:30`);
const day = (over = {}) => ({
  id: "a1", employee_id: USER.id, shift_date: "2026-12-16", status: "PRESENT",
  check_in_time: ist("2026-12-16T09:55:00"), check_out_time: ist("2026-12-16T19:10:00"),
  late_minutes: 0, is_manual_override: false, ...over,
});
const build = (over = {}, opts = {}) =>
  buildAttendanceDayEvents({ record: day(over), user: USER, dateKey: "2026-12-16", isHoliday: false, autoCheckout: false, lastClosedDay: "2026-12-20", ...opts });
const failureOf = (over, opts) => {
  const r = build(over, opts);
  return r.events.length ? r.events[0].failure : null;
};

test("penalty table (decided 25 Dec 2026)", () => {
  assert.equal(failureOf({}), 0); // on time, full day
  assert.equal(failureOf({ status: "LATE", late_minutes: 40 }), 0.25);
  assert.equal(failureOf({ status: "ABSENT", check_in_time: null, check_out_time: null }), 0.5);
  assert.equal(failureOf({ check_out_time: ist("2026-12-16T16:59:59") }), 0.25); // early departure
  assert.equal(failureOf({ check_out_time: ist("2026-12-16T17:00:00") }), 0); // 5 PM exactly is not early
  assert.equal(failureOf({}, { autoCheckout: true }), 0.25); // forgotten check-out
  assert.equal(failureOf({ status: "LATE" }, { autoCheckout: true }), 0.5);
  assert.equal(failureOf({ status: "LATE", check_out_time: ist("2026-12-16T15:00:00") }), 0.5);
});

test("one day loses at most 0.5 (late + early departure + ... is capped)", () => {
  const r = build({ status: "LATE", check_out_time: ist("2026-12-16T15:00:00") });
  assert.equal(r.events[0].failure, 0.5);
  assert.equal(r.events[0].details.capped, false); // 0.25 + 0.25 = exactly 0.5
  // late + forgotten check-out with an auto check-out before 5 PM: early departure not checked
  const r2 = build({ status: "LATE", check_in_time: ist("2026-12-16T08:00:00"), check_out_time: ist("2026-12-16T16:00:00") }, { autoCheckout: true });
  assert.deepEqual(r2.events[0].details.penalties.map((p) => p.reason), ["late", "forgotten_checkout"]);
  assert.equal(r2.events[0].failure, 0.5);
});

test("auto check-out day: early departure is not checked (the time is not real)", () => {
  const r = build({ check_in_time: ist("2026-12-16T08:00:00"), check_out_time: ist("2026-12-16T16:00:00") }, { autoCheckout: true });
  assert.deepEqual(r.events[0].details.penalties.map((p) => p.reason), ["forgotten_checkout"]);
  assert.equal(r.events[0].failure, 0.25);
});

test("no event for leave, holiday, week off, Sunday, or the employee's own holiday", () => {
  for (const status of ["LEAVE", "HOLIDAY", "WEEK_OFF"]) {
    const r = build({ status, check_in_time: null, check_out_time: null });
    assert.deepEqual(r, { events: [], pending: false }, status);
  }
  // came in on a Sunday
  const sun = buildAttendanceDayEvents({ record: day({ shift_date: "2026-12-20", status: "LATE" }), user: USER, dateKey: "2026-12-20", isHoliday: false, autoCheckout: false, lastClosedDay: "2026-12-21" });
  assert.deepEqual(sun, { events: [], pending: false });
  // came in on their holiday
  assert.deepEqual(build({ status: "LATE" }, { isHoliday: true }), { events: [], pending: false });
});

test("a day is scored only once the attendance system has closed it", () => {
  assert.equal(build({}, { lastClosedDay: "2026-12-15" }).pending, true); // not closed yet
  assert.equal(build({ status: "UNRESOLVED" }).pending, true);
  assert.equal(build({ check_out_time: null }).pending, true); // still open: auto check-out has not run
  assert.deepEqual(buildAttendanceDayEvents({ record: null, user: USER, dateKey: "2026-12-16", isHoliday: false, autoCheckout: false, lastClosedDay: "2026-12-20" }), { events: [], pending: false });
});

test("overnight shift: check-out after midnight is not an early departure", () => {
  assert.equal(failureOf({ check_in_time: ist("2026-12-16T20:00:00"), check_out_time: ist("2026-12-17T01:00:00") }), 0);
});

test("event shape: one item, dated at the end of its own day, keyed per user and day", () => {
  const e = build({ status: "LATE", late_minutes: 63 }).events[0];
  assert.equal(e.event_key, `att:${USER.id}:2026-12-16:day`);
  assert.equal(e.scope_key, `att:${USER.id}:2026-12-16`);
  assert.equal(e.component, "attendance");
  assert.equal(e.items, 1);
  assert.equal(e.department, "Designer");
  assert.equal(e.event_at.toISOString(), "2026-12-16T18:29:59.000Z"); // 23:59:59 IST
  assert.equal(e.details.penalties[0].late_minutes, 63);
});

test("Sunday and IST day helpers", () => {
  assert.equal(isSundayKey("2026-12-20"), true);
  assert.equal(isSundayKey("2026-12-21"), false);
  assert.equal(istTimeOnDay("2026-12-16", 17).toISOString(), "2026-12-16T11:30:00.000Z");
  assert.throws(() => isSundayKey("16-12-2026"), TypeError);
});

test("holiday applies by ALL, office, department or the person (same as the attendance system)", () => {
  assert.ok(holidayAppliesTo([{ scope_type: "ALL", scope_ref_id: null }], USER));
  assert.ok(holidayAppliesTo([{ scope_type: "OFFICE", scope_ref_id: "EPO" }], USER));
  assert.ok(holidayAppliesTo([{ scope_type: "DEPARTMENT", scope_ref_id: "Designer" }], USER));
  assert.ok(holidayAppliesTo([{ scope_type: "INDIVIDUAL", scope_ref_id: USER.id }], USER));
  assert.ok(!holidayAppliesTo([{ scope_type: "OFFICE", scope_ref_id: "MM" }, { scope_type: "INDIVIDUAL", scope_ref_id: "someone-else" }], USER));
  assert.ok(!holidayAppliesTo([], USER));
});

test("precheck: a scope whose ledger already matches needs no transaction", () => {
  const now = ist("2026-12-17T12:00:00");
  const e = build({ status: "LATE" }).events[0];
  // a row as MariaDB returns it: DECIMAL as text, details already parsed
  const row = { ...e, items: "1.000", failure: "0.2500", status: "active", void_source: null };
  assert.equal(scopeNeedsSync([row], [e], now), false);
  assert.equal(scopeNeedsSync([], [e], now), true); // new
  assert.equal(scopeNeedsSync([{ ...row, failure: "0.5000" }], [e], now), true); // changed
  assert.equal(scopeNeedsSync([row], [], now), true); // gone → void
  assert.equal(scopeNeedsSync([{ ...row, status: "voided", void_source: "recalc" }], [e], now), true); // back → restore
  assert.equal(scopeNeedsSync([{ ...row, status: "voided", void_source: "sir" }], [e], now), false); // decision: never back
  // week over: locked, nothing to do even if it differs or disappeared
  const later = ist("2026-12-22T12:00:00");
  assert.equal(scopeNeedsSync([{ ...row, failure: "0.5000" }], [e], later), false);
  assert.equal(scopeNeedsSync([row], [], later), false);
  assert.equal(scopeNeedsSync([], [e], later), false);
});