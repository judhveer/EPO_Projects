import { test } from "node:test";
import assert from "node:assert/strict";
import { jobDoneAt, deadlineOutcomes, overBudgetParts, workersNotCompletedAt } from "../../src/services/mis/generators/deadlineMisses.js";
import { missShares, buildDeadlineEvents } from "../../src/services/mis/generators/deadlineShareEvents.js";
import { NO_HOLIDAYS } from "../../src/services/mis/workingClock.js";

const ist = (s) => new Date(`${s}:00+05:30`).getTime();
const H = 3600 * 1000;
const id = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const DES = id(1), CRM = id(2), PC1 = id(3), PC2 = id(4), PM1 = id(5), PM2 = id(6), W1 = id(7), W2 = id(8), DEL = id(9);
const users = new Map([
  [DES, "Designer"], [CRM, "CRM"], [PC1, "Process Coordinator"], [PC2, "Process Coordinator"],
  [PM1, "Production Coordinator"], [PM2, "Production Coordinator"], [W1, "Production Worker"], [W2, "Production Worker"], [DEL, "Delivery"],
].map(([k, d]) => [k, { id: k, department: d }]));
const processCoordinators = [{ id: PC1, department: "Process Coordinator", active: true }, { id: PC2, department: "Process Coordinator", active: true }];
const prodCoords = (i1 = [[ist("2026-12-16T10:00"), ist("2026-12-18T19:00")]], i2 = []) => [
  { id: PM1, department: "Production Coordinator", active: true, intervals: i1 },
  { id: PM2, department: "Production Coordinator", active: true, intervals: i2 },
];
const row = (over) => ({ version_no: 1, round: 1, budget_rule: "share", ended_at: null, end_reason: null, ...over });
const sharesOf = (m) => Object.fromEntries([...m].map(([k, v]) => [k, v.share]));

// ── D1 ──
test("D1: met / missed / changed before it passed / on hold / cancelled / set after done / pending", () => {
  const h = [
    { version_no: 1, delivery_date: ist("2026-12-16T17:00"), changed_at: ist("2026-12-14T10:00") },
    { version_no: 2, delivery_date: ist("2026-12-18T17:00"), changed_at: ist("2026-12-15T10:00") }, // v1 changed before it passed
    { version_no: 3, delivery_date: ist("2026-12-20T17:00"), changed_at: ist("2026-12-19T10:00") }, // v2 missed on the 18th
  ];
  const nowMs = ist("2026-12-22T10:00");
  const out = (ctx) => deadlineOutcomes(h, { doneAt: null, cancelledAt: null, holds: [], nowMs, ...ctx }).map((o) => o.outcome);
  assert.deepEqual(out({}), ["none", "missed", "missed"]);
  assert.deepEqual(out({ doneAt: ist("2026-12-20T12:00") }), ["none", "missed", "met"]);
  assert.deepEqual(out({ holds: [{ heldAt: ist("2026-12-18T12:00"), unheldAt: ist("2026-12-19T10:00") }] }), ["none", "none", "missed"]);
  assert.deepEqual(out({ cancelledAt: ist("2026-12-18T12:00") }), ["none", "none", "none"]);
  assert.deepEqual(out({ nowMs: ist("2026-12-19T12:00") }), ["none", "missed", "pending"]);
  // a version set after the job was done (pickup date moved at Ready to Dispatch)
  assert.deepEqual(out({ doneAt: ist("2026-12-15T12:00") }), ["none", "met", "none"]);
});

test("done: shipment at Delivered, pickup at the first Ready to Dispatch", () => {
  const trail = [{ stage_name: "ready_to_dispatch", started_at: ist("2026-12-16T12:00") }, { stage_name: "delivered", started_at: ist("2026-12-17T12:00") }];
  assert.equal(jobDoneAt(trail, false), ist("2026-12-17T12:00"));
  assert.equal(jobDoneAt(trail, true), ist("2026-12-16T12:00"));
});

