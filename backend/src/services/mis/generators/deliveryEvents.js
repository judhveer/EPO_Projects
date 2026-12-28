// ═══════════════════════════════════════════════════════════════════════════
//  MIS delivery person events (step 3.4b part 2, decided 26–28 Dec 2026)
//
//  Pure: no database. Every delivery assignment is one delivery of the person
//  it was assigned to (Delivery department or anyone else in the covered
//  departments, e.g. a Production Worker sent on a delivery):
//
//  Time (items = 1):
//    due = 11:59:59 PM IST of the later of: the deadline day (the delivery date
//          in effect when the job was assigned out for delivery) and the day it
//          was assigned out for delivery. A job out for delivery cannot be held.
//    delivered = confirmed through the link, or the coordinator's override time
//    delivered by the due time → failure 0 (at delivery);
//    after it, or still pending after it → failure 1 (at 12:00:00 AM next day)
//
//  Discipline (items = 1):
//    confirmed through the link → failure 0; overridden by the coordinator
//    (for any reason) → failure 1. Also when someone else on the same job
//    already confirmed.
//
//  An assignment overridden by the system — the job was pulled back into
//  production from Out for Delivery, or the job was cancelled — is no
//  delivery: no events.
// ═══════════════════════════════════════════════════════════════════════════

import { IST_OFFSET_MS } from "../workingClock.js";
import { istDayKey } from "../scorePeriods.js";
import { MIS_COVERED_DEPARTMENTS } from "../../../models/misModels/MisScoreEvent.model.js";

const ms = (v) => (v == null ? null : v instanceof Date ? v.getTime() : typeof v === "number" ? v : new Date(v).getTime());
const iso = (v) => (v == null ? null : new Date(ms(v)).toISOString());
const DAY_MS = 24 * 60 * 60 * 1000;

// Overrides written by the system, not by a coordinator (production.controller revert,
// jobCard.controller cancel; the last one is the old client-collected flow before Phase 2)
const SYSTEM_OVERRIDE = [/^Stage reverted: job returned to production/i, /^Job cancelled\.$/i, /^Client collected the order in person \(direct delivery\)\.$/i];
export const isSystemOverride = (reason) => typeof reason === "string" && SYSTEM_OVERRIDE.some((re) => re.test(reason.trim()));

/** 11:59:59 PM IST of a "YYYY-MM-DD" day. */
const endOfIstDay = (dateKey) => {
  const [y, m, d] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) - IST_OFFSET_MS + DAY_MS - 1000);
};

/** Delivery date in effect at a moment: the latest history version changed at or before it. */
export function deliveryDateAt(history, atMs, fallback) {
  let best = null;
  for (const h of history) {
    const t = ms(h.changed_at);
    if (t <= atMs && (!best || h.version_no > best.version_no)) best = h;
  }
  return best ? { date: new Date(ms(best.delivery_date)), version_no: best.version_no } : fallback ? { date: new Date(ms(fallback)), version_no: null } : null;
}

export const deliveryScopeKey = (jobNo) => `job:${jobNo}:delivery`;

/**
 * @param {object} input
 * @param {{ job_no, delivery_date }} input.job
 * @param {{ id, worker_id, status, created_at, confirmed_at, overridden_at, override_reason }[]} input.assignments
 * @param {{ version_no, delivery_date, changed_at }[]} input.dateHistory
 * @param {Map<string, { id, department }>} input.usersById
 * @param {Date} input.now
 */
export function buildDeliveryEvents({ job, assignments, dateHistory, usersById, now }) {
  const jobNo = Number(job.job_no);
  const scopeKey = deliveryScopeKey(jobNo);
  const nowMs = ms(now);
  const events = [];

  for (const a of assignments) {
    const user = usersById.get(a.worker_id);
    if (!user || !MIS_COVERED_DEPARTMENTS.includes(user.department)) continue;
    if (a.status === "overridden" && isSystemOverride(a.override_reason)) continue;

    const outMs = ms(a.created_at);
    const deadline = deliveryDateAt(dateHistory, outMs, job.delivery_date);
    if (!deadline) continue;
    const deadlineDay = istDayKey(deadline.date);
    const outDay = istDayKey(new Date(outMs));
    const dueAt = endOfIstDay(deadlineDay > outDay ? deadlineDay : outDay);
    const lateAt = new Date(dueAt.getTime() + 1000);

    const overridden = a.status === "overridden";
    const deliveredMs = a.status === "confirmed" ? ms(a.confirmed_at) : overridden ? ms(a.overridden_at) : null;
    const details = {
      assignment_id: a.id,
      out_for_delivery_at: iso(outMs),
      deadline: iso(deadline.date),
      deadline_version: deadline.version_no,
      due_at: iso(dueAt),
      delivered_at: iso(deliveredMs),
      how: a.status === "confirmed" ? "confirmed" : overridden ? "overridden" : "pending",
      override_reason: overridden ? a.override_reason ?? null : null,
    };
    const base = { scope_key: scopeKey, user_id: user.id, department: user.department, items: 1, job_no: jobNo, version_no: deadline.version_no, appealable_until: null, appeal_ref_id: null };

    // Time
    const late = deliveredMs !== null ? deliveredMs > dueAt.getTime() : nowMs >= lateAt.getTime();
    if (late) {
      events.push({ ...base, event_key: `${scopeKey}:${a.id}:time`, component: "time", event_type: "delivery_time", failure: 1, event_at: lateAt, details: { ...details, result: "late" } });
    } else if (deliveredMs !== null) {
      events.push({ ...base, event_key: `${scopeKey}:${a.id}:time`, component: "time", event_type: "delivery_time", failure: 0, event_at: new Date(deliveredMs), details: { ...details, result: "on_time" } });
    }

    // Discipline
    if (deliveredMs !== null) {
      events.push({
        ...base,
        event_key: `${scopeKey}:${a.id}:discipline`,
        component: "discipline",
        event_type: "delivery_confirmation",
        failure: overridden ? 1 : 0,
        event_at: new Date(deliveredMs),
        details: { ...details, result: overridden ? "overridden" : "confirmed" },
      });
    }
  }
  return events;
}