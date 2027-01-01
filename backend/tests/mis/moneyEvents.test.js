import { test } from "node:test";
import assert from "node:assert/strict";
import { billOutcomes, buildMoneyEvents, paymentDueAt, addIstMonths, isComplimentary } from "../../src/services/mis/generators/moneyEvents.js";

const ist = (s) => new Date(`${s}:00+05:30`).getTime();
const id = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const CRM = id(1), ACC1 = id(2), ACC2 = id(3), ADMIN = id(4);
const users = new Map([[CRM, "CRM"], [ACC1, "Accounts"], [ACC2, "Accounts"], [ADMIN, "Admin"]].map(([k, d]) => [k, { id: k, department: d }]));
const accountsUsers = [{ id: ACC1, department: "Accounts", active: true }, { id: ACC2, department: "Accounts", active: true }];

const v = (n, date, changed) => ({ version_no: n, delivery_date: ist(date), changed_at: ist(changed) });
const H = [v(1, "2026-12-16T17:00", "2026-12-14T10:00"), v(2, "2026-12-18T17:00", "2026-12-17T10:00"), v(3, "2026-12-21T17:00", "2026-12-19T10:00")];
const NOW = ist("2026-12-28T10:00");
const out = (ctx) => billOutcomes(ctx.history ?? H, { billAt: null, cancelledAt: null, holds: [], nowMs: NOW, ...ctx }).map((o) => `v${o.version_no}:${o.result}`);

// ── B1 ──
test("B1: bill made in time for the first date → one on-time item at the bill; later versions give nothing", () => {
  assert.deepEqual(out({ billAt: ist("2026-12-15T12:00") }), ["v1:on_time"]);
});

test("B1: each version passed without a bill is a separate minus; a bill made after a miss gets no credit", () => {
  assert.deepEqual(out({}), ["v1:missed", "v2:missed", "v3:missed"]);
  // bill made before the 2nd date, after the 1st was missed → no credit, no minus for v2
  assert.deepEqual(out({ billAt: ist("2026-12-18T12:00") }), ["v1:missed"]);
  // bill made while v2 was in effect but after its deadline → v2 is a miss too
  assert.deepEqual(out({ billAt: ist("2026-12-18T18:00") }), ["v1:missed", "v2:missed"]);
});

test("B1: a date changed before it passed, on hold at the deadline, or cancelled before it → nothing for that version", () => {
  const changedEarly = [v(1, "2026-12-16T17:00", "2026-12-14T10:00"), v(2, "2026-12-18T17:00", "2026-12-15T10:00")];
  assert.deepEqual(out({ history: changedEarly, billAt: ist("2026-12-17T12:00") }), ["v2:on_time"]);
  assert.deepEqual(out({ holds: [{ heldAt: ist("2026-12-16T12:00"), unheldAt: ist("2026-12-17T09:00") }] }), ["v2:missed", "v3:missed"]);
  assert.deepEqual(out({ cancelledAt: ist("2026-12-18T12:00") }), ["v1:missed"]);
  // a deadline still ahead gives nothing yet
  assert.deepEqual(out({ nowMs: ist("2026-12-18T12:00") }), ["v1:missed"]);
});

// ── B2 ──
const job = (over = {}) => ({ job_no: 12434, client_type: "Pvt", delivery_date: ist("2026-12-16T17:00"), bill_created: "no", bill_created_at: null, payment_status: "Un-paid", paid_at: null, order_handled_by_id: CRM, status: "in_production", ...over });
const build = (over = {}) => buildMoneyEvents({ job: job(over.job), history: over.history ?? [H[0]], holds: [], cancelledAt: over.cancelledAt ?? null, deliveredAt: over.deliveredAt ?? null, accountsUsers: over.accountsUsers ?? accountsUsers, usersById: users, nowMs: over.nowMs ?? NOW });

test("B2: the handling CRM and every active Accounts user share the bill result, whoever made the bill", () => {
  const evs = build({ job: { bill_created: "yes", bill_created_at: ist("2026-12-15T12:00") } });
  assert.deepEqual(evs.map((e) => [e.department, e.items, e.failure, e.component, e.event_type]).sort(), [["Accounts", 1, 0, "money", "bill"], ["Accounts", 1, 0, "money", "bill"], ["CRM", 1, 0, "money", "bill"]]);
  const late = build({});
  assert.ok(late.filter((e) => e.event_type === "bill").every((e) => e.failure === 1 && e.event_at.getTime() === ist("2026-12-16T17:00")));
  // an inactive Accounts user gets nothing; no handling CRM → Accounts only
  assert.equal(build({ accountsUsers: [accountsUsers[0], { ...accountsUsers[1], active: false }] }).filter((e) => e.department === "Accounts").length, 1);
  assert.deepEqual(build({ job: { order_handled_by_id: null } }).map((e) => e.department).sort(), ["Accounts", "Accounts"]);
  assert.deepEqual(build({ job: { order_handled_by_id: ADMIN } }).map((e) => e.department).sort(), ["Accounts", "Accounts"]);
});

