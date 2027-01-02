// ═══════════════════════════════════════════════════════════════════════════
//  MIS score calculator service (step 3.5)
//
//  Works out, on demand and straight from the ledger, every person's and
//  every department's score for one period (S1): a day, a week (Monday to
//  Sunday), a calendar month or a year (January to December), India time
//  (S10). Nothing is stored; the frozen monthly report comes with Phase 4.
//
//  Counted: active events whose event_at falls in the period, with the
//  department saved on the event (S10). Days before MIS_START_DATE are left
//  out of everything (events, present days, volume).
// ═══════════════════════════════════════════════════════════════════════════

import { Op } from "sequelize";
import db from "../../models/index.js";
import { getMisStartDate } from "./stageBudget.service.js";
import { istWeekStart, istWeekEnd, istDayKey, istMonthKey } from "./scorePeriods.js";
import { istDayStartMs, IST_OFFSET_MS } from "./workingClock.js";
import { istMonthRange, LUNCH_MS } from "./generators/idleEvents.js";
import { workedSeconds } from "./generators/productionWorkerEvents.js";
import { istTimeOnDay } from "./generators/attendanceEvents.js";
import { MIS_COVERED_DEPARTMENTS } from "../../models/misModels/MisScoreEvent.model.js";
import { personScore, departmentScore, workOf, eligibility, median, MEDIAN_VOLUME_DEPARTMENTS } from "./scoreCalculator.js";

const { User, Attendance, AuditLog, JobCard, JobAssignment, DeliveryAssignment, JobProductionStageWorker, MisScoreEvent } = db;

const DAY_MS = 24 * 60 * 60 * 1000;
export const PERIOD_TYPES = Object.freeze(["day", "week", "month", "year"]);
/** S7: on an auto check-out day presence counts only until the end of the production day. */
export const AUTO_CHECKOUT_CAP_HOUR = 22;

const ms = (v) => (v == null ? null : new Date(v).getTime());

/** [from, to) of the IST period of `periodType` containing `date`. */
export function periodRange(periodType, date) {
  const t = new Date(date).getTime();
  if (!Number.isFinite(t)) throw new TypeError("scoreCalculator: bad date.");
  switch (periodType) {
    case "day": {
      const from = istDayStartMs(t);
      return [from, from + DAY_MS];
    }
    case "week":
      return [istWeekStart(t).getTime(), istWeekEnd(t).getTime()];
    case "month":
      return istMonthRange(istMonthKey(t));
    case "year": {
      const y = new Date(t + IST_OFFSET_MS).getUTCFullYear();
      return [Date.UTC(y, 0, 1) - IST_OFFSET_MS, Date.UTC(y + 1, 0, 1) - IST_OFFSET_MS];
    }
    default:
      throw new TypeError(`scoreCalculator: period must be one of ${PERIOD_TYPES.join(", ")}.`);
  }
}

/** Present days, and present time minus 1 hour lunch per day (auto check-out capped at 10 PM), per user. */
function presence(records, autoClosed, nowMs) {
  const out = new Map();
  for (const r of records) {
    const p = out.get(r.employee_id) ?? { presentDays: 0, presentMs: 0 };
    p.presentDays += 1;
    const start = ms(r.check_in_time);
    const cap = istTimeOnDay(r.shift_date, AUTO_CHECKOUT_CAP_HOUR).getTime();
    let end = ms(r.check_out_time);
    if (end === null) end = Math.min(nowMs, cap);
    else if (autoClosed.has(r.id)) end = Math.min(end, cap);
    p.presentMs += Math.max(0, end - start - LUNCH_MS);
    out.set(r.employee_id, p);
  }
  return out;
}

const countBy = (rows, key) => {
  const m = new Map();
  for (const r of rows) if (r[key]) m.set(r[key], (m.get(r[key]) ?? 0) + 1);
  return m;
};

/**
 * Every person's and department's score for one period.
 *
 * @param {{ periodType: "day"|"week"|"month"|"year", date: Date|string, now?: Date }} input
 * @returns {Promise<{ skipped: true } | { period: object, people: object[], departments: object[] }>}
 */
