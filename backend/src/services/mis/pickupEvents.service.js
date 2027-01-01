// ═══════════════════════════════════════════════════════════════════════════
//  MIS pickup follow-up event sweep (step 3.4e-3).
//
//  Looks only at pickup jobs created on or after MIS_START_DATE that are still
//  running (a job waiting at Ready to Dispatch changes nothing while its
//  deadline passes) or changed since the start of last week, plus jobs with
//  pickup events of last week or this week.
// ═══════════════════════════════════════════════════════════════════════════

import { Op } from "sequelize";
import db from "../../models/index.js";
import { getMisStartDate } from "./stageBudget.service.js";
import { istWeekStart } from "./scorePeriods.js";
import { scopeNeedsSync } from "./scoreEventRules.js";
import { syncScopeEvents } from "./scoreLedger.service.js";
import { buildPickupEvents, pickupScopeKey } from "./generators/pickupEvents.js";

const { JobCard, JobHold, User, StageTracking, DeliveryDateHistory, MisScoreEvent } = db;

const DAY_MS = 24 * 60 * 60 * 1000;
const SCOPE_RE = /^job:(\d+):pickup$/;
const BATCH = 100;
const ms = (v) => (v == null ? null : new Date(v).getTime());

const emptySummary = () => ({ jobs: 0, scopes: 0, unchanged: 0, synced: 0, inserted: 0, updated: 0, restored: 0, voided: 0, skippedLocked: 0, skippedDecision: 0, failed: 0 });

async function jobsToCheck(since, misStart) {
  const [jobs, ledger] = await Promise.all([
    JobCard.findAll({
      attributes: ["job_no"],
      where: {
        created_at: { [Op.gte]: misStart },
        delivery_location: { [Op.like]: "%\\_PICKUP" },
        [Op.or]: [{ status: { [Op.notIn]: ["delivered", "completed", "cancelled"] } }, { updated_at: { [Op.gte]: since } }],
      },
      raw: true,
    }),
    MisScoreEvent.findAll({ attributes: ["scope_key"], where: { scope_key: { [Op.like]: "job:%:pickup" }, event_at: { [Op.gte]: since } }, group: ["scope_key"], raw: true }),
  ]);
  const set = new Set(jobs.map((j) => Number(j.job_no)));
  for (const r of ledger) {
    const m = SCOPE_RE.exec(r.scope_key);
    if (m) set.add(Number(m[1]));
  }
  return [...set].sort((a, b) => a - b);
}

export async function loadPickupUsers() {
  const users = await User.findAll({ where: { department: "CRM" }, attributes: ["id", "department"], raw: true });
  return new Map(users.map((u) => [u.id, u]));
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
export async function loadPickupFacts(jobNos) {
  const where = { job_no: { [Op.in]: jobNos } };
  const [jobs, history, holds, trail] = await Promise.all([
    JobCard.findAll({ where, attributes: ["job_no", "createdAt", "delivery_location", "order_handled_by_id"], raw: true }),
    DeliveryDateHistory.findAll({ where, attributes: ["job_no", "version_no", "delivery_date", "changed_at"], raw: true }),
    JobHold.findAll({ where, attributes: ["job_no", "held_at", "unheld_at"], raw: true }),
    StageTracking.findAll({
      where: { ...where, stage_name: { [Op.in]: ["ready_to_dispatch", "delivered", "completed", "cancelled"] } },
      attributes: ["job_no", "stage_name", "started_at", "ended_at"],
      raw: true,
    }),
  ]);
  const by = { history: groupByJob(history), holds: groupByJob(holds), trail: groupByJob(trail) };
  const out = new Map();
  for (const job of jobs) {
    const n = Number(job.job_no);
    out.set(n, { job, history: by.history.get(n) ?? [], holds: by.holds.get(n) ?? [], trail: by.trail.get(n) ?? [] });
  }
  return out;
}

/** The pickup events of one job (pure once the facts are loaded). Not in the MIS → none. */
export function jobPickupEvents(facts, { usersById, misStart, nowMs }) {
  const job = facts?.job;
  if (!job || new Date(job.createdAt) < misStart) return [];
  const first = (name) => {
    const t = facts.trail.filter((r) => r.stage_name === name).map((r) => ms(r.started_at));
    return t.length ? Math.min(...t) : null;
  };
  return buildPickupEvents({
    job,
    history: facts.history,
    rtdRows: facts.trail.filter((r) => r.stage_name === "ready_to_dispatch"),
    collectedAt: first("delivered") ?? first("completed"),
    cancelledAt: first("cancelled"),
    holds: facts.holds.map((h) => ({ heldAt: ms(h.held_at), unheldAt: ms(h.unheld_at) })),
    usersById,
    nowMs,
  });
}

/**
 * @param {{ now?: Date, jobNos?: number[] }} [options] jobNos: check only these (tests)
 */
export async function runPickupEventSweep({ now = new Date(), jobNos } = {}) {
  const summary = emptySummary();
  const misStart = getMisStartDate();
  if (!misStart) return summary;
  const nowMs = now.getTime();
  const since = new Date(istWeekStart(now).getTime() - 7 * DAY_MS);
  const all = jobNos ?? (await jobsToCheck(since, misStart));
  if (!all.length) return summary;
  const usersById = await loadPickupUsers();

  for (let i = 0; i < all.length; i += BATCH) {
    const batch = all.slice(i, i + BATCH);
    const [factsByJob, ledgerRows] = await Promise.all([
      loadPickupFacts(batch),
      MisScoreEvent.findAll({ where: { scope_key: { [Op.in]: batch.map((n) => pickupScopeKey(n)) } } }),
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
      const scopeKey = pickupScopeKey(jobNo);
      try {
        const events = jobPickupEvents(factsByJob.get(jobNo), { usersById, misStart, nowMs });
        if (!scopeNeedsSync(ledgerByScope.get(scopeKey) ?? [], events, now)) {
          summary.unchanged += 1;
          continue;
        }
        const r = await syncScopeEvents({ scopeKey, events, now });
        summary.synced += 1;
        for (const k of ["inserted", "updated", "restored", "voided", "skippedLocked", "skippedDecision"]) summary[k] += r[k];
      } catch (err) {
        summary.failed += 1;
        console.error(`[misPickupEvents] ${scopeKey} failed:`, err.message);
      }
    }
  }
  return summary;
}