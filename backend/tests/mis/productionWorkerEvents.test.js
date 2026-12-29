import { test } from "node:test";
import assert from "node:assert/strict";
import { buildProductionWorkerEvents, workedSeconds } from "../../src/services/mis/generators/productionWorkerEvents.js";
import { NO_HOLIDAYS } from "../../src/services/mis/workingClock.js";

const ist = (s) => new Date(`${s}:00+05:30`);
const fmt = (d) => new Date(new Date(d).getTime() + 330 * 60000).toISOString().slice(0, 19).replace("T", " ");
const H = 3600 * 1000;
const W1 = { id: "11111111-1111-4111-8111-111111111111", department: "Production Worker" };
const W2 = { id: "22222222-2222-4222-8222-222222222222", department: "Production Worker" };
const QC = { id: "33333333-3333-4333-8333-333333333333", department: "Production Worker" };
const ADMIN = { id: "55555555-5555-4555-8555-555555555555", department: "Admin" };
const users = new Map([W1, W2, QC, ADMIN].map((u) => [u.id, u]));

// production clock 10 AM–10 PM, lunch cut; Wed 16 Dec: received 10 AM, 6 h → due 5 PM
const prow = (over = {}) => ({ job_no: 12401, stage: "production", round: 1, version_no: 1, clock: "production", budget_rule: "share", received_at: ist("2026-12-16T10:00"), budget_ms: 6 * H, due_at: ist("2026-12-16T17:00"), ended_at: null, end_reason: null, ...over });
let n = 0;
const asg = (over = {}) => ({
  id: `a${++n}`, job_no: 12401, stage_name: "printing", worker_id: W1.id, status: "completed", rework_round: 0, caused_rework: false,
  created_at: ist("2026-12-16T10:30"), started_at: ist("2026-12-16T10:35"), total_pause_duration_seconds: 0, completed_at: ist("2026-12-16T12:00"), ...over,
});
const run = (assignments, now, { rows = [prow()], holds = [] } = {}) =>
  buildProductionWorkerEvents({ jobNo: 12401, assignments, productionRows: rows, usersById: users, holdRows: holds, calendar: NO_HOLIDAYS, now: ist(now) });
const brief = (evs) => evs.map((e) => `${e.component}:${e.failure}@${fmt(e.event_at).slice(5, 16)}`);

test("Done within the production budget: time 0 and a clean Done", () => {
  assert.deepEqual(brief(run([asg()], "2026-12-17T10:00")), ["time:0@12-16 12:00", "discipline:0@12-16 12:00"]);
});

test("rules example 12401: Translator on time, Kynsai Done after the budget → Kynsai late at the moment it ran out", () => {
  const evs = run([asg({ completed_at: ist("2026-12-16T16:47") }), asg({ worker_id: W2.id, completed_at: ist("2026-12-17T11:52") })], "2026-12-17T13:00");
  assert.deepEqual(brief(evs), ["time:0@12-16 16:47", "discipline:0@12-16 16:47", "time:1@12-16 17:00", "discipline:0@12-17 11:52"]);
});

test("P2: suspicious Done = worked time (Done − Start − pauses) under 10 minutes", () => {
  assert.equal(workedSeconds(asg({ started_at: ist("2026-12-16T11:00"), completed_at: ist("2026-12-16T12:05"), total_pause_duration_seconds: 3600 })), 300);
  const evs = run([asg({ started_at: ist("2026-12-16T11:00"), completed_at: ist("2026-12-16T12:05"), total_pause_duration_seconds: 3600 })], "2026-12-17T10:00");
  assert.deepEqual(brief(evs), ["discipline:1@12-16 12:05"]); // P3: no on-time credit
  assert.equal(evs[0].details.worked_seconds, 300);
  // exactly 10 minutes is not suspicious
  assert.deepEqual(brief(run([asg({ started_at: ist("2026-12-16T11:50"), completed_at: ist("2026-12-16T12:00") })], "2026-12-17T10:00")), ["time:0@12-16 12:00", "discipline:0@12-16 12:00"]);
});

test("P3: suspicious Done after the budget ran out: late as usual, plus the discipline breach", () => {
  const evs = run([asg({ started_at: ist("2026-12-16T17:55"), completed_at: ist("2026-12-16T18:00") })], "2026-12-17T10:00");
  assert.deepEqual(brief(evs), ["time:1@12-16 17:00", "discipline:1@12-16 18:00"]);
});

test("P4: force-complete: no on-time credit, no discipline item; late if the budget ran out while it was open", () => {
  assert.deepEqual(run([asg({ status: "force_completed", completed_at: ist("2026-12-16T15:00") })], "2026-12-17T10:00"), []);
  assert.deepEqual(brief(run([asg({ status: "force_completed", started_at: null, completed_at: ist("2026-12-16T19:00") })], "2026-12-17T10:00")), ["time:1@12-16 17:00"]);
});

