// ═══════════════════════════════════════════════════════════════════════════
//  MIS score ledger writer (decisions of 24 Dec 2026)
//
//  The only code that writes mis_score_events. Event generators (step 3.4)
//  rebuild every event of one scope (e.g. one job) from recorded data and hand
//  the full list to syncScopeEvents(); this service:
//    - inserts new events (unique event_key → never twice, even from 2 PM2 instances)
//    - updates an event whose values changed, while it is not locked
//    - voids ("recalc") an event the generator no longer produces, while not locked
//    - never touches a locked event (week ended, no appeal open) — option (c);
//      an appeal decided after that still reaches its event once (step 3.4e-1)
//    - never recreates an event voided by a decision (appeal accepted / Sir)
//    - keeps every change in mis_score_event_revisions
//  Rows are never deleted.
// ═══════════════════════════════════════════════════════════════════════════

import { Op } from "sequelize";
import db from "../../models/index.js";
import { isEventLocked } from "./scorePeriods.js";
import { VALUE_FIELDS, validateEventSpec, sameField, snapshot, specValues } from "./scoreEventRules.js";

const { MisScoreEvent, MisScoreEventRevision, RedesignAppeal } = db;

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });

// Deadlock (1213) / lock wait timeout (1205): InnoDB rolled the whole
// transaction back, so running it again from the start is safe.
const RETRYABLE_ERRNO = new Set([1213, 1205]);
const isRetryable = (err) => RETRYABLE_ERRNO.has(err?.parent?.errno ?? err?.original?.errno);
const MAX_ATTEMPTS = 3;

/**
 * Appeals about these refs (a redesign round id): pending, or when decided.
 * @returns {Promise<Map<string, { pending: boolean, decidedAt: number|null }>>}
 */
async function appealStates(refIds, transaction) {
  const ids = [...new Set(refIds.filter(Boolean))];
  if (ids.length === 0) return new Map();
  const rows = await RedesignAppeal.findAll({
    where: { client_approval_id: { [Op.in]: ids } },
    attributes: ["client_approval_id", "status", "decided_at"],
    raw: true,
    transaction,
  });
  const out = new Map();
  for (const r of rows) {
    out.set(r.client_approval_id, {
      pending: r.status === "pending",
      decidedAt: r.decided_at ? new Date(r.decided_at).getTime() : null,
    });
  }
  return out;
}

/**
 * An appeal keeps its event open while it is pending, and once more after it
 * is decided: until the event is written after the decision (a decision taken
 * after the appeal window, or after the week ended, must still reach the
 * event). A new event (not stored yet) is kept open only by a pending appeal.
 */
function appealOpen(row, states) {
  const s = row.appeal_ref_id ? states.get(row.appeal_ref_id) : null;
  if (!s) return false;
  if (s.pending) return true;
  const writtenAt = typeof row.get === "function" ? row.get("updatedAt") : null;
  return s.decidedAt !== null && writtenAt != null && s.decidedAt > new Date(writtenAt).getTime();
}

// ── main ────────────────────────────────────────────────────────────────────

/**
 * Makes the ledger match the generator's full list of events for one scope.
 *
 * @param {{ scopeKey: string, events: object[], now?: Date, transaction?: object }} input
 *        events: every event of the scope as the generator sees it now
 * @returns {Promise<{ inserted, updated, restored, voided, unchanged, skippedLocked, skippedDecision }>}
 */
export async function syncScopeEvents({ scopeKey, events, now = new Date(), transaction }) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await syncScopeEventsOnce({ scopeKey, events, now, transaction });
    } catch (err) {
      // Inside a caller's transaction the caller owns the retry.
      if (transaction || attempt >= MAX_ATTEMPTS || !isRetryable(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt + Math.floor(Math.random() * 50)));
    }
  }
}

