// Run: node --test "tests/**/*.test.js"   (from the backend folder; no database needed)
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  workingMinutesBetween,
  workingMsBetween,
  addWorkingMinutes,
  addWorkingMs,
  fractionPoint,
  isWorkingDay,
  istDateKey,
  NO_HOLIDAYS,
} from "../../src/services/mis/workingClock.js";

// IST wall time → Date
const ist = (s) => new Date(`${s}:00+05:30`);
const holidays = (...keys) => ({ isHoliday: (k) => keys.includes(k) });
const fmt = (d) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 19).replace("T", " ");

test("rules example: Sat 4 PM → Mon 4 PM on the designer clock = 8 h (lunch cut), 40% ends Mon 10:12 AM", () => {
  const start = ist("2027-01-09T16:00"); // Saturday
  const end = ist("2027-01-11T16:00"); //   Monday
  assert.equal(workingMinutesBetween(start, end, "designer"), 180 + 300);
  const p = fractionPoint(start, end, 0.4, "designer");
  assert.equal(p.budgetMs, 192 * 60000);
  assert.equal(fmt(p.at), "2027-01-11 10:12:00");
});

test("job 12434 with the decided rules (lunch cut, only ALL-scope holidays 20–21 Oct)", () => {
  const cal = holidays("2026-10-20", "2026-10-21");
  const created = ist("2026-10-15T15:44"); // Thu
  const deadline = ist("2026-10-19T18:47"); // Mon (19 Oct is a normal working day now)
  // Thu 196 + Fri 480 + Sat 480 + Mon (10:00–18:47 minus lunch) 467
  assert.equal(workingMinutesBetween(created, deadline, "designer", cal), 1623);
  const p = fractionPoint(created, deadline, 0.4, "designer", cal);
  assert.equal(fmt(p.at), "2026-10-16 18:33:12");
});

test("hours of each clock on one full working day", () => {
  const a = ist("2027-01-11T00:00");
  const b = ist("2027-01-12T00:00");
  assert.equal(workingMinutesBetween(a, b, "designer"), 8 * 60);
  assert.equal(workingMinutesBetween(a, b, "crm"), 8 * 60);
  assert.equal(workingMinutesBetween(a, b, "production"), 11 * 60);
  assert.equal(workingMinutesBetween(a, b, "delivery"), 24 * 60);
});

test("lunch 1:30–2:30 is cut on designer/CRM/production, counted on delivery", () => {
  const a = ist("2027-01-11T13:00");
  const b = ist("2027-01-11T15:00");
  assert.equal(workingMinutesBetween(a, b, "designer"), 60);
  assert.equal(workingMinutesBetween(a, b, "crm"), 60);
  assert.equal(workingMinutesBetween(a, b, "production"), 60);
  assert.equal(workingMinutesBetween(a, b, "delivery"), 120);
  // inside lunch only → nothing
  assert.equal(workingMinutesBetween(ist("2027-01-11T13:40"), ist("2027-01-11T14:20"), "designer"), 0);
});

test("before and after hours: 8 AM counts from 10 AM, 7:05 PM counts from 10 AM next working day", () => {
  assert.equal(fmt(addWorkingMinutes(ist("2027-01-11T08:00"), 30, "designer")), "2027-01-11 10:30:00");
  assert.equal(fmt(addWorkingMinutes(ist("2027-01-11T19:05"), 30, "designer")), "2027-01-12 10:30:00");
  // Saturday 7:05 PM → Monday (Sunday skipped)
  assert.equal(fmt(addWorkingMinutes(ist("2027-01-09T19:05"), 30, "crm")), "2027-01-11 10:30:00");
  // production runs until 10 PM
  assert.equal(fmt(addWorkingMinutes(ist("2027-01-11T21:30"), 30, "production")), "2027-01-11 22:00:00");
  assert.equal(fmt(addWorkingMinutes(ist("2027-01-11T21:30"), 31, "production")), "2027-01-12 10:01:00");
});

