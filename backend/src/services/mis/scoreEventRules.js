// Pure rules for MIS score events (no database): validation of what a
// generator hands to the ledger, and comparison of stored vs new values.

import { MIS_COVERED_DEPARTMENTS, MIS_COMPONENTS } from "../../models/misModels/MisScoreEvent.model.js";
import { isEventLocked } from "./scorePeriods.js";

// Fields a generator may change on an existing (unlocked) event.
// user_id, department and component never change for a key.
export const VALUE_FIELDS = ["event_type", "items", "failure", "event_at", "job_no", "version_no", "details", "appealable_until", "appeal_ref_id"];

// ── validation ──────────────────────────────────────────────────────────────

const isDate = (d) => d instanceof Date && Number.isFinite(d.getTime());

/**
 * Checks one event from a generator. A bad event is a bug in the generator,
 * so it throws instead of being skipped quietly.
 */
export function validateEventSpec(e) {
  const problems = [];
  if (typeof e.event_key !== "string" || e.event_key.length < 3 || e.event_key.length > 191) problems.push("event_key");
  if (typeof e.scope_key !== "string" || e.scope_key.length < 3 || e.scope_key.length > 100) problems.push("scope_key");
  if (typeof e.user_id !== "string" || e.user_id.length !== 36) problems.push("user_id");
  if (!MIS_COVERED_DEPARTMENTS.includes(e.department)) problems.push(`department "${e.department}" is not scored`);
  if (!MIS_COMPONENTS.includes(e.component)) problems.push("component");
  if (typeof e.event_type !== "string" || !e.event_type || e.event_type.length > 50) problems.push("event_type");
  if (typeof e.items !== "number" || !Number.isFinite(e.items) || e.items < 0 || e.items > 999) problems.push("items");
  if (typeof e.failure !== "number" || !Number.isFinite(e.failure) || e.failure < 0 || e.failure > 1) problems.push("failure");
  if (!isDate(e.event_at)) problems.push("event_at");
  if (e.appealable_until != null && !isDate(e.appealable_until)) problems.push("appealable_until");
  if (e.job_no != null && !(Number.isSafeInteger(Number(e.job_no)) && Number(e.job_no) > 0)) problems.push("job_no");
  if (e.version_no != null && !(Number.isInteger(e.version_no) && e.version_no > 0)) problems.push("version_no");
  if (problems.length) {
    throw new Error(`scoreLedger: invalid event ${e.event_key ?? "(no key)"}: ${problems.join(", ")}`);
  }
}

// ── comparison ──────────────────────────────────────────────────────────────

// Stable JSON (sorted keys) so the same details always compare equal.
const stable = (v) => {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return v.map(stable);
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object") {
    return Object.keys(v).sort().reduce((o, k) => ((o[k] = stable(v[k])), o), {});
  }
  return v;
};

export function sameField(field, a, b) {
  if (field === "details") return JSON.stringify(stable(a)) === JSON.stringify(stable(b));
  if (field === "event_at" || field === "appealable_until") {
    if (!a || !b) return !a && !b;
    // DATETIME keeps whole seconds
    return Math.floor(new Date(a).getTime() / 1000) === Math.floor(new Date(b).getTime() / 1000);
  }
  if (field === "items" || field === "failure") return Math.abs(Number(a) - Number(b)) < 1e-6;
  if (field === "job_no" || field === "version_no") return (a == null ? null : Number(a)) === (b == null ? null : Number(b));
  return (a ?? null) === (b ?? null);
}

const NUMERIC_FIELDS = new Set(["items", "failure", "job_no", "version_no"]);

export const snapshot = (row) => {
  const out = {};
  for (const f of [...VALUE_FIELDS, "status", "void_source", "void_reason"]) {
    const v = typeof row.get === "function" ? row.get(f) : row[f];
    if (v === null || v === undefined) out[f] = null;
    else if (v instanceof Date) out[f] = v.toISOString();
    else if (NUMERIC_FIELDS.has(f)) out[f] = Number(v); // DECIMAL / BIGINT come back as strings
    else out[f] = v;
  }
  return out;
};

export const specValues = (e) => ({
  event_type: e.event_type,
  items: e.items,
  failure: e.failure,
  event_at: e.event_at,
  job_no: e.job_no ?? null,
  version_no: e.version_no ?? null,
  details: e.details ?? null,
  appealable_until: e.appealable_until ?? null,
  appeal_ref_id: e.appeal_ref_id ?? null,
});


/**
 * Cheap check before opening a transaction: would syncScopeEvents() change
 * anything for this scope? false only when it surely would not. The ledger
 * service still decides everything again inside its transaction.
 * Rows tied to an appeal are never treated as locked here (the ledger checks
 * the appeal itself).
 *
 * @param {object[]} existingRows ledger rows of the scope (any status)
 * @param {object[]} events       what the generator produces now
 * @param {Date} now
 */
export function scopeNeedsSync(existingRows, events, now) {
  const val = (row, f) => (typeof row.get === "function" ? row.get(f) : row[f]);
  const locked = (row) => !val(row, "appeal_ref_id") && isEventLocked({ event_at: val(row, "event_at"), appealable_until: val(row, "appealable_until") }, now);
  const byKey = new Map(existingRows.map((r) => [val(r, "event_key"), r]));
  const keys = new Set();

  for (const e of events) {
    keys.add(e.event_key);
    const row = byKey.get(e.event_key);
    if (!row) {
      if (e.appeal_ref_id || !isEventLocked(e, now)) return true;
      continue;
    }
    if (val(row, "status") === "voided" && val(row, "void_source") !== "recalc") continue;
    if (locked(row)) continue;
    if (val(row, "status") === "voided") return true;
    if (val(row, "user_id") !== e.user_id || val(row, "component") !== e.component) return true;
    const values = specValues(e);
    if (VALUE_FIELDS.some((f) => !sameField(f, val(row, f), values[f]))) return true;
  }
  for (const row of existingRows) {
    if (keys.has(val(row, "event_key")) || val(row, "status") !== "active") continue;
    if (!locked(row)) return true;
  }
  return false;
}