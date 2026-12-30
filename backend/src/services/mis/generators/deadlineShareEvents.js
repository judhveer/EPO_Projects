// ═══════════════════════════════════════════════════════════════════════════
//  MIS missed deadline shares (step 3.4d part 2, decided 30 Dec 2026)
//
//  Pure: no database. Component "time".
//
//  Where the extra time went   Biggest          Smaller   Smallest
//  design                      designer         Process   CRM 0.25
//                                               Coord 0.5
//  approval / client wait      CRM              —         —
//  production, held by workers workers          Prod.     Process Coord + CRM
//                                               Coord 0.5
//  production, waiting         Production Coord —         Process Coord + CRM
//  out for delivery not in 10% Production Coord —         Process Coord + CRM
//  delivery person late        delivery person 1.0 alone — nobody else
//                              shares that miss (Q9, D12)
//  Smallest = 0.25; for a direct-to-production job the Process Coordinator's
//  smallest is 0.1 (D11).
//
//  Biggest = 1.0, split by overrun % when more than one part was over (D2).
//  Workers on the stage at the miss who had not completed get 1.0 (D4).
//  Nobody over (also: waiting for the client) → CRM 1.0 (D5, D6).
//  One person keeps only their highest share for one miss.
//  Both Process Coordinators get their share (D7). Production Coordinators:
//  those checked in during that extra time, else all (D8); for the waiting
//  part, during the whole waiting stretch that ran into it (D13). CRM: the
//  handling CRM (D9).
//
//  Items (D10): Process Coordinators — every met or missed deadline of an
//  In-Bound job is an item (failure = their share, 0 when met). Production
//  Coordinators — the same for jobs that reached production. Everyone else's
//  share is extra failure weight (items 0): their items are already designs,
//  approvals, assignments and deliveries.
// ═══════════════════════════════════════════════════════════════════════════

import { MIS_COVERED_DEPARTMENTS } from "../../../models/misModels/MisScoreEvent.model.js";

export const SHARE = Object.freeze({ biggest: 1, smaller: 0.5, smallest: 0.25, verySmall: 0.1 });

const ms = (v) => (v == null ? null : v instanceof Date ? v.getTime() : typeof v === "number" ? v : new Date(v).getTime());
const iso = (v) => (v == null ? null : new Date(ms(v)).toISOString());
const round4 = (x) => Math.round(x * 10000) / 10000;

export const deadlineScopeKey = (jobNo) => `job:${jobNo}:deadline`;

const presentDuring = (coordinators, from, to) => coordinators.filter((c) => c.intervals.some(([a, b]) => a <= to && b >= from));

/**
 * Shares of one missed deadline.
 *
 * @param {object} input
 * @param {object[]} input.parts            from overBudgetParts()
 * @param {string[]} input.notCompleted     worker ids from workersNotCompletedAt()
 * @param {boolean} input.directToProduction
 * @param {string|null} input.crmId
 * @param {string[]} input.processCoordinatorIds
 * @param {{ id, active, intervals }[]} input.productionCoordinators
 * @returns {Map<string, { share: number, why: string[] }>}
 */
