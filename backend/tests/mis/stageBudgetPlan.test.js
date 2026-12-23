// Run: node --test "tests/**/*.test.js"   (from the backend folder; no database needed)
import { test } from "node:test";
import assert from "node:assert/strict";
import { planStageBudgets, jobBudgetProfile } from "../../src/services/mis/stageBudgetPlan.js";
import { workingMsBetween, addWorkingMs, NO_HOLIDAYS } from "../../src/services/mis/workingClock.js";

const ist = (s) => new Date(`${s}:00+05:30`);
const fmt = (d) => new Date(new Date(d).getTime() + 330 * 60000).toISOString().slice(0, 19).replace("T", " ");
const H = 3600000;
const job = (o = {}) => ({
  job_no: 1, created_at: ist("2027-01-11T10:00"), delivery_date: ist("2027-01-16T18:00"),
  is_direct_to_production: false, is_pickup: false, is_outbound: false, ...o,
});
const st = (...pairs) => pairs.map(([stage_name, t]) => ({ stage_name, started_at: ist(t) }));
const v1 = (j) => [{ version_no: 1, changed_at: j.created_at, delivery_date: j.delivery_date }];
const plan = (j, stages, extra = {}) =>
  planStageBudgets({ job: j, stageRows: stages, versionRows: extra.versions ?? v1(j), holdRows: extra.holds ?? [],
    calendar: NO_HOLIDAYS, now: extra.now ?? ist("2027-01-30T10:00"), saved: extra.saved });
const pick = (rows, stage, round = 1, version = 1) => rows.find((r) => r.stage === stage && r.round === round && r.version_no === version);

test("budget tables per job type (shares add up, pickup keeps 10% spare, outbound measures EPO only)", () => {
  assert.deepEqual(jobBudgetProfile(job()).measured, ["design", "approval", "production", "dispatch"]);
  assert.deepEqual(jobBudgetProfile(job({ is_pickup: true })).measured, ["design", "approval", "production"]);
  assert.deepEqual(jobBudgetProfile(job({ is_direct_to_production: true })).measured, ["production", "dispatch"]);
  assert.deepEqual(jobBudgetProfile(job({ is_direct_to_production: true, is_pickup: true })).measured, ["production"]);
  assert.deepEqual(jobBudgetProfile(job({ is_outbound: true })).measured, ["design", "approval"]);
  assert.deepEqual(jobBudgetProfile(job({ is_outbound: true, is_direct_to_production: true })).measured, []);
});

test("design job, shipment: 40/10/40/10, relay — each stage gets its full budget from receipt", () => {
  const j = job();
  const rows = plan(j, st(["coordinator_review", "2027-01-11T10:00"], ["sent_for_approval", "2027-01-12T15:00"],
    ["awaiting_client_response", "2027-01-12T15:20"], ["ready_for_production", "2027-01-12T16:00"],
    ["printing", "2027-01-13T10:00"], ["ready_to_dispatch", "2027-01-14T12:00"], ["out_for_delivery", "2027-01-14T15:00"]));
  assert.equal(rows.length, 4);
  const d = pick(rows, "design");
  const dWin = workingMsBetween(j.created_at, j.delivery_date, "designer");
  assert.equal(d.budget_ms, Math.round(dWin * 0.4));
  assert.equal(fmt(d.due_at), fmt(addWorkingMs(j.created_at, d.budget_ms, "designer")));
  assert.equal(d.end_reason, "completed");
  const a = pick(rows, "approval");
  assert.equal(fmt(a.received_at), "2027-01-12 15:00:00"); // relay: from the designer's finish
  assert.equal(a.budget_ms, Math.round(workingMsBetween(j.created_at, j.delivery_date, "crm") * 0.1));
  const p = pick(rows, "production");
  assert.equal(fmt(p.received_at), "2027-01-12 16:00:00");
  assert.equal(p.budget_ms, Math.round(workingMsBetween(j.created_at, j.delivery_date, "production") * 0.4));
  const x = pick(rows, "dispatch");
  assert.equal(x.clock, "delivery");
  assert.equal(fmt(x.received_at), "2027-01-14 12:00:00");
  assert.equal(x.budget_ms, Math.round(workingMsBetween(j.created_at, j.delivery_date, "delivery") * 0.1));
  for (const r of rows) assert.equal(r.overrun_ms, 0, `${r.stage} on time`);
});

