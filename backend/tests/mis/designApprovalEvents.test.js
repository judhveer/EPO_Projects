import { test } from "node:test";
import assert from "node:assert/strict";
import { lateMoment, buildDesignRoundEvents, buildApprovalRoundEvents, buildJobDesignApprovalEvents } from "../../src/services/mis/generators/designApprovalEvents.js";
import { NO_HOLIDAYS } from "../../src/services/mis/workingClock.js";

const ist = (s) => new Date(`${s}:00+05:30`);
const fmt = (d) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 19).replace("T", " ");
const cal = NO_HOLIDAYS;
const H = 3600 * 1000;

const D1 = "11111111-1111-4111-8111-111111111111";
const D2 = "22222222-2222-4222-8222-222222222222";
const D3 = "33333333-3333-4333-8333-333333333333";
const CRM = "44444444-4444-4444-8444-444444444444";
const ADMIN = "55555555-5555-4555-8555-555555555555";
const users = new Map([
  [D1, { id: D1, department: "Designer" }],
  [D2, { id: D2, department: "Designer" }],
  [D3, { id: D3, department: "Designer" }],
  [CRM, { id: CRM, department: "CRM" }],
  [ADMIN, { id: ADMIN, department: "Admin" }],
]);

// Wed 16 Dec 2026, designer clock 10–7 with lunch 1:30–2:30 cut
const row = (over = {}) => ({
  job_no: 9001, stage: "design", round: 1, version_no: 1, clock: "designer", budget_rule: "share",
  received_at: ist("2026-12-16T10:00"), budget_ms: 4 * H, due_at: ist("2026-12-16T15:00"),
  ended_at: null, end_reason: null, overrun_ms: null, ...over,
});
const asg = (id, designer, at, status = "completed") => ({ id, designer_id: designer, assigned_at: ist(at), status, instance: 1 });
const design = (rows, assignments, now, holds = []) =>
  buildDesignRoundEvents({ jobNo: 9001, round: 1, rows, assignments, usersById: users, holds, calendar: cal, now: ist(now) });
const brief = (evs) => evs.map((e) => `${e.user_id.slice(0, 2)}:${e.event_type}:${e.failure}@${fmt(e.event_at).slice(5, 16)}`);

test("late moment: one working second after due; end of day rolls to the next morning; lunch is skipped", () => {
  assert.equal(fmt(lateMoment(ist("2026-12-16T12:00"), [], "designer", cal)), "2026-12-16 12:00:01");
  assert.equal(fmt(lateMoment(ist("2026-12-16T19:00"), [], "designer", cal)), "2026-12-17 10:00:01");
  assert.equal(fmt(lateMoment(ist("2026-12-16T13:30"), [], "designer", cal)), "2026-12-16 14:30:01");
  assert.equal(fmt(lateMoment(ist("2026-12-19T19:00"), [], "designer", cal)), "2026-12-21 10:00:01"); // Sat → Mon
});

test("late moment with holds: a hold running since before it means not late yet", () => {
  const due = ist("2026-12-16T12:00");
  assert.equal(lateMoment(due, [{ heldAt: ist("2026-12-16T11:00").getTime(), unheldAt: null }], "designer", cal), null);
  // hold right at due, released at 3 PM → late at 3:00:01 PM
  const at = lateMoment(due, [{ heldAt: due.getTime(), unheldAt: ist("2026-12-16T15:00").getTime() }], "designer", cal);
  assert.equal(fmt(at), "2026-12-16 15:00:01");
  // an old hold that ended before due changes nothing
  assert.equal(fmt(lateMoment(due, [{ heldAt: ist("2026-12-15T11:00").getTime(), unheldAt: ist("2026-12-15T12:00").getTime() }], "designer", cal)), "2026-12-16 12:00:01");
});

test("design on time: failure 0 at completion; late: failure 1 at the late moment (even while still working)", () => {
  assert.deepEqual(brief(design([row({ ended_at: ist("2026-12-16T14:50"), end_reason: "completed" })], [asg("a1", D1, "2026-12-16T10:05")], "2026-12-17T10:00")), ["11:design_budget:0@12-16 14:50"]);
  assert.deepEqual(brief(design([row()], [asg("a1", D1, "2026-12-16T10:05", "in_progress")], "2026-12-16T16:00")), ["11:design_budget:1@12-16 15:00"]);
  // open, not late yet: no item yet
  assert.deepEqual(design([row()], [asg("a1", D1, "2026-12-16T10:05", "in_progress")], "2026-12-16T14:00"), []);
});

