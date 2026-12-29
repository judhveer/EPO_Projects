// ═══════════════════════════════════════════════════════════════════════════
//  MIS idle event sweep (step 3.4c-2)
//
//  A. Worker idle: every shift of a Production Worker from last week to today
//     (never before MIS_START_DATE).
//  B. Idle hours: every Production Worker for each IST month touching last
//     week or this week, counted from the start of that month (or
//     MIS_START_DATE, whichever is later), for every Production Coordinator
//     checked in that month.
//  A scope whose ledger already matches is skipped without a transaction.
// ═══════════════════════════════════════════════════════════════════════════

import { Op } from "sequelize";
import db from "../../models/index.js";
import { getMisStartDate } from "./stageBudget.service.js";
import { istDayKey, istMonthKey, istWeekStart } from "./scorePeriods.js";
import { scopeNeedsSync } from "./scoreEventRules.js";
import { syncScopeEvents } from "./scoreLedger.service.js";
import { SCORED_STAGES } from "./generators/productionWorkerEvents.js";
import {
  normalize,
  pendingIntervals,
  shiftIdle,
  buildWorkerIdleEvents,
  buildIdleHoursEvents,
  istMonthRange,
  workerIdleScopeKey,
  idleHoursScopeKey,
} from "./generators/idleEvents.js";

const { User, Attendance, JobProductionStageWorker, JobProductionWorkerTimeLog, JobHold, DeadlineBlock, MisScoreEvent } = db;

const DAY_MS = 24 * 60 * 60 * 1000;
const ms = (v) => (v == null ? null : new Date(v).getTime());

const emptySummary = () => ({ scopes: 0, unchanged: 0, synced: 0, inserted: 0, updated: 0, restored: 0, voided: 0, skippedLocked: 0, skippedDecision: 0, failed: 0 });

/**
 * @param {{ now?: Date }} [options]
 */