test("Sundays and company holidays are skipped on every clock, including delivery", () => {
  // Sat 11 PM → Mon 1 AM on delivery = 1 h Sat + 1 h Mon
  assert.equal(workingMinutesBetween(ist("2027-01-09T23:00"), ist("2027-01-11T01:00"), "delivery"), 120);
  const cal = holidays("2027-01-11");
  assert.equal(workingMinutesBetween(ist("2027-01-09T23:00"), ist("2027-01-12T01:00"), "delivery", cal), 120);
  assert.equal(isWorkingDay(ist("2027-01-10T12:00")), false); // Sunday
  assert.equal(isWorkingDay(ist("2027-01-11T12:00"), cal), false); // holiday
  assert.equal(isWorkingDay(ist("2027-01-12T12:00"), cal), true);
  // a designer budget running into a holiday jumps over it
  assert.equal(fmt(addWorkingMinutes(ist("2027-01-09T18:30"), 60, "designer", cal)), "2027-01-12 10:30:00");
});

test("a budget that runs out exactly at the end of the day ends then, not next morning", () => {
  assert.equal(fmt(addWorkingMinutes(ist("2027-01-11T10:00"), 480, "designer")), "2027-01-11 19:00:00");
  assert.equal(fmt(addWorkingMinutes(ist("2027-01-11T10:00"), 210, "designer")), "2027-01-11 13:30:00");
  assert.equal(fmt(addWorkingMinutes(ist("2027-01-11T13:00"), 60, "designer")), "2027-01-11 15:00:00");
});

test("adding 0 returns the start unchanged, even outside working hours", () => {
  const s = ist("2027-01-10T08:00"); // Sunday 8 AM
  assert.equal(addWorkingMs(s, 0, "designer").getTime(), s.getTime());
});

test("end before start gives 0", () => {
  assert.equal(workingMsBetween(ist("2027-01-11T15:00"), ist("2027-01-11T11:00"), "designer"), 0);
});

test("fraction of an empty window (Sunday only) is the window start", () => {
  const s = ist("2027-01-10T10:00");
  const p = fractionPoint(s, ist("2027-01-10T18:00"), 0.4, "designer");
  assert.equal(p.windowMs, 0);
  assert.equal(p.at.getTime(), s.getTime());
});

test("add and between always agree (5,000 random cases on every clock)", () => {
  const cal = holidays("2027-01-26", "2027-03-14");
  let seed = 42;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const base = ist("2027-01-01T00:00").getTime();
  for (let i = 0; i < 5000; i += 1) {
    const clock = ["designer", "crm", "production", "delivery"][i % 4];
    const start = new Date(base + Math.floor(rnd() * 90 * 86400000));
    const ms = Math.floor(rnd() * 40 * 3600000);
    const end = addWorkingMs(start, ms, clock, cal);
    assert.equal(workingMsBetween(start, end, clock, cal), ms, `${clock} ${start.toISOString()} +${ms}`);
    assert.ok(end.getTime() >= start.getTime());
  }
});

test("IST date key across midnight and the year end", () => {
  assert.equal(istDateKey(new Date("2026-12-31T20:00:00Z")), "2027-01-01"); // 1:30 AM IST
  assert.equal(istDateKey(new Date("2026-12-31T18:29:59Z")), "2026-12-31"); // 11:59:59 PM IST
});

test("bad input is rejected, not guessed", () => {
  assert.throws(() => workingMsBetween(new Date("x"), new Date(), "designer"), TypeError);
  assert.throws(() => workingMsBetween(new Date(), new Date(), "sales"), RangeError);
  assert.throws(() => addWorkingMinutes(new Date(), -1, "crm"), RangeError);
  assert.throws(() => fractionPoint(new Date(), new Date(), 1.2, "crm"), RangeError);
  assert.throws(() => workingMsBetween(new Date(), new Date(), "crm", {}), TypeError);
  assert.throws(() => addWorkingMinutes(new Date(), 1e9, "designer"), RangeError); // > 10 years
  assert.equal(NO_HOLIDAYS.isHoliday("2027-01-01"), false);
});