test("a miss is never removed: late in version 1, on time in version 2 → still one late item", () => {
  const rows = [
    row({ ended_at: ist("2026-12-16T16:00"), end_reason: "superseded", overrun_ms: 1 * H }),
    row({ version_no: 2, received_at: ist("2026-12-16T16:00"), due_at: ist("2026-12-17T12:00"), ended_at: ist("2026-12-17T11:00"), end_reason: "completed" }),
  ];
  const evs = design(rows, [asg("a1", D1, "2026-12-16T10:05")], "2026-12-18T10:00");
  assert.deepEqual(brief(evs), ["11:design_budget:1@12-16 15:00"]);
  assert.equal(evs[0].items, 1);
  assert.equal(evs[0].version_no, 2);
});

test("cancelled before due: no item; cancelled after due: the miss stays", () => {
  assert.deepEqual(design([row({ ended_at: ist("2026-12-16T12:00"), end_reason: "cancelled" })], [asg("a1", D1, "2026-12-16T10:05", "cancelled")], "2026-12-17T10:00"), []);
  assert.deepEqual(brief(design([row({ ended_at: ist("2026-12-16T17:00"), end_reason: "cancelled" })], [asg("a1", D1, "2026-12-16T10:05", "cancelled")], "2026-12-17T10:00")), ["11:design_budget:1@12-16 15:00"]);
});

test("transfer within the first 10% of the budget: nothing for the first designer", () => {
  // budget 4 h → 10% = 24 min; handed over at 10:20
  const evs = design([row({ ended_at: ist("2026-12-16T14:00"), end_reason: "completed" })], [asg("a1", D1, "2026-12-16T10:00", "cancelled"), asg("a2", D2, "2026-12-16T10:20")], "2026-12-17T10:00");
  assert.deepEqual(brief(evs), ["22:design_budget:0@12-16 14:00"]);
});

test("transfer after 10%: failure 1 for the first designer at the transfer; the new one is judged on the time left", () => {
  const evs = design([row({ ended_at: ist("2026-12-16T14:45"), end_reason: "completed" })], [asg("a1", D1, "2026-12-16T10:00", "cancelled"), asg("a2", D2, "2026-12-16T11:00")], "2026-12-17T10:00");
  assert.deepEqual(brief(evs), ["11:design_transfer:1@12-16 11:00", "22:design_budget:0@12-16 14:45"]);
  assert.equal(evs[0].details.result, "late_transfer");
  // the new designer runs out of the time left
  const late = design([row({ ended_at: ist("2026-12-16T16:00"), end_reason: "completed", overrun_ms: 1 * H })], [asg("a1", D1, "2026-12-16T10:00", "cancelled"), asg("a2", D2, "2026-12-16T11:00")], "2026-12-17T10:00");
  assert.deepEqual(brief(late), ["11:design_transfer:1@12-16 11:00", "22:design_budget:1@12-16 15:00"]);
});

test("transferred after the round was already late: the delay stays with the first designer, the new one gets no item", () => {
  const evs = design([row({ ended_at: ist("2026-12-16T17:00"), end_reason: "completed", overrun_ms: 2 * H })], [asg("a1", D1, "2026-12-16T10:00", "cancelled"), asg("a2", D2, "2026-12-16T16:00")], "2026-12-17T10:00");
  assert.deepEqual(brief(evs), ["11:design_budget:1@12-16 15:00"]);
});

test("two transfers: the rule applies at each one", () => {
  const evs = design(
    [row({ ended_at: ist("2026-12-16T14:55"), end_reason: "completed" })],
    [asg("a1", D1, "2026-12-16T10:00", "cancelled"), asg("a2", D2, "2026-12-16T10:10", "cancelled"), asg("a3", D3, "2026-12-16T12:00")],
    "2026-12-17T10:00",
  );
  // D1 within 10% (10 min) → nothing; D2 handed over at 12:00 (2 h used) → minus; D3 finished in time → credit
  assert.deepEqual(brief(evs), ["22:design_transfer:1@12-16 12:00", "33:design_budget:0@12-16 14:55"]);
});

test("no designer present: a miss before anyone was assigned belongs to nobody", () => {
  assert.deepEqual(design([row({ ended_at: ist("2026-12-16T17:00"), end_reason: "completed", overrun_ms: 2 * H })], [asg("a1", D1, "2026-12-16T16:00")], "2026-12-17T10:00"), []);
  // ...but a new date gave time again and the designer finished in it: on-time credit
  const rows = [
    row({ ended_at: ist("2026-12-16T16:00"), end_reason: "superseded", overrun_ms: 1 * H }),
    row({ version_no: 2, received_at: ist("2026-12-16T16:00"), due_at: ist("2026-12-17T12:00"), ended_at: ist("2026-12-17T11:00"), end_reason: "completed" }),
  ];
  assert.deepEqual(brief(design(rows, [asg("a1", D1, "2026-12-16T15:30")], "2026-12-18T10:00")), ["11:design_budget:0@12-17 11:00"]);
});

