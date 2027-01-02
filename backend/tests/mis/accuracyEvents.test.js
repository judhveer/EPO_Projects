import { test } from "node:test";
import assert from "node:assert/strict";
import { buildJobCardEditEvents, countedChanges, isEmptyValue } from "../../src/services/mis/generators/jobCardEditEvents.js";
import { buildRedesignEvents, roundDesigner } from "../../src/services/mis/generators/redesignEvents.js";
import { NO_HOLIDAYS } from "../../src/services/mis/workingClock.js";

const ist = (s) => new Date(`${s}:00+05:30`).getTime();
const id = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const CRM = id(1), CRM2 = id(2), DES = id(3), DES2 = id(4), ADMIN = id(5);
const users = new Map([
  [CRM, "CRM"], [CRM2, "CRM"], [DES, "Designer"], [DES2, "Designer"], [ADMIN, "Admin"],
].map(([k, d]) => [k, { id: k, department: d }]));

const job = (over = {}) => ({ job_no: 12401, createdAt: ist("2026-12-14T10:00"), created_by_id: CRM, delivery_location: "EPO_SHIPMENT", ...over });
let n = 0;
const log = (at, meta, over = {}) => ({ id: `log-${++n}`, action: "JobCard Updated", created_at: ist(at), performed_by_id: CRM, meta: JSON.stringify(meta), ...over });
const ch = (from, to) => ({ from, to });
const run = (logs, over = {}) =>
  buildJobCardEditEvents({ job: job(over.job), logs, dateHistory: over.dateHistory ?? [], trail: over.trail ?? [], usersById: users, calendar: NO_HOLIDAYS });
const edits = (evs) => evs.filter((e) => e.event_type === "job_card_edit");

// ── E6: items and failures ──
test("E6: one item per job card written (failure 0, at creation) for the CRM who wrote it", () => {
  const evs = run([]);
  assert.equal(evs.length, 1);
  assert.deepEqual([evs[0].event_type, evs[0].items, evs[0].failure, evs[0].user_id, evs[0].component], ["job_card_written", 1, 0, CRM, "accuracy"]);
  assert.equal(evs[0].event_at.getTime(), ist("2026-12-14T10:00"));
});

test("E6/E7: a save after 30 minutes that changes a listed field → items 0, failure 1; within 30 minutes → nothing", () => {
  const evs = run([
    log("2026-12-14T10:29", { jobCardChanges: { no_of_files: ch(1, 2) } }),
    log("2026-12-14T10:31", { jobCardChanges: { no_of_files: ch(2, 3) } }),
  ]);
  const e = edits(evs);
  assert.equal(e.length, 1);
  assert.deepEqual([e[0].items, e[0].failure, e[0].event_at.getTime()], [0, 1, ist("2026-12-14T10:31")]);
  assert.deepEqual(e[0].details.fields, ["no_of_files"]);
});

test("E6: one save is one minus however many fields; the writer gets it even when another CRM saved", () => {
  const e = edits(run([log("2026-12-15T11:00", { jobCardChanges: { client_name: ch("A", "B"), proof_date: ch("2026-12-16", "2026-12-17"), task_priority: ch("Normal", "Urgent") } }, { performed_by_id: CRM2 })]));
  assert.equal(e.length, 1);
  assert.equal(e[0].user_id, CRM);
  assert.equal(e[0].details.saved_by, CRM2);
  assert.deepEqual(e[0].details.fields.sort(), ["client_name", "proof_date", "task_priority"]);
});

test("E6: a job card written by someone outside CRM gives no events", () => {
  assert.deepEqual(run([log("2026-12-15T11:00", { jobCardChanges: { client_name: ch("A", "B") } })], { job: { created_by_id: ADMIN } }), []);
});

// ── E3: listed fields only; filling an empty field is not an edit ──
test("E3: fields outside the list (discount, GST, payment, contact, instructions...) give no minus", () => {
  const e = edits(run([log("2026-12-15T11:00", { jobCardChanges: { discount: ch(0, 10), gst_percentage: ch(12, 18), payment_status: ch("Un-paid", "Paid"), contact_number: ch("1", "2"), instructions: ch("a", "b"), order_handled_by: ch("x", "y") } })]));
  assert.deepEqual(e, []);
});

test("filling an empty field for the first time is not an edit; emptying a filled one is", () => {
  assert.deepEqual(edits(run([log("2026-12-15T11:00", { jobCardChanges: { delivery_address: ch(null, "Shillong"), outbound_sent_to: ch("", "X") } })])), []);
  const e = edits(run([log("2026-12-15T11:00", { jobCardChanges: { delivery_address: ch("Shillong", null) } })]));
  assert.equal(e.length, 1);
  assert.equal(isEmptyValue("[]"), true);
  assert.equal(isEmptyValue(0), false);
  assert.equal(isEmptyValue(false), false);
});

