import { Op, UniqueConstraintError } from "sequelize";
import db from "../../models/index.js";
import { sendPushToUser } from "../../utils/pushNotification.js";

const { ClientApproval, RedesignAppeal, JobCard, User, ActivityLog } = db;

// Approved rules: one appeal per round, filed within 7 days of the CRM choosing
// "designer mistake"; only the Boss decides; accepted = the minus is removed.
export const APPEAL_WINDOW_DAYS = 7;
export const APPEAL_TEXT_MIN = 10;
export const APPEAL_TEXT_MAX = 1000;
export const DECISION_NOTE_MAX = 1000;

const APPEAL_WINDOW_MS = APPEAL_WINDOW_DAYS * 24 * 60 * 60 * 1000;

const fail = (statusCode, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

/** Last moment an appeal can be filed for a round marked at `markedAt`. */
export function appealDeadline(markedAt) {
  return markedAt ? new Date(new Date(markedAt).getTime() + APPEAL_WINDOW_MS) : null;
}

/**
 * The designer appeals a "designer_mistake" redesign reason to the Boss.
 *
 * @param {{ clientApprovalId: string, appealText: string, user: { id: string, username: string } }} input
 */
export async function fileRedesignAppeal({ clientApprovalId, appealText, user }) {
  const text = typeof appealText === "string" ? appealText.trim() : "";
  if (text.length < APPEAL_TEXT_MIN) {
    throw fail(400, `Please explain your appeal in at least ${APPEAL_TEXT_MIN} characters.`);
  }
  if (text.length > APPEAL_TEXT_MAX) {
    throw fail(400, `The appeal can be at most ${APPEAL_TEXT_MAX} characters.`);
  }
  if (typeof clientApprovalId !== "string" || !clientApprovalId) {
    throw fail(400, "The redesign round is required.");
  }

  const t = await db.sequelize.transaction();
  try {
    const round = await ClientApproval.findByPk(clientApprovalId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!round) throw fail(404, "Redesign round not found.");
    if (round.redesign_reason !== "designer_mistake") {
      throw fail(409, "Only a redesign marked as a designer mistake can be appealed.");
    }
    if (round.redesign_designer_id !== user.id) {
      throw fail(403, "Only the designer this mistake was given to can appeal it.");
    }

    const now = new Date();
    const deadline = appealDeadline(round.redesign_marked_at);
    if (!deadline || now.getTime() > deadline.getTime()) {
      throw fail(409, `The appeal window (${APPEAL_WINDOW_DAYS} days) for this redesign has closed.`);
    }

    const existing = await RedesignAppeal.findOne({
      where: { client_approval_id: round.id },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (existing) throw fail(409, "You have already appealed this redesign.");

    const appeal = await RedesignAppeal.create(
      {
        client_approval_id: round.id,
        job_no: round.job_no,
        designer_id: user.id,
        appeal_text: text,
        appealed_at: now,
        status: "pending",
      },
      { transaction: t },
    );

    await ActivityLog.create(
      {
        job_no: round.job_no,
        performed_by_id: user.id,
        action: "redesign_appeal_filed",
        meta: { appeal_id: appeal.id, client_approval_id: round.id, round: round.instance },
      },
      { transaction: t },
    );

    await t.commit();

    notifyBossOfAppeal({ jobNo: round.job_no, designerName: user.username })
      .catch((err) => console.warn(`Appeal notification failed for job ${round.job_no}:`, err.message));

    return appeal;
  } catch (err) {
    if (!t.finished) await t.rollback().catch(() => {});
    // Two clicks at the same moment: the unique index lets only one through
    if (err instanceof UniqueConstraintError) throw fail(409, "You have already appealed this redesign.");
    throw err;
  }
}

/**
 * The Boss decides a pending appeal. accepted = the designer's minus is removed.
 *
 * @param {{ appealId: string, decision: "accepted"|"rejected", note?: string, user: { id: string, username: string } }} input
 */
export async function decideRedesignAppeal({ appealId, decision, note, user }) {
  if (!["accepted", "rejected"].includes(decision)) {
    throw fail(400, 'Decision must be "accepted" or "rejected".');
  }
  const cleanNote = typeof note === "string" ? note.trim() : "";
  if (cleanNote.length > DECISION_NOTE_MAX) {
    throw fail(400, `The note can be at most ${DECISION_NOTE_MAX} characters.`);
  }

  const t = await db.sequelize.transaction();
  try {
    const appeal = await RedesignAppeal.findByPk(appealId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!appeal) throw fail(404, "Appeal not found.");
    if (appeal.status !== "pending") {
      throw fail(409, `This appeal was already ${appeal.status}.`);
    }

    const now = new Date();
    await appeal.update(
      { status: decision, decided_by_id: user.id, decided_at: now, decision_note: cleanNote || null },
      { transaction: t },
    );

    await ActivityLog.create(
      {
        job_no: appeal.job_no,
        performed_by_id: user.id,
        action: "redesign_appeal_decided",
        meta: { appeal_id: appeal.id, client_approval_id: appeal.client_approval_id, decision },
      },
      { transaction: t },
    );

    const round = await ClientApproval.findByPk(appeal.client_approval_id, {
      attributes: ["redesign_marked_by_id"],
      transaction: t,
    });

    await t.commit();

    notifyAppealDecided({
      jobNo: appeal.job_no,
      decision,
      designerId: appeal.designer_id,
      crmId: round?.redesign_marked_by_id ?? null,
    }).catch((err) => console.warn(`Appeal decision notification failed for job ${appeal.job_no}:`, err.message));

    return appeal;
  } catch (err) {
    if (!t.finished) await t.rollback().catch(() => {});
    throw err;
  }
}

/**
 * Rounds where the CRM marked this designer's work as a mistake, newest first,
 * with the appeal (if any) and whether an appeal can still be filed.
 */
export async function listMyRedesignMistakes(userId, { limit = 100 } = {}) {
  const rounds = await ClientApproval.findAll({
    where: { redesign_designer_id: userId, redesign_reason: "designer_mistake" },
    attributes: ["id", "job_no", "instance", "client_feedback", "redesign_marked_at"],
    include: [
      { model: User, as: "redesignMarkedBy", attributes: ["id", "username"] },
      { model: JobCard, as: "jobCard", attributes: ["job_no", "client_name"] },
      {
        model: RedesignAppeal,
        as: "appeal",
        attributes: ["id", "status", "appeal_text", "appealed_at", "decided_at", "decision_note"],
      },
    ],
    order: [["redesign_marked_at", "DESC"]],
    limit,
  });

  const now = Date.now();
  return rounds.map((r) => {
    const deadline = appealDeadline(r.redesign_marked_at);
    const plain = r.get({ plain: true });
    return {
      ...plain,
      appeal_deadline: deadline,
      can_appeal: !plain.appeal && !!deadline && now <= deadline.getTime(),
    };
  });
}

/** Every appeal for the Boss: pending first (oldest first), then decided (newest first). */
export async function listAllRedesignAppeals({ decidedLimit = 200 } = {}) {
  const include = [
    {
      model: ClientApproval,
      as: "clientApproval",
      attributes: ["id", "instance", "client_feedback", "redesign_marked_at"],
      include: [{ model: User, as: "redesignMarkedBy", attributes: ["id", "username"] }],
    },
    { model: JobCard, as: "jobCard", attributes: ["job_no", "client_name", "order_handled_by"] },
    { model: User, as: "designer", attributes: ["id", "username"] },
    { model: User, as: "decidedBy", attributes: ["id", "username"] },
  ];

  const [pending, decided] = await Promise.all([
    RedesignAppeal.findAll({ where: { status: "pending" }, include, order: [["appealed_at", "ASC"]] }),
    RedesignAppeal.findAll({
      where: { status: { [Op.ne]: "pending" } },
      include,
      order: [["decided_at", "DESC"]],
      limit: decidedLimit,
    }),
  ]);
  return { pending, decided };
}

// ── Notifications ─────────────────────────────────────────────────────────────

const pushBase = (title, body, url, tag) => ({
  title,
  body,
  icon: "/favicon.png",
  vibrate: [1000, 200, 1000],
  requireInteraction: true,
  data: { url, tag },
});

async function notifyBossOfAppeal({ jobNo, designerName }) {
  const bosses = await User.findAll({ where: { role: "BOSS", isActive: true }, attributes: ["id"] });
  await Promise.allSettled(
    bosses.map((b) =>
      sendPushToUser(
        b.id,
        pushBase(
          `Redesign appeal: Job #${jobNo}`,
          `${designerName} appealed a "designer mistake" redesign. Please review it.`,
          "/job-fms/redesign-appeals",
          `job-${jobNo}-appeal`,
        ),
      ),
    ),
  );
}

async function notifyAppealDecided({ jobNo, decision, designerId, crmId }) {
  const accepted = decision === "accepted";
  const title = `Job #${jobNo}: redesign appeal ${accepted ? "accepted" : "rejected"}`;
  const tag = `job-${jobNo}-appeal`;
  const tasks = [
    sendPushToUser(
      designerId,
      pushBase(title, accepted ? "Sir removed the designer-mistake minus." : "Sir kept the designer-mistake minus.", "/job-fms/designer", tag),
    ),
  ];
  if (crmId) {
    tasks.push(
      sendPushToUser(
        crmId,
        pushBase(
          title,
          accepted
            ? "Sir accepted the designer's appeal on the redesign you marked as a designer mistake."
            : "Sir rejected the designer's appeal on the redesign you marked as a designer mistake.",
          "/job-fms/crm",
          tag,
        ),
      ),
    );
  }
  await Promise.allSettled(tasks);
}