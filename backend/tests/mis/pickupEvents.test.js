import { test } from "node:test";
import assert from "node:assert/strict";
import { pickupOutcomes, buildPickupEvents, readyAt } from "../../src/services/mis/generators/pickupEvents.js";

const ist = (s) => new Date(`${s}:00+05:30`).getTime();
const id = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const CRM = id(1), ADMIN = id(2);
const users = new Map([[CRM, { id: CRM, department: "CRM" }], [ADMIN, { id: ADMIN, department: "Admin" }]]);

const v = (n, date, changed) => ({ version_no: n, delivery_date: ist(date), changed_at: ist(changed) });
const H1 = [v(1, "2026-12-16T17:00", "2026-12-10T10:00")];
const rtd = (from, to = null) => ({ started_at: ist(from), ended_at: to === null ? null : ist(to) });
const NOW = ist("2026-12-28T10:00");
const out = (ctx) => pickupOutcomes(ctx.history ?? H1, { rtdRows: [], collectedAt: null, cancelledAt: null, holds: [], nowMs: NOW, ...ctx }).map((o) => `v${o.version_no}:${o.result}@${new Date(o.at + 330 * 60000).toISOString().slice(5, 16)}`);

// ── K1 / K2 ──
test("K2: ready and collected by the deadline → 0 at the collection", () => {
  assert.deepEqual(out({ rtdRows: [rtd("2026-12-15T12:00", "2026-12-16T11:00")], collectedAt: ist("2026-12-16T11:00") }), ["v1:collected@12-16T11:00"]);
});

test("K2: at Ready to Dispatch when the deadline passed, not collected → 1 at the deadline", () => {
  assert.deepEqual(out({ rtdRows: [rtd("2026-12-15T12:00")] }), ["v1:not_collected@12-16T17:00"]);
  // collected later in the same version: still the one minus
  assert.deepEqual(out({ rtdRows: [rtd("2026-12-15T12:00", "2026-12-17T12:00")], collectedAt: ist("2026-12-17T12:00") }), ["v1:not_collected@12-16T17:00"]);
  // deadline still ahead → nothing yet
  assert.deepEqual(out({ rtdRows: [rtd("2026-12-15T12:00")], nowMs: ist("2026-12-16T16:00") }), []);
});

test("K1: the CRM set the client's new date before the deadline passed → no minus for that version", () => {
  const H = [v(1, "2026-12-16T17:00", "2026-12-10T10:00"), v(2, "2026-12-19T17:00", "2026-12-16T15:00")];
  assert.deepEqual(out({ history: H, rtdRows: [rtd("2026-12-15T12:00", "2026-12-18T12:00")], collectedAt: ist("2026-12-18T12:00") }), ["v2:collected@12-18T12:00"]);
  assert.deepEqual(out({ history: H, rtdRows: [rtd("2026-12-15T12:00")] }), ["v2:not_collected@12-19T17:00"]);
});

test("K2: after a miss every new date is its own chance: collected by it → 0, not → another minus", () => {
  const H = [v(1, "2026-12-16T17:00", "2026-12-10T10:00"), v(2, "2026-12-19T17:00", "2026-12-17T10:00"), v(3, "2026-12-22T17:00", "2026-12-20T10:00")];
  assert.deepEqual(out({ history: H, rtdRows: [rtd("2026-12-15T12:00", "2026-12-18T12:00")], collectedAt: ist("2026-12-18T12:00") }), ["v1:not_collected@12-16T17:00", "v2:collected@12-18T12:00"]);
  assert.deepEqual(out({ history: H, rtdRows: [rtd("2026-12-15T12:00")] }), ["v1:not_collected@12-16T17:00", "v2:not_collected@12-19T17:00", "v3:not_collected@12-22T17:00"]);
});

test("K1: not ready at the deadline (still in production, or pulled back from Ready to Dispatch) → no pickup item", () => {
  assert.deepEqual(out({ rtdRows: [rtd("2026-12-17T12:00")] }), []);
  assert.deepEqual(out({ rtdRows: [rtd("2026-12-15T12:00", "2026-12-16T10:00")] }), []);
  // ready and collected after a late finish (deadline missed in production) → nothing here either
  assert.deepEqual(out({ rtdRows: [rtd("2026-12-17T12:00", "2026-12-17T14:00")], collectedAt: ist("2026-12-17T14:00") }), []);
  assert.equal(readyAt([rtd("2026-12-15T12:00", "2026-12-16T17:00")], ist("2026-12-16T17:00")), false);
});

test("K1: on hold at the deadline, or cancelled before it → nothing", () => {
  assert.deepEqual(out({ rtdRows: [rtd("2026-12-15T12:00")], holds: [{ heldAt: ist("2026-12-16T12:00"), unheldAt: null }] }), []);
  assert.deepEqual(out({ rtdRows: [rtd("2026-12-15T12:00")], cancelledAt: ist("2026-12-16T12:00") }), []);
});

// ── K3 ──
const job = (over = {}) => ({ job_no: 12434, delivery_location: "EPO_PICKUP", order_handled_by_id: CRM, ...over });
const build = (over = {}) => buildPickupEvents({ job: job(over.job), history: H1, rtdRows: [rtd("2026-12-15T12:00")], collectedAt: null, cancelledAt: null, holds: [], usersById: users, nowMs: NOW });

test("K3: handling CRM only, Discipline; a shipment job or a handler outside CRM gives nothing", () => {
  const evs = build();
  assert.deepEqual(evs.map((e) => [e.user_id, e.department, e.component, e.event_type, e.items, e.failure, e.version_no]), [[CRM, "CRM", "discipline", "pickup", 1, 1, 1]]);
  assert.equal(evs[0].event_key, `job:12434:pickup:v1:${CRM}`);
  assert.deepEqual(build({ job: { delivery_location: "EPO_SHIPMENT" } }), []);
  assert.deepEqual(build({ job: { order_handled_by_id: ADMIN } }), []);
  assert.deepEqual(build({ job: { order_handled_by_id: null } }), []);
  // K4: an Out-Bound pickup job is treated the same
  assert.equal(build({ job: { delivery_location: "OUTBOUND_PICKUP" } }).length, 1);
});