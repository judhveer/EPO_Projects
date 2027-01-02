// ═══════════════════════════════════════════════════════════════════════════
//  MIS bonus ledger writer (step 3.6a, decided 2 Jan 2027)
//
//  The only code that writes mis_bonus_events. Bonus generators rebuild every
//  bonus of one scope (e.g. one job) and hand the full list to
//  syncBonusScope(); this service, like the score ledger (T1):
//    - inserts new bonuses (unique bonus_key → never twice, even from 2 PM2 instances)
//    - updates a bonus whose values changed, while its week is open
//    - voids a bonus the generator no longer gives, while its week is open
//    - never touches a bonus whose week has ended (Monday 00:00 IST)
//  Points are never negative and rows are never deleted.
// ═══════════════════════════════════════════════════════════════════════════

import { Op } from "sequelize";
import db from "../../models/index.js";
import { validateBonusSpec, sameBonus, isBonusLocked } from "./bonusRules.js";

export { validateBonusSpec, sameBonus, isBonusLocked, bonusScopeNeedsSync, MAX_BONUS_POINTS } from "./bonusRules.js";

const { MisBonusEvent } = db;

const RETRYABLE_ERRNO = new Set([1213, 1205]);
const isRetryable = (err) => RETRYABLE_ERRNO.has(err?.parent?.errno ?? err?.original?.errno);
const MAX_ATTEMPTS = 3;

const ms = (v) => (v == null ? null : v instanceof Date ? v.getTime() : typeof v === "number" ? v : new Date(v).getTime());

/**
 * Replace all bonuses of one scope with the given list (locked weeks never change).
 * @param {{ scopeKey: string, bonuses: object[], now?: Date }} input
 */
export async function syncBonusScope({ scopeKey, bonuses, now = new Date() }) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await syncBonusScopeOnce({ scopeKey, bonuses, now });
    } catch (err) {
      if (attempt < MAX_ATTEMPTS && isRetryable(err)) continue;
      throw err;
    }
  }
}

async function syncBonusScopeOnce({ scopeKey, bonuses, now }) {
  if (typeof scopeKey !== "string" || !scopeKey) throw new Error("bonusLedger: scopeKey is required.");
  const keys = new Set();
  for (const b of bonuses) {
    validateBonusSpec(b);
    if (b.scope_key !== scopeKey) throw new Error(`bonusLedger: bonus ${b.bonus_key} belongs to scope ${b.scope_key}, not ${scopeKey}.`);
    if (keys.has(b.bonus_key)) throw new Error(`bonusLedger: bonus_key ${b.bonus_key} appears twice.`);
    keys.add(b.bonus_key);
  }

  const t = await db.sequelize.transaction();
  const result = { inserted: 0, updated: 0, restored: 0, voided: 0, unchanged: 0, skippedLocked: 0 };
  try {
    const existing = await MisBonusEvent.findAll({
      where: { [Op.or]: [{ scope_key: scopeKey }, { bonus_key: { [Op.in]: [...keys] } }] },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    const byKey = new Map(existing.map((r) => [r.bonus_key, r]));

    for (const b of bonuses) {
      const values = { points: b.points, awarded_at: new Date(ms(b.awarded_at)), bonus_type: b.bonus_type, job_no: b.job_no ?? null, details: b.details ?? null };
      const row = byKey.get(b.bonus_key);
      if (!row) {
        if (isBonusLocked(b, now)) {
          result.skippedLocked += 1; // its week has ended: a closed week never changes
          continue;
        }
        await MisBonusEvent.bulkCreate([{ bonus_key: b.bonus_key, scope_key: scopeKey, user_id: b.user_id, department: b.department, ...values }], { transaction: t, ignoreDuplicates: true });
        result.inserted += 1;
        continue;
      }
      if (row.user_id !== b.user_id) throw new Error(`bonusLedger: bonus_key ${b.bonus_key} already belongs to another user.`);
      if (isBonusLocked(row, now)) {
        result.skippedLocked += 1;
        continue;
      }
      if (sameBonus(row, b)) {
        result.unchanged += 1;
        continue;
      }
      const restoring = row.status === "voided";
      await row.update(
        { ...values, revision: row.revision + 1, ...(restoring ? { status: "active", voided_at: null, void_reason: null } : {}) },
        { transaction: t },
      );
      if (restoring) result.restored += 1;
      else result.updated += 1;
    }

    // bonuses of this scope the generator no longer gives → void, if their week is open
    for (const row of existing) {
      if (row.scope_key !== scopeKey || keys.has(row.bonus_key) || row.status !== "active") continue;
      if (isBonusLocked(row, now)) {
        result.skippedLocked += 1;
        continue;
      }
      await row.update({ status: "voided", voided_at: now, void_reason: "No longer given by the engine", revision: row.revision + 1 }, { transaction: t });
      result.voided += 1;
    }

    await t.commit();
    return result;
  } catch (err) {
    if (!t.finished) await t.rollback().catch(() => {});
    throw err;
  }
}