export function missShares({ parts, notCompleted, directToProduction, crmId, processCoordinatorIds, productionCoordinators }) {
  const shares = new Map();
  const give = (id, share, why) => {
    if (!id) return;
    const cur = shares.get(id) ?? { share: 0, why: [] };
    cur.why.push(`${why} ${round4(share)}`);
    if (share > cur.share) cur.share = share;
    shares.set(id, cur);
  };
  const smallestPc = directToProduction ? SHARE.verySmall : SHARE.smallest;
  const prodCoords = (windows) => {
    const p = productionCoordinators.filter((c) => windows.some((w) => presentDuring([c], w.from, w.to).length));
    return (p.length ? p : productionCoordinators.filter((c) => c.active !== false)).map((c) => c.id);
  };

  // D12 (rules Q9): the delivery person was late → they alone carry this miss
  const late = parts.filter((p) => p.kind === "delivery");
  if (late.length) {
    for (const p of late) give(p.deliveryWorkerId, SHARE.biggest, "delivery person late (nobody else shares)");
    return shares;
  }

  const total = parts.reduce((s, p) => s + p.pct, 0);
  if (!parts.length || total <= 0) {
    give(crmId, SHARE.biggest, "nobody over budget: CRM");
  }
  for (const p of parts) {
    const big = parts.length > 1 ? p.pct / total : SHARE.biggest;
    switch (p.kind) {
      case "design":
        give(p.designerId, big, "design over: designer");
        for (const id of processCoordinatorIds) give(id, SHARE.smaller, "design over: process coordinator");
        give(crmId, SHARE.smallest, "design over: CRM");
        break;
      case "approval":
        give(crmId, big, "approval over: CRM");
        break;
      case "production_worker":
        for (const id of p.workerIds) give(id, big, "production held by worker");
        for (const id of prodCoords([p.window])) give(id, SHARE.smaller, "production held by worker: production coordinator");
        for (const id of processCoordinatorIds) give(id, smallestPc, "production: process coordinator");
        give(crmId, SHARE.smallest, "production: CRM");
        break;
      case "production_wait":
        for (const id of prodCoords(p.presenceWindows?.length ? p.presenceWindows : [p.window])) give(id, big, "production waiting: production coordinator");
        for (const id of processCoordinatorIds) give(id, smallestPc, "production: process coordinator");
        give(crmId, SHARE.smallest, "production: CRM");
        break;
      case "dispatch":
        for (const id of prodCoords([p.window])) give(id, big, "out for delivery not in 10%: production coordinator");
        for (const id of processCoordinatorIds) give(id, smallestPc, "out for delivery: process coordinator");
        give(crmId, SHARE.smallest, "out for delivery: CRM");
        break;
      default:
        break;
    }
  }
  for (const id of notCompleted) give(id, SHARE.biggest, "on the stage at the miss, not completed");
  return shares;
}

/**
 * Ledger events of one job's deadlines.
 *
 * @param {object} input
 * @param {number} input.jobNo
 * @param {{ version_no, deadline, outcome, at }[]} input.outcomes
 * @param {(o) => ({ decided: boolean, parts: object[], notCompleted: string[] })} input.missFacts
 * @param {boolean} input.directToProduction
 * @param {(t: number) => boolean} input.reachedProductionBy  the job had reached Ready for Production by t
 * @param {string|null} input.crmId
 * @param {{ id, department }[]} input.processCoordinators
 * @param {{ id, department, active, intervals }[]} input.productionCoordinators
 * @param {Map<string, { id, department }>} input.usersById  every user that can get a share
 */
export function buildDeadlineEvents({ jobNo, outcomes, missFacts, directToProduction, reachedProductionBy, crmId, processCoordinators, productionCoordinators, usersById }) {
  const scopeKey = deadlineScopeKey(jobNo);
  const events = [];
  const activeProcess = processCoordinators.filter((c) => c.active !== false);
  for (const o of outcomes) {
    if (o.outcome !== "met" && o.outcome !== "missed") continue;
    let shares = new Map();
    let parts = [];
    if (o.outcome === "missed") {
      const facts = missFacts(o);
      if (!facts.decided) continue;
      parts = facts.parts;
      shares = missShares({
        parts,
        notCompleted: facts.notCompleted,
        directToProduction,
        crmId,
        processCoordinatorIds: activeProcess.map((c) => c.id),
        productionCoordinators,
      });
    }
    // coordinators whose scope holds this deadline: one item each, even with no share
    const scope = new Set(activeProcess.map((c) => c.id));
    if (reachedProductionBy(o.at)) for (const c of productionCoordinators.filter((x) => x.active !== false)) scope.add(c.id);

    const people = new Set([...shares.keys(), ...scope]);
    for (const id of people) {
      const user = usersById.get(id);
      if (!user || !MIS_COVERED_DEPARTMENTS.includes(user.department)) continue;
      const share = shares.get(id)?.share ?? 0;
      const inScope = scope.has(id);
      if (!inScope && share <= 0) continue;
      events.push({
        event_key: `${scopeKey}:v${o.version_no}:${id}`,
        scope_key: scopeKey,
        user_id: id,
        department: user.department,
        component: "time",
        event_type: "deadline_share",
        items: inScope ? 1 : 0,
        failure: round4(Math.min(1, share)),
        event_at: new Date(o.at),
        job_no: jobNo,
        version_no: o.version_no,
        details: {
          result: o.outcome,
          deadline: iso(o.deadline),
          share: round4(share),
          why: shares.get(id)?.why ?? [],
          over_budget: parts.map((p) => ({ kind: p.kind, round: p.round ?? null, over_minutes: Math.round(p.overMs / 60000), budget_minutes: Math.round(p.budgetMs / 60000), pct: round4(p.pct) })),
          direct_to_production: !!directToProduction,
        },
        appealable_until: null,
        appeal_ref_id: null,
      });
    }
  }
  return events;
}