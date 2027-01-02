// ═══════════════════════════════════════════════════════════════════════════
//  MIS per-job bonus sweep (step 3.6a)
//
//  Runs after the score events (it reads the ledger for errors, on-time
//  payments and on-time transferred designs). Looks only at jobs created on or
//  after MIS_START_DATE that are still running or changed since the start of
//  last week, jobs whose score events changed since then, and jobs with
//  bonuses of last week or this week.
// ═══════════════════════════════════════════════════════════════════════════

import { Op } from "sequelize";
import db from "../../models/index.js";
import { getMisStartDate } from "./stageBudget.service.js";
import { istWeekStart } from "./scorePeriods.js";
import { MIS_COVERED_DEPARTMENTS } from "../../models/misModels/MisScoreEvent.model.js";
import { syncBonusScope } from "./bonusLedger.service.js";
import { bonusScopeNeedsSync } from "./bonusRules.js";
import { buildJobBonuses, bonusScopeKey, idleDaysByWorker } from "./generators/jobBonusEvents.js";

const {
  JobCard, JobHold, User, StageTracking, DeliveryDateHistory, MisJobStageBudget, JobAssignment,
  JobProductionStageWorker, DeliveryAssignment, MisScoreEvent, MisBonusEvent,
} = db;

const DAY_MS = 24 * 60 * 60 * 1000;
const SCOPE_RE = /^job:(\d+):bonus$/;
const BATCH = 100;
const ms = (v) => (v == null ? null : new Date(v).getTime());
const parseJson = (v) => {
  if (v == null || typeof v !== "string") return v ?? null;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
};

const emptySummary = () => ({ jobs: 0, scopes: 0, unchanged: 0, synced: 0, inserted: 0, updated: 0, restored: 0, voided: 0, skippedLocked: 0, failed: 0 });

async function jobsToCheck(since, misStart) {
  const [jobs, changedEvents, bonusScopes] = await Promise.all([
    JobCard.findAll({
      attributes: ["job_no"],
      where: {
        created_at: { [Op.gte]: misStart },
        [Op.or]: [{ status: { [Op.notIn]: ["delivered", "completed", "cancelled"] } }, { updated_at: { [Op.gte]: since } }],
      },
      raw: true,
    }),
    MisScoreEvent.findAll({ attributes: ["job_no"], where: { job_no: { [Op.ne]: null }, updated_at: { [Op.gte]: since } }, group: ["job_no"], raw: true }),
    MisBonusEvent.findAll({ attributes: ["scope_key"], where: { scope_key: { [Op.like]: "job:%:bonus" }, awarded_at: { [Op.gte]: since } }, group: ["scope_key"], raw: true }),
  ]);
  const set = new Set([...jobs, ...changedEvents].map((j) => Number(j.job_no)));
  for (const r of bonusScopes) {
    const m = SCOPE_RE.exec(r.scope_key);
    if (m) set.add(Number(m[1]));
  }
  return [...set].sort((a, b) => a - b);
}