// ── D2 + calc doc example ──
const designRow = row({ stage: "design", clock: "designer", received_at: ist("2026-12-16T10:00"), budget_ms: 4 * H, due_at: ist("2026-12-16T15:00"), ended_at: ist("2026-12-16T18:00"), end_reason: "completed" });
const approvalRow = row({ stage: "approval", clock: "crm", received_at: ist("2026-12-16T18:00"), budget_ms: 2 * H, due_at: ist("2026-12-17T11:00"), ended_at: ist("2026-12-17T12:00"), end_reason: "completed" });
const parts = (rows, deadline, extra = {}) =>
  overBudgetParts({ versionNo: 1, deadline, rows, holds: [], designAssignments: [{ designer_id: DES, assigned_at: ist("2026-12-16T10:05"), instance: 1 }], productionAssignments: [], deliveryAssignments: [], dateHistory: [], calendar: NO_HOLIDAYS, nowMs: ist("2026-12-20T10:00"), ...extra });

test("D2 + calc doc example: designer 75% over, CRM approval 50% over → designer 0.6, CRM 0.4, Process Coordinator 0.5", () => {
  const p = parts([designRow, approvalRow], ist("2026-12-17T12:30")).parts;
  assert.deepEqual(p.map((x) => [x.kind, Math.round(x.pct * 100)]), [["design", 75], ["approval", 50]]);
  const s = sharesOf(missShares({ parts: p, notCompleted: [], directToProduction: false, crmId: CRM, processCoordinatorIds: [PC1, PC2], productionCoordinators: prodCoords() }));
  assert.equal(Math.round(s[DES] * 100), 60);
  assert.equal(Math.round(s[CRM] * 100), 40); // keeps 0.4 over the smallest 0.25
  assert.equal(s[PC1], 0.5);
  assert.equal(s[PC2], 0.5);
});

test("D2: overrun counts only until the deadline; a stage still on time at the deadline is not over", () => {
  // the design was 1 h late by a deadline at 4 PM, even though it finished at 6 PM
  const p = parts([designRow], ist("2026-12-16T16:00")).parts;
  assert.equal(Math.round(p[0].pct * 100), 25);
  assert.deepEqual(parts([designRow], ist("2026-12-16T14:00")).parts, []);
});

test("D2: a budget under 1 hour counts as 1 hour for the share", () => {
  const zero = row({ stage: "approval", clock: "crm", received_at: ist("2026-12-16T11:00"), budget_ms: 0, due_at: ist("2026-12-16T11:00") });
  const p = parts([zero], ist("2026-12-16T12:00")).parts;
  assert.equal(p[0].budgetMs, H);
  assert.equal(Math.round(p[0].pct * 100), 100);
});

// ── D3 / D4 ──
const prodRow = row({ stage: "production", clock: "production", received_at: ist("2026-12-16T10:00"), budget_ms: 6 * H, due_at: ist("2026-12-16T17:00") });
const pa = (over) => ({ stage_name: "printing", worker_id: W1, status: "completed", created_at: ist("2026-12-16T10:30"), started_at: ist("2026-12-16T10:35"), total_pause_duration_seconds: 0, completed_at: ist("2026-12-16T19:00"), cancelled_at: null, ...over });

test("D3: production overtime split into the workers' part and the waiting part", () => {
  // 5 PM due; W1 held until 7 PM (2 h), then nobody until the deadline at 9 PM (2 h)
  const p = parts([prodRow], ist("2026-12-16T21:00"), { productionAssignments: [pa({})] }).parts;
  assert.deepEqual(p.map((x) => [x.kind, x.overMs / H]), [["production_worker", 2], ["production_wait", 2]]);
  assert.deepEqual(p[0].workerIds, [W1]);
  const s = sharesOf(missShares({ parts: p, notCompleted: [], directToProduction: false, crmId: CRM, processCoordinatorIds: [PC1, PC2], productionCoordinators: prodCoords() }));
  // two equal parts: W1 0.5 (worker part), PM1 0.5 (waiting part, and 0.5 smaller of the worker part), PM2 was not checked in
  assert.equal(s[W1], 0.5);
  assert.equal(s[PM1], 0.5);
  assert.equal(s[PM2], undefined);
  assert.equal(s[PC1], 0.25);
  assert.equal(s[CRM], 0.25);
});

test("D8: no Production Coordinator checked in during the extra time → both; D11: direct-to-production → Process Coordinator 0.1", () => {
  const p = parts([prodRow], ist("2026-12-16T21:00"), { productionAssignments: [] }).parts;
  const s = sharesOf(missShares({ parts: p, notCompleted: [], directToProduction: true, crmId: CRM, processCoordinatorIds: [PC1], productionCoordinators: prodCoords([], []) }));
  assert.equal(s[PM1], 1);
  assert.equal(s[PM2], 1);
  assert.equal(s[PC1], 0.1);
  assert.equal(s[CRM], 0.25);
});

