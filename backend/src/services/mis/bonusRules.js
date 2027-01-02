// ═══════════════════════════════════════════════════════════════════════════
//  MIS bonus rules (step 3.6a) — pure: no database.
//
//  What a bonus may look like, when it is locked (its week has ended) and
//  whether a scope needs a sync at all. Used by the bonus ledger writer.
// ═══════════════════════════════════════════════════════════════════════════

import { isEventLocked } from "./scorePeriods.js";
import { MIS_COVERED_DEPARTMENTS } from "../../models/misModels/MisScoreEvent.model.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_BONUS_POINTS = 100;

const ms = (v) => (v == null ? null : v instanceof Date ? v.getTime() : typeof v === "number" ? v : new Date(v).getTime());

/** A bonus is locked once the week of awarded_at has ended. */
export const isBonusLocked = (bonus, now) => isEventLocked({ event_at: bonus.awarded_at, appealable_until: null }, now);

/** Reject anything the generators should never produce. */
export function validateBonusSpec(b) {
  const bad = (msg) => {
    throw new TypeError(`bonusLedger: ${b?.bonus_key ?? "bonus"}: ${msg}`);
  };
  if (!b || typeof b !== "object") bad("not an object");
  if (typeof b.bonus_key !== "string" || !b.bonus_key || b.bonus_key.length > 191) bad("bad bonus_key");
  if (typeof b.scope_key !== "string" || !b.scope_key || b.scope_key.length > 100) bad("bad scope_key");
  if (typeof b.user_id !== "string" || !UUID_RE.test(b.user_id)) bad("bad user_id");
  if (!MIS_COVERED_DEPARTMENTS.includes(b.department)) bad(`department "${b.department}" is not covered by the MIS`);
  if (typeof b.bonus_type !== "string" || !b.bonus_type || b.bonus_type.length > 50) bad("bad bonus_type");
  if (typeof b.points !== "number" || !Number.isFinite(b.points) || b.points <= 0 || b.points > MAX_BONUS_POINTS) bad("points must be above 0");
  if (!Number.isFinite(ms(b.awarded_at))) bad("bad awarded_at");
  if (b.job_no !== null && b.job_no !== undefined && !(Number.isInteger(b.job_no) && b.job_no > 0)) bad("bad job_no");
}

const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Does a stored row already hold exactly this bonus? */
export function sameBonus(row, b) {
  return (
    row.status === "active" &&
    row.user_id === b.user_id &&
    Number(row.points) === b.points &&
    ms(row.awarded_at) === ms(b.awarded_at) &&
    row.bonus_type === b.bonus_type &&
    Number(row.job_no ?? 0) === Number(b.job_no ?? 0) &&
    sameJson(typeof row.get === "function" ? row.get("details") : row.details, b.details)
  );
}

/**
 * Precheck without a transaction: does this scope need a sync at all?
 * Locked rows and locked new bonuses are ignored (they can never change).
 */
export function bonusScopeNeedsSync(rows, bonuses, now) {
  const byKey = new Map(rows.map((r) => [r.bonus_key, r]));
  const keys = new Set(bonuses.map((b) => b.bonus_key));
  for (const b of bonuses) {
    const row = byKey.get(b.bonus_key);
    if (!row) {
      if (!isBonusLocked(b, now)) return true;
      continue;
    }
    if (!isBonusLocked(row, now) && !sameBonus(row, b)) return true;
  }
  for (const r of rows) if (r.status === "active" && !keys.has(r.bonus_key) && !isBonusLocked(r, now)) return true;
  return false;
}