test("a new version gives time again, and the designer misses that one too: minus at the second miss", () => {
  const rows = [
    row({ ended_at: ist("2026-12-16T16:00"), end_reason: "superseded", overrun_ms: 1 * H }),
    row({ version_no: 2, received_at: ist("2026-12-16T16:00"), due_at: ist("2026-12-17T12:00"), ended_at: ist("2026-12-17T15:00"), end_reason: "completed", overrun_ms: 2 * H }),
  ];
  assert.deepEqual(brief(design(rows, [asg("a1", D1, "2026-12-16T15:30")], "2026-12-18T10:00")), ["11:design_budget:1@12-17 12:00"]);
});

test("job on hold since before the due time: not late", () => {
  const holds = [{ heldAt: ist("2026-12-16T12:00").getTime(), unheldAt: null }];
  assert.deepEqual(design([row()], [asg("a1", D1, "2026-12-16T10:05", "in_progress")], "2026-12-17T16:00", holds), []);
});

test("only Designer-department users get design events", () => {
  assert.deepEqual(design([row({ ended_at: ist("2026-12-16T14:00"), end_reason: "completed" })], [asg("a1", ADMIN, "2026-12-16T10:05")], "2026-12-17T10:00"), []);
});

test("approval: one item per round for the handling CRM; late = 1, on time = 0", () => {
  const ap = (over) => row({ stage: "approval", clock: "crm", budget_ms: 1 * H, due_at: ist("2026-12-16T11:00"), ...over });
  const run = (rows, crm, now) => buildApprovalRoundEvents({ jobNo: 9001, round: 1, rows, crm, holds: [], calendar: cal, now: ist(now) });
  assert.deepEqual(brief(run([ap({ ended_at: ist("2026-12-16T10:50"), end_reason: "completed" })], users.get(CRM), "2026-12-17T10:00")), ["44:approval_budget:0@12-16 10:50"]);
  assert.deepEqual(brief(run([ap({ ended_at: ist("2026-12-16T12:00"), end_reason: "completed", overrun_ms: 1 * H })], users.get(CRM), "2026-12-17T10:00")), ["44:approval_budget:1@12-16 11:00"]);
  assert.deepEqual(run([ap({})], null, "2026-12-17T10:00"), []); // no handling CRM
  assert.deepEqual(run([ap({})], users.get(ADMIN), "2026-12-17T10:00"), []); // not a CRM
  // the key carries the CRM, so a change of handling CRM voids the old event and writes a new one
  assert.match(run([ap({})], users.get(CRM), "2026-12-17T10:00")[0].event_key, new RegExp(`^job:9001:approval:r1:${CRM}$`));
});

test("whole job: rounds are grouped by stage and round; assignments matched by instance", () => {
  const rows = [
    row({ ended_at: ist("2026-12-16T12:00"), end_reason: "completed" }),
    row({ stage: "approval", clock: "crm", received_at: ist("2026-12-16T12:00"), due_at: ist("2026-12-16T13:00"), ended_at: ist("2026-12-16T12:30"), end_reason: "completed" }),
    row({ round: 2, received_at: ist("2026-12-16T12:30"), due_at: ist("2026-12-16T16:30"), ended_at: ist("2026-12-16T17:00"), end_reason: "completed", budget_rule: "redesign_4h", overrun_ms: 30 * 60000 }),
  ];
  const assignments = [asg("a1", D1, "2026-12-16T10:05"), { ...asg("a2", D2, "2026-12-16T12:31"), instance: 2 }];
  const out = buildJobDesignApprovalEvents({ job: { job_no: 9001, order_handled_by_id: CRM }, budgetRows: rows, assignments, usersById: users, holdRows: [], calendar: cal, now: ist("2026-12-17T10:00") });
  assert.deepEqual(brief(out.design), ["11:design_budget:0@12-16 12:00", "22:design_budget:1@12-16 16:30"]);
  assert.deepEqual(brief(out.approval), ["44:approval_budget:0@12-16 12:30"]);
  assert.ok(out.design.every((e) => e.scope_key === "job:9001:design"));
});