test("received after the budget was already late: no time item (the Done is still judged)", () => {
  const evs = run([asg({ created_at: ist("2026-12-16T18:00"), started_at: ist("2026-12-16T18:05"), completed_at: ist("2026-12-16T20:00") })], "2026-12-17T10:00");
  assert.deepEqual(brief(evs), ["discipline:0@12-16 20:00"]);
});

test("still open: late once the budget runs out, nothing before", () => {
  assert.deepEqual(brief(run([asg({ status: "in_progress", completed_at: null })], "2026-12-16T18:00")), ["time:1@12-16 17:00"]);
  assert.deepEqual(run([asg({ status: "paused", completed_at: null })], "2026-12-16T16:00"), []);
  assert.deepEqual(run([asg({ status: "assigned", started_at: null, completed_at: null })], "2026-12-16T16:00"), []);
});

test("a new delivery date gives time again: a worker who received it late and finished in the new budget gets credit", () => {
  const rows = [
    prow({ ended_at: ist("2026-12-16T18:00"), end_reason: "superseded" }),
    prow({ version_no: 2, received_at: ist("2026-12-16T18:00"), due_at: ist("2026-12-17T15:00") }),
  ];
  const evs = run([asg({ created_at: ist("2026-12-16T17:30"), started_at: ist("2026-12-16T18:10"), completed_at: ist("2026-12-17T12:00") })], "2026-12-17T13:00", { rows });
  assert.deepEqual(brief(evs), ["time:0@12-17 12:00", "discipline:0@12-17 12:00"]);
});

test("a hold since before the due time: not late", () => {
  const holds = [{ held_at: ist("2026-12-16T16:00"), unheld_at: null }];
  assert.deepEqual(run([asg({ status: "paused", completed_at: null })], "2026-12-17T20:00", { holds }), []);
});

test("P5: cancelled gives nothing; a QC defect report is judged like a Done", () => {
  assert.deepEqual(run([asg({ status: "cancelled", completed_at: null })], "2026-12-17T10:00"), []);
  const evs = run([asg({ stage_name: "quality_check", worker_id: QC.id, status: "defect_reported", completed_at: ist("2026-12-16T13:00") })], "2026-12-17T10:00");
  assert.deepEqual(brief(evs), ["time:0@12-16 13:00", "discipline:0@12-16 13:00"]);
});

test("P6: Quality Check — defect for the printing workers of the checked round; the rework round passes; no QC → no accuracy item", () => {
  const evs = run(
    [
      asg({ id: "p0", caused_rework: true, completed_at: ist("2026-12-16T11:30") }),
      asg({ id: "q1", stage_name: "quality_check", worker_id: QC.id, status: "defect_reported", created_at: ist("2026-12-16T11:35"), started_at: ist("2026-12-16T11:40"), completed_at: ist("2026-12-16T12:00") }),
      asg({ id: "p1", worker_id: W2.id, rework_round: 1, created_at: ist("2026-12-16T12:05"), started_at: ist("2026-12-16T12:10"), completed_at: ist("2026-12-16T13:00") }),
      asg({ id: "q2", stage_name: "quality_check", worker_id: QC.id, created_at: ist("2026-12-16T13:05"), started_at: ist("2026-12-16T13:10"), completed_at: ist("2026-12-16T13:30") }),
      asg({ id: "k1", stage_name: "packaging", created_at: ist("2026-12-16T13:35"), started_at: ist("2026-12-16T13:40"), completed_at: ist("2026-12-16T15:00") }),
    ],
    "2026-12-17T10:00",
  );
  const q = evs.filter((e) => e.component === "accuracy").map((e) => `${e.details.assignment_id}:${e.failure}@${fmt(e.event_at).slice(11, 16)}`);
  assert.deepEqual(q, ["p0:1@12:00", "p1:0@13:30"]);
});

test("P7: only printing, binding, QC and packaging; only covered departments", () => {
  assert.deepEqual(run([asg({ stage_name: "out_for_delivery" })], "2026-12-17T10:00"), []);
  assert.deepEqual(run([asg({ worker_id: ADMIN.id })], "2026-12-17T10:00"), []);
});

test("no production budget (e.g. Out-Bound job): no time item, the Done is still judged", () => {
  assert.deepEqual(brief(run([asg()], "2026-12-17T10:00", { rows: [] })), ["discipline:0@12-16 12:00"]);
});

test("job pulled back from Ready to Dispatch after the budget was late: a worker assigned then gets no time item", () => {
  const rows = [prow({ ended_at: ist("2026-12-17T16:00"), end_reason: "completed" })]; // late at 5 PM on the 16th, RTD on the 17th
  const evs = run([asg({ stage_name: "binding", created_at: ist("2026-12-18T15:00"), started_at: ist("2026-12-18T15:05"), completed_at: ist("2026-12-18T16:00") })], "2026-12-19T10:00", { rows });
  assert.deepEqual(brief(evs), ["discipline:0@12-18 16:00"]);
});