export async function computePeriodScores({ periodType, date, now = new Date() }) {
  const misStart = getMisStartDate();
  if (!misStart) return { skipped: true };
  const [periodFrom, to] = periodRange(periodType, date);
  const from = Math.max(periodFrom, misStart.getTime());
  const period = { type: periodType, from: new Date(periodFrom), to: new Date(to), counted_from: new Date(from) };
  if (from >= to) return { period, people: [], departments: [] };
  const fromD = new Date(from);
  const toD = new Date(to);
  const fromKey = istDayKey(fromD);
  const lastKey = istDayKey(new Date(to - 1));
  const range = { [Op.gte]: fromD, [Op.lt]: toD };

  const [users, events, attendance, designs, jobs, deliveries, assignments] = await Promise.all([
    User.findAll({ where: { department: { [Op.in]: MIS_COVERED_DEPARTMENTS } }, attributes: ["id", "username", "department", "isActive"], raw: true }),
    MisScoreEvent.findAll({ where: { status: "active", event_at: range }, attributes: ["user_id", "department", "component", "items", "failure"], raw: true }),
    Attendance.findAll({
      where: { shift_date: { [Op.between]: [fromKey, lastKey] }, check_in_time: { [Op.ne]: null } },
      attributes: ["id", "employee_id", "shift_date", "check_in_time", "check_out_time"],
      raw: true,
    }),
    JobAssignment.findAll({ where: { status: "completed", designer_end_time: range }, attributes: ["designer_id"], raw: true }),
    JobCard.findAll({ where: { created_at: range }, attributes: ["order_handled_by_id"], raw: true }),
    DeliveryAssignment.findAll({ where: { status: "confirmed", confirmed_at: range }, attributes: ["worker_id"], raw: true }),
    JobProductionStageWorker.findAll({
      where: { status: { [Op.in]: ["completed", "defect_reported"] }, completed_at: range },
      attributes: ["worker_id", "started_at", "completed_at", "total_pause_duration_seconds"],
      raw: true,
    }),
  ]);

  const autoClosed = new Set();
  if (attendance.length) {
    const audits = await AuditLog.findAll({
      where: { entity_type: "ATTENDANCE", action: "AUTO_CHECKOUT", entity_id: { [Op.in]: attendance.map((r) => r.id) } },
      attributes: ["entity_id"],
      raw: true,
    });
    for (const a of audits) autoClosed.add(a.entity_id);
  }
  const present = presence(attendance, autoClosed, now.getTime());

  const ownWork = {
    Designer: countBy(designs, "designer_id"),
    CRM: countBy(jobs, "order_handled_by_id"),
    Delivery: countBy(deliveries, "worker_id"),
  };
  const workedMs = new Map();
  for (const a of assignments) workedMs.set(a.worker_id, (workedMs.get(a.worker_id) ?? 0) + (workedSeconds(a) ?? 0) * 1000);

  const eventsByUser = new Map();
  for (const e of events) {
    const list = eventsByUser.get(e.user_id) ?? [];
    list.push(e);
    eventsByUser.set(e.user_id, list);
  }

  // people: covered users with events or present days in the period
  const people = users
    .filter((u) => eventsByUser.has(u.id) || present.has(u.id))
    .map((u) => ({
      user: u,
      events: eventsByUser.get(u.id) ?? [],
      presentDays: present.get(u.id)?.presentDays ?? 0,
      presentMs: present.get(u.id)?.presentMs ?? 0,
    }));

  // department medians over members present at least one day (S8)
  const medians = new Map();
  for (const dept of MIS_COVERED_DEPARTMENTS) {
    const members = people.filter((p) => p.user.department === dept && p.presentDays >= 1);
    medians.set(dept, {
      work: median(members.map((p) => workOf(p.events))),
      own: MEDIAN_VOLUME_DEPARTMENTS.includes(dept) ? median(members.map((p) => ownWork[dept].get(p.user.id) ?? 0)) : null,
    });
  }

  const personResults = people.map((p) => {
    const dept = p.user.department;
    const m = medians.get(dept);
    const work = workOf(p.events);
    const volume =
      dept === "Production Worker"
        ? { presentDays: p.presentDays, workedMs: workedMs.get(p.user.id) ?? 0, presentMs: p.presentMs }
        : { presentDays: p.presentDays, ownWork: ownWork[dept]?.get(p.user.id) ?? 0, medianWork: m.own };
    return {
      user_id: p.user.id,
      name: p.user.username,
      department: dept,
      active: p.user.isActive !== false && p.user.isActive !== 0,
      present_days: p.presentDays,
      work,
      department_median_work: m.work,
      ...personScore({ department: dept, events: p.events, volume }),
      ...eligibility(periodType, { work, medianWork: m.work, presentDays: p.presentDays }),
    };
  });

  const departments = [];
  for (const dept of MIS_COVERED_DEPARTMENTS) {
    const deptEvents = events.filter((e) => e.department === dept);
    if (!deptEvents.length) continue;
    departments.push({ department: dept, people: personResults.filter((p) => p.department === dept).length, ...departmentScore({ department: dept, events: deptEvents }) });
  }

  return { period, people: personResults, departments };
}