// ═══════════════════════════════════════════════════════════════════════════
//  MIS attendance event sweep (step 3.4a)
//
//  Reads the attendance of covered employees for the days that can still
//  change (last week + this week, never before MIS_START_DATE, only days the
//  attendance system has closed), builds each day's event and hands it to the
//  score ledger. A day whose ledger already matches is skipped without a
//  transaction. Locked weeks are never touched (the ledger enforces it too).
// ═══════════════════════════════════════════════════════════════════════════

import { Op } from "sequelize";
import { DateTime } from "luxon";
import db from "../../models/index.js";
import { ZONE } from "../../utils/attendance/istTime.js";
import { latestExpiredShiftDate } from "../attendance/currentShiftService.js";
import { MIS_COVERED_DEPARTMENTS } from "../../models/misModels/MisScoreEvent.model.js";
import { getMisStartDate } from "./stageBudget.service.js";
import { istDayKey, istWeekStart } from "./scorePeriods.js";
import { scopeNeedsSync } from "./scoreEventRules.js";
import { syncScopeEvents } from "./scoreLedger.service.js";
import { attendanceScopeKey, buildAttendanceDayEvents, holidayAppliesTo, istTimeOnDay } from "./generators/attendanceEvents.js";

const { User, Attendance, AuditLog, Holiday, HolidayApplicability, MisScoreEvent } = db;

const DAY_MS = 24 * 60 * 60 * 1000;
const SCOPE_RE = /^att:([0-9a-f-]{36}):(\d{4}-\d{2}-\d{2})$/i;

/** The days the sweep looks at: { fromKey, toKey } or null when there is nothing to do. */
export function attendanceWindow(now, misStart) {
  if (!misStart) return null;
  const lastClosed = latestExpiredShiftDate(DateTime.fromJSDate(now).setZone(ZONE));
  const prevWeek = istDayKey(new Date(istWeekStart(now).getTime() - 7 * DAY_MS));
  const startKey = istDayKey(misStart);
  const fromKey = startKey > prevWeek ? startKey : prevWeek;
  if (fromKey > lastClosed) return null;
  return { fromKey, toKey: lastClosed };
}

/**
 * @param {{ now?: Date }} [options]
 * @returns {Promise<{ days, unchanged, synced, inserted, updated, restored, voided, skippedLocked, skippedDecision, failed }>}
 */
export async function runAttendanceEventSweep({ now = new Date() } = {}) {
  const summary = { days: 0, unchanged: 0, synced: 0, inserted: 0, updated: 0, restored: 0, voided: 0, skippedLocked: 0, skippedDecision: 0, failed: 0 };
  const window = attendanceWindow(now, getMisStartDate());
  if (!window) return summary;
  const { fromKey, toKey } = window;

  const users = await User.findAll({
    where: { department: { [Op.in]: MIS_COVERED_DEPARTMENTS } },
    attributes: ["id", "department", "office"],
    raw: true,
  });
  const userById = new Map(users.map((u) => [u.id, u]));

  const [records, holidays, ledgerRows] = await Promise.all([
    users.length
      ? Attendance.findAll({
          where: { employee_id: { [Op.in]: [...userById.keys()] }, shift_date: { [Op.between]: [fromKey, toKey] } },
          attributes: ["id", "employee_id", "shift_date", "status", "check_in_time", "check_out_time", "late_minutes", "is_manual_override"],
          raw: true,
        })
      : [],
    Holiday.findAll({
      where: { active: true, date: { [Op.between]: [fromKey, toKey] } },
      attributes: ["id", "date"],
      include: [{ model: HolidayApplicability, as: "applicability", attributes: ["scope_type", "scope_ref_id"], required: true }],
    }),
    MisScoreEvent.findAll({
      where: {
        scope_key: { [Op.like]: "att:%" },
        event_at: { [Op.between]: [istTimeOnDay(fromKey, 0), istTimeOnDay(toKey, 23, 59, 59)] },
      },
    }),
  ]);

  const autoClosedIds = new Set();
  if (records.length) {
    const audits = await AuditLog.findAll({
      where: { entity_type: "ATTENDANCE", action: "AUTO_CHECKOUT", entity_id: { [Op.in]: records.map((r) => r.id) } },
      attributes: ["entity_id"],
      raw: true,
    });
    for (const a of audits) autoClosedIds.add(a.entity_id);
  }

  const holidaysByDay = new Map();
  for (const h of holidays) {
    const list = holidaysByDay.get(h.date) ?? [];
    list.push(h.applicability.map((a) => ({ scope_type: a.scope_type, scope_ref_id: a.scope_ref_id })));
    holidaysByDay.set(h.date, list);
  }

  const ledgerByScope = new Map();
  for (const row of ledgerRows) {
    const list = ledgerByScope.get(row.scope_key) ?? [];
    list.push(row);
    ledgerByScope.set(row.scope_key, list);
  }

  // Every day that has an attendance row, plus every day the ledger already has (its row may be gone)
  const scopes = new Map(); // scopeKey → { userId, dateKey, record }
  for (const r of records) scopes.set(attendanceScopeKey(r.employee_id, r.shift_date), { userId: r.employee_id, dateKey: r.shift_date, record: r });
  for (const key of ledgerByScope.keys()) {
    if (scopes.has(key)) continue;
    const m = SCOPE_RE.exec(key);
    if (m) scopes.set(key, { userId: m[1], dateKey: m[2], record: null });
  }

  for (const [scopeKey, { userId, dateKey, record }] of scopes) {
    if (dateKey < fromKey || dateKey > toKey) continue;
    summary.days += 1;
    try {
      const user = userById.get(userId);
      // A user outside the covered departments never gets events (an old one is voided while unlocked)
      const built = user
        ? buildAttendanceDayEvents({
            record,
            user,
            dateKey,
            isHoliday: (holidaysByDay.get(dateKey) ?? []).some((app) => holidayAppliesTo(app, user)),
            autoCheckout: !!record && autoClosedIds.has(record.id),
            lastClosedDay: toKey,
          })
        : { events: [], pending: false };
      if (built.pending) continue;

      const existing = ledgerByScope.get(scopeKey) ?? [];
      if (!scopeNeedsSync(existing, built.events, now)) {
        summary.unchanged += 1;
        continue;
      }
      const r = await syncScopeEvents({ scopeKey, events: built.events, now });
      summary.synced += 1;
      for (const k of ["inserted", "updated", "restored", "voided", "skippedLocked", "skippedDecision"]) summary[k] += r[k];
    } catch (err) {
      summary.failed += 1;
      console.error(`[misAttendanceEvents] ${scopeKey} failed:`, err.message);
    }
  }
  return summary;
}