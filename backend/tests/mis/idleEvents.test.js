import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalize, intersect, subtract, withLunch, pendingIntervals, shiftIdle,
  buildWorkerIdleEvents, buildIdleHoursEvents, istMonthRange, HOUR_MS,
} from "../../src/services/mis/generators/idleEvents.js";

const ist = (s) => new Date(`${s}:00+05:30`).getTime();
const fmt = (t) => new Date(new Date(t).getTime() + 330 * 60000).toISOString().slice(0, 16).replace("T", " ");
const day = (h1, h2) => [ist(`2026-12-16T${h1}`), ist(`2026-12-16T${h2}`)];
const W = { id: "11111111-1111-4111-8111-111111111111", department: "Production Worker" };
const C1 = { id: "88888888-8888-4888-8888-888888888888", department: "Production Coordinator" };
const C2 = { id: "99999999-9999-4999-8999-999999999999", department: "Production Coordinator" };

test("interval helpers", () => {
  assert.deepEqual(normalize([[5, 7], [1, 3], [2, 4], [8, 8]]), [[1, 4], [5, 7]]);
  assert.deepEqual(intersect([[0, 10]], [[2, 4], [6, 12]]), [[2, 4], [6, 10]]);
  assert.deepEqual(subtract([[0, 10]], [[2, 4], [6, 12]]), [[0, 2], [4, 6]]);
});

test("lunch: 1 hour off the first stretch longer than 1 hour, only once", () => {
  const s = withLunch([[0, 0.5 * HOUR_MS], [HOUR_MS, 4 * HOUR_MS], [5 * HOUR_MS, 8 * HOUR_MS]]);
  assert.deepEqual(s.map((x) => [x.lunch, x.counted / HOUR_MS]), [[false, 0.5], [true, 2], [false, 3]]);
});

test("I1: pending work = open assignments minus the times their job was on hold or blocked", () => {
  const a = [
    { job_no: 1, created_at: ist("2026-12-16T10:00"), completed_at: ist("2026-12-16T15:00"), cancelled_at: null },
    { job_no: 2, created_at: ist("2026-12-16T16:00"), completed_at: null, cancelled_at: null },
  ];
  const unworkable = new Map([[1, [day("11:00", "12:00")]], [2, [day("17:00", "18:00")]]]);
  const p = pendingIntervals(a, unworkable, ist("2026-12-16T19:00"));
  assert.deepEqual(p.map(([x, y]) => `${fmt(x).slice(11)}-${fmt(y).slice(11)}`), ["10:00-11:00", "12:00-15:00", "16:00-17:00", "18:00-19:00"]);
});

test("I2–I4: two long idle stretches with work pending → one breach for the day, at the first one", () => {
  const present = day("10:00", "19:00");
  const idle = shiftIdle(present, [present], [day("10:00", "11:00"), day("14:00", "15:00")]);
  // 11–14 (3 h, lunch → 2 h counted) and 15–19 (4 h)
  assert.deepEqual(idle.workerIdle.map((s) => [fmt(s.start).slice(11), s.counted / HOUR_MS, s.lunch]), [["11:00", 2, true], ["15:00", 4, false]]);
  const evs = buildWorkerIdleEvents({ user: W, dateKey: "2026-12-16", present, checkedOut: true, idle });
  assert.equal(evs.length, 1);
  assert.equal(evs[0].failure, 1);
  assert.equal(fmt(evs[0].event_at), "2026-12-16 14:00"); // 11:00 + 2 h + lunch hour
  assert.equal(evs[0].details.breaches, 2);
  assert.equal(evs[0].component, "discipline");
});

test("I3: the lunch stretch needs 3 hours; a later stretch needs 2", () => {
  const present = day("10:00", "19:00");
  // 11:00–13:30 (2.5 h, lunch → 1.5) no breach; 15:00–17:00 exactly 2 h → breach at 17:00
  const idle = shiftIdle(present, [present], [day("10:00", "11:00"), day("13:30", "15:00"), day("17:00", "19:00")]);
  const evs = buildWorkerIdleEvents({ user: W, dateKey: "2026-12-16", present, checkedOut: true, idle });
  assert.equal(evs[0].failure, 1);
  assert.equal(fmt(evs[0].event_at), "2026-12-16 17:00");
  // 1 h 59 min is not a breach
  const idle2 = shiftIdle(present, [present], [day("10:00", "11:00"), day("13:30", "15:00"), day("16:59", "19:00")]);
  assert.equal(buildWorkerIdleEvents({ user: W, dateKey: "2026-12-16", present, checkedOut: true, idle: idle2 })[0].failure, 0);
});