test("late design: overrun in designer working time; approval still gets its full budget", () => {
  const j = job({ delivery_date: ist("2027-01-12T18:00") }); // short job
  const rows = plan(j, st(["sent_for_approval", "2027-01-12T15:00"]));
  const d = pick(rows, "design");
  // window Mon 10:00 → Tue 18:00 = 8h + 7h = 15h; 40% = 6h → due Mon 17:00
  assert.equal(fmt(d.due_at), "2027-01-11 17:00:00");
  // Mon 17–19 = 2h, Tue 10–13:30 + 14:30–15 = 4h → 6h late
  assert.equal(d.overrun_ms, 6 * H);
  const a = pick(rows, "approval");
  assert.equal(a.end_reason, null); // still open
  assert.equal(a.overrun_ms, null);
  assert.equal(a.budget_ms, Math.round(15 * H * 0.1));
});

test("redesign round: up to the 40% point or 4 designer hours, whichever is later; approval round 2 gets 30 minutes", () => {
  const j = job(); // design 40% point is late on Wed
  const rows = plan(j, st(["sent_for_approval", "2027-01-11T12:00"], ["client_changes", "2027-01-11T13:00"],
    ["sent_for_approval", "2027-01-11T16:00"], ["client_changes", "2027-01-14T11:00"], ["sent_for_approval", "2027-01-14T16:00"]));
  const d1 = pick(rows, "design", 1);
  const d2 = pick(rows, "design", 2);
  assert.equal(d2.budget_rule, "redesign_4h");
  assert.equal(fmt(d2.due_at), fmt(d1.base_due_at)); // 40% point is later than +4h
  const d3 = pick(rows, "design", 3); // started Thu 11:00, after the 40% point → 4 designer hours
  assert.equal(fmt(d3.due_at), "2027-01-14 16:00:00"); // 11:00 + 4h with lunch cut
  assert.equal(d3.overrun_ms, 0);
  const a2 = pick(rows, "approval", 2);
  assert.equal(a2.budget_rule, "approval_30m");
  assert.equal(a2.budget_ms, 30 * 60000);
  assert.equal(fmt(a2.received_at), "2027-01-11 16:00:00");
});

test("new delivery date mid-production: old row superseded at the change, remaining stages share the new window 80/20", () => {
  const j = job({ is_direct_to_production: false });
  const versions = [
    { version_no: 1, changed_at: j.created_at, delivery_date: j.delivery_date },
    { version_no: 2, changed_at: ist("2027-01-15T11:00"), delivery_date: ist("2027-01-20T18:00") },
  ];
  const rows = plan(j, st(["sent_for_approval", "2027-01-11T12:00"], ["ready_for_production", "2027-01-11T13:00"],
    ["ready_to_dispatch", "2027-01-18T12:00"], ["out_for_delivery", "2027-01-18T15:00"]), { versions });
  const p1 = pick(rows, "production", 1, 1);
  assert.equal(p1.end_reason, "superseded");
  assert.equal(fmt(p1.ended_at), "2027-01-15 11:00:00");
  assert.ok(p1.overrun_ms > 0, "production was already late under version 1");
  const p2 = pick(rows, "production", 1, 2);
  assert.equal(fmt(p2.received_at), "2027-01-15 11:00:00");
  assert.equal(Number(p2.budget_share).toFixed(4), "0.8000");
  const x2 = pick(rows, "dispatch", 1, 2);
  assert.equal(Number(x2.budget_share).toFixed(4), "0.2000");
  assert.equal(x2.budget_ms, Math.round(workingMsBetween(ist("2027-01-15T11:00"), ist("2027-01-20T18:00"), "delivery") * 0.2));
  assert.equal(pick(rows, "dispatch", 1, 1), undefined); // dispatch never received the job under version 1
});

