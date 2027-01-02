import { test } from "node:test";
import assert from "node:assert/strict";
import { buildJobBonuses, jobOnTimeAt, rowOver, idleDaysByWorker, BONUS_POINTS } from "../../src/services/mis/generators/jobBonusEvents.js";
import { validateBonusSpec, bonusScopeNeedsSync, sameBonus } from "../../src/services/mis/bonusRules.js";

const ist = (s) => new Date(`${s}:00+05:30`).getTime();
const id = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const CRM = id(1), DES = id(2), DES2 = id(3), PC1 = id(4), PC2 = id(5), PM1 = id(6), W1 = id(7), W2 = id(8), DEL = id(9), ACC = id("a"), ACC2 = id("b"), PM2 = id("c");
const users = new Map(
  [
    [CRM, "CRM"], [DES, "Designer"], [DES2, "Designer"], [PC1, "Process Coordinator"], [PC2, "Process Coordinator"], [PM1, "Production Coordinator"], [PM2, "Production Coordinator"],
    [W1, "Production Worker"], [W2, "Production Worker"], [DEL, "Delivery"], [ACC, "Accounts"], [ACC2, "Accounts"],
  ].map(([k, d]) => [k, { id: k, department: d, active: k !== PM2 }]),
);
const NOW = ist("2026-12-28T10:00");

const row = (stage, due, end, over = {}) => ({ stage, version_no: 1, round: 1, due_at: ist(due), ended_at: end ? ist(end) : null, end_reason: end ? "completed" : null, overrun_ms: 0, ...over });
const ROWS = [
  row("design", "2026-12-15T15:00", "2026-12-15T13:00"),
  row("approval", "2026-12-15T18:00", "2026-12-15T17:00"),
  row("production", "2026-12-17T18:00", "2026-12-17T12:00"),
  row("dispatch", "2026-12-17T21:00", "2026-12-17T13:00"),
];
const facts = (over = {}) => ({
  job: { job_no: 12401, status: "delivered", execution_location: "In-Bound", delivery_location: "EPO_SHIPMENT", is_direct_to_production: false, order_handled_by_id: CRM, bill_created: "yes", bill_created_at: ist("2026-12-16T12:00"), payment_status: "Un-paid", ...over.job },
  history: over.history ?? [{ version_no: 1, delivery_date: ist("2026-12-18T17:00"), changed_at: ist("2026-12-14T10:00") }],
  trail: over.trail ?? [
    { stage_name: "ready_for_production", started_at: ist("2026-12-15T17:00") },
    { stage_name: "ready_to_dispatch", started_at: ist("2026-12-17T12:00") },
    { stage_name: "delivered", started_at: ist("2026-12-18T11:00") },
  ],
  holds: [],
  rows: over.rows ?? ROWS,
  designAssignments: over.designAssignments ?? [{ id: "da1", designer_id: DES, status: "completed", instance: 1, assigned_at: ist("2026-12-15T10:05") }],
  productionAssignments: over.productionAssignments ?? [
    { id: "pa1", stage_name: "printing", worker_id: W1, status: "completed", rework_round: 0, created_at: ist("2026-12-16T10:00"), started_at: ist("2026-12-16T10:05"), completed_at: ist("2026-12-16T14:00"), cancelled_at: null, total_pause_duration_seconds: 0 },
  ],
  deliveryAssignments: over.deliveryAssignments ?? [{ worker_id: DEL, status: "confirmed" }],
  ledger: over.ledger ?? [],
  idleDays: over.idleDays ?? new Map(),
  usersById: users,
  nowMs: NOW,
});
const of = (bonuses, type) => Object.fromEntries(bonuses.filter((b) => b.bonus_type === type).map((b) => [b.user_id, b.points]));

// ── J1 / J3 ──
test("J1/J3: job on time → 2 points for everyone who acted, 3 for every active coordinator, CRM and Accounts only with the bill on time", () => {
  const b = buildJobBonuses(facts());
  assert.deepEqual(of(b, "job_on_time"), { [DES]: 2, [W1]: 2, [DEL]: 2, [PC1]: 3, [PC2]: 3, [PM1]: 3, [CRM]: 2, [ACC]: 2, [ACC2]: 2 });
  const j = b.find((x) => x.bonus_type === "job_on_time" && x.user_id === DES);
  assert.equal(j.awarded_at.getTime(), ist("2026-12-18T11:00"));
  assert.equal(j.bonus_key, `job:12401:bonus:job_on_time:${DES}`);
  // CRM / Accounts: at the later of the delivery and the bill
  const late = buildJobBonuses(facts({ job: { bill_created_at: ist("2026-12-18T12:00") } }));
  assert.equal(late.find((x) => x.user_id === ACC && x.bonus_type === "job_on_time").awarded_at.getTime(), ist("2026-12-18T12:00"));
});