// ── E1: production flow ──
test("E1: ticking or unticking Direct to Production after 30 minutes is an edit", () => {
  const e = edits(run([
    log("2026-12-15T11:00", { jobCardChanges: { is_direct_to_production: ch(false, true) } }, { action: "Job marked Direct to Production" }),
    log("2026-12-15T12:00", { jobCardChanges: { is_direct_to_production: ch(true, false) } }, { action: "Job reverted to Coordinator Review" }),
  ]));
  assert.equal(e.length, 2);
});

// ── E2: items ──
test("E2: item added, item removed, or a filled item field changed → edit; filling an empty item field → not", () => {
  const c = countedChanges({ jobItemChanges: { added: [{ enquiry_for: "Poster" }], removed: [], modified: [{ changes: { unit_rate: ch("1133", "2243"), item_instructions: ch(null, "glossy") } }] } });
  assert.deepEqual([c.itemsAdded, c.itemsRemoved, c.itemFields], [1, 0, ["unit_rate"]]);
  assert.equal(edits(run([log("2026-12-15T11:00", { jobItemChanges: { added: [], removed: [{ enquiry_for: "Card" }], modified: [] } })])).length, 1);
  assert.equal(edits(run([log("2026-12-15T11:00", { jobItemChanges: { added: [], removed: [], modified: [{ changes: { item_instructions: ch("", "matte"), binding_types: ch("[]", '["Perfect"]') } }] } })])).length, 0);
});

test("rules example 12401: unit rate 1133 → 2243 two days later → edit minus for the writer", () => {
  const e = edits(run([log("2026-10-14T15:00", { jobItemChanges: { modified: [{ changes: { unit_rate: ch(1133, 2243), item_total: ch(1133, 2243) } }] } })], { job: { createdAt: ist("2026-10-12T12:36") } }));
  assert.equal(e.length, 1);
  assert.deepEqual(e[0].details.item_fields, ["item_total", "unit_rate"]);
});

// ── E5: pickup after Ready to Dispatch ──
test("E5: a pickup job's date changed after Ready to Dispatch is not an edit; other fields in that save still are", () => {
  const trail = [{ stage_name: "ready_to_dispatch", started_at: ist("2026-12-16T12:00") }];
  const pick = { delivery_location: "EPO_PICKUP" };
  assert.deepEqual(edits(run([log("2026-12-16T13:00", { jobCardChanges: { delivery_date: ch("2026-12-17T17:00", "2026-12-19T17:00") } })], { job: pick, trail })), []);
  const e = edits(run([log("2026-12-16T13:00", { jobCardChanges: { delivery_date: ch("2026-12-17T17:00", "2026-12-19T17:00"), no_of_files: ch(1, 2) } })], { job: pick, trail }));
  assert.deepEqual(e[0].details.fields, ["no_of_files"]);
  // before Ready to Dispatch, or a shipment job: the date change is an edit
  assert.equal(edits(run([log("2026-12-16T11:00", { jobCardChanges: { delivery_date: ch("2026-12-17T17:00", "2026-12-19T17:00") } })], { job: pick, trail })).length, 1);
  assert.equal(edits(run([log("2026-12-16T13:00", { jobCardChanges: { delivery_date: ch("2026-12-17T17:00", "2026-12-19T17:00") } })], { trail })).length, 1);
});

// ── E4: proof date after a forced update / unhold ──
test("E4: only the proof date, within 1 working hour after a forced update or unhold → not an edit", () => {
  const dateHistory = [{ change_type: "forced_after_deadline", changed_at: ist("2026-12-16T13:00") }];
  const proof = { jobCardChanges: { proof_date: ch("2026-12-15", "2026-12-18") } };
  // 13:00 + 1 working hour on the CRM clock (lunch 13:30–14:30 cut) = 15:00
  assert.deepEqual(edits(run([log("2026-12-16T14:55", proof)], { dateHistory })), []);
  assert.equal(edits(run([log("2026-12-16T15:05", proof)], { dateHistory })).length, 1);
  // with another listed field in the same save → still a minus
  assert.equal(edits(run([log("2026-12-16T13:30", { jobCardChanges: { ...proof.jobCardChanges, client_name: ch("A", "B") } })], { dateHistory })).length, 1);
  // after an unhold with a new date too; a plain edit of the date is no reason
  assert.deepEqual(edits(run([log("2026-12-16T13:10", proof)], { dateHistory: [{ change_type: "unhold", changed_at: ist("2026-12-16T13:00") }] })), []);
  assert.equal(edits(run([log("2026-12-16T13:10", proof)], { dateHistory: [{ change_type: "edit", changed_at: ist("2026-12-16T13:00") }] })).length, 1);
});

test("other activity log actions are not edits", () => {
  assert.deepEqual(edits(run([log("2026-12-15T11:00", { jobCardChanges: { client_name: ch("A", "B") } }, { action: "Job Cancelled" })])), []);
});