test("new date during approval of a design pickup job: approval 1/6, production 4/6 (spare keeps its share)", () => {
  const j = job({ is_pickup: true });
  const versions = [
    { version_no: 1, changed_at: j.created_at, delivery_date: j.delivery_date },
    { version_no: 2, changed_at: ist("2027-01-12T11:00"), delivery_date: ist("2027-01-19T18:00") },
  ];
  const rows = plan(j, st(["sent_for_approval", "2027-01-12T10:30"], ["ready_for_production", "2027-01-12T12:00"]), { versions });
  assert.equal(Number(pick(rows, "approval", 1, 2).budget_share).toFixed(4), (0.1 / 0.6).toFixed(4));
  assert.equal(Number(pick(rows, "production", 1, 2).budget_share).toFixed(4), (0.4 / 0.6).toFixed(4));
  assert.equal(rows.some((r) => r.stage === "dispatch"), false);
});

test("hold stops the clock: due moves by the hold, hold time inside an overrun is not counted", () => {
  const j = job({ delivery_date: ist("2027-01-12T18:00") });
  const holds = [{ held_at: ist("2027-01-11T15:00"), unheld_at: ist("2027-01-12T12:00") }];
  const rows = plan(j, st(["sent_for_approval", "2027-01-13T11:00"]), { holds });
  const d = pick(rows, "design");
  // base due Mon 17:00; held Mon 15:00 with 2h left → unheld Tue 12:00 + 2h (lunch cut) = 15:00
  assert.equal(fmt(d.base_due_at), "2027-01-11 17:00:00");
  assert.equal(fmt(d.due_at), "2027-01-12 15:00:00");
  // Tue 15–19 = 4h + Wed 10–11 = 1h
  assert.equal(d.overrun_ms, 5 * H);
  assert.equal(d.held_ms, workingMsBetween(ist("2027-01-11T15:00"), ist("2027-01-12T12:00"), "designer"));
});

test("cancel: the open stage closes as cancelled with no overrun, later stages never start", () => {
  const rows = plan(job(), st(["sent_for_approval", "2027-01-11T12:00"], ["ready_for_production", "2027-01-11T13:00"],
    ["cancelled", "2027-01-20T12:00"]));
  const p = pick(rows, "production");
  assert.equal(p.end_reason, "cancelled");
  assert.equal(p.overrun_ms, null);
  assert.equal(rows.some((r) => r.stage === "dispatch"), false);
});

test("direct-to-production pickup: one production row at 90%, from job creation", () => {
  const j = job({ is_direct_to_production: true, is_pickup: true });
  const rows = plan(j, st(["ready_for_production", "2027-01-11T10:00"], ["ready_to_dispatch", "2027-01-13T12:00"]));
  assert.equal(rows.length, 1);
  const p = rows[0];
  assert.equal(p.stage, "production");
  assert.equal(fmt(p.received_at), fmt(j.created_at));
  assert.equal(p.budget_ms, Math.round(workingMsBetween(j.created_at, j.delivery_date, "production") * 0.9));
});

test("Out-Bound design job: design and approval only, nothing after approval even with a new date", () => {
  const j = job({ is_outbound: true });
  const versions = [
    { version_no: 1, changed_at: j.created_at, delivery_date: j.delivery_date },
    { version_no: 2, changed_at: ist("2027-01-14T11:00"), delivery_date: ist("2027-01-25T18:00") },
  ];
  const rows = plan(j, st(["sent_for_approval", "2027-01-11T12:00"], ["ready_for_production", "2027-01-11T13:00"],
    ["printing", "2027-01-12T10:00"], ["ready_to_dispatch", "2027-01-15T12:00"]), { versions });
  assert.deepEqual(rows.map((r) => r.stage), ["design", "approval"]);
});

