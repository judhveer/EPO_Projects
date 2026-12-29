// ═══════════════════════════════════════════════════════════════════════════
//  MIS production worker events (step 3.4c-1, decided 28 Dec 2026)
//
//  Pure: no database. One worker assignment (printing, binding, quality check,
//  packaging, any rework round) of a covered user gives up to three events:
//
//  Time (items = 1) — against the job's whole production budget (3.2, until
//  Ready to Dispatch, every delivery date version):
//    the budget went late while the assignment was with the worker
//    (assigned → Done, pauses included)                 → failure 1 (at that moment)
//    Done, not suspicious, and the budget in effect was
//    not late at that moment                            → failure 0 (at Done)
//    suspicious Done, force-completed, received after the
//    budget was already late, or still open             → no item
//
//  Discipline (items = 1) — every Done (and a Quality Check defect report):
//    worked time (Done − Start − pauses) under 10 minutes → failure 1 (suspicious)
//    otherwise                                             → failure 0
//    Force-complete is not a Done and has no discipline item.
//
//  Accuracy (items = 1) — only work that a Quality Check looked at: a finished
//  printing / binding / packaging assignment is checked by the first Quality
//  Check result (Done or defect report) on the job at or after it finished:
//    caused_rework → failure 1, otherwise failure 0, dated at the QC result.
//
//  Cancelled assignments (stage reverted, job cancelled) give nothing.
// ═══════════════════════════════════════════════════════════════════════════

import { MIS_COVERED_DEPARTMENTS } from "../../../models/misModels/MisScoreEvent.model.js";
import { roundState } from "./designApprovalEvents.js";

export const SCORED_STAGES = ["printing", "binding", "quality_check", "packaging"];
export const SUSPICIOUS_DONE_SECONDS = 10 * 60;

const ms = (v) => (v == null ? null : v instanceof Date ? v.getTime() : typeof v === "number" ? v : new Date(v).getTime());
const iso = (v) => (v == null ? null : new Date(ms(v)).toISOString());

export const productionScopeKey = (jobNo) => `job:${jobNo}:production`;

/** Worked seconds of a finished assignment: Done − Start − pauses (never below 0). null = never started. */
export function workedSeconds(a) {
  if (!a.started_at || !a.completed_at) return null;
  const s = Math.floor((ms(a.completed_at) - ms(a.started_at)) / 1000) - Number(a.total_pause_duration_seconds ?? 0);
  return Math.max(0, s);
}

/** A Done pressed by the worker (or a Quality Check defect report): judged for suspicion. */
const isWorkerFinish = (a) => a.status === "completed" || a.status === "defect_reported";

/**
 * @param {object} input
 * @param {number} input.jobNo
 * @param {object[]} input.assignments  production stage worker rows of the job (any status, with created_at)
 * @param {object[]} input.productionRows  stage budget rows of stage "production" (every version)
 * @param {Map<string, { id, department }>} input.usersById
 * @param {{ held_at, unheld_at }[]} input.holdRows
 * @param {object} input.calendar
 * @param {Date} input.now
 * @returns {object[]} events
 */