// ── R1–R3: redesign ──
const round = (over) => ({ id: `round-${over.instance}`, instance: 1, status: "approved", redesign_reason: null, redesign_designer_id: null, redesign_marked_at: null, approved_at: null, updated_at: null, ...over });
const asg = (over) => ({ designer_id: DES, status: "completed", instance: 1, assigned_at: ist("2026-12-14T10:05"), ...over });
const red = (rounds, assignments = [asg({}), asg({ instance: 2 }), asg({ instance: 3 })], appeals = []) => buildRedesignEvents({ jobNo: 12434, rounds, assignments, appeals, usersById: users });

test("R1: every round the client decided is one item for its designer; failure 1 only for a designer mistake", () => {
  const evs = red([
    round({ instance: 1, status: "changes_requested", redesign_reason: "designer_mistake", redesign_designer_id: DES, redesign_marked_at: ist("2026-12-15T12:00") }),
    round({ instance: 2, status: "changes_requested", redesign_reason: "client_changes", redesign_designer_id: DES, redesign_marked_at: ist("2026-12-15T16:00") }),
    round({ instance: 3, status: "approved", approved_at: ist("2026-12-16T11:00") }),
    round({ instance: 4, status: "pending" }),
  ]);
  assert.deepEqual(evs.map((e) => [e.details.round, e.items, e.failure, e.event_at.getTime()]), [
    [1, 1, 1, ist("2026-12-15T12:00")],
    [2, 1, 0, ist("2026-12-15T16:00")],
    [3, 1, 0, ist("2026-12-16T11:00")],
  ]);
  assert.ok(evs.every((e) => e.user_id === DES && e.component === "accuracy" && e.event_type === "design_round"));
  // a mistake can be appealed for 7 days and is tied to its round
  assert.equal(evs[0].appealable_until.getTime(), ist("2026-12-22T12:00"));
  assert.equal(evs[0].appeal_ref_id, "round-1");
  assert.equal(evs[1].appealable_until, null);
});

test("R1: designer of a round = marked designer, else the completed assignment of that round (after a transfer: the one who finished)", () => {
  assert.equal(roundDesigner(round({ redesign_designer_id: DES2 }), [asg({})]), DES2);
  assert.equal(roundDesigner(round({ instance: 2 }), [asg({ instance: 2, status: "cancelled" }), asg({ instance: 2, designer_id: DES2, assigned_at: ist("2026-12-14T12:00") })]), DES2);
  assert.equal(roundDesigner(round({ instance: 3 }), [asg({ instance: 3, status: "in_progress" })]), null);
  // no designer (or not a Designer) → no event
  assert.deepEqual(red([round({ instance: 5, approved_at: ist("2026-12-16T11:00") })]), []);
  assert.deepEqual(red([round({ instance: 1, approved_at: ist("2026-12-16T11:00"), redesign_designer_id: ADMIN })]), []);
});

test("R2: appeal accepted → failure 0 (item stays); rejected or pending → 1", () => {
  const r = [round({ instance: 1, status: "changes_requested", redesign_reason: "designer_mistake", redesign_designer_id: DES, redesign_marked_at: ist("2026-12-15T12:00") })];
  assert.deepEqual(red(r, [], [{ client_approval_id: "round-1", status: "accepted" }]).map((e) => [e.items, e.failure, e.details.appeal]), [[1, 0, "accepted"]]);
  assert.deepEqual(red(r, [], [{ client_approval_id: "round-1", status: "rejected" }]).map((e) => [e.failure, e.details.appeal]), [[1, "rejected"]]);
  assert.deepEqual(red(r, [], [{ client_approval_id: "round-1", status: "pending" }]).map((e) => e.failure), [1]);
});

test("a round saved twice (double click) counts once: the copy with an appeal, else the marked one, else the decided one", () => {
  const dup = (id, over) => round({ id, instance: 1, status: "changes_requested", redesign_designer_id: DES, redesign_marked_at: ist("2026-12-15T12:00"), ...over });
  // exact copies → one event
  assert.equal(red([dup("a", {}), dup("b", {})]).length, 1);
  // the CRM marked only one copy as a designer mistake → that one counts
  assert.deepEqual(red([dup("a", {}), dup("b", { redesign_reason: "designer_mistake" })]).map((e) => [e.failure, e.appeal_ref_id]), [[1, "b"]]);
  // the appeal was filed on the other copy → the appealed copy counts, so a pending appeal keeps the event open
  const evs = red([dup("a", { redesign_reason: "designer_mistake" }), dup("b", { redesign_reason: "designer_mistake" })], undefined, [{ client_approval_id: "a", status: "accepted" }]);
  assert.deepEqual(evs.map((e) => [e.failure, e.appeal_ref_id, e.details.appeal]), [[0, "a", "accepted"]]);
  // a pending copy next to a decided one → the decided one counts
  assert.deepEqual(red([dup("a", { status: "pending" }), dup("b", { status: "approved", approved_at: ist("2026-12-16T11:00"), redesign_marked_at: null })]).map((e) => e.details.result), ["approved"]);
});

test("R3: a round still pending (also when the job was cancelled) gives nothing", () => {
  assert.deepEqual(red([round({ instance: 1, status: "pending" })]), []);
});