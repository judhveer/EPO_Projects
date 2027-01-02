import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ledgerComponents, volumeRate, weightedScore, personScore, departmentScore, eligibility, workOf, median, DEPARTMENT_WEIGHTS, round1,
} from "../../src/services/mis/scoreCalculator.js";
import { periodRange } from "../../src/services/mis/scoreCalculator.service.js";

const H = 3600 * 1000;
const ev = (component, items, failure) => ({ component, items, failure });
/** n events of one item each, `late` of them failed (failure 1). */
const many = (component, n, late, failure = 1) => Array.from({ length: n }, (_, i) => ev(component, 1, i < late ? failure : 0));
/** attendance: n working days carrying `penalty` day-penalties in total (at most 0.5 a day). */
const att = (n, penalty) => {
  let left = penalty;
  return Array.from({ length: n }, () => {
    const p = Math.min(0.5, left);
    left -= p;
    return ev("attendance", 1, p);
  });
};

test("weights: every department's weights add up to 100", () => {
  for (const [d, w] of Object.entries(DEPARTMENT_WEIGHTS)) assert.equal(Object.values(w).reduce((a, b) => a + b, 0), 100, d);
});

// ── calc doc section 10 examples ──
test("calc doc: Wanhun (Designer) 80.0 / 63.8 / 65.6, accuracy no data → 71.9", () => {
  const r = personScore({ department: "Designer", events: [...many("time", 60, 12), ...att(24, 8.25)], volume: { presentDays: 24, ownWork: 60, medianWork: 94 } });
  assert.equal(r.components.time.shown, 80);
  assert.equal(r.components.volume.shown, 63.8);
  assert.equal(r.components.attendance.shown, 65.6);
  assert.equal(r.components.accuracy.counted, false);
  assert.deepEqual(r.weightsUsed, { time: 35, volume: 20, attendance: 20 });
  assert.equal(r.shown, 71.9);
});

test("calc doc: Saphi (CRM) accuracy 36.9, volume 100, money 19.1, attendance 77.2 → 51.8", () => {
  const events = [...many("accuracy", 168, 0), ev("accuracy", 0, 106), ...many("money", 209, 169), ...att(23, 5.25)];
  const r = personScore({ department: "CRM", events, volume: { presentDays: 23, ownWork: 166, medianWork: 133 } });
  assert.deepEqual([r.components.accuracy.shown, r.components.volume.shown, r.components.money.shown, r.components.attendance.shown], [36.9, 100, 19.1, 77.2]);
  assert.equal(r.shown, 51.8);
});

test("calc doc: Kynsai (Production Worker) discipline 36.4, volume 26.8 (time-based), attendance 94.0 → 54.7", () => {
  const r = personScore({
    department: "Production Worker",
    events: [...many("discipline", 151, 96), ...att(25, 1.5)],
    volume: { presentDays: 25, workedMs: 60.3 * H, presentMs: 225.2 * H },
  });
  assert.deepEqual([r.components.discipline.shown, r.components.volume.shown, r.components.attendance.shown], [36.4, 26.8, 94]);
  assert.equal(r.shown, 54.7);
});

test("calc doc section 4: Process Coordinator 48 jobs, 6 late at 0.25 → Time 96.9; designer 17 designs, 2 own delays → 88.2", () => {
  assert.equal(round1(ledgerComponents(many("time", 48, 6, 0.25)).time.rate), 96.9);
  assert.equal(round1(ledgerComponents(many("time", 17, 2)).time.rate), 88.2);
});

// ── S2 ──
test("S2: a component needs 3 items; deadline shares (items 0) add failure, not items; never below 0", () => {
  const c = ledgerComponents([ev("time", 1, 0), ev("time", 1, 0), ev("time", 0, 0.6)]);
  assert.deepEqual([c.time.items, c.time.failure, c.time.counted, c.time.rate], [2, 0.6, false, null]);
  const d = ledgerComponents([...many("accuracy", 3, 0), ev("accuracy", 0, 1), ev("accuracy", 0, 1), ev("accuracy", 0, 1), ev("accuracy", 0, 1)]);
  assert.deepEqual([d.accuracy.counted, d.accuracy.rate], [true, 0]);
  // attendance counts from one working day
  assert.equal(ledgerComponents(att(1, 0.25)).attendance.rate, 75);
});

