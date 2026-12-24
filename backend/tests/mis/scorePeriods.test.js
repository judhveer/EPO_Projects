// Run: node --test "tests/**/*.test.js"   (from the backend folder; no database needed)
import { test } from "node:test";
import assert from "node:assert/strict";
import { istWeekStart, istWeekEnd, istMonthKey, istDayKey, isEventLocked } from "../../src/services/mis/scorePeriods.js";

const ist = (s) => new Date(`${s}:00+05:30`);
const fmt = (d) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 16).replace("T", " ");

test("weeks run Monday 00:00 to Sunday 23:59 India time", () => {
  assert.equal(fmt(istWeekStart(ist("2027-01-13T15:00"))), "2027-01-11 00:00"); // Wed → Mon
  assert.equal(fmt(istWeekStart(ist("2027-01-11T00:00"))), "2027-01-11 00:00"); // Monday midnight belongs to the new week
  assert.equal(fmt(istWeekStart(ist("2027-01-17T23:59"))), "2027-01-11 00:00"); // Sunday night still the same week
  assert.equal(fmt(istWeekEnd(ist("2027-01-17T23:59"))), "2027-01-18 00:00");
  // across a year end: Fri 1 Jan 2027 is in the week of Mon 28 Dec 2026
  assert.equal(fmt(istWeekStart(ist("2027-01-01T10:00"))), "2026-12-28 00:00");
});

test("week and month do not depend on the server time zone (UTC late evening is next IST day)", () => {
  const d = new Date("2027-01-17T19:00:00Z"); // Mon 18 Jan 00:30 IST
  assert.equal(istDayKey(d), "2027-01-18");
  assert.equal(fmt(istWeekStart(d)), "2027-01-18 00:00");
  assert.equal(istMonthKey(new Date("2027-01-31T19:00:00Z")), "2027-02"); // 1 Feb 00:30 IST
});

test("lock: open while its week runs, locked from Monday 00:00", () => {
  const ev = { event_at: ist("2027-01-16T12:00") }; // Saturday
  assert.equal(isEventLocked(ev, ist("2027-01-17T23:59")), false);
  assert.equal(isEventLocked(ev, ist("2027-01-18T00:00")), true);
});

test("lock option (c): an appealable event stays open until its appeal window closes", () => {
  const ev = { event_at: ist("2027-01-16T12:00"), appealable_until: ist("2027-01-23T12:00") };
  assert.equal(isEventLocked(ev, ist("2027-01-20T10:00")), false); // week over, window still open
  assert.equal(isEventLocked(ev, ist("2027-01-23T12:00")), false); // last moment of the window
  assert.equal(isEventLocked(ev, ist("2027-01-23T12:01")), true);
});

test("lock option (c): a pending appeal keeps the event open after the window", () => {
  const ev = { event_at: ist("2027-01-16T12:00"), appealable_until: ist("2027-01-23T12:00") };
  assert.equal(isEventLocked(ev, ist("2027-02-01T10:00"), { appealPending: true }), false);
  assert.equal(isEventLocked(ev, ist("2027-02-01T10:00"), { appealPending: false }), true);
});

test("bad dates are rejected", () => {
  assert.throws(() => istWeekStart("not a date"), TypeError);
  assert.throws(() => isEventLocked({ event_at: null }, new Date()), TypeError);
});