test("J1: done after the first deadline, any stage over budget, or cancelled → no job bonus for anyone", () => {
  assert.deepEqual(of(buildJobBonuses(facts({ history: [{ version_no: 1, delivery_date: ist("2026-12-18T10:00"), changed_at: ist("2026-12-14T10:00") }] })), "job_on_time"), {});
  // a later date does not help: the first deadline counts
  assert.deepEqual(of(buildJobBonuses(facts({ history: [{ version_no: 1, delivery_date: ist("2026-12-18T10:00"), changed_at: ist("2026-12-14T10:00") }, { version_no: 2, delivery_date: ist("2026-12-20T10:00"), changed_at: ist("2026-12-16T10:00") }] })), "job_on_time"), {});
  const overRows = [...ROWS.slice(0, 2), row("production", "2026-12-17T10:00", "2026-12-17T12:00", { overrun_ms: 7200000 }), ROWS[3]];
  assert.deepEqual(of(buildJobBonuses(facts({ rows: overRows })), "job_on_time"), {});
  assert.deepEqual(of(buildJobBonuses(facts({ job: { status: "cancelled" } })), "job_on_time"), {});
  assert.equal(rowOver(row("design", "2026-12-15T15:00", null), NOW), true);
});

test("J1: a pickup job is done at Ready to Dispatch", () => {
  const f = facts({ job: { delivery_location: "EPO_PICKUP" }, history: [{ version_no: 1, delivery_date: ist("2026-12-17T15:00"), changed_at: ist("2026-12-14T10:00") }], rows: ROWS.slice(0, 3), deliveryAssignments: [] });
  assert.equal(jobOnTimeAt({ job: f.job, history: f.history, trail: f.trail, holds: [], rows: f.rows, nowMs: NOW }), ist("2026-12-17T12:00"));
});

test("J2: Out-Bound jobs get no job bonus (the EPO bonus still counts)", () => {
  const b = buildJobBonuses(facts({ job: { execution_location: "Out-Bound" }, rows: ROWS.slice(0, 2), productionAssignments: [] }));
  assert.deepEqual(of(b, "job_on_time"), {});
  assert.deepEqual(of(b, "epo_on_time"), { [PC1]: 1, [PC2]: 1 });
});

test("J3: complimentary → the CRM still gets it, Accounts do not; a bill made late → neither; an inactive coordinator gets nothing", () => {
  const comp = of(buildJobBonuses(facts({ job: { bill_created: "complimentary", bill_created_at: null, payment_status: "Complimentary" } })), "job_on_time");
  assert.equal(comp[CRM], 2);
  assert.equal(comp[ACC], undefined);
  const lateBill = of(buildJobBonuses(facts({ job: { bill_created_at: ist("2026-12-19T12:00") } })), "job_on_time");
  assert.equal(lateBill[CRM], undefined);
  assert.equal(lateBill[ACC], undefined);
  assert.equal(lateBill[DES], 2);
  assert.equal(comp[PM2], undefined);
});

test("J3: direct-to-production job that never reached production gives no Production Coordinator bonus; a force-complete is not a Done", () => {
  const b = of(buildJobBonuses(facts({ trail: [{ stage_name: "delivered", started_at: ist("2026-12-18T11:00") }], productionAssignments: [], rows: ROWS.slice(0, 2) })), "job_on_time");
  assert.equal(b[PM1], undefined);
  const fc = of(buildJobBonuses(facts({ productionAssignments: [{ id: "x", stage_name: "printing", worker_id: W2, status: "force_completed", rework_round: 0, created_at: ist("2026-12-16T10:00"), completed_at: ist("2026-12-16T12:00") }] })), "job_on_time");
  assert.equal(fc[W2], undefined);
});

