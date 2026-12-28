import { test } from "node:test";
import assert from "node:assert/strict";
import { buildForcedDateUpdateEvents } from "../../src/services/mis/generators/forcedDateUpdateEvents.js";
import { NO_HOLIDAYS } from "../../src/services/mis/workingClock.js";

const ist = (s) => new Date(`${s}:00+05:30`);
const fmt = (d) => new Date(new Date(d).getTime() + 330 * 60000).toISOString().slice(0, 19).replace("T", " ");
const CRM = { id: "44444444-4444-4444-8444-444444444444", department: "CRM" };
const block = (over = {}) => ({ block_no: 1, missed_delivery_date: ist("2026-12-16T11:29"), blocked_at: ist("2026-12-16T11:30"), cleared_at: null, clear_type: null, new_delivery_date: null, ...over });
const run = (blocks, now, { holds = [], crm = CRM, calendar = NO_HOLIDAYS } = {}) =>
  buildForcedDateUpdateEvents({ jobNo: 12401, blocks, crm, holdRows: holds, calendar, now: ist(now) });

test("date set within 1 working hour: on time (failure 0, dated at the update)", () => {
  const evs = run([block({ cleared_at: ist("2026-12-16T12:10"), clear_type: "date_set" })], "2026-12-16T15:00");
  assert.equal(evs.length, 1);
  assert.equal(evs[0].failure, 0);
  assert.equal(evs[0].component, "discipline");
  assert.equal(fmt(evs[0].event_at), "2026-12-16 12:10:00");
  assert.equal(fmt(evs[0].details.due_at), "2026-12-16 12:29:00");
});

test("lunch is cut (decided Q12): a 1:29 PM deadline is due at 3:29 PM, not 2:29 PM", () => {
  const evs = run([block({ missed_delivery_date: ist("2026-12-16T13:29"), cleared_at: ist("2026-12-16T15:00"), clear_type: "date_set" })], "2026-12-16T16:00");
  assert.equal(fmt(evs[0].details.due_at), "2026-12-16 15:29:00");
  assert.equal(evs[0].failure, 0);
});

test("updated late, or still blocked after the hour: failure 1 dated when it went late", () => {
  const late = run([block({ cleared_at: ist("2026-12-16T13:00"), clear_type: "date_set" })], "2026-12-16T15:00");
  assert.equal(late[0].failure, 1);
  assert.equal(fmt(late[0].event_at), "2026-12-16 12:29:01");
  const open = run([block()], "2026-12-16T12:40");
  assert.equal(open[0].failure, 1);
  assert.equal(open[0].details.cleared_at, null);
  // still blocked but the hour is not over: nothing yet
  assert.deepEqual(run([block()], "2026-12-16T12:00"), []);
});

test("a date that passes after hours is due 11 AM the next working day; Sunday is skipped", () => {
  const evs = run([block({ missed_delivery_date: ist("2026-12-19T20:00"), cleared_at: ist("2026-12-21T10:45"), clear_type: "date_set" })], "2026-12-21T12:00");
  assert.equal(fmt(evs[0].details.due_at), "2026-12-21 11:00:00"); // Sat 8 PM → Mon 11 AM
  assert.equal(evs[0].failure, 0);
});

test("company holiday is skipped", () => {
  const calendar = { isHoliday: (key) => key === "2026-12-17" };
  const evs = run([block({ missed_delivery_date: ist("2026-12-16T19:30"), cleared_at: ist("2026-12-18T10:30"), clear_type: "date_set" })], "2026-12-18T12:00", { calendar });
  assert.equal(fmt(evs[0].details.due_at), "2026-12-18 11:00:00");
  assert.equal(evs[0].failure, 0);
});

test("a hold stops the clock (Q13): held 11:40 → unheld with a new date at 4 PM is on time", () => {
  const holds = [{ held_at: ist("2026-12-16T11:40"), unheld_at: ist("2026-12-16T16:00") }];
  const evs = run([block({ cleared_at: ist("2026-12-16T16:00"), clear_type: "unhold" })], "2026-12-16T17:00", { holds });
  assert.equal(evs[0].failure, 0);
  // still on hold: never late
  assert.deepEqual(run([block()], "2026-12-17T17:00", { holds: [{ held_at: ist("2026-12-16T11:40"), unheld_at: null }] }), []);
});

test("any clear counts (Q14): cancelled or delivered before the hour is on time", () => {
  assert.equal(run([block({ cleared_at: ist("2026-12-16T12:00"), clear_type: "cancelled" })], "2026-12-16T15:00")[0].failure, 0);
  assert.equal(run([block({ cleared_at: ist("2026-12-16T14:00"), clear_type: "delivered" })], "2026-12-16T15:00")[0].failure, 1);
});

test("each block is its own chance; no handling CRM or not a CRM → no events", () => {
  const evs = run(
    [block({ cleared_at: ist("2026-12-16T12:00"), clear_type: "date_set" }), block({ block_no: 2, missed_delivery_date: ist("2026-12-17T11:00"), blocked_at: ist("2026-12-17T11:01") })],
    "2026-12-17T15:00",
  );
  assert.deepEqual(evs.map((e) => [e.event_key.split(":").slice(3, 4)[0], e.failure]), [["b1", 0], ["b2", 1]]);
  assert.deepEqual(run([block()], "2026-12-17T15:00", { crm: null }), []);
  assert.deepEqual(run([block()], "2026-12-17T15:00", { crm: { id: CRM.id, department: "Admin" } }), []);
});