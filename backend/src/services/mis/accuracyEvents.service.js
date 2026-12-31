// ═══════════════════════════════════════════════════════════════════════════
//  MIS accuracy event sweep (step 3.4e-1): CRM job card edits and designer
//  redesign quality.
//
//  Looks only at jobs created on or after MIS_START_DATE that are still
//  running or changed since the start of last week, jobs whose approval
//  rounds or redesign appeals changed since then, and jobs with edit /
//  redesign events of last week or this week.
// ═══════════════════════════════════════════════════════════════════════════

import { Op } from "sequelize";
import db from "../../models/index.js";
import { getMisStartDate } from "./stageBudget.service.js";
import { getCompanyHolidayCalendar } from "./holidayCalendar.service.js";
import { istWeekStart } from "./scorePeriods.js";
import { scopeNeedsSync } from "./scoreEventRules.js";
import { syncScopeEvents } from "./scoreLedger.service.js";
import { buildJobCardEditEvents, editScopeKey, EDIT_ACTIONS } from "./generators/jobCardEditEvents.js";
import { buildRedesignEvents, redesignScopeKey } from "./generators/redesignEvents.js";

const { JobCard, User, ActivityLog, DeliveryDateHistory, StageTracking, ClientApproval, JobAssignment, RedesignAppeal, MisScoreEvent } = db;

const DAY_MS = 24 * 60 * 60 * 1000;
const SCOPE_RE = /^job:(\d+):(edits|redesign)$/;
const BATCH = 100;

const emptySummary = () => ({ jobs: 0, scopes: 0, unchanged: 0, synced: 0, inserted: 0, updated: 0, restored: 0, voided: 0, skippedLocked: 0, skippedDecision: 0, failed: 0 });

