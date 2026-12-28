// ═══════════════════════════════════════════════════════════════════════════
//  MIS forced date update events (step 3.4b part 2, decided 26 Dec 2026)
//
//  Pure: no database. Every deadline block (Phase 2) is one chance for the
//  handling CRM, component "discipline":
//    due = the missed delivery date + 1 working hour on the CRM clock
//          (10–7, lunch 1:30–2:30 cut, Sundays and company holidays skipped,
//          so a date that passes after hours is due 11 AM the next working day)
//    a hold stops this clock (the time on hold is added)
//    cleared (date set / unhold / cancelled / delivered) before it went late
//          → failure 0, dated at the clear
//    cleared after, or still blocked once late → failure 1, dated when it went late
// ═══════════════════════════════════════════════════════════════════════════

import { addWorkingMs } from "../workingClock.js";
import { dueAfterHolds } from "../stageBudgetPlan.js";
import { lateMoment } from "./designApprovalEvents.js";

export const FORCED_UPDATE_MS = 60 * 60 * 1000; // 1 working hour

const ms = (v) => (v == null ? null : v instanceof Date ? v.getTime() : typeof v === "number" ? v : new Date(v).getTime());
const iso = (v) => (v == null ? null : new Date(ms(v)).toISOString());

export const dateUpdateScopeKey = (jobNo) => `job:${jobNo}:date_update`;

/**
 * @param {object} input
 * @param {number} input.jobNo
 * @param {{ block_no, missed_delivery_date, blocked_at, cleared_at, clear_type, new_delivery_date }[]} input.blocks
 * @param {{ id, department }|null} input.crm  handling CRM (null / not CRM → no events)
 * @param {{ held_at, unheld_at }[]} input.holdRows
 * @param {object} input.calendar
 * @param {Date} input.now
 */
export function buildForcedDateUpdateEvents({ jobNo, blocks, crm, holdRows, calendar, now }) {
  if (!crm || crm.department !== "CRM") return [];
  const holds = holdRows
    .map((h) => ({ heldAt: ms(h.held_at), unheldAt: h.unheld_at ? ms(h.unheld_at) : null }))
    .sort((a, b) => a.heldAt - b.heldAt);
  const scopeKey = dateUpdateScopeKey(jobNo);
  const nowMs = ms(now);
  const events = [];

  for (const b of [...blocks].sort((x, y) => x.block_no - y.block_no)) {
    const startMs = ms(b.missed_delivery_date);
    const baseDue = addWorkingMs(startMs, FORCED_UPDATE_MS, "crm", calendar).getTime();
    const dueMs = dueAfterHolds(baseDue, startMs, holds, "crm", calendar, nowMs);
    const lateAt = lateMoment(dueMs, holds, "crm", calendar);
    const endMs = b.cleared_at ? ms(b.cleared_at) : nowMs;
    const late = !!lateAt && lateAt.getTime() <= endMs;
    if (!late && !b.cleared_at) continue; // still blocked, not late yet

    events.push({
      event_key: `${scopeKey}:b${b.block_no}:${crm.id}`,
      scope_key: scopeKey,
      user_id: crm.id,
      department: crm.department,
      component: "discipline",
      event_type: "forced_date_update",
      items: 1,
      failure: late ? 1 : 0,
      event_at: late ? lateAt : new Date(ms(b.cleared_at)),
      job_no: jobNo,
      version_no: null,
      details: {
        block_no: b.block_no,
        result: late ? "late" : "on_time",
        missed_delivery_date: iso(startMs),
        blocked_at: iso(b.blocked_at),
        due_at: iso(dueMs),
        late_at: late ? iso(lateAt) : null,
        cleared_at: iso(b.cleared_at),
        clear_type: b.clear_type ?? null,
        new_delivery_date: iso(b.new_delivery_date),
      },
      appealable_until: null,
      appeal_ref_id: null,
    });
  }
  return events;
}