test("D4: on the stage at the miss and not completed (open, never started, suspicious Done) → 1.0; added after → nothing", () => {
  const trail = [{ stage_name: "printing", started_at: ist("2026-12-16T10:00"), ended_at: null }];
  const a = [
    pa({ worker_id: W1, status: "in_progress", completed_at: null }),
    pa({ worker_id: W2, started_at: ist("2026-12-16T11:00"), completed_at: ist("2026-12-16T11:05") }), // suspicious
    pa({ worker_id: DEL, created_at: ist("2026-12-16T22:00"), status: "assigned", started_at: null, completed_at: null }), // after the deadline
    pa({ worker_id: DES, completed_at: ist("2026-12-16T15:00") }), // completed in time
  ];
  assert.deepEqual(workersNotCompletedAt(trail, a, ist("2026-12-16T21:00")).sort(), [W1, W2].sort());
});

test("D5/D6: nobody over budget → CRM 1.0 and nobody else", () => {
  const s = sharesOf(missShares({ parts: [], notCompleted: [], directToProduction: false, crmId: CRM, processCoordinatorIds: [PC1], productionCoordinators: prodCoords() }));
  assert.deepEqual(s, { [CRM]: 1 });
});

test("D6: out for delivery at the miss — wait for the delivery person's own due; late → their part", () => {
  const h = [{ version_no: 1, delivery_date: ist("2026-12-16T17:00"), changed_at: ist("2026-12-14T10:00") }];
  const asg = { worker_id: DEL, status: "pending", created_at: ist("2026-12-16T15:00"), confirmed_at: null, overridden_at: null, override_reason: null };
  const run = (a, now) => parts([], ist("2026-12-16T17:00"), { deliveryAssignments: [a], dateHistory: h, nowMs: ist(now) });
  assert.equal(run(asg, "2026-12-16T20:00").decided, false);
  assert.deepEqual(run({ ...asg, status: "confirmed", confirmed_at: ist("2026-12-16T19:00") }, "2026-12-16T20:00"), { decided: true, parts: [] }); // in time by their rule → CRM 1.0 (D6)
  const late = run({ ...asg, status: "confirmed", confirmed_at: ist("2026-12-17T11:00") }, "2026-12-17T12:00");
  assert.equal(late.decided, true);
  assert.equal(late.parts[0].kind, "delivery");
  assert.equal(late.parts[0].deliveryWorkerId, DEL);
});

test("D12: the delivery person late → they alone get 1.0, even when earlier stages were over", () => {
  const p = [
    { kind: "design", pct: 0.75, designerId: DES, window: { from: 1, to: 2 } },
    { kind: "production_wait", pct: 0.1, window: { from: 1, to: 2 } },
    { kind: "delivery", pct: 0.9, deliveryWorkerId: DEL, window: { from: 3, to: 4 } },
  ];
  const s = sharesOf(missShares({ parts: p, notCompleted: [W1], directToProduction: false, crmId: CRM, processCoordinatorIds: [PC1], productionCoordinators: prodCoords() }));
  assert.deepEqual(s, { [DEL]: 1 });
});