async function syncScopeEventsOnce({ scopeKey, events, now, transaction }) {
  if (typeof scopeKey !== "string" || !scopeKey) throw new Error("scoreLedger: scopeKey is required.");
  const keys = new Set();
  for (const e of events) {
    validateEventSpec(e);
    if (e.scope_key !== scopeKey) throw new Error(`scoreLedger: event ${e.event_key} belongs to scope ${e.scope_key}, not ${scopeKey}.`);
    if (keys.has(e.event_key)) throw new Error(`scoreLedger: event_key ${e.event_key} appears twice.`);
    keys.add(e.event_key);
  }

  const own = !transaction;
  const t = transaction ?? (await db.sequelize.transaction());
  const result = { inserted: 0, updated: 0, restored: 0, voided: 0, unchanged: 0, skippedLocked: 0, skippedDecision: 0 };
  try {
    const existing = await MisScoreEvent.findAll({
      where: { [Op.or]: [{ scope_key: scopeKey }, { event_key: { [Op.in]: [...keys] } }] },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    const byKey = new Map(existing.map((r) => [r.event_key, r]));
    const appeals = await appealStates(
      [...existing.map((r) => r.appeal_ref_id), ...events.map((e) => e.appeal_ref_id)],
      t,
    );
    const locked = (row) => isEventLocked(row, now, { appealPending: appealOpen(row, appeals) });

    for (const e of events) {
      const row = byKey.get(e.event_key);
      if (!row) {
        if (locked(e)) {
          result.skippedLocked += 1; // its week is already closed: a locked period never changes
          continue;
        }
        await MisScoreEvent.bulkCreate(
          [{ event_key: e.event_key, scope_key: scopeKey, user_id: e.user_id, department: e.department, component: e.component, ...specValues(e) }],
          { transaction: t, ignoreDuplicates: true },
        );
        result.inserted += 1;
        continue;
      }

      if (row.user_id !== e.user_id || row.component !== e.component) {
        throw new Error(`scoreLedger: event_key ${e.event_key} already belongs to another user/component.`);
      }
      if (row.status === "voided" && row.void_source !== "recalc") {
        result.skippedDecision += 1; // removed by an appeal or by Sir: never recreated
        continue;
      }
      if (locked(row)) {
        result.skippedLocked += 1;
        continue;
      }

      const values = specValues(e);
      const changed = VALUE_FIELDS.filter((f) => !sameField(f, row.get(f), values[f]));
      const restoring = row.status === "voided";
      if (changed.length === 0 && !restoring) {
        result.unchanged += 1;
        continue;
      }
      const before = snapshot(row);
      const update = { ...Object.fromEntries(changed.map((f) => [f, values[f]])), revision: row.revision + 1 };
      if (restoring) Object.assign(update, { status: "active", void_source: null, voided_at: null, voided_by_id: null, void_reason: null });
      await row.update(update, { transaction: t });
      await MisScoreEventRevision.create(
        {
          score_event_id: row.id,
          action: restoring ? "restored" : "updated",
          before_values: before,
          after_values: snapshot(row),
          reason: restoring ? "The engine sees this event again" : `Recalculated: ${changed.join(", ")}`,
          changed_by_id: null,
          changed_at: now,
        },
        { transaction: t },
      );
      if (restoring) result.restored += 1;
      else result.updated += 1;
    }

    // Events of this scope the generator no longer produces → void (recalc), if not locked
    for (const row of existing) {
      if (row.scope_key !== scopeKey || keys.has(row.event_key) || row.status !== "active") continue;
      if (locked(row)) {
        result.skippedLocked += 1;
        continue;
      }
      const before = snapshot(row);
      await row.update(
        { status: "voided", void_source: "recalc", voided_at: now, voided_by_id: null, void_reason: "No longer produced by the engine", revision: row.revision + 1 },
        { transaction: t },
      );
      await MisScoreEventRevision.create(
        { score_event_id: row.id, action: "voided", before_values: before, after_values: snapshot(row), reason: "No longer produced by the engine", changed_by_id: null, changed_at: now },
        { transaction: t },
      );
      result.voided += 1;
    }

    if (own) await t.commit();
    return result;
  } catch (err) {
    if (own && !t.finished) await t.rollback().catch(() => {});
    throw err;
  }
}

/**
 * Removes an event because of a decision (designer appeal accepted, or Sir
 * removing a suspicious-Done flag). The engine never recreates it.
 * Refused once the event is locked (an event with an open appeal is not locked).
 *
 * @param {{ eventKey: string, source: "appeal"|"sir", byUserId: string, reason: string, now?: Date, transaction?: object }} input
 */
export async function voidScoreEventByDecision({ eventKey, source, byUserId, reason, now = new Date(), transaction }) {
  if (!["appeal", "sir"].includes(source)) throw new Error('scoreLedger: source must be "appeal" or "sir".');
  if (typeof byUserId !== "string" || byUserId.length !== 36) throw new Error("scoreLedger: byUserId is required.");
  const why = typeof reason === "string" ? reason.trim().slice(0, 255) : "";
  if (!why) throw new Error("scoreLedger: a reason is required.");

  const own = !transaction;
  const t = transaction ?? (await db.sequelize.transaction());
  try {
    const row = await MisScoreEvent.findOne({ where: { event_key: eventKey }, transaction: t, lock: t.LOCK.UPDATE });
    if (!row) throw fail(404, "Score event not found.");
    if (row.status === "voided" && row.void_source !== "recalc") {
      if (own) await t.commit();
      return row; // already removed by a decision
    }
    const appeals = await appealStates([row.appeal_ref_id], t);
    if (isEventLocked(row, now, { appealPending: appealOpen(row, appeals) })) {
      throw fail(409, "This score is locked: its week has ended.");
    }
    const before = snapshot(row);
    await row.update(
      { status: "voided", void_source: source, voided_at: now, voided_by_id: byUserId, void_reason: why, revision: row.revision + 1 },
      { transaction: t },
    );
    await MisScoreEventRevision.create(
      { score_event_id: row.id, action: "voided", before_values: before, after_values: snapshot(row), reason: why, changed_by_id: byUserId, changed_at: now },
      { transaction: t },
    );
    if (own) await t.commit();
    return row;
  } catch (err) {
    if (own && !t.finished) await t.rollback().catch(() => {});
    throw err;
  }
}