async function jobsToCheck(since, misStart) {
  const [jobs, rounds, appeals, ledger] = await Promise.all([
    JobCard.findAll({
      attributes: ["job_no"],
      where: {
        created_at: { [Op.gte]: misStart },
        [Op.or]: [{ status: { [Op.notIn]: ["delivered", "completed", "cancelled"] } }, { updated_at: { [Op.gte]: since } }],
      },
      raw: true,
    }),
    ClientApproval.findAll({ attributes: ["job_no"], where: { updated_at: { [Op.gte]: since } }, group: ["job_no"], raw: true }),
    RedesignAppeal.findAll({ attributes: ["job_no"], where: { updated_at: { [Op.gte]: since } }, group: ["job_no"], raw: true }),
    MisScoreEvent.findAll({
      attributes: ["scope_key"],
      where: { [Op.or]: [{ scope_key: { [Op.like]: "job:%:edits" } }, { scope_key: { [Op.like]: "job:%:redesign" } }], event_at: { [Op.gte]: since } },
      group: ["scope_key"],
      raw: true,
    }),
  ]);
  const set = new Set([...jobs, ...rounds, ...appeals].map((j) => Number(j.job_no)));
  for (const r of ledger) {
    const m = SCOPE_RE.exec(r.scope_key);
    if (m) set.add(Number(m[1]));
  }
  return [...set].sort((a, b) => a - b);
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
export async function loadAccuracyFacts(jobNos) {
  const where = { job_no: { [Op.in]: jobNos } };
  const [jobs, logs, history, trail, rounds, assignments, appeals] = await Promise.all([
    JobCard.findAll({ where, attributes: ["job_no", "createdAt", "created_by_id", "delivery_location"], raw: true }),
    ActivityLog.findAll({ where: { ...where, action: { [Op.in]: EDIT_ACTIONS } }, attributes: ["id", "job_no", "action", "meta", "performed_by_id", "createdAt"], raw: true }),
    DeliveryDateHistory.findAll({ where, attributes: ["job_no", "change_type", "changed_at"], raw: true }),
    StageTracking.findAll({ where: { ...where, stage_name: "ready_to_dispatch" }, attributes: ["job_no", "stage_name", "started_at"], raw: true }),
    ClientApproval.findAll({
      where,
      attributes: ["id", "job_no", "instance", "status", "redesign_reason", "redesign_designer_id", "redesign_marked_at", "approved_at", "updatedAt"],
      raw: true,
    }),
    JobAssignment.findAll({ where, attributes: ["job_no", "designer_id", "status", "instance", "assigned_at"], raw: true }),
    RedesignAppeal.findAll({ where, attributes: ["job_no", "client_approval_id", "status"], raw: true }),
  ]);
  const by = {
    logs: groupByJob(logs.map((l) => ({ ...l, created_at: l.createdAt }))),
    history: groupByJob(history),
    trail: groupByJob(trail),
    rounds: groupByJob(rounds.map((r) => ({ ...r, updated_at: r.updatedAt }))),
    assignments: groupByJob(assignments),
    appeals: groupByJob(appeals),
  };
  const out = new Map();
  for (const job of jobs) {
    const n = Number(job.job_no);
    const facts = { job };
    for (const [k, m] of Object.entries(by)) facts[k] = m.get(n) ?? [];
    out.set(n, facts);
  }
  return out;
}

/** Users who can get these events: the job card writers and the designers. */
export async function loadAccuracyUsers() {
  const users = await User.findAll({ where: { department: { [Op.in]: ["CRM", "Designer"] } }, attributes: ["id", "department"], raw: true });
  return new Map(users.map((u) => [u.id, u]));
}

/** The edit and redesign events of one job (pure once the facts are loaded). Not in the MIS → none. */
export function jobAccuracyEvents(facts, { usersById, calendar, misStart }) {
  const job = facts?.job;
  if (!job || new Date(job.createdAt) < misStart) return { edits: [], redesign: [] };
  const jobNo = Number(job.job_no);
  return {
    edits: buildJobCardEditEvents({ job, logs: facts.logs, dateHistory: facts.history, trail: facts.trail, usersById, calendar }),
    redesign: buildRedesignEvents({ jobNo, rounds: facts.rounds, assignments: facts.assignments, appeals: facts.appeals, usersById }),
  };
}

/**
 * @param {{ now?: Date, jobNos?: number[] }} [options] jobNos: check only these (tests)
 */
export async function runAccuracyEventSweep({ now = new Date(), jobNos } = {}) {
  const summary = emptySummary();
  const misStart = getMisStartDate();
  if (!misStart) return summary;
  const since = new Date(istWeekStart(now).getTime() - 7 * DAY_MS);
  const all = jobNos ?? (await jobsToCheck(since, misStart));
  if (!all.length) return summary;
  const [calendar, usersById] = await Promise.all([getCompanyHolidayCalendar(), loadAccuracyUsers()]);

  for (let i = 0; i < all.length; i += BATCH) {
    const batch = all.slice(i, i + BATCH);
    const [factsByJob, ledgerRows] = await Promise.all([
      loadAccuracyFacts(batch),
      MisScoreEvent.findAll({ where: { scope_key: { [Op.in]: batch.flatMap((n) => [editScopeKey(n), redesignScopeKey(n)]) } } }),
    ]);
    const ledgerByScope = new Map();
    for (const row of ledgerRows) {
      const list = ledgerByScope.get(row.scope_key) ?? [];
      list.push(row);
      ledgerByScope.set(row.scope_key, list);
    }
    for (const jobNo of batch) {
      summary.jobs += 1;
      let built;
      try {
        built = jobAccuracyEvents(factsByJob.get(jobNo), { usersById, calendar, misStart });
      } catch (err) {
        summary.failed += 1;
        console.error(`[misAccuracyEvents] job ${jobNo} failed:`, err.message);
        continue;
      }
      for (const [scopeKey, events] of [[editScopeKey(jobNo), built.edits], [redesignScopeKey(jobNo), built.redesign]]) {
        summary.scopes += 1;
        try {
          if (!scopeNeedsSync(ledgerByScope.get(scopeKey) ?? [], events, now)) {
            summary.unchanged += 1;
            continue;
          }
          const r = await syncScopeEvents({ scopeKey, events, now });
          summary.synced += 1;
          for (const k of ["inserted", "updated", "restored", "voided", "skippedLocked", "skippedDecision"]) summary[k] += r[k];
        } catch (err) {
          summary.failed += 1;
          console.error(`[misAccuracyEvents] ${scopeKey} failed:`, err.message);
        }
      }
    }
  }
  return summary;
}