test("D13: production waiting — a coordinator present earlier in the same waiting stretch is responsible too", () => {
  // budget due 5 PM on the 16th; W1 done at 11 AM on the 16th; nobody until the deadline at 9 PM on the 17th.
  // PM1 checked in only on the 16th morning-noon (before the due), PM2 only on the 17th.
  const row2 = row({ stage: "production", clock: "production", received_at: ist("2026-12-16T10:00"), budget_ms: 6 * H, due_at: ist("2026-12-16T17:00") });
  const p = parts([row2], ist("2026-12-17T21:00"), { productionAssignments: [pa({ completed_at: ist("2026-12-16T11:00") })] }).parts;
  assert.deepEqual(p.map((x) => x.kind), ["production_wait"]);
  assert.deepEqual(p[0].presenceWindows, [{ from: ist("2026-12-16T11:00"), to: ist("2026-12-17T21:00") }]);
  const coords = prodCoords([[ist("2026-12-16T11:30"), ist("2026-12-16T13:00")]], [[ist("2026-12-17T10:00"), ist("2026-12-17T19:00")]]);
  const s = sharesOf(missShares({ parts: p, notCompleted: [], directToProduction: false, crmId: CRM, processCoordinatorIds: [PC1], productionCoordinators: coords }));
  assert.equal(s[PM1], 1);
  assert.equal(s[PM2], 1);
  // a coordinator present only during an earlier stretch that ended before the due is not
  const p2 = parts([row2], ist("2026-12-17T21:00"), { productionAssignments: [pa({ created_at: ist("2026-12-16T12:00"), completed_at: ist("2026-12-17T12:00") })] }).parts;
  const wait = p2.find((x) => x.kind === "production_wait");
  assert.deepEqual(wait.presenceWindows, [{ from: ist("2026-12-17T12:00"), to: ist("2026-12-17T21:00") }]);
  const s2 = sharesOf(missShares({ parts: p2, notCompleted: [], directToProduction: false, crmId: CRM, processCoordinatorIds: [PC1], productionCoordinators: prodCoords([[ist("2026-12-16T10:00"), ist("2026-12-16T11:30")]], [[ist("2026-12-17T13:00"), ist("2026-12-17T19:00")]]) }));
  const total = p2.reduce((t, x) => t + x.pct, 0);
  assert.equal(s2[PM2], wait.pct / total); // the worker held part of the extra time, so the 1.0 is split
  assert.equal(s2[PM1], undefined);
});

// ── D10: events and items ──
test("D10: coordinators get an item for every met or missed deadline in their scope; the others only a share", () => {
  const outcomes = [
    { version_no: 1, deadline: ist("2026-12-17T12:30"), outcome: "missed", at: ist("2026-12-17T12:30") },
    { version_no: 2, deadline: ist("2026-12-19T12:30"), outcome: "met", at: ist("2026-12-19T10:00") },
  ];
  const evs = buildDeadlineEvents({
    jobNo: 12401,
    outcomes,
    missFacts: () => ({ decided: true, parts: parts([designRow, approvalRow], ist("2026-12-17T12:30")).parts, notCompleted: [] }),
    directToProduction: false,
    reachedProductionBy: (t) => t >= ist("2026-12-18T10:00"),
    crmId: CRM,
    processCoordinators,
    productionCoordinators: prodCoords(),
    usersById: users,
  });
  const v1 = Object.fromEntries(evs.filter((e) => e.version_no === 1).map((e) => [e.department, [e.items, e.failure]]));
  assert.deepEqual(v1, { Designer: [0, 0.6], CRM: [0, 0.4], "Process Coordinator": [1, 0.5] });
  const v2 = evs.filter((e) => e.version_no === 2).map((e) => [e.department, e.items, e.failure]).sort();
  // met, after the job reached production: both kinds of coordinators get an item with 0
  assert.deepEqual(v2, [["Process Coordinator", 1, 0], ["Process Coordinator", 1, 0], ["Production Coordinator", 1, 0], ["Production Coordinator", 1, 0]]);
  assert.ok(evs.every((e) => e.component === "time" && e.event_type === "deadline_share"));
});

test("a share for someone outside the MIS departments is dropped; a miss still waiting on the delivery person gives nothing yet", () => {
  const evs = buildDeadlineEvents({
    jobNo: 1,
    outcomes: [{ version_no: 1, deadline: 1, outcome: "missed", at: ist("2026-12-17T12:30") }],
    missFacts: () => ({ decided: false, parts: [], notCompleted: [] }),
    directToProduction: false,
    reachedProductionBy: () => false,
    crmId: CRM,
    processCoordinators,
    productionCoordinators: prodCoords(),
    usersById: users,
  });
  assert.deepEqual(evs, []);
  const s = missShares({ parts: [], notCompleted: [], directToProduction: false, crmId: "not-a-user", processCoordinatorIds: [], productionCoordinators: [] });
  const out = buildDeadlineEvents({
    jobNo: 1,
    outcomes: [{ version_no: 1, deadline: 1, outcome: "missed", at: ist("2026-12-17T12:30") }],
    missFacts: () => ({ decided: true, parts: [], notCompleted: [] }),
    directToProduction: false,
    reachedProductionBy: () => false,
    crmId: "not-a-user",
    processCoordinators: [],
    productionCoordinators: [],
    usersById: users,
  });
  assert.equal(s.size, 1);
  assert.deepEqual(out, []);
});