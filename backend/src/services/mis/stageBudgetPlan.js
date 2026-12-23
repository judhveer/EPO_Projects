// ═══════════════════════════════════════════════════════════════════════════
//  MIS stage budget planner (approved MIS rules, section 3; decisions of 22 Dec 2026)
//
//  Pure function: given one job's recorded timeline (stage tracking, delivery
//  date versions, holds) it returns every stage budget row the job should have.
//  No database access — stageBudget.service.js loads the data and saves the rows.
//
//  Stages and their clocks:
//    design     designer    job card created (redesign round: client changes recorded) → Sent for Approval
//    approval   crm         Sent for Approval → client approved / client changes recorded
//    production production  Ready for Production (direct job: job card created) → Ready to Dispatch
//    dispatch   delivery    Ready to Dispatch → Out for Delivery, or Delivered when the
//                           client collected it (shipment jobs only)
//
//  Budget shares of the window "job created → delivery date" on each stage's own clock:
//    design job, shipment   design .40  approval .10  production .40  dispatch .10
//    design job, pickup     design .40  approval .10  production .40  (spare .10)
//    direct job, shipment                             production .80  dispatch .20
//    direct job, pickup                               production .90  (spare .10)
//    Out-Bound design job   only design and approval are measured (production happens
//                           at another press and is not tracked yet); Out-Bound direct: nothing.
//
//  Relay rule: each stage gets its full budget from the moment it receives the job.
//  Redesign round: up to the design 40% point or 4 designer hours, whichever is later.
//  Approval round 2+: 30 CRM minutes.
//  New delivery date (edit, forced update, unhold with a new date): a new version.
//    The open stage's row is closed as "superseded" at the change; the stages still
//    left (current one included) share the new window (change → new date) in the
//    same ratio as before. The stage that is open at the change keeps the later of
//    its old due time and its new share (decided 22 Dec 2026: a date pulled earlier
//    never cuts the time of the person working on the job at that moment).
//  Hold: every clock stops — the due time moves by the hold, and hold time inside
//    an overrun is not counted.
//  Cancel: open rows close as "cancelled" with no overrun counted.
//  A saved budget (budget_ms + base_due_at) is never recalculated (a holiday added
//  later does not change it): pass saved rows in `saved`.
// ═══════════════════════════════════════════════════════════════════════════

import { workingMsBetween, addWorkingMs } from "./workingClock.js";

export const STAGES = Object.freeze(["design", "approval", "production", "dispatch"]);
export const STAGE_CLOCK = Object.freeze({
  design: "designer",
  approval: "crm",
  production: "production",
  dispatch: "delivery",
});

// Order used to find "the stages still left"; spare is the pickup jobs' unused 10%.
const SHARE_ORDER = ["design", "approval", "production", "dispatch", "spare"];

const BASE_SHARES = Object.freeze({
  design_shipment: { design: 0.4, approval: 0.1, production: 0.4, dispatch: 0.1 },
  design_pickup: { design: 0.4, approval: 0.1, production: 0.4, spare: 0.1 },
  direct_shipment: { production: 0.8, dispatch: 0.2 },
  direct_pickup: { production: 0.9, spare: 0.1 },
});

export const REDESIGN_MIN_MS = 4 * 60 * 60 * 1000; // 4 designer hours
export const APPROVAL_ROUND_MS = 30 * 60 * 1000; //   30 CRM minutes

const ms = (d) => (d instanceof Date ? d.getTime() : new Date(d).getTime());
// DATETIME columns keep whole seconds: due times are cut to the second, so a saved
// row and a fresh calculation always give exactly the same values.
const toSecond = (t) => Math.floor(t / 1000) * 1000;

/**
 * Which budget table applies, and which stages are measured.
 * @param {{ is_direct_to_production: boolean, is_pickup: boolean, is_outbound: boolean }} job
 */
export function jobBudgetProfile(job) {
  const kind = `${job.is_direct_to_production ? "direct" : "design"}_${job.is_pickup ? "pickup" : "shipment"}`;
  const shares = BASE_SHARES[kind];
  let measured = STAGES.filter((s) => shares[s] !== undefined);
  if (job.is_outbound) measured = measured.filter((s) => s === "design" || s === "approval");
  return { kind, shares, measured };
}

/**
 * Stage occurrences (one per round) from the stage tracking rows.
 * @returns {Array<{ stage, round, receivedAt: number, endAt: number|null, endKind: "completed"|"cancelled"|null }>}
 */
