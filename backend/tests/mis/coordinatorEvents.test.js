import { test } from "node:test";
import assert from "node:assert/strict";
import { handoffRunOut, jobWaits, buildHandoffEvents, buildDispatchEvents, lunchIntervals } from "../../src/services/mis/generators/coordinatorEvents.js";
import { NO_HOLIDAYS } from "../../src/services/mis/workingClock.js";

const ist = (s) => new Date(`${s}:00+05:30`).getTime();
const fmt = (t) => new Date(new Date(t).getTime() + 330 * 60000).toISOString().slice(0, 16).replace("T", " ");
const H = 3600 * 1000;
const C1 = { id: "88888888-8888-4888-8888-888888888888", department: "Production Coordinator", active: true, intervals: [[ist("2026-12-16T10:00"), ist("2026-12-16T19:00")]] };
const C2 = { id: "99999999-9999-4999-8999-999999999999", department: "Production Coordinator", active: true, intervals: [[ist("2026-12-16T10:00"), ist("2026-12-16T12:00")]] };
const both = [C1, C2];
const presence = (cs) => cs.flatMap((c) => c.intervals);

const stage = (id, name, from, to) => ({ id, stage_name: name, started_at: ist(`2026-12-16T${from}`), ended_at: to ? ist(`2026-12-16T${to}`) : null });
const done = (name, at, over = {}) => ({ stage_name: name, status: "completed", created_at: ist("2026-12-16T11:00"), completed_at: ist(`2026-12-16T${at}`), ...over });
const run = (trail, assignments, now, { coordinators = both, unworkable = [] } = {}) =>
  buildHandoffEvents({ jobNo: 12401, trail, assignments, coordinators, unworkable, now: new Date(ist(now)) });
const brief = (evs) => evs.map((e) => `${e.event_type.replace("handoff_", "")}:${e.user_id.slice(0, 2)}:${e.failure}@${fmt(e.event_at).slice(11)}`);

test("the 2-hour clock: only while a coordinator is checked in, never over lunch, not while held", () => {
  const p = presence([C1]);
  assert.equal(fmt(handoffRunOut(ist("2026-12-16T11:00"), ist("2026-12-16T19:00"), p, [])), "2026-12-16 13:00");
  assert.equal(fmt(handoffRunOut(ist("2026-12-16T12:30"), ist("2026-12-16T19:00"), p, [])), "2026-12-16 15:30"); // lunch skipped
  assert.equal(fmt(handoffRunOut(ist("2026-12-16T11:00"), ist("2026-12-16T19:00"), p, [[ist("2026-12-16T11:30"), ist("2026-12-16T12:30")]])), "2026-12-16 15:00"); // 1 h hold
  // Done after everyone checked out: starts when the next one checks in
  const next = [[ist("2026-12-16T10:00"), ist("2026-12-16T19:00")], [ist("2026-12-17T10:00"), ist("2026-12-17T19:00")]];
  assert.equal(fmt(handoffRunOut(ist("2026-12-16T19:30"), ist("2026-12-17T19:00"), next, [])), "2026-12-17 12:00");
  assert.equal(handoffRunOut(ist("2026-12-16T11:00"), ist("2026-12-16T12:00"), p, []), null);
  assert.equal(lunchIntervals(ist("2026-12-16T00:00"), ist("2026-12-17T23:00")).length, 2);
});

test("C1: first assignment after Ready for Production and the next-stage wait after the last Done", () => {
  const trail = [stage("rtp", "ready_for_production", "10:00", "11:00"), stage("p", "printing", "11:00", "15:00"), stage("b", "binding", "15:00", null)];
  const waits = jobWaits(trail, [done("printing", "12:00"), done("printing", "13:00")], ist("2026-12-16T18:00"));
  assert.deepEqual(waits.map((w) => [w.kind, fmt(w.startMs).slice(11), w.endMs && fmt(w.endMs).slice(11), w.toStage]), [["first", "10:00", "11:00", "printing"], ["next", "13:00", "15:00", "binding"]]);
  // both on time: everyone checked in during the wait gets a 0 at the move
  assert.deepEqual(brief(run(trail, [done("printing", "12:00"), done("printing", "13:00")], "2026-12-16T18:00")), ["first_assignment:88:0@11:00", "first_assignment:99:0@11:00", "next_stage:88:0@15:00"]);
});

test("rules example 12401: printing Done 11:52, binding moved 5:27 PM, both present → minus for both at 1:52 PM", () => {
  const c2 = { ...C2, intervals: [[ist("2026-12-16T10:00"), ist("2026-12-16T19:00")]] };
  const trail = [stage("p", "printing", "10:30", "17:27"), stage("b", "binding", "17:27", null)];
  const evs = run(trail, [done("printing", "10:50"), done("printing", "11:52")], "2026-12-16T18:00", { coordinators: [C1, c2] });
  // 11:52 → 13:30 is 1 h 38 min, lunch, then 22 min more → 2:52 PM (the rules doc counted lunch; lunch is cut as decided)
  assert.deepEqual(brief(evs), ["next_stage:88:1@14:52", "next_stage:99:1@14:52"]);
});

