// ═══════════════════════════════════════════════════════════════════════════
//  MIS CRM job card edits (step 3.4e-1, decided 31 Dec 2026)
//
//  Pure: no database. Component "accuracy".
//
//  Accuracy = 100 × (1 − edit minuses ÷ job cards written), for the CRM who
//  wrote the job card (created_by), whoever saved the edit (E6).
//    • every job card written            → one item, failure 0, at creation
//    • every save that changes a listed  → items 0, failure 1, at the save
//      field more than 30 minutes after
//      creation (calendar time, E7)
//  Listed fields (E1, E3): client name, execution location, delivery location,
//  proof date, delivery date, priority, production flow (Direct to
//  Production), number of files, outbound sent to, paper ordered from, MM
//  receiving date, delivery address; and every field of the job items. Adding
//  or removing an item is an edit (E2). Filling an empty field for the first
//  time is not an edit. One save is one minus, however many fields it changes.
//  Not an edit:
//    • a pickup job's delivery date changed once the job had reached Ready to
//      Dispatch (E5, Q17) — other listed fields in that save still count;
//    • a save that changes only the proof date within 1 working hour (CRM
//      clock) after a forced date update or an unhold with a new date
//      (E4, Q13).
//  The forced date update and unhold have their own screens; they are never
//  edits. Edits made before a job was cancelled stay (E8).
// ═══════════════════════════════════════════════════════════════════════════

import { addWorkingMs } from "../workingClock.js";
import { isPickupDelivery } from "../../../utils/jobFms/productionTransitions.js";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
export const EDIT_GRACE_MS = 30 * MINUTE_MS;
export const PROOF_DATE_GRACE_WORKING_MS = HOUR_MS;

/** Activity log actions written by the job card edit screen. */
export const EDIT_ACTIONS = Object.freeze(["JobCard Updated", "Job marked Direct to Production", "Job reverted to Coordinator Review"]);

/** Job card fields whose change is an edit minus (rules section 5). */
export const LISTED_JOB_CARD_FIELDS = Object.freeze([
  "client_name",
  "execution_location",
  "delivery_location",
  "proof_date",
  "delivery_date",
  "task_priority",
  "is_direct_to_production",
  "no_of_files",
  "outbound_sent_to",
  "paper_ordered_from",
  "receiving_date_for_mm",
  "delivery_address",
]);

/** History change types that come with their own screen (not edits). */
const NEW_DATE_SCREENS = new Set(["forced_after_deadline", "unhold"]);

const ms = (v) => (v == null ? null : v instanceof Date ? v.getTime() : typeof v === "number" ? v : new Date(v).getTime());

export const editScopeKey = (jobNo) => `job:${jobNo}:edits`;

/** Empty = nothing filled yet: null, blank text, or an empty list. */
export function isEmptyValue(v) {
  if (v === null || v === undefined) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "string") {
    const s = v.trim();
    if (s === "" || s === "[]") return true;
    return false;
  }
  return false;
}

const parseMeta = (meta) => {
  if (meta == null) return {};
  if (typeof meta === "object") return meta;
  try {
    return JSON.parse(meta) ?? {};
  } catch {
    return {};
  }
};

/**
 * What one edit save changed that counts (before the exemptions of E4/E5).
 *
 * @param {object} meta activity log meta ({ jobCardChanges, jobItemChanges })
 * @returns {{ fields: string[], itemsAdded: number, itemsRemoved: number, itemFields: string[] }}
 */
export function countedChanges(meta) {
  const m = parseMeta(meta);
  const card = m.jobCardChanges ?? {};
  const items = m.jobItemChanges ?? {};
  const fields = LISTED_JOB_CARD_FIELDS.filter((f) => card[f] && !isEmptyValue(card[f].from));
  const itemFields = new Set();
  for (const it of items.modified ?? []) {
    for (const [f, v] of Object.entries(it?.changes ?? {})) {
      if (!isEmptyValue(v?.from)) itemFields.add(f);
    }
  }
  return {
    fields,
    itemsAdded: (items.added ?? []).length,
    itemsRemoved: (items.removed ?? []).length,
    itemFields: [...itemFields].sort(),
  };
}