test("still checked in: a breach is decided at once; no breach yet → nothing until check-out", () => {
  const present = day("10:00", "13:00"); // now = 1 PM
  const breach = shiftIdle(present, [present], []); // idle 10–13 (3 h, lunch → 2 h)
  assert.equal(buildWorkerIdleEvents({ user: W, dateKey: "2026-12-16", present, checkedOut: false, idle: breach })[0].failure, 1);
  const busy = shiftIdle(present, [present], [day("10:00", "12:30")]);
  assert.deepEqual(buildWorkerIdleEvents({ user: W, dateKey: "2026-12-16", present, checkedOut: false, idle: busy }), []);
  // after check-out: a clean day, dated at check-out
  const out = buildWorkerIdleEvents({ user: W, dateKey: "2026-12-16", present: day("10:00", "19:00"), checkedOut: true, idle: shiftIdle(day("10:00", "19:00"), [day("10:00", "19:00")], [day("10:30", "18:30")]) });
  assert.equal(out[0].failure, 0);
  assert.equal(fmt(out[0].event_at), "2026-12-16 19:00");
});

test("I4: no pending work all day → no chance for the worker (it is idle hours for the coordinators)", () => {
  const present = day("10:00", "19:00");
  const idle = shiftIdle(present, [], []);
  assert.deepEqual(buildWorkerIdleEvents({ user: W, dateKey: "2026-12-16", present, checkedOut: true, idle }), []);
  assert.equal(idle.idleHoursMs, 8 * HOUR_MS); // 9 h present, lunch hour off
});

test("I1/I6: a job on hold is not pending work: not the worker's idle, but idle hours", () => {
  const present = day("10:00", "19:00");
  const pending = pendingIntervals([{ job_no: 1, created_at: present[0], completed_at: null, cancelled_at: null }], new Map([[1, [day("10:00", "19:00")]]]), present[1]);
  const idle = shiftIdle(present, pending, []);
  assert.equal(idle.hadPending, false);
  assert.equal(idle.idleHoursMs, 8 * HOUR_MS);
});

test("I6: pending work without a timer is the worker's idle, not idle hours", () => {
  const present = day("10:00", "19:00");
  const idle = shiftIdle(present, [present], []);
  assert.equal(idle.idleHoursMs, 0);
  assert.equal(idle.workerIdle.length, 1);
});

test("I5: only Production Workers get worker-idle items", () => {
  const present = day("10:00", "19:00");
  assert.deepEqual(buildWorkerIdleEvents({ user: { ...W, department: "Delivery" }, dateKey: "2026-12-16", present, checkedOut: true, idle: shiftIdle(present, [present], []) }), []);
});

// ── idle hours ──
const fakeShift = (dateKey, hours) => {
  const s = ist(`${dateKey}T10:00`);
  return { dateKey, idle: { idleHours: [{ start: s, end: s + (hours + 1) * HOUR_MS, length: (hours + 1) * HOUR_MS, lunch: true, counted: hours * HOUR_MS }] } };
};

test("I8: over 100 idle hours in the month → breach for every coordinator, dated when 100 was passed", () => {
  // 12 shifts × 9 counted hours = 108 h; passes 100 h on the 12th shift (Dec 15) after 1 h of counting
  const shifts = ["01", "02", "03", "04", "05", "07", "08", "09", "10", "11", "12", "15"].map((d) => fakeShift(`2026-12-${d}`, 9));
  const evs = buildIdleHoursEvents({ worker: W, monthKey: "2026-12", shifts, coordinators: [C1, C2], countFromMs: null, now: new Date(ist("2026-12-16T10:00")) });
  assert.deepEqual(evs.map((e) => [e.user_id, e.failure]), [[C1.id, 1], [C2.id, 1]]);
  assert.equal(fmt(evs[0].event_at), "2026-12-15 12:00"); // 10:00 + lunch hour + 1 h
  assert.equal(evs[0].details.idle_hours, 108);
});

test("I8: under 100 hours: nothing while the month runs; 0 at the last second once it is over (kept open a day)", () => {
  const shifts = [fakeShift("2026-12-01", 9)];
  assert.deepEqual(buildIdleHoursEvents({ worker: W, monthKey: "2026-12", shifts, coordinators: [C1], countFromMs: null, now: new Date(ist("2026-12-20T10:00")) }), []);
  const evs = buildIdleHoursEvents({ worker: W, monthKey: "2026-12", shifts, coordinators: [C1], countFromMs: null, now: new Date(ist("2027-01-01T00:05")) });
  assert.equal(evs[0].failure, 0);
  assert.equal(fmt(evs[0].event_at), "2026-12-31 23:59");
  assert.equal(evs[0].appealable_until.getTime(), istMonthRange("2026-12")[1] + 24 * HOUR_MS);
});

test("idle before MIS_START_DATE does not count; no coordinator checked in → no events", () => {
  const shifts = ["01", "02", "03", "04", "05", "07", "08", "09", "10", "11", "12", "15"].map((d) => fakeShift(`2026-12-${d}`, 9));
  const evs = buildIdleHoursEvents({ worker: W, monthKey: "2026-12", shifts, coordinators: [C1], countFromMs: ist("2026-12-07T00:00"), now: new Date(ist("2027-01-01T00:05")) });
  assert.equal(evs[0].failure, 0); // only 7 shifts × 9 h = 63 h counted
  assert.deepEqual(buildIdleHoursEvents({ worker: W, monthKey: "2026-12", shifts, coordinators: [], countFromMs: null, now: new Date(ist("2027-01-01T00:05")) }), []);
});