export async function runIdleEventSweep({ now = new Date() } = {}) {
  const summary = emptySummary();
  const misStart = getMisStartDate();
  if (!misStart) return summary;
  const nowMs = now.getTime();
  const misStartMs = misStart.getTime();
  const misStartKey = istDayKey(misStart);
  const todayKey = istDayKey(now);
  const prevWeekStart = istWeekStart(now).getTime() - 7 * DAY_MS;
  if (misStartMs > nowMs) return summary;

  // A: shifts from last week; B: whole months touching last week or this week
  const prevWeekKey = istDayKey(new Date(prevWeekStart));
  const shiftFromKey = prevWeekKey > misStartKey ? prevWeekKey : misStartKey;
  const months = [...new Set([istMonthKey(new Date(prevWeekStart)), istMonthKey(now)])].filter((m) => istMonthRange(m)[1] > misStartMs);
  const monthFromKey = months.length && `${months[0]}-01` > misStartKey ? `${months[0]}-01` : misStartKey;
  // earliest shift we need: the first of the months counted, or last week, never before MIS_START_DATE
  const dataFromKey = monthFromKey < shiftFromKey ? monthFromKey : shiftFromKey;
  const dataFromMs = new Date(`${dataFromKey}T00:00:00+05:30`).getTime();

  const users = await User.findAll({
    where: { department: { [Op.in]: ["Production Worker", "Production Coordinator"] } },
    attributes: ["id", "department"],
    raw: true,
  });
  const workers = users.filter((u) => u.department === "Production Worker");
  const coordinators = users.filter((u) => u.department === "Production Coordinator");
  if (!workers.length) return summary;
  const workerIds = workers.map((u) => u.id);

  const [attendance, assignments, logs, ledgerRows] = await Promise.all([
    Attendance.findAll({
      where: { employee_id: { [Op.in]: users.map((u) => u.id) }, shift_date: { [Op.between]: [dataFromKey, todayKey] }, check_in_time: { [Op.ne]: null } },
      attributes: ["employee_id", "shift_date", "check_in_time", "check_out_time"],
      raw: true,
    }),
    JobProductionStageWorker.findAll({
      where: {
        worker_id: { [Op.in]: workerIds },
        stage_name: { [Op.in]: SCORED_STAGES },
        created_at: { [Op.lte]: now },
        [Op.or]: [
          { status: { [Op.in]: ["assigned", "in_progress", "paused"] } },
          { completed_at: { [Op.gte]: new Date(dataFromMs) } },
          { cancelled_at: { [Op.gte]: new Date(dataFromMs) } },
        ],
      },
      attributes: ["job_no", "worker_id", "status", "completed_at", "cancelled_at", "createdAt"],
      raw: true,
    }),
    JobProductionWorkerTimeLog.findAll({
      where: {
        worker_id: { [Op.in]: workerIds },
        start_time: { [Op.lte]: now },
        [Op.or]: [{ end_time: null }, { end_time: { [Op.gte]: new Date(dataFromMs) } }],
      },
      attributes: ["worker_id", "start_time", "end_time"],
      raw: true,
    }),
    MisScoreEvent.findAll({
      where: {
        [Op.or]: [
          { scope_key: { [Op.like]: "idle:%" }, event_at: { [Op.gte]: new Date(prevWeekStart) } },
          { scope_key: { [Op.in]: workers.flatMap((w) => months.map((m) => idleHoursScopeKey(w.id, m))) } },
        ],
      },
    }),
  ]);

  // Times a job could not be worked on: on hold, or deadline-blocked
  const jobNos = [...new Set(assignments.map((a) => Number(a.job_no)))];
  const [holds, blocks] = jobNos.length
    ? await Promise.all([
        JobHold.findAll({ where: { job_no: { [Op.in]: jobNos } }, attributes: ["job_no", "held_at", "unheld_at"], raw: true }),
        DeadlineBlock.findAll({ where: { job_no: { [Op.in]: jobNos } }, attributes: ["job_no", "blocked_at", "cleared_at"], raw: true }),
      ])
    : [[], []];
  const unworkableByJob = new Map();
  for (const [rows, from, to] of [[holds, "held_at", "unheld_at"], [blocks, "blocked_at", "cleared_at"]]) {
    for (const r of rows) {
      const k = Number(r.job_no);
      const list = unworkableByJob.get(k) ?? [];
      list.push([ms(r[from]), ms(r[to]) ?? nowMs]);
      unworkableByJob.set(k, list);
    }
  }

  const byUser = (rows, key) => {
    const m = new Map();
    for (const r of rows) {
      const list = m.get(r[key]) ?? [];
      list.push(r);
      m.set(r[key], list);
    }
    return m;
  };
  const attendanceByUser = byUser(attendance, "employee_id");
  const assignmentsByWorker = byUser(assignments.map((a) => ({ ...a, created_at: a.createdAt })), "worker_id");
  const logsByWorker = byUser(logs, "worker_id");
  const ledgerByScope = new Map();
  for (const row of ledgerRows) {
    const list = ledgerByScope.get(row.scope_key) ?? [];
    list.push(row);
    ledgerByScope.set(row.scope_key, list);
  }

  // Production Coordinators checked in during each month (on or after MIS_START_DATE)
  const coordinatorsByMonth = new Map();
  for (const c of coordinators) {
    for (const r of attendanceByUser.get(c.id) ?? []) {
      if (r.shift_date < misStartKey) continue;
      const m = r.shift_date.slice(0, 7);
      const set = coordinatorsByMonth.get(m) ?? new Map();
      set.set(c.id, c);
      coordinatorsByMonth.set(m, set);
    }
  }

  const sync = async (scopeKey, events) => {
    summary.scopes += 1;
    try {
      if (!scopeNeedsSync(ledgerByScope.get(scopeKey) ?? [], events, now)) {
        summary.unchanged += 1;
        return;
      }
      const r = await syncScopeEvents({ scopeKey, events, now });
      summary.synced += 1;
      for (const k of ["inserted", "updated", "restored", "voided", "skippedLocked", "skippedDecision"]) summary[k] += r[k];
    } catch (err) {
      summary.failed += 1;
      console.error(`[misIdleEvents] ${scopeKey} failed:`, err.message);
    }
  };

  const seenScopes = new Set();
  for (const w of workers) {
    const pending = pendingIntervals(assignmentsByWorker.get(w.id) ?? [], unworkableByJob, nowMs);
    const timers = normalize((logsByWorker.get(w.id) ?? []).map((l) => [ms(l.start_time), ms(l.end_time) ?? nowMs]));
    const shiftsByMonth = new Map();

    for (const r of (attendanceByUser.get(w.id) ?? []).sort((a, b) => (a.shift_date < b.shift_date ? -1 : 1))) {
      if (r.shift_date < misStartKey) continue;
      const checkIn = ms(r.check_in_time);
      const checkOut = ms(r.check_out_time);
      const checkedOut = checkOut !== null && checkOut <= nowMs;
      const present = [checkIn, checkedOut ? checkOut : nowMs];
      if (present[1] <= present[0]) continue;
      let idle;
      try {
        idle = shiftIdle(present, pending, timers);
      } catch (err) {
        summary.failed += 1;
        console.error(`[misIdleEvents] ${w.id} ${r.shift_date} failed:`, err.message);
        continue;
      }
      const month = r.shift_date.slice(0, 7);
      const list = shiftsByMonth.get(month) ?? [];
      list.push({ dateKey: r.shift_date, idle });
      shiftsByMonth.set(month, list);

      if (r.shift_date >= shiftFromKey) {
        const scopeKey = workerIdleScopeKey(w.id, r.shift_date);
        seenScopes.add(scopeKey);
        await sync(scopeKey, buildWorkerIdleEvents({ user: w, dateKey: r.shift_date, present, checkedOut, idle }));
      }
    }

    for (const month of months) {
      const scopeKey = idleHoursScopeKey(w.id, month);
      seenScopes.add(scopeKey);
      const events = buildIdleHoursEvents({
        worker: w,
        monthKey: month,
        shifts: shiftsByMonth.get(month) ?? [],
        coordinators: [...(coordinatorsByMonth.get(month)?.values() ?? [])],
        countFromMs: misStartMs,
        now,
      });
      await sync(scopeKey, events);
    }
  }

  // Ledger scopes whose shift is gone (attendance row removed, worker moved out of production)
  for (const scopeKey of ledgerByScope.keys()) {
    if (seenScopes.has(scopeKey) || !scopeKey.startsWith("idle:")) continue;
    await sync(scopeKey, []);
  }
  return summary;
}