test("C3: only the coordinators checked in when the 2 hours ran out get the minus; the others get a 0", () => {
  const trail = [stage("p", "printing", "10:00", "15:00"), stage("b", "binding", "15:00", null)];
  const evs = run(trail, [done("printing", "10:30")], "2026-12-16T18:00");
  // 10:30 → 12:30 runs out; C2 left at 12:00
  assert.deepEqual(brief(evs), ["next_stage:88:1@12:30", "next_stage:99:0@15:00"]);
});

test("C1: moved on before every worker pressed Done → no wait, on time; a revert is no handoff", () => {
  const trail = [stage("p", "printing", "10:00", "11:30"), stage("b", "binding", "11:30", null)];
  assert.deepEqual(brief(run(trail, [done("printing", "11:00"), done("printing", "11:30", { status: "force_completed" })], "2026-12-16T18:00")), ["next_stage:88:0@11:30", "next_stage:99:0@11:30"]);
  const revert = [stage("b", "binding", "10:00", "11:30"), stage("p2", "printing", "11:30", null)];
  assert.deepEqual(run(revert, [done("binding", "10:30")], "2026-12-16T18:00"), []);
});

test("Ready to Dispatch after packaging is a move; a suspicious Done starts the timer too", () => {
  const trail = [stage("k", "packaging", "10:00", "16:00"), stage("r", "ready_to_dispatch", "16:00", null)];
  const evs = run(trail, [done("packaging", "10:05", { created_at: ist("2026-12-16T10:00") })], "2026-12-16T18:00");
  assert.equal(evs[0].details.to_stage, "ready_to_dispatch");
  // runs out at 12:05; C2 left at 12:00 → a 0 for C2 at the move
  assert.deepEqual(brief(evs), ["next_stage:88:1@12:05", "next_stage:99:0@16:00"]);
});

test("still waiting: breaches as soon as the 2 hours run out; nothing before; the 0s come with the move", () => {
  const trail = [stage("p", "printing", "10:00", null)];
  assert.deepEqual(run(trail, [done("printing", "10:30")], "2026-12-16T12:00"), []);
  assert.deepEqual(brief(run(trail, [done("printing", "10:30")], "2026-12-16T14:00")), ["next_stage:88:1@12:30"]);
  // workers still working: no timer
  assert.deepEqual(run(trail, [done("printing", "10:30"), { stage_name: "printing", status: "in_progress", created_at: ist("2026-12-16T10:00"), completed_at: null }], "2026-12-16T18:00"), []);
});

test("C2: a deadline block stops the clock", () => {
  const trail = [stage("p", "printing", "10:00", "17:00"), stage("b", "binding", "17:00", null)];
  const evs = run(trail, [done("printing", "10:30")], "2026-12-16T18:00", { coordinators: [C1], unworkable: [[ist("2026-12-16T11:00"), ist("2026-12-16T16:00")]] });
  // 10:30–11:00, then 16:00–17:00 = 1 h 30 min → on time
  assert.deepEqual(brief(evs), ["next_stage:88:0@17:00"]);
});

// ── out for delivery ──
const drow = (over = {}) => ({ job_no: 12401, stage: "dispatch", round: 1, version_no: 1, clock: "delivery", budget_rule: "share", received_at: ist("2026-12-16T10:00"), budget_ms: 5 * H, due_at: ist("2026-12-16T15:00"), ended_at: null, end_reason: null, ...over });
const disp = (rows, now, { collected = false, coordinators = both } = {}) =>
  buildDispatchEvents({ jobNo: 12401, dispatchRows: rows, clientCollected: collected, coordinators, holdRows: [], calendar: NO_HOLIDAYS, now: new Date(ist(now)) });

test("C5: assigned within the dispatch budget → 0; late → 1 when it ran out; for the coordinators checked in meanwhile", () => {
  assert.deepEqual(disp([drow({ ended_at: ist("2026-12-16T11:00"), end_reason: "completed" })], "2026-12-16T18:00").map((e) => [e.user_id.slice(0, 2), e.failure, e.component]), [["88", 0, "time"], ["99", 0, "time"]]);
  const late = disp([drow({ ended_at: ist("2026-12-16T17:00"), end_reason: "completed" })], "2026-12-16T18:00");
  assert.deepEqual(late.map((e) => [e.user_id.slice(0, 2), e.failure, fmt(e.event_at).slice(11)]), [["88", 1, "15:00"], ["99", 1, "15:00"]]);
  assert.deepEqual(disp([drow()], "2026-12-16T14:00"), []); // still waiting, not late yet
});

test("C5: nobody checked in → both responsible; client collected → no item", () => {
  const away = [{ ...C1, intervals: [] }, { ...C2, intervals: [] }];
  const evs = disp([drow({ ended_at: ist("2026-12-16T17:00"), end_reason: "completed" })], "2026-12-16T18:00", { coordinators: away });
  assert.equal(evs.length, 2);
  assert.ok(evs.every((e) => e.failure === 1 && e.details.nobody_checked_in));
  assert.deepEqual(disp([drow({ ended_at: ist("2026-12-16T17:00"), end_reason: "completed" })], "2026-12-16T18:00", { collected: true }), []);
});