export function buildProductionWorkerEvents({ jobNo, assignments, productionRows, usersById, holdRows, calendar, now }) {
  const holds = holdRows
    .map((h) => ({ heldAt: ms(h.held_at), unheldAt: h.unheld_at ? ms(h.unheld_at) : null }))
    .sort((a, b) => a.heldAt - b.heldAt);
  const state = productionRows.length ? roundState(productionRows, holds, now, calendar) : null;
  const misses = state ? state.misses : [];
  // Was the production budget already late at this moment? Judged on the latest version
  // received by then — also after it closed (a job pulled back from Ready to Dispatch).
  const lateAtMoment = (t) => {
    let current = null;
    for (const r of state ? state.rows : []) if (ms(r.received_at) <= t && (!current || r.version_no > current.version_no)) current = r;
    return !!current && misses.some((m) => m.version_no === current.version_no && m.at.getTime() <= t);
  };

  const scopeKey = productionScopeKey(jobNo);
  const nowMs = ms(now);
  const scored = assignments.filter((a) => SCORED_STAGES.includes(a.stage_name) && a.status !== "cancelled");

  // Quality Check results on the job, in time order
  const qcResults = scored
    .filter((a) => a.stage_name === "quality_check" && isWorkerFinish(a) && a.completed_at)
    .map((a) => ({ id: a.id, at: ms(a.completed_at), status: a.status }))
    .sort((x, y) => x.at - y.at);

  const events = [];
  for (const a of scored) {
    const user = usersById.get(a.worker_id);
    if (!user || !MIS_COVERED_DEPARTMENTS.includes(user.department)) continue;

    const fromMs = ms(a.created_at);
    const finished = ["completed", "force_completed", "defect_reported"].includes(a.status) && a.completed_at;
    const endMs = finished ? ms(a.completed_at) : nowMs;
    const worked = isWorkerFinish(a) ? workedSeconds(a) : null;
    const suspicious = isWorkerFinish(a) && worked !== null && worked < SUSPICIOUS_DONE_SECONDS;
    const base = {
      scope_key: scopeKey,
      user_id: user.id,
      department: user.department,
      items: 1,
      job_no: jobNo,
      version_no: null,
      appealable_until: null,
      appeal_ref_id: null,
    };
    const common = {
      assignment_id: a.id,
      stage: a.stage_name,
      rework_round: Number(a.rework_round ?? 0),
      status: a.status,
      assigned_at: iso(fromMs),
      started_at: iso(a.started_at),
      finished_at: finished ? iso(a.completed_at) : null,
      worked_seconds: worked,
    };

    // Time
    if (state) {
      const own = misses.filter((m) => m.at.getTime() >= fromMs && m.at.getTime() <= endMs);
      const budget = { misses: misses.map((m) => ({ version_no: m.version_no, at: iso(m.at) })) };
      if (own.length) {
        events.push({ ...base, event_key: `${scopeKey}:${a.id}:time`, component: "time", event_type: "production_time", failure: 1, event_at: own[0].at, version_no: own[0].version_no, details: { ...common, ...budget, result: "late" } });
      } else if (a.status !== "force_completed" && isWorkerFinish(a) && finished && !suspicious && !lateAtMoment(endMs)) {
        events.push({ ...base, event_key: `${scopeKey}:${a.id}:time`, component: "time", event_type: "production_time", failure: 0, event_at: new Date(endMs), details: { ...common, ...budget, result: "on_time" } });
      }
    }

    // Discipline: suspicious Done
    if (isWorkerFinish(a) && finished && worked !== null) {
      events.push({
        ...base,
        event_key: `${scopeKey}:${a.id}:discipline`,
        component: "discipline",
        event_type: "production_done",
        failure: suspicious ? 1 : 0,
        event_at: new Date(endMs),
        details: { ...common, result: suspicious ? "suspicious" : "ok", limit_seconds: SUSPICIOUS_DONE_SECONDS },
      });
    }

    // Accuracy: work a Quality Check looked at
    if (a.stage_name !== "quality_check" && (a.status === "completed" || a.status === "force_completed") && a.completed_at) {
      const qc = qcResults.find((r) => r.at >= ms(a.completed_at));
      if (qc) {
        const defect = !!a.caused_rework;
        events.push({
          ...base,
          event_key: `${scopeKey}:${a.id}:quality`,
          component: "accuracy",
          event_type: "production_quality",
          failure: defect ? 1 : 0,
          event_at: new Date(qc.at),
          details: { ...common, result: defect ? "defect" : "passed", qc_assignment_id: qc.id, qc_status: qc.status, qc_at: iso(qc.at) },
        });
      }
    }
  }
  return events;
}