export function buildOccurrences(job, stageRows) {
  const rows = [...stageRows]
    .map((r) => ({ name: r.stage_name, at: ms(r.started_at) }))
    .sort((a, b) => a.at - b.at);
  const cancelledAt = rows.find((r) => r.name === "cancelled")?.at ?? null;
  const { measured } = jobBudgetProfile(job);
  const firstAfter = (names, after) =>
    rows.find((r) => names.includes(r.name) && r.at >= after && (cancelledAt === null || r.at <= cancelledAt)) ?? null;

  const out = [];
  const push = (stage, round, receivedAt, endRow) => {
    if (endRow) {
      out.push({ stage, round, receivedAt, endAt: endRow.at, endKind: "completed", endName: endRow.name });
    } else if (cancelledAt !== null && cancelledAt >= receivedAt) {
      out.push({ stage, round, receivedAt, endAt: cancelledAt, endKind: "cancelled", endName: "cancelled" });
    } else {
      out.push({ stage, round, receivedAt, endAt: null, endKind: null, endName: null });
    }
    return out[out.length - 1];
  };

  const created = ms(job.created_at);
  let productionFrom = null;

  if (job.is_direct_to_production) {
    productionFrom = created; // time before production receives the job is inside its budget
  } else {
    let designFrom = created;
    for (let round = 1; round <= 100; round += 1) {
      const design = push("design", round, designFrom, firstAfter(["sent_for_approval"], designFrom));
      if (design.endKind !== "completed") break;
      const approval = push("approval", round, design.endAt, firstAfter(["ready_for_production", "client_changes"], design.endAt));
      if (approval.endKind !== "completed") break;
      if (approval.endName === "client_changes") {
        designFrom = approval.endAt; // redesign round starts when the changes are recorded
        continue;
      }
      productionFrom = approval.endAt;
      break;
    }
  }

  // A job that goes straight to Delivered / Completed (client collected at Ready to
  // Dispatch) also ends the production / dispatch stage.
  if (productionFrom !== null && measured.includes("production")) {
    const production = push("production", 1, productionFrom, firstAfter(["ready_to_dispatch", "delivered", "completed"], productionFrom));
    if (production.endKind === "completed" && production.endName === "ready_to_dispatch" && measured.includes("dispatch")) {
      push("dispatch", 1, production.endAt, firstAfter(["out_for_delivery", "delivered", "completed"], production.endAt));
    }
  }

  return out.filter((o) => measured.includes(o.stage));
}

/** Delivery date versions with their windows. Version 1's window starts at job creation. */
export function buildVersions(job, versionRows) {
  const rows = [...versionRows].sort((a, b) => a.version_no - b.version_no);
  if (rows.length === 0) {
    return [{ version_no: 1, startAt: ms(job.created_at), deliveryAt: ms(job.delivery_date) }];
  }
  return rows.map((v, i) => ({
    version_no: v.version_no,
    startAt: i === 0 ? ms(job.created_at) : ms(v.changed_at),
    deliveryAt: ms(v.delivery_date),
  }));
}

/** Shares of the stages still left when a version starts during `currentStage`. */
function sharesFrom(baseShares, currentStage) {
  const from = SHARE_ORDER.indexOf(currentStage);
  const left = SHARE_ORDER.slice(from).filter((s) => baseShares[s] !== undefined);
  const total = left.reduce((sum, s) => sum + baseShares[s], 0);
  const shares = {};
  for (const s of left) shares[s] = baseShares[s] / total;
  return shares;
}

/** Due time after every hold that started before it (every clock stops on hold). */
export function dueAfterHolds(baseDue, receivedAt, holds, clock, calendar, nowMs) {
  let due = baseDue;
  for (const h of holds) {
    const h0 = h.heldAt;
    const h1 = h.unheldAt ?? nowMs;
    if (h1 <= receivedAt) continue;
    if (h0 >= due) break;
    const start = Math.max(h0, receivedAt);
    const remaining = workingMsBetween(start, due, clock, calendar);
    due = addWorkingMs(Math.max(h1, start), remaining, clock, calendar).getTime();
  }
  return due;
}

/** Working time of holds inside [from, to) on a clock. */
export function heldMsWithin(from, to, holds, clock, calendar, nowMs) {
  let total = 0;
  for (const h of holds) {
    const a = Math.max(h.heldAt, from);
    const b = Math.min(h.unheldAt ?? nowMs, to);
    if (b > a) total += workingMsBetween(a, b, clock, calendar);
  }
  return total;
}

/**
 * Every budget row the job should have.
 *
 * @param {object} input
 * @param {{ job_no, created_at, delivery_date, is_direct_to_production, is_pickup, is_outbound }} input.job
 * @param {Array<{ stage_name, started_at }>} input.stageRows
 * @param {Array<{ version_no, changed_at, delivery_date }>} input.versionRows
 * @param {Array<{ held_at, unheld_at }>} input.holdRows
 * @param {{ isHoliday: (key: string) => boolean }} input.calendar
 * @param {Date} [input.now]
 * @param {Map<string, { budget_ms: number, base_due_at: Date, received_at: Date }>} [input.saved]
 *        saved snapshots by key `${version_no}|${stage}|${round}`
 */
