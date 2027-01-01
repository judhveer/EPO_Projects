// ═══════════════════════════════════════════════════════════════════════════
//  MIS money: bills and payments (step 3.4e-2, decided 31 Dec 2026)
//
//  Pure: no database. Component "money".
//
//  Money = 100 × on-time bills and payments ÷ bills and payments due.
//
//  Bill (handling CRM + every active Accounts user, same item, whoever made
//  the bill — B2). Every delivery date version is checked like a deadline
//  (B1, same rule as D1): only the version in effect when it passed counts;
//  a version changed before it passed, passed while the job was on hold, or
//  after the job was cancelled, gives nothing.
//    • a version passes with no bill          → failure 1 at its deadline
//    • the bill is made in time for the       → failure 0 at the bill, once,
//      version in effect, no version missed      only if no version was missed
//      before                                    before ("late bill: nobody
//                                                gets credit")
//    • versions after the bill                → nothing
//  Out-Bound jobs count too (B3).
//
//  Payment (handling CRM only — P2). Due = the later of the job's current
//  delivery date and the moment it was (last) Delivered (P1), plus
//    Pvt / Other          → exactly 7 × 24 hours
//    Govt / Institution   → 3 calendar months, same clock time (IST); a day
//                           missing in that month → the month's last day
//    • Paid by the due time (also before delivery) → failure 0 at paid_at
//    • not Paid by the due time                    → failure 1 at the due time
//      ("Half Paid" is not paid)
//    • not delivered and not paid yet              → nothing yet
//  Cancelled jobs: no payment item (P3).
//
//  Complimentary jobs (bill or payment marked complimentary): no bill or
//  payment events at all (B4).
// ═══════════════════════════════════════════════════════════════════════════

import { IST_OFFSET_MS } from "../workingClock.js";

const HOUR_MS = 60 * 60 * 1000;
export const PRIVATE_PAYMENT_MS = 7 * 24 * HOUR_MS;
export const GOVT_PAYMENT_MONTHS = 3;
const LONG_TERMS = new Set(["Govt", "Institution"]);

const ms = (v) => (v == null ? null : v instanceof Date ? v.getTime() : typeof v === "number" ? v : new Date(v).getTime());

export const moneyScopeKey = (jobNo) => `job:${jobNo}:money`;

export const isComplimentary = (job) => job.bill_created === "complimentary" || job.payment_status === "Complimentary";