/**
 * Edit events of one job.
 *
 * @param {object} input
 * @param {{ job_no, createdAt, created_by_id, delivery_location }} input.job
 * @param {{ id, action, meta, created_at, performed_by_id }[]} input.logs   edit-screen activity logs of the job
 * @param {{ change_type, changed_at }[]} input.dateHistory
 * @param {{ stage_name, started_at }[]} input.trail                     stage tracking rows
 * @param {Map<string, { id, department }>} input.usersById
 * @param {object} input.calendar
 * @returns {object[]} events (only when the writer is a CRM)
 */
export function buildJobCardEditEvents({ job, logs, dateHistory, trail, usersById, calendar }) {
  const writer = usersById.get(job.created_by_id);
  if (!writer || writer.department !== "CRM") return [];
  const jobNo = Number(job.job_no);
  const scopeKey = editScopeKey(jobNo);
  const createdMs = ms(job.createdAt);
  const base = { scope_key: scopeKey, user_id: writer.id, department: writer.department, component: "accuracy", job_no: jobNo, version_no: null, appealable_until: null, appeal_ref_id: null };

  const events = [
    {
      ...base,
      event_key: `${scopeKey}:written:${writer.id}`,
      event_type: "job_card_written",
      items: 1,
      failure: 0,
      event_at: new Date(createdMs),
      details: { written_at: new Date(createdMs).toISOString() },
    },
  ];

  const rtdTimes = trail.filter((r) => r.stage_name === "ready_to_dispatch").map((r) => ms(r.started_at));
  const firstRtd = rtdTimes.length ? Math.min(...rtdTimes) : null;
  const newDateScreens = dateHistory.filter((h) => NEW_DATE_SCREENS.has(h.change_type)).map((h) => ms(h.changed_at));

  for (const log of [...logs].sort((a, b) => ms(a.created_at) - ms(b.created_at))) {
    if (!EDIT_ACTIONS.includes(log.action)) continue;
    const at = ms(log.created_at);
    if (at - createdMs <= EDIT_GRACE_MS) continue;
    const meta = parseMeta(log.meta);
    const c = countedChanges(meta);
    let fields = c.fields;
    const exempt = [];

    // E5: pickup job at or past Ready to Dispatch → its delivery date change is not an edit
    if (fields.includes("delivery_date")) {
      const loc = meta.jobCardChanges?.delivery_location ? meta.jobCardChanges.delivery_location.from : job.delivery_location;
      if (isPickupDelivery(loc) && firstRtd !== null && firstRtd <= at) {
        fields = fields.filter((f) => f !== "delivery_date");
        exempt.push("pickup_date_after_ready_to_dispatch");
      }
    }
    const itemChange = c.itemsAdded > 0 || c.itemsRemoved > 0 || c.itemFields.length > 0;

    // E4: only the proof date, within 1 working hour after a forced update / unhold with a new date
    if (fields.length === 1 && fields[0] === "proof_date" && !itemChange) {
      const after = newDateScreens.find((t) => t <= at && at <= addWorkingMs(t, PROOF_DATE_GRACE_WORKING_MS, "crm", calendar).getTime());
      if (after !== undefined) {
        fields = [];
        exempt.push("proof_date_after_new_date");
      }
    }
    if (!fields.length && !itemChange) continue;

    events.push({
      ...base,
      event_key: `${scopeKey}:${log.id}:${writer.id}`,
      event_type: "job_card_edit",
      items: 0,
      failure: 1,
      event_at: new Date(at),
      details: {
        log_id: log.id,
        saved_by: log.performed_by_id ?? null,
        fields,
        items_added: c.itemsAdded,
        items_removed: c.itemsRemoved,
        item_fields: c.itemFields,
        not_counted: exempt,
      },
    });
  }
  return events;
}