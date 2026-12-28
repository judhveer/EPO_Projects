import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDeliveryEvents, deliveryDateAt, isSystemOverride } from "../../src/services/mis/generators/deliveryEvents.js";

const ist = (s) => new Date(`${s}:00+05:30`);
const fmt = (d) => new Date(new Date(d).getTime() + 330 * 60000).toISOString().slice(0, 19).replace("T", " ");
const DEL = { id: "66666666-6666-4666-8666-666666666666", department: "Delivery" };
const PW = { id: "77777777-7777-4777-8777-777777777777", department: "Production Worker" };
const ADMIN = { id: "55555555-5555-4555-8555-555555555555", department: "Admin" };
const users = new Map([DEL, PW, ADMIN].map((u) => [u.id, u]));

// deadline Wed 16 Dec 2026, 5 PM
const history = [{ version_no: 1, delivery_date: ist("2026-12-16T17:00"), changed_at: ist("2026-12-14T10:00") }];
const asg = (over = {}) => ({ id: "d1", worker_id: DEL.id, status: "pending", created_at: ist("2026-12-16T11:00"), confirmed_at: null, overridden_at: null, override_reason: null, ...over });
const run = (assignments, now, dateHistory = history) =>
  buildDeliveryEvents({ job: { job_no: 12500, delivery_date: ist("2026-12-16T17:00") }, assignments, dateHistory, usersById: users, now: ist(now) });
const brief = (evs) => evs.map((e) => `${e.component}:${e.failure}@${fmt(e.event_at).slice(5, 16)}`);

test("confirmed by 11:59 PM of the deadline day: on time, and a clean confirmation", () => {
  const evs = run([asg({ status: "confirmed", confirmed_at: ist("2026-12-16T21:30") })], "2026-12-17T10:00");
  assert.deepEqual(brief(evs), ["time:0@12-16 21:30", "discipline:0@12-16 21:30"]);
  assert.equal(fmt(evs[0].details.due_at), "2026-12-16 23:59:59");
});

test("Q8: out for delivery Monday, deadline Friday → time until Friday 11:59 PM", () => {
  const h = [{ version_no: 1, delivery_date: ist("2026-12-18T12:00"), changed_at: ist("2026-12-10T10:00") }];
  const evs = run([asg({ created_at: ist("2026-12-14T11:00"), status: "confirmed", confirmed_at: ist("2026-12-18T20:00") })], "2026-12-19T10:00", h);
  assert.equal(fmt(evs[0].details.due_at), "2026-12-18 23:59:59");
  assert.equal(evs[0].failure, 0);
});

test("out for delivery after the deadline day: until 11:59 PM of that day", () => {
  const evs = run([asg({ created_at: ist("2026-12-17T15:00"), status: "confirmed", confirmed_at: ist("2026-12-17T23:00") })], "2026-12-18T10:00");
  assert.equal(fmt(evs[0].details.due_at), "2026-12-17 23:59:59");
  assert.equal(evs[0].failure, 0);
});

test("delivered after the due time, or still pending after it: late at 12:00 AM next day", () => {
  assert.deepEqual(brief(run([asg({ status: "confirmed", confirmed_at: ist("2026-12-17T09:00") })], "2026-12-17T10:00")), ["time:1@12-17 00:00", "discipline:0@12-17 09:00"]);
  assert.deepEqual(brief(run([asg()], "2026-12-17T00:00")), ["time:1@12-17 00:00"]);
  assert.deepEqual(run([asg()], "2026-12-16T23:00"), []); // pending, not late yet
});

test("manual override (Q16): discipline breach, and the override time is the delivery time (Q10)", () => {
  const evs = run([asg({ status: "overridden", overridden_at: ist("2026-12-16T22:00"), override_reason: "Network issue" })], "2026-12-17T10:00");
  assert.deepEqual(brief(evs), ["time:0@12-16 22:00", "discipline:1@12-16 22:00"]);
  const late = run([asg({ status: "overridden", overridden_at: ist("2026-12-17T11:00"), override_reason: "done" })], "2026-12-17T12:00");
  assert.deepEqual(brief(late), ["time:1@12-17 00:00", "discipline:1@12-17 11:00"]);
});

test("system overrides (Q16): job pulled back from Out for Delivery, or cancelled → no events", () => {
  assert.deepEqual(run([asg({ status: "overridden", overridden_at: ist("2026-12-17T11:00"), override_reason: "Stage reverted: job returned to production from Out for Delivery." })], "2026-12-18T10:00"), []);
  assert.deepEqual(run([asg({ status: "overridden", overridden_at: ist("2026-12-17T11:00"), override_reason: "Job cancelled." })], "2026-12-18T10:00"), []);
  assert.ok(isSystemOverride("Client collected the order in person (direct delivery)."));
  assert.ok(!isSystemOverride("Client collected at EPO"));
  assert.ok(!isSystemOverride(null));
});

test("two delivery persons (Q17): each has their own items; the one overridden gets the breach", () => {
  const evs = run(
    [asg({ id: "d1", status: "confirmed", confirmed_at: ist("2026-12-16T18:00") }), asg({ id: "d2", worker_id: PW.id, status: "overridden", overridden_at: ist("2026-12-16T18:30"), override_reason: "Delivered by multiple person" })],
    "2026-12-17T10:00",
  );
  assert.deepEqual(evs.map((e) => `${e.department}:${e.component}:${e.failure}`), ["Delivery:time:0", "Delivery:discipline:0", "Production Worker:time:0", "Production Worker:discipline:1"]);
});

test("Q11: a Production Worker on a delivery is scored like anyone else; departments outside the MIS are not", () => {
  assert.equal(run([asg({ worker_id: PW.id, status: "confirmed", confirmed_at: ist("2026-12-16T18:00") })], "2026-12-17T10:00").length, 2);
  assert.deepEqual(run([asg({ worker_id: ADMIN.id, status: "confirmed", confirmed_at: ist("2026-12-16T18:00") })], "2026-12-17T10:00"), []);
});

test("Q9: the deadline is the delivery date in effect when the job went out for delivery", () => {
  const h = [
    { version_no: 1, delivery_date: ist("2026-12-15T17:00"), changed_at: ist("2026-12-10T10:00") },
    { version_no: 2, delivery_date: ist("2026-12-18T17:00"), changed_at: ist("2026-12-16T09:00") },
    { version_no: 3, delivery_date: ist("2026-12-20T17:00"), changed_at: ist("2026-12-16T15:00") },
  ];
  assert.equal(deliveryDateAt(h, ist("2026-12-16T11:00").getTime()).version_no, 2);
  const evs = run([asg({ status: "confirmed", confirmed_at: ist("2026-12-18T22:00") })], "2026-12-19T10:00", h);
  assert.equal(fmt(evs[0].details.due_at), "2026-12-18 23:59:59");
  assert.equal(evs[0].version_no, 2);
});