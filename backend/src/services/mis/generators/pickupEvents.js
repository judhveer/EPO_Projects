// ═══════════════════════════════════════════════════════════════════════════
//  MIS CRM pickup follow-up (step 3.4e-3, decided 1 Jan 2027)
//
//  Pure: no database. Component "discipline" (breaches ÷ chances), handling
//  CRM only (K3). Pickup jobs only — design or direct to production (K5), and
//  Out-Bound jobs that reached Ready to Dispatch in JobFMS (K4).
//
//  Every delivery date version is checked like a deadline (K1, same rule as
//  D1): only the version in effect when it passed counts; a version changed
//  before it passed (the CRM set the client's new collection date in time),
//  passed while the job was on hold, or after the job was cancelled, gives
//  nothing. A pickup item exists only when the job was ready and waiting for
//  the client:
//    • collected (Delivered from Ready to Dispatch) by the deadline in effect
//                                          → failure 0 at the collection
//    • at Ready to Dispatch when the deadline passed, not collected
//                                          → failure 1 at the deadline
//    • not at Ready to Dispatch when the deadline passed (not ready, or pulled
//      back to production) → nothing here (that is a missed deadline, 3.4d)
//  After a miss, every later version is its own chance again: collected by
//  the new date → 0, not collected → another minus (K2).
// ═══════════════════════════════════════════════════════════════════════════

import { isPickupDelivery } from "../../../utils/jobFms/productionTransitions.js";

const ms = (v) => (v == null ? null : v instanceof Date ? v.getTime() : typeof v === "number" ? v : new Date(v).getTime());

export const pickupScopeKey = (jobNo) => `job:${jobNo}:pickup`;

/** The job stood at Ready to Dispatch at moment t. */
export function readyAt(rtdRows, t) {
  return rtdRows.some((r) => ms(r.started_at) <= t && (r.ended_at == null || ms(r.ended_at) > t));
}

/**
 * K1/K2: the pickup result of every delivery date version.
 *
 * @param {{ version_no, delivery_date, changed_at }[]} history
 * @param {object} ctx
 * @param {{ started_at, ended_at }[]} ctx.rtdRows     Ready to Dispatch stage rows
 * @param {number|null} ctx.collectedAt                 when the job was Delivered (collected)
 * @param {number|null} ctx.cancelledAt
 * @param {{ heldAt, unheldAt }[]} ctx.holds
 * @param {number} ctx.nowMs
 * @returns {{ version_no, deadline: number, result: "collected"|"not_collected", at: number }[]}
 */
export function pickupOutcomes(history, { rtdRows, collectedAt, cancelledAt, holds, nowMs }) {
  const versions = [...history].sort((a, b) => a.version_no - b.version_no);
  const firstReady = rtdRows.length ? Math.min(...rtdRows.map((r) => ms(r.started_at))) : null;
  const out = [];
  for (let i = 0; i < versions.length; i += 1) {
    const v = versions[i];
    const deadline = ms(v.delivery_date);
    const from = ms(v.changed_at);
    const next = versions[i + 1] ? ms(versions[i + 1].changed_at) : Infinity;
    if (collectedAt !== null && collectedAt < from) break; // set after the collection
    const collectedInThisVersion = collectedAt !== null && collectedAt < next;
    if (collectedInThisVersion && collectedAt <= deadline) {
      // a chance only when the client collected a job that was ready and waiting
      if (firstReady !== null && firstReady <= collectedAt && (cancelledAt === null || collectedAt <= cancelledAt)) {
        out.push({ version_no: v.version_no, deadline, result: "collected", at: collectedAt });
      }
      break;
    }
    if (deadline >= next) continue; // the CRM set a new date before it passed
    if (deadline > nowMs) continue; // still ahead
    if (cancelledAt !== null && cancelledAt <= deadline) break;
    if (holds.some((h) => h.heldAt <= deadline && (h.unheldAt === null || deadline < h.unheldAt))) continue;
    if (readyAt(rtdRows, deadline)) out.push({ version_no: v.version_no, deadline, result: "not_collected", at: deadline });
    if (collectedInThisVersion) break;
  }
  return out;
}

/**
 * Pickup events of one job.
 *
 * @param {object} input
 * @param {{ job_no, delivery_location, order_handled_by_id }} input.job
 * @param {{ version_no, delivery_date, changed_at }[]} input.history
 * @param {{ started_at, ended_at }[]} input.rtdRows
 * @param {number|null} input.collectedAt
 * @param {number|null} input.cancelledAt
 * @param {{ heldAt, unheldAt }[]} input.holds
 * @param {Map<string, { id, department }>} input.usersById
 * @param {number} input.nowMs
 */
export function buildPickupEvents({ job, history, rtdRows, collectedAt, cancelledAt, holds, usersById, nowMs }) {
  if (!isPickupDelivery(job.delivery_location)) return [];
  const crm = job.order_handled_by_id ? usersById.get(job.order_handled_by_id) : null;
  if (!crm || crm.department !== "CRM") return [];
  const jobNo = Number(job.job_no);
  const scopeKey = pickupScopeKey(jobNo);
  return pickupOutcomes(history, { rtdRows, collectedAt, cancelledAt, holds, nowMs }).map((o) => ({
    event_key: `${scopeKey}:v${o.version_no}:${crm.id}`,
    scope_key: scopeKey,
    user_id: crm.id,
    department: crm.department,
    component: "discipline",
    event_type: "pickup",
    items: 1,
    failure: o.result === "not_collected" ? 1 : 0,
    event_at: new Date(o.at),
    job_no: jobNo,
    version_no: o.version_no,
    details: {
      result: o.result,
      deadline: new Date(o.deadline).toISOString(),
      collected_at: collectedAt === null ? null : new Date(collectedAt).toISOString(),
    },
    appealable_until: null,
    appeal_ref_id: null,
  }));
}