/** Covered users with their active flag. */
export async function loadBonusUsers() {
  const users = await User.findAll({ where: { department: { [Op.in]: MIS_COVERED_DEPARTMENTS } }, attributes: ["id", "department", "isActive"], raw: true });
  return new Map(users.map((u) => [u.id, { id: u.id, department: u.department, active: u.isActive !== false && u.isActive !== 0 }]));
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

/** Everything one batch of jobs needs, grouped by job number, plus the idle breach days of their workers. */
export async function loadBonusFacts(jobNos) {
  const where = { job_no: { [Op.in]: jobNos } };
  const [jobs, history, holds, trail, rows, design, production, delivery, ledger] = await Promise.all([
    JobCard.findAll({
      where,
      attributes: ["job_no", "createdAt", "status", "execution_location", "delivery_location", "is_direct_to_production", "order_handled_by_id", "bill_created", "bill_created_at", "payment_status"],
      raw: true,
    }),
    DeliveryDateHistory.findAll({ where, attributes: ["job_no", "version_no", "delivery_date", "changed_at"], raw: true }),
    JobHold.findAll({ where, attributes: ["job_no", "held_at", "unheld_at"], raw: true }),
    StageTracking.findAll({
      where: { ...where, stage_name: { [Op.in]: ["ready_for_production", "ready_to_dispatch", "delivered", "completed", "cancelled"] } },
      attributes: ["job_no", "stage_name", "started_at", "ended_at"],
      raw: true,
    }),
    MisJobStageBudget.findAll({ where, attributes: ["job_no", "stage", "version_no", "round", "due_at", "ended_at", "end_reason", "overrun_ms"], raw: true }),
    JobAssignment.findAll({ where, attributes: ["id", "job_no", "designer_id", "status", "instance", "assigned_at"], raw: true }),
    JobProductionStageWorker.findAll({
      where,
      attributes: ["id", "job_no", "stage_name", "worker_id", "status", "rework_round", "createdAt", "started_at", "completed_at", "cancelled_at", "total_pause_duration_seconds"],
      raw: true,
    }),
    DeliveryAssignment.findAll({ where, attributes: ["job_no", "worker_id", "status"], raw: true }),
    MisScoreEvent.findAll({ where: { ...where, status: "active" }, attributes: ["job_no", "user_id", "event_type", "failure", "event_at", "details"], raw: true }),
  ]);
  const workers = [...new Set(production.map((a) => a.worker_id).filter(Boolean))];
  const idleEvents = workers.length
    ? await MisScoreEvent.findAll({
        where: { user_id: { [Op.in]: workers }, event_type: "worker_idle", status: "active", failure: { [Op.gt]: 0 } },
        attributes: ["user_id", "scope_key", "event_type", "failure", "event_at"],
        raw: true,
      })
    : [];
  const by = {
    history: groupByJob(history),
    holds: groupByJob(holds),
    trail: groupByJob(trail),
    rows: groupByJob(rows),
    designAssignments: groupByJob(design),
    productionAssignments: groupByJob(production.map((a) => ({ ...a, created_at: a.createdAt }))),
    deliveryAssignments: groupByJob(delivery),
    ledger: groupByJob(ledger.map((e) => ({ ...e, details: parseJson(e.details) }))),
  };
  const out = new Map();
  for (const job of jobs) {
    const n = Number(job.job_no);
    const facts = { job };
    for (const [k, m] of Object.entries(by)) facts[k] = m.get(n) ?? [];
    out.set(n, facts);
  }
  return { factsByJob: out, idleDays: idleDaysByWorker(idleEvents) };
}

/** The bonuses of one job (pure once the facts are loaded). Not in the MIS → none. */
export function jobBonuses(facts, { usersById, idleDays, misStart, nowMs }) {
  const job = facts?.job;
  if (!job || new Date(job.createdAt) < misStart) return [];
  const workers = new Set(facts.productionAssignments.map((a) => a.worker_id));
  return buildJobBonuses({
    ...facts,
    holds: facts.holds.map((h) => ({ heldAt: ms(h.held_at), unheldAt: ms(h.unheld_at) })),
    idleDays: new Map([...idleDays].filter(([id]) => workers.has(id))),
    usersById,
    nowMs,
  });
}

/**
 * @param {{ now?: Date, jobNos?: number[] }} [options] jobNos: check only these (tests)
 */
export async function runJobBonusSweep({ now = new Date(), jobNos } = {}) {
  const summary = emptySummary();
  const misStart = getMisStartDate();
  if (!misStart) return summary;
  const nowMs = now.getTime();
  const since = new Date(istWeekStart(now).getTime() - 7 * DAY_MS);
  const all = jobNos ?? (await jobsToCheck(since, misStart));
  if (!all.length) return summary;
  const usersById = await loadBonusUsers();

  for (let i = 0; i < all.length; i += BATCH) {
    const batch = all.slice(i, i + BATCH);
    const [{ factsByJob, idleDays }, existing] = await Promise.all([
      loadBonusFacts(batch),
      MisBonusEvent.findAll({ where: { scope_key: { [Op.in]: batch.map((n) => bonusScopeKey(n)) } } }),
    ]);
    const existingByScope = new Map();
    for (const row of existing) {
      const list = existingByScope.get(row.scope_key) ?? [];
      list.push(row);
      existingByScope.set(row.scope_key, list);
    }
    for (const jobNo of batch) {
      summary.jobs += 1;
      summary.scopes += 1;
      const scopeKey = bonusScopeKey(jobNo);
      try {
        const bonuses = jobBonuses(factsByJob.get(jobNo), { usersById, idleDays, misStart, nowMs });
        if (!bonusScopeNeedsSync(existingByScope.get(scopeKey) ?? [], bonuses, now)) {
          summary.unchanged += 1;
          continue;
        }
        const r = await syncBonusScope({ scopeKey, bonuses, now });
        summary.synced += 1;
        for (const k of ["inserted", "updated", "restored", "voided", "skippedLocked"]) summary[k] += r[k];
      } catch (err) {
        summary.failed += 1;
        console.error(`[misJobBonus] ${scopeKey} failed:`, err.message);
      }
    }
  }
  return summary;
}