// ── J4 ──
test("J4: an error cancels the job bonus only for the person who made it", () => {
  const ledger = [
    { event_type: "job_card_edit", user_id: CRM, failure: 1 },
    { event_type: "handoff_next_stage", user_id: PM1, failure: 1 },
    { event_type: "handoff_next_stage", user_id: PM2, failure: 0 },
    { event_type: "production_done", user_id: W1, failure: 1 },
  ];
  const b = of(buildJobBonuses(facts({ ledger })), "job_on_time");
  assert.equal(b[CRM], undefined);
  assert.equal(b[PM1], undefined);
  assert.equal(b[W1], undefined);
  assert.equal(b[DES], 2);
  assert.equal(b[ACC], 2);
  assert.equal(of(buildJobBonuses(facts({ ledger: [{ event_type: "forced_date_update", user_id: CRM, failure: 1 }] })), "job_on_time")[CRM], undefined);
});

test("J4: an idle breach cancels the worker's bonus only for jobs with an assignment open that day", () => {
  assert.equal(of(buildJobBonuses(facts({ idleDays: new Map([[W1, ["2026-12-16"]]]) })), "job_on_time")[W1], undefined);
  assert.equal(of(buildJobBonuses(facts({ idleDays: new Map([[W1, ["2026-12-20"]]]) })), "job_on_time")[W1], 2);
  const days = idleDaysByWorker([
    { event_type: "worker_idle", user_id: W1, failure: 1, scope_key: `idle:${W1}:2026-12-16`, event_at: new Date(ist("2026-12-17T01:00")) },
    { event_type: "worker_idle", user_id: W2, failure: 0, scope_key: `idle:${W2}:2026-12-16`, event_at: new Date(ist("2026-12-16T18:00")) },
  ]);
  assert.deepEqual([...days], [[W1, ["2026-12-16"]]]); // the shift day, even for an overnight breach
});

// ── J5 / J6 ──
test("J5/J6: EPO and MM on time → 1 point for every active coordinator, at the end of their last stage", () => {
  const b = buildJobBonuses(facts());
  assert.deepEqual(of(b, "epo_on_time"), { [PC1]: 1, [PC2]: 1 });
  assert.equal(b.find((x) => x.bonus_type === "epo_on_time").awarded_at.getTime(), ist("2026-12-15T17:00"));
  assert.deepEqual(of(b, "mm_on_time"), { [PM1]: 1 });
  assert.equal(b.find((x) => x.bonus_type === "mm_on_time").awarded_at.getTime(), ist("2026-12-17T13:00"));
});

test("J5/J6: one late row anywhere (also a superseded one), a direct-to-production job, or a shipment without its dispatch row → no bonus", () => {
  const lateDesign = [row("design", "2026-12-15T12:00", "2026-12-15T13:00", { end_reason: "superseded", overrun_ms: 3600000 }), ...ROWS];
  assert.deepEqual(of(buildJobBonuses(facts({ rows: lateDesign })), "epo_on_time"), {});
  assert.deepEqual(of(buildJobBonuses(facts({ job: { is_direct_to_production: true } })), "epo_on_time"), {});
  assert.deepEqual(of(buildJobBonuses(facts({ rows: ROWS.slice(0, 3) })), "mm_on_time"), {});
  // pickup: production alone is enough
  assert.deepEqual(of(buildJobBonuses(facts({ job: { delivery_location: "EPO_PICKUP" }, rows: ROWS.slice(0, 3) })), "mm_on_time"), { [PM1]: 1 });
  // still running → nothing yet
  assert.deepEqual(of(buildJobBonuses(facts({ rows: [...ROWS.slice(0, 3), row("dispatch", "2026-12-29T21:00", null)] })), "mm_on_time"), {});
});

// ── J7 / J8 ──
test("J7: payment on time → 1 point for the CRM at paid_at; J8: transferred round finished in time → 2 points", () => {
  const ledger = [
    { event_type: "payment", user_id: CRM, failure: 0, event_at: new Date(ist("2026-12-20T12:00")) },
    { event_type: "design_budget", user_id: DES2, failure: 0, event_at: new Date(ist("2026-12-15T13:00")), details: { assignment_id: "da2", round: 1 } },
    { event_type: "design_budget", user_id: DES, failure: 0, event_at: new Date(ist("2026-12-15T13:00")), details: { assignment_id: "da1", round: 1 } },
  ];
  const designAssignments = [
    { id: "da1", designer_id: DES, status: "cancelled", instance: 1, assigned_at: ist("2026-12-15T10:05") },
    { id: "da2", designer_id: DES2, status: "completed", instance: 1, assigned_at: ist("2026-12-15T11:00") },
  ];
  const b = buildJobBonuses(facts({ ledger, designAssignments }));
  assert.deepEqual(of(b, "payment_on_time"), { [CRM]: 1 });
  assert.equal(b.find((x) => x.bonus_type === "payment_on_time").awarded_at.getTime(), ist("2026-12-20T12:00"));
  assert.deepEqual(of(b, "design_transfer_on_time"), { [DES2]: 2 }); // the first designer received nothing by transfer
  assert.deepEqual(of(buildJobBonuses(facts({ ledger: [{ ...ledger[0], failure: 1 }] })), "payment_on_time"), {});
});

