// ═══════════════════════════════════════════════════════════════════════════
//  MIS money event sweep (step 3.4e-2): bills and payments.
//
//  Looks only at jobs created on or after MIS_START_DATE that are still
//  running, changed since the start of last week, still without a bill, or
//  still not paid (a deadline or a payment due time can pass while nothing on
//  the job changes), plus jobs with money events of last week or this week.
// ═══════════════════════════════════════════════════════════════════════════

import { Op } from "sequelize";
import db from "../../models/index.js";
import { getMisStartDate } from "./stageBudget.service.js";
import { istWeekStart } from "./scorePeriods.js";
import { scopeNeedsSync } from "./scoreEventRules.js";
import { syncScopeEvents } from "./scoreLedger.service.js";
import { buildMoneyEvents, moneyScopeKey } from "./generators/moneyEvents.js";

const { JobCard, JobHold, User, StageTracking, DeliveryDateHistory, MisScoreEvent } = db;

const DAY_MS = 24 * 60 * 60 * 1000;
const SCOPE_RE = /^job:(\d+):money$/;
const BATCH = 100;
const ms = (v) => (v == null ? null : new Date(v).getTime());

const emptySummary = () => ({ jobs: 0, scopes: 0, unchanged: 0, synced: 0, inserted: 0, updated: 0, restored: 0, voided: 0, skippedLocked: 0, skippedDecision: 0, failed: 0 });

async function jobsToCheck(since, misStart) {
  const [jobs, ledger] = await Promise.all([
    JobCard.findAll({
      attributes: ["job_no"],
      where: {
        created_at: { [Op.gte]: misStart },
        [Op.or]: [
          { status: { [Op.notIn]: ["delivered", "completed", "cancelled"] } },
          { updated_at: { [Op.gte]: since } },
          { bill_created: "no", status: { [Op.ne]: "cancelled" } },
          { payment_status: { [Op.in]: ["Un-paid", "Half Paid"] }, status: { [Op.ne]: "cancelled" } },
        ],
      },
      raw: true,
    }),
    MisScoreEvent.findAll({ attributes: ["scope_key"], where: { scope_key: { [Op.like]: "job:%:money" }, event_at: { [Op.gte]: since } }, group: ["scope_key"], raw: true }),
  ]);
  const set = new Set(jobs.map((j) => Number(j.job_no)));
  for (const r of ledger) {
    const m = SCOPE_RE.exec(r.scope_key);
    if (m) set.add(Number(m[1]));
  }
  return [...set].sort((a, b) => a - b);
}

/** CRM and Accounts users (Accounts with their active flag). */
export async function loadMoneyUsers() {
  const users = await User.findAll({ where: { department: { [Op.in]: ["CRM", "Accounts"] } }, attributes: ["id", "department", "isActive"], raw: true });
  return {
    usersById: new Map(users.map((u) => [u.id, u])),
    accountsUsers: users
      .filter((u) => u.department === "Accounts")
      .map((u) => ({ id: u.id, department: u.department, active: u.isActive !== false && u.isActive !== 0 })),
  };
}

const groupByJob = (rows) => {
  const m = new Map();
  for (const r of rows) {
    const k = Number(r.job_no);
    const list = m.get(k) ?? [];
    list.push(r);
    m.set(k, list);
  }
  return m;
};

/** Everything one batch of jobs needs, grouped by job number. */
export async function loadMoneyFacts(jobNos) {
  const where = { job_no: { [Op.in]: jobNos } };
  const [jobs, history, holds, trail] = await Promise.all([
    JobCard.findAll({
      where,
      attributes: ["job_no", "createdAt", "status", "client_type", "delivery_date", "bill_created", "bill_created_at", "payment_status", "paid_at", "order_handled_by_id"],
      raw: true,
    }),
    DeliveryDateHistory.findAll({ where, attributes: ["job_no", "version_no", "delivery_date", "changed_at"], raw: true }),
    JobHold.findAll({ where, attributes: ["job_no", "held_at", "unheld_at"], raw: true }),
    StageTracking.findAll({ where: { ...where, stage_name: { [Op.in]: ["delivered", "completed", "cancelled"] } }, attributes: ["job_no", "stage_name", "started_at"], raw: true }),
  ]);
  const by = { history: groupByJob(history), holds: groupByJob(holds), trail: groupByJob(trail) };
  const out = new Map();
  for (const job of jobs) {
    const n = Number(job.job_no);
    out.set(n, { job, history: by.history.get(n) ?? [], holds: by.holds.get(n) ?? [], trail: by.trail.get(n) ?? [] });
  }
  return out;
}

/** The money events of one job (pure once the facts are loaded). Not in the MIS → none. */
export function jobMoneyEvents(facts, { usersById, accountsUsers, misStart, nowMs }) {
  const job = facts?.job;
  if (!job || new Date(job.createdAt) < misStart) return [];
  const times = (name) => facts.trail.filter((r) => r.stage_name === name).map((r) => ms(r.started_at));
  const cancelled = times("cancelled");
  const delivered = times("delivered");
  const completed = times("completed");
  // P1: the last time the job reached Delivered (a job that skipped it: when it was completed)
  const deliveredAt = delivered.length ? Math.max(...delivered) : completed.length ? Math.min(...completed) : null;
  return buildMoneyEvents({
    job,
    history: facts.history,
    holds: facts.holds.map((h) => ({ heldAt: ms(h.held_at), unheldAt: ms(h.unheld_at) })),
    cancelledAt: cancelled.length ? Math.min(...cancelled) : null,
    deliveredAt,
    accountsUsers,
    usersById,
    nowMs,
  });
}

/**
 * @param {{ now?: Date, jobNos?: number[] }} [options] jobNos: check only these (tests)
 */
export async function runMoneyEventSweep({ now = new Date(), jobNos } = {}) {
  const summary = emptySummary();
  const misStart = getMisStartDate();
  if (!misStart) return summary;
  const nowMs = now.getTime();
  const since = new Date(istWeekStart(now).getTime() - 7 * DAY_MS);
  const all = jobNos ?? (await jobsToCheck(since, misStart));
  if (!all.length) return summary;
  const users = await loadMoneyUsers();

  for (let i = 0; i < all.length; i += BATCH) {
    const batch = all.slice(i, i + BATCH);
    const [factsByJob, ledgerRows] = await Promise.all([
      loadMoneyFacts(batch),
      MisScoreEvent.findAll({ where: { scope_key: { [Op.in]: batch.map((n) => moneyScopeKey(n)) } } }),
    ]);
    const ledgerByScope = new Map();
    for (const row of ledgerRows) {
      const list = ledgerByScope.get(row.scope_key) ?? [];
      list.push(row);
      ledgerByScope.set(row.scope_key, list);
    }
    for (const jobNo of batch) {
      summary.jobs += 1;
      summary.scopes += 1;
      const scopeKey = moneyScopeKey(jobNo);
      try {
        const events = jobMoneyEvents(factsByJob.get(jobNo), { ...users, misStart, nowMs });
        if (!scopeNeedsSync(ledgerByScope.get(scopeKey) ?? [], events, now)) {
          summary.unchanged += 1;
          continue;
        }
        const r = await syncScopeEvents({ scopeKey, events, now });
        summary.synced += 1;
        for (const k of ["inserted", "updated", "restored", "voided", "skippedLocked", "skippedDecision"]) summary[k] += r[k];
      } catch (err) {
        summary.failed += 1;
        console.error(`[misMoneyEvents] ${scopeKey} failed:`, err.message);
      }
    }
  }
  return summary;
}