export function planStageBudgets({ job, stageRows, versionRows, holdRows = [], calendar, now = new Date(), saved = new Map() }) {
  const nowMs = ms(now);
  const { shares: baseShares } = jobBudgetProfile(job);
  const versions = buildVersions(job, versionRows);
  const holds = holdRows
    .map((h) => ({ heldAt: ms(h.held_at), unheldAt: h.unheld_at ? ms(h.unheld_at) : null }))
    .sort((a, b) => a.heldAt - b.heldAt);

  const versionAt = (t) => {
    let v = versions[0];
    for (const x of versions) if (x.startAt <= t) v = x;
    return v;
  };

  // Shares of each version: version 1 = base table; later ones = stages still left
  // at the change, found from where the job was at that moment.
  const occurrences = buildOccurrences(job, stageRows);
  const stageAt = (t) => {
    const o = occurrences.find((x) => x.receivedAt <= t && (x.endAt === null || t < x.endAt));
    return o?.stage ?? null;
  };
  const versionShares = new Map();
  versions.forEach((v, i) => {
    if (i === 0) versionShares.set(v.version_no, baseShares);
    else {
      const current = stageAt(v.startAt);
      versionShares.set(v.version_no, current ? sharesFrom(baseShares, current) : null);
    }
  });

  const rows = [];
  let designPoint = null; // base due of the latest round-1 design row (the "40% point")

  for (const occ of occurrences) {
    const clock = STAGE_CLOCK[occ.stage];
    // split the occurrence at every version change inside it
    const cuts = versions.filter((v) => v.startAt > occ.receivedAt && (occ.endAt === null || v.startAt < occ.endAt));
    const segments = [];
    let from = occ.receivedAt;
    let byVersionChange = false;
    for (const v of cuts) {
      segments.push({ from, to: v.startAt, endKind: "superseded", byVersionChange });
      from = v.startAt;
      byVersionChange = true;
    }
    segments.push({ from, to: occ.endAt, endKind: occ.endKind, byVersionChange });

    let previousDue = null; // due of the previous segment of this same occurrence
    for (const seg of segments) {
      const version = versionAt(seg.from);
      const key = `${version.version_no}|${occ.stage}|${occ.round}`;
      const windowMs = workingMsBetween(version.startAt, version.deliveryAt, clock, calendar);

      let rule;
      let share = null;
      let budgetMs;
      const shares = versionShares.get(version.version_no);
      if (seg.byVersionChange || occ.round === 1) {
        rule = "share";
        share = shares?.[occ.stage] ?? 0;
        budgetMs = Math.round(windowMs * share);
      } else if (occ.stage === "design") {
        rule = "redesign_4h";
        const fourHours = addWorkingMs(seg.from, REDESIGN_MIN_MS, clock, calendar).getTime();
        const due = Math.max(designPoint ?? fourHours, fourHours);
        budgetMs = workingMsBetween(seg.from, due, clock, calendar);
      } else {
        rule = "approval_30m";
        budgetMs = APPROVAL_ROUND_MS;
      }

      let baseDue = toSecond(addWorkingMs(seg.from, budgetMs, clock, calendar).getTime());
      if (seg.byVersionChange && previousDue !== null && previousDue > baseDue) {
        rule = "kept_previous";
        baseDue = previousDue;
        budgetMs = workingMsBetween(seg.from, baseDue, clock, calendar);
      }
      let receivedAt = seg.from;
      const snap = saved.get(key);
      if (snap) {
        budgetMs = Number(snap.budget_ms);
        baseDue = ms(snap.base_due_at);
        receivedAt = ms(snap.received_at);
      }
      if (occ.stage === "design" && occ.round === 1) designPoint = baseDue;

      const due = toSecond(dueAfterHolds(baseDue, receivedAt, holds, clock, calendar, nowMs));
      previousDue = due;
      const endAt = seg.to;
      const heldMs = heldMsWithin(receivedAt, endAt ?? nowMs, holds, clock, calendar, nowMs);

      let overrunMs = null;
      if (endAt !== null && seg.endKind !== "cancelled") {
        overrunMs = Math.max(
          0,
          workingMsBetween(due, endAt, clock, calendar) - heldMsWithin(due, endAt, holds, clock, calendar, nowMs),
        );
      }

      rows.push({
        key,
        job_no: job.job_no,
        version_no: version.version_no,
        stage: occ.stage,
        round: occ.round,
        clock,
        budget_rule: rule,
        budget_share: share,
        window_start: new Date(version.startAt),
        window_end: new Date(version.deliveryAt),
        received_at: new Date(receivedAt),
        budget_ms: budgetMs,
        base_due_at: new Date(baseDue),
        due_at: new Date(due),
        held_ms: heldMs,
        ended_at: endAt === null ? null : new Date(endAt),
        end_reason: seg.endKind,
        overrun_ms: overrunMs,
      });
    }
  }
  return rows;
}