// ── J9 / J10 ──
test("J9: QC defect report → 2 points (not when suspicious); J10: newly added for rework → 1 point", () => {
  const pa = (over) => ({ stage_name: "printing", rework_round: 0, created_at: ist("2026-12-16T10:00"), started_at: ist("2026-12-16T10:05"), completed_at: ist("2026-12-16T14:00"), cancelled_at: null, total_pause_duration_seconds: 0, status: "completed", ...over });
  const productionAssignments = [
    pa({ id: "p1", worker_id: W1 }),
    pa({ id: "q1", worker_id: W2, stage_name: "quality_check", status: "defect_reported", started_at: ist("2026-12-16T15:00"), completed_at: ist("2026-12-16T15:30") }),
    pa({ id: "p2", worker_id: W1, rework_round: 1, started_at: ist("2026-12-16T16:00"), completed_at: ist("2026-12-16T18:00") }),
    pa({ id: "p3", worker_id: W2, rework_round: 1, started_at: ist("2026-12-16T16:00"), completed_at: ist("2026-12-16T18:00") }),
    pa({ id: "q2", worker_id: W1, stage_name: "quality_check", status: "defect_reported", started_at: ist("2026-12-16T19:00"), completed_at: ist("2026-12-16T19:03") }),
  ];
  const b = buildJobBonuses(facts({ productionAssignments }));
  assert.deepEqual(b.filter((x) => x.bonus_type === "qc_defect_caught").map((x) => [x.user_id, x.points, x.details.assignment_id]), [[W2, BONUS_POINTS.qcDefect, "q1"]]);
  // W1 was on printing in the checked round → no rework bonus; W2 was not → 1 point
  assert.deepEqual(b.filter((x) => x.bonus_type === "rework_added").map((x) => [x.user_id, x.points, x.details.assignment_id]), [[W2, 1, "p3"]]);
});

// ── T1: the bonus ledger rules ──
test("T1: bonus specs are checked; points never negative or zero", () => {
  const ok = { bonus_key: "k", scope_key: "s", user_id: CRM, department: "CRM", bonus_type: "job_on_time", points: 2, awarded_at: new Date(), job_no: 1, details: {} };
  assert.doesNotThrow(() => validateBonusSpec(ok));
  assert.throws(() => validateBonusSpec({ ...ok, points: 0 }), /points/);
  assert.throws(() => validateBonusSpec({ ...ok, points: -2 }), /points/);
  assert.throws(() => validateBonusSpec({ ...ok, department: "Admin" }), /not covered/);
  assert.throws(() => validateBonusSpec({ ...ok, awarded_at: "nope" }), /awarded_at/);
});

test("T1: precheck — locked weeks never change; an open week with a new or changed bonus needs a sync", () => {
  const b = { bonus_key: "k", scope_key: "s", user_id: CRM, department: "CRM", bonus_type: "job_on_time", points: 2, awarded_at: new Date(ist("2026-12-16T12:00")), job_no: 1, details: { a: 1 } };
  const rowOf = (x, status = "active") => ({ ...x, status, awarded_at: x.awarded_at, points: String(x.points) });
  const inWeek = new Date(ist("2026-12-18T12:00"));
  const nextWeek = new Date(ist("2026-12-22T12:00"));
  assert.equal(sameBonus(rowOf(b), b), true);
  assert.equal(bonusScopeNeedsSync([], [b], inWeek), true);
  assert.equal(bonusScopeNeedsSync([], [b], nextWeek), false); // its week has ended
  assert.equal(bonusScopeNeedsSync([rowOf(b)], [b], inWeek), false);
  assert.equal(bonusScopeNeedsSync([rowOf(b)], [{ ...b, points: 3 }], inWeek), true);
  assert.equal(bonusScopeNeedsSync([rowOf(b)], [], inWeek), true); // to void it
  assert.equal(bonusScopeNeedsSync([rowOf(b)], [], nextWeek), false); // never goes down once the week has ended
});