test("a saved budget is never recalculated (holiday added later), only the moving fields change", () => {
  const j = job();
  const stages = st(["sent_for_approval", "2027-01-12T15:00"]);
  const saved = new Map([["1|design|1", { budget_ms: 2 * H, base_due_at: ist("2027-01-11T12:00"), received_at: j.created_at }]]);
  const d = pick(plan(j, stages, { saved }), "design");
  assert.equal(d.budget_ms, 2 * H);
  assert.equal(fmt(d.due_at), "2027-01-11 12:00:00");
  assert.equal(d.overrun_ms, workingMsBetween(ist("2027-01-11T12:00"), ist("2027-01-12T15:00"), "designer"));
});

test("a new date already in the past: the open stage keeps its time, the next stage gets a zero budget (late at once, never crashes)", () => {
  const j = job();
  const versions = [
    { version_no: 1, changed_at: j.created_at, delivery_date: j.delivery_date },
    { version_no: 2, changed_at: ist("2027-01-12T11:00"), delivery_date: ist("2027-01-12T10:00") },
  ];
  const rows = plan(j, st(["sent_for_approval", "2027-01-12T15:00"], ["ready_for_production", "2027-01-12T17:00"]), { versions });
  const d2 = pick(rows, "design", 1, 2);
  assert.equal(d2.budget_rule, "kept_previous");
  assert.equal(d2.overrun_ms, 0);
  const a2 = pick(rows, "approval", 1, 2);
  assert.equal(a2.budget_ms, 0);
  assert.equal(fmt(a2.due_at), "2027-01-12 15:00:00");
  assert.equal(a2.overrun_ms, 2 * H);
});

test("open stage on hold right now: due keeps moving with the hold (now = evaluation time)", () => {
  const j = job({ delivery_date: ist("2027-01-12T18:00") });
  const holds = [{ held_at: ist("2027-01-11T15:00"), unheld_at: null }];
  const d = pick(plan(j, [], { holds, now: ist("2027-01-12T11:00") }), "design");
  assert.equal(d.end_reason, null);
  assert.equal(fmt(d.due_at), "2027-01-12 13:00:00"); // 2h left, counted from "now"
});

test("shipment collected by the client at Ready to Dispatch: dispatch ends at Delivered", () => {
  const rows = plan(job(), st(["sent_for_approval", "2027-01-11T12:00"], ["ready_for_production", "2027-01-11T13:00"],
    ["ready_to_dispatch", "2027-01-13T12:00"], ["delivered", "2027-01-13T14:00"]));
  const x = pick(rows, "dispatch");
  assert.equal(x.end_reason, "completed");
  assert.equal(fmt(x.ended_at), "2027-01-13 14:00:00");
});

test("a date pulled earlier never cuts the open stage: it keeps its old due time (job 12345 case)", () => {
  const j = job({ delivery_date: ist("2027-01-20T18:00") });
  const versions = [
    { version_no: 1, changed_at: j.created_at, delivery_date: j.delivery_date },
    { version_no: 2, changed_at: ist("2027-01-11T15:25"), delivery_date: ist("2027-01-11T16:07") },
  ];
  const rows = plan(j, st(["sent_for_approval", "2027-01-11T15:54"]), { versions });
  const d1 = pick(rows, "design", 1, 1);
  const d2 = pick(rows, "design", 1, 2);
  assert.equal(d1.end_reason, "superseded");
  assert.equal(d2.budget_rule, "kept_previous");
  assert.equal(fmt(d2.due_at), fmt(d1.due_at)); // old due kept
  assert.equal(d2.overrun_ms, 0); // finished on time
  // later stages follow the new version: approval share of the new 42-minute window
  assert.equal(pick(rows, "approval", 1, 2).budget_rule, "share");
});

test("a date pushed later gives the open stage more time (new share is later)", () => {
  const j = job({ delivery_date: ist("2027-01-12T18:00") });
  const versions = [
    { version_no: 1, changed_at: j.created_at, delivery_date: j.delivery_date },
    { version_no: 2, changed_at: ist("2027-01-11T12:00"), delivery_date: ist("2027-01-25T18:00") },
  ];
  const d2 = pick(plan(j, [], { versions }), "design", 1, 2);
  assert.equal(d2.budget_rule, "share");
  assert.ok(d2.due_at > pick(plan(j, [], { versions }), "design", 1, 1).due_at);
});