// ── S3 ──
test("S3: missing components give their weight to the others in proportion; nothing left → no score", () => {
  assert.deepEqual(weightedScore("Production Coordinator", { time: 90, discipline: null, attendance: 60 }), { score: (90 * 50 + 60 * 20) / 70, shown: 81.4, weightsUsed: { time: 50, attendance: 20 } });
  assert.deepEqual(weightedScore("Accounts", { money: null, attendance: null }), { score: null, shown: null, weightsUsed: {} });
  assert.throws(() => weightedScore("Admin", {}), /no weights/);
});

// ── S5 / S6 ──
test("S5/S6: volume by department; no 3-item rule, but the person must have been present; capped at 100", () => {
  assert.equal(volumeRate({ department: "Designer", presentDays: 3, ownWork: 2, medianWork: 10 }), 20);
  assert.equal(volumeRate({ department: "Delivery", presentDays: 3, ownWork: 30, medianWork: 10 }), 100);
  assert.equal(volumeRate({ department: "CRM", presentDays: 0, ownWork: 30, medianWork: 10 }), null);
  assert.equal(volumeRate({ department: "Production Worker", presentDays: 2, workedMs: 6 * H, presentMs: 16 * H }), 37.5);
  assert.equal(volumeRate({ department: "Production Worker", presentDays: 2, workedMs: 30 * H, presentMs: 16 * H }), 100);
  assert.equal(volumeRate({ department: "Process Coordinator", presentDays: 5 }), null);
  // a department whose median is 0: own work > 0 → 100, nothing → no data
  assert.equal(volumeRate({ department: "Designer", presentDays: 1, ownWork: 1, medianWork: 0 }), 100);
  assert.equal(volumeRate({ department: "Designer", presentDays: 1, ownWork: 0, medianWork: 0 }), null);
});

// ── S8 ──
test("S8: work = ledger items without attendance; weekly needs 50% of the median and 3 days, monthly 12 days", () => {
  assert.equal(workOf([ev("time", 1, 0), ev("time", 0, 0.5), ev("money", 1, 1), ev("attendance", 1, 0)]), 2);
  assert.deepEqual(eligibility("week", { work: 9, medianWork: 17, presentDays: 3 }), { eligible: true, reasons: [] });
  assert.equal(eligibility("week", { work: 8, medianWork: 17, presentDays: 3 }).eligible, false);
  assert.equal(eligibility("month", { work: 40, medianWork: 60, presentDays: 11 }).eligible, false);
  assert.deepEqual(eligibility("day", { work: 1, medianWork: 1, presentDays: 1 }), { eligible: null, reasons: [] });
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
});

// ── S9 ──
test("S9: department score uses all its events together and leaves Volume out", () => {
  const events = [...many("time", 40, 4), ...many("time", 5, 0), ...many("accuracy", 10, 1), ...att(10, 1)];
  const r = departmentScore({ department: "Designer", events });
  assert.equal(r.components.time.items, 45);
  assert.deepEqual(r.weightsUsed, { time: 35, accuracy: 25, attendance: 20 });
  assert.equal(r.shown, round1((100 * (1 - 4 / 45) * 35 + 90 * 25 + 90 * 20) / 80));
});

// ── S10: periods in India time ──
test("S10: day, week (Mon–Sun), month and year ranges are India time", () => {
  const at = new Date("2027-01-01T01:00:00+05:30"); // Friday
  assert.deepEqual(periodRange("day", at).map((t) => new Date(t).toISOString()), ["2026-12-31T18:30:00.000Z", "2027-01-01T18:30:00.000Z"]);
  assert.deepEqual(periodRange("week", at).map((t) => new Date(t).toISOString()), ["2026-12-27T18:30:00.000Z", "2027-01-03T18:30:00.000Z"]);
  assert.deepEqual(periodRange("month", at).map((t) => new Date(t).toISOString()), ["2026-12-31T18:30:00.000Z", "2027-01-31T18:30:00.000Z"]);
  assert.deepEqual(periodRange("year", at).map((t) => new Date(t).toISOString()), ["2026-12-31T18:30:00.000Z", "2027-12-31T18:30:00.000Z"]);
  assert.throws(() => periodRange("quarter", at), /period must be/);
});