/** Calendar months added in India time, keeping the clock time; a missing day → the month's last day. */
export function addIstMonths(t, months) {
  const d = new Date(t + IST_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const day = Math.min(d.getUTCDate(), lastDay);
  return Date.UTC(y, m, day, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()) - IST_OFFSET_MS;
}

/** P1: when the payment of a delivered job is due; null while it is not delivered. */
export function paymentDueAt({ clientType, deliveryDate, deliveredAt }) {
  if (deliveredAt == null) return null;
  const from = Math.max(ms(deliveryDate) ?? -Infinity, ms(deliveredAt));
  return LONG_TERMS.has(clientType) ? addIstMonths(from, GOVT_PAYMENT_MONTHS) : from + PRIVATE_PAYMENT_MS;
}

/**
 * B1: the bill result of every delivery date version.
 *
 * @param {{ version_no, delivery_date, changed_at }[]} history
 * @param {{ billAt: number|null, cancelledAt: number|null, holds: {heldAt, unheldAt}[], nowMs: number }} ctx
 * @returns {{ version_no, deadline: number, result: "on_time"|"missed", at: number }[]}
 */
export function billOutcomes(history, { billAt, cancelledAt, holds, nowMs }) {
  const versions = [...history].sort((a, b) => a.version_no - b.version_no);
  const out = [];
  let missedBefore = false;
  for (let i = 0; i < versions.length; i += 1) {
    const v = versions[i];
    const deadline = ms(v.delivery_date);
    const from = ms(v.changed_at);
    const next = versions[i + 1] ? ms(versions[i + 1].changed_at) : Infinity;
    if (billAt !== null && billAt < from) break; // set after the bill: nothing more to check
    const billedInThisVersion = billAt !== null && billAt < next;
    if (billedInThisVersion && billAt <= deadline) {
      if (!missedBefore && (cancelledAt === null || billAt <= cancelledAt)) out.push({ version_no: v.version_no, deadline, result: "on_time", at: billAt });
      break;
    }
    // no bill by this version's deadline
    if (deadline >= next) continue; // changed before it passed
    if (deadline > nowMs) continue; // still ahead
    if (cancelledAt !== null && cancelledAt <= deadline) break; // cancelled before it passed: nothing more
    if (holds.some((h) => h.heldAt <= deadline && (h.unheldAt === null || deadline < h.unheldAt))) continue; // on hold at that moment
    out.push({ version_no: v.version_no, deadline, result: "missed", at: deadline });
    missedBefore = true;
    if (billedInThisVersion) break;
  }
  return out;
}

/**
 * Bill and payment events of one job.
 *
 * @param {object} input
 * @param {{ job_no, client_type, delivery_date, bill_created, bill_created_at, payment_status, paid_at, order_handled_by_id, status }} input.job
 * @param {{ version_no, delivery_date, changed_at }[]} input.history
 * @param {{ heldAt, unheldAt }[]} input.holds
 * @param {number|null} input.cancelledAt
 * @param {number|null} input.deliveredAt   the last time the job reached Delivered
 * @param {{ id, department, active }[]} input.accountsUsers
 * @param {Map<string, { id, department }>} input.usersById
 * @param {number} input.nowMs
 */
export function buildMoneyEvents({ job, history, holds, cancelledAt, deliveredAt, accountsUsers, usersById, nowMs }) {
  if (isComplimentary(job)) return [];
  const jobNo = Number(job.job_no);
  const scopeKey = moneyScopeKey(jobNo);
  const crm = job.order_handled_by_id ? usersById.get(job.order_handled_by_id) : null;
  const crmUser = crm && crm.department === "CRM" ? crm : null;
  const events = [];
  const event = (user, key, type, failure, at, details) =>
    events.push({
      event_key: `${scopeKey}:${key}:${user.id}`,
      scope_key: scopeKey,
      user_id: user.id,
      department: user.department,
      component: "money",
      event_type: type,
      items: 1,
      failure,
      event_at: new Date(at),
      job_no: jobNo,
      version_no: details.version_no ?? null,
      details,
      appealable_until: null,
      appeal_ref_id: null,
    });

  // ── bill ──
  const billAt = job.bill_created === "yes" ? ms(job.bill_created_at) : null;
  const billRecipients = [...(crmUser ? [crmUser] : []), ...accountsUsers.filter((u) => u.active !== false)];
  for (const o of billOutcomes(history, { billAt, cancelledAt, holds, nowMs })) {
    const details = { version_no: o.version_no, result: o.result, deadline: new Date(o.deadline).toISOString(), bill_at: billAt === null ? null : new Date(billAt).toISOString() };
    for (const u of billRecipients) event(u, `bill:v${o.version_no}`, "bill", o.result === "missed" ? 1 : 0, o.at, details);
  }

  // ── payment ──
  const cancelled = cancelledAt !== null || job.status === "cancelled";
  if (crmUser && !cancelled) {
    const paidAt = job.payment_status === "Paid" ? ms(job.paid_at) : null;
    const due = paymentDueAt({ clientType: job.client_type, deliveryDate: job.delivery_date, deliveredAt });
    const details = { client_type: job.client_type, due_at: due === null ? null : new Date(due).toISOString(), paid_at: paidAt === null ? null : new Date(paidAt).toISOString() };
    if (paidAt !== null && (due === null || paidAt <= due)) event(crmUser, "payment", "payment", 0, paidAt, { ...details, result: "on_time" });
    else if (due !== null && nowMs > due) event(crmUser, "payment", "payment", 1, due, { ...details, result: "late" });
  }
  return events;
}