// ═══════════════════════════════════════════════════════════════════════════
//  MIS designer redesign quality (step 3.4e-1, decided 31 Dec 2026)
//
//  Pure: no database. Component "accuracy".
//
//  Accuracy = 100 × (1 − own-fault redesigns ÷ designs).
//  R1  Every design round the client decided (approved, or changes requested)
//      is one item for that round's designer:
//        designer = redesign_designer_id when the CRM marked the round,
//                   else the designer whose assignment of that round
//                   (instance) completed;
//        failure  = 1 only when the CRM chose "designer mistake";
//        date     = approved_at, or redesign_marked_at.
//      A round still with the client gives nothing yet.
//  R2  Appeal: accepted → failure 0 (the item stays); rejected → 1. The event
//      can be appealed for 7 days after the CRM marked it (appealable_until),
//      and stays open while an appeal about the round is pending
//      (appeal_ref_id = the round id).
//  R3  A round still pending when the job was cancelled gives nothing.
//      Out-Bound design jobs count too.
// ═══════════════════════════════════════════════════════════════════════════

const DAY_MS = 24 * 60 * 60 * 1000;
export const APPEAL_WINDOW_MS = 7 * DAY_MS; // same as APPEAL_WINDOW_DAYS in redesignAppeal.service.js

const ms = (v) => (v == null ? null : v instanceof Date ? v.getTime() : typeof v === "number" ? v : new Date(v).getTime());

export const redesignScopeKey = (jobNo) => `job:${jobNo}:redesign`;

/**
 * The designer of one round: marked by the CRM, else the completed assignment of that round.
 * @param {{ instance, redesign_designer_id }} round
 * @param {{ designer_id, status, instance, assigned_at }[]} assignments
 */
export function roundDesigner(round, assignments) {
  if (round.redesign_designer_id) return round.redesign_designer_id;
  const done = assignments
    .filter((a) => a.status === "completed" && Number(a.instance ?? 1) === Number(round.instance ?? 1))
    .sort((a, b) => ms(b.assigned_at) - ms(a.assigned_at));
  return done[0]?.designer_id ?? null;
}

/**
 * Redesign events of one job.
 *
 * @param {object} input
 * @param {number} input.jobNo
 * @param {{ id, instance, status, redesign_reason, redesign_designer_id, redesign_marked_at, approved_at, updated_at }[]} input.rounds  client approval rounds
 * @param {{ designer_id, status, instance, assigned_at }[]} input.assignments
 * @param {{ client_approval_id, status }[]} input.appeals
 * @param {Map<string, { id, department }>} input.usersById
 */
export function buildRedesignEvents({ jobNo, rounds, assignments, appeals, usersById }) {
  const scopeKey = redesignScopeKey(jobNo);
  const appealByRound = new Map(appeals.map((a) => [a.client_approval_id, a]));
  const events = [];
  for (const round of rounds) {
    if (round.status !== "approved" && round.status !== "changes_requested") continue;
    const designerId = roundDesigner(round, assignments);
    const user = designerId ? usersById.get(designerId) : null;
    if (!user || user.department !== "Designer") continue;

    const mistake = round.status === "changes_requested" && round.redesign_reason === "designer_mistake";
    const atMs = round.status === "approved" ? ms(round.approved_at) : ms(round.redesign_marked_at) ?? ms(round.updated_at);
    if (atMs === null) continue;
    const appeal = mistake ? appealByRound.get(round.id) ?? null : null;
    const markedMs = ms(round.redesign_marked_at) ?? atMs;

    events.push({
      event_key: `${scopeKey}:r${round.instance}:${user.id}`,
      scope_key: scopeKey,
      user_id: user.id,
      department: user.department,
      component: "accuracy",
      event_type: "design_round",
      items: 1,
      failure: mistake && appeal?.status !== "accepted" ? 1 : 0,
      event_at: new Date(atMs),
      job_no: jobNo,
      version_no: null,
      details: {
        round: Number(round.instance),
        result: round.status,
        reason: round.redesign_reason ?? null,
        appeal: appeal ? appeal.status : null,
      },
      appealable_until: mistake ? new Date(markedMs + APPEAL_WINDOW_MS) : null,
      appeal_ref_id: mistake ? round.id : null,
    });
  }
  return events;
}