// ── B4 ──
test("B4: complimentary jobs give no bill or payment events", () => {
  assert.equal(isComplimentary(job({ bill_created: "complimentary" })), true);
  assert.deepEqual(build({ job: { bill_created: "complimentary", payment_status: "Complimentary" } }), []);
  assert.deepEqual(build({ job: { payment_status: "Complimentary" }, deliveredAt: ist("2026-12-16T12:00") }), []);
});

// ── P1 ──
test("P1: due = later of the delivery date and the delivery, + 7×24 h (Pvt/Other) or + 3 calendar months (Govt/Institution)", () => {
  assert.equal(paymentDueAt({ clientType: "Pvt", deliveryDate: ist("2026-12-16T17:00"), deliveredAt: ist("2026-12-15T12:00") }), ist("2026-12-23T17:00"));
  assert.equal(paymentDueAt({ clientType: "Other", deliveryDate: ist("2026-12-16T17:00"), deliveredAt: ist("2026-12-18T12:00") }), ist("2026-12-25T12:00"));
  assert.equal(paymentDueAt({ clientType: "Govt", deliveryDate: ist("2026-12-16T17:00"), deliveredAt: ist("2026-12-15T12:00") }), ist("2027-03-16T17:00"));
  assert.equal(paymentDueAt({ clientType: "Institution", deliveryDate: ist("2027-01-31T17:00"), deliveredAt: ist("2027-01-30T12:00") }), ist("2027-04-30T17:00"));
  assert.equal(addIstMonths(ist("2026-11-30T23:30"), 3), ist("2027-02-28T23:30"));
  assert.equal(paymentDueAt({ clientType: "Pvt", deliveryDate: ist("2026-12-16T17:00"), deliveredAt: null }), null);
});

// ── P2 / P3 ──
test("P2: paid by the due time → 0 at paid_at; not paid by then → 1 at the due time; Half Paid is not paid", () => {
  const delivered = ist("2026-12-16T12:00"); // due 23 Dec 5 PM
  const pay = (jobOver, nowMs = NOW) => build({ job: { bill_created: "yes", bill_created_at: ist("2026-12-15T12:00"), ...jobOver }, deliveredAt: delivered, nowMs }).filter((e) => e.event_type === "payment");
  assert.deepEqual(pay({ payment_status: "Paid", paid_at: ist("2026-12-23T16:59") }).map((e) => [e.user_id, e.failure, e.event_at.getTime()]), [[CRM, 0, ist("2026-12-23T16:59")]]);
  assert.deepEqual(pay({ payment_status: "Paid", paid_at: ist("2026-12-23T17:01") }).map((e) => [e.failure, e.event_at.getTime()]), [[1, ist("2026-12-23T17:00")]]);
  assert.deepEqual(pay({ payment_status: "Half Paid" }).map((e) => e.failure), [1]);
  // before the due time and not paid → nothing yet
  assert.deepEqual(pay({}, ist("2026-12-23T16:00")), []);
  // Accounts never get a payment item
  assert.ok(pay({}).every((e) => e.department === "CRM"));
});

test("P2: paid before delivery → on time at once; not delivered and not paid → nothing", () => {
  const evs = build({ job: { bill_created: "yes", bill_created_at: ist("2026-12-15T12:00"), payment_status: "Paid", paid_at: ist("2026-12-15T13:00") } }).filter((e) => e.event_type === "payment");
  assert.deepEqual(evs.map((e) => [e.failure, e.event_at.getTime()]), [[0, ist("2026-12-15T13:00")]]);
  assert.deepEqual(build({ job: { bill_created: "yes", bill_created_at: ist("2026-12-15T12:00") } }).filter((e) => e.event_type === "payment"), []);
});

test("P3: cancelled jobs get no payment item (a bill miss before the cancel stays)", () => {
  const evs = build({ job: { status: "cancelled" }, cancelledAt: ist("2026-12-17T12:00"), deliveredAt: null });
  assert.deepEqual(evs.map((e) => e.event_type), ["bill", "bill", "bill"]);
});

test("rules example 12434: bill made on 24 Oct after the deadline → minus for Saphi and Accounts; Paid on 24 Oct → plus for Saphi", () => {
  const evs = buildMoneyEvents({
    job: job({ client_type: "Pvt", delivery_date: ist("2026-10-22T17:00"), bill_created: "yes", bill_created_at: ist("2026-10-24T12:00"), payment_status: "Paid", paid_at: ist("2026-10-24T12:05") }),
    history: [v(1, "2026-10-22T17:00", "2026-10-14T11:00")],
    holds: [],
    cancelledAt: null,
    deliveredAt: ist("2026-10-24T11:00"),
    accountsUsers,
    usersById: users,
    nowMs: ist("2026-11-05T10:00"),
  });
  assert.deepEqual(evs.map((e) => [e.event_type, e.department, e.failure]).sort(), [["bill", "Accounts", 1], ["bill", "Accounts", 1], ["bill", "CRM", 1], ["payment", "CRM", 0]]);
});