import { Op } from "sequelize";
import db from "../../models/index.js";
import { pauseRunningTimersForJob } from "./timerPause.service.js";
import { getOpenStageName, recordDeliveryDateChange } from "./deliveryDateHistory.service.js";
import {
  lockActiveAssignment,
  recalculateEstimateOnDeliveryChange,
  notifyEstimateChanged,
} from "./designerAssignment.service.js";
import { parseDeliveryInput } from "../../utils/jobFms/deliveryDateInput.js";
import { closeOpenDeadlineBlock } from "./deadlineBlock.service.js";
import { sendPushToUser, sendPushToDepartment } from "../../utils/pushNotification.js";

const { JobCard, JobHold, JobAssignment, ActivityLog, User } = db;

// Approved rules: at most 2 holds per job, a reason of at least 10 characters,
// any stage except Out for Delivery.
export const MAX_HOLDS_PER_JOB = 2;
export const HOLD_REASON_MIN = 10;
export const HOLD_REASON_MAX = 500;

const NOT_HOLDABLE_STATUS = {
  delivered: "A delivered job cannot be put on hold.",
  completed: "A completed job cannot be put on hold.",
  cancelled: "A cancelled job cannot be put on hold.",
};

const fail = (statusCode, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

/**
 * The message shown when someone tries to work on a job that is on hold, or
 * null when the job is not on hold (or does not exist — the action itself
 * then answers 404).
 *
 * @param {number|string} jobNo
 * @returns {Promise<string|null>}
 */
export async function getHoldBlockMessage(jobNo) {
  const job = await JobCard.findByPk(jobNo, { attributes: ["job_no", "is_on_hold"] });
  if (!job?.is_on_hold) return null;
  const hold = await JobHold.findOne({
    where: { job_no: job.job_no, unheld_at: null },
    attributes: ["reason"],
    order: [["hold_no", "DESC"]],
  });
  return `Job #${job.job_no} is on hold${hold?.reason ? `: ${hold.reason}` : ""}. Only CRM can unhold it.`;
}


/**
 * Adds hold info to the job rows of a list, with ONE query for the whole page:
 *   hold_count  — holds so far (0, 1 or 2), so the UI can hide "Hold" at the max
 *   active_hold — { reason, held_at, hold_no, held_by } while on hold, else null
 * Works on Sequelize instances (setDataValue → included in the JSON) or plain objects.
 *
 * @param {Array<object>} jobs
 * @returns {Promise<Array<object>>} the same array
 */
export async function attachActiveHolds(jobs) {
  if (!Array.isArray(jobs) || jobs.length === 0) return jobs;
  const jobNos = jobs.map((j) => j?.job_no).filter((n) => n !== undefined && n !== null);
  if (jobNos.length === 0) return jobs;

  const holds = await JobHold.findAll({
    where: { job_no: { [Op.in]: jobNos } },
    attributes: ["job_no", "hold_no", "reason", "held_at", "unheld_at"],
    include: [{ model: User, as: "heldBy", attributes: ["username"] }],
    raw: true,
    nest: true,
  });

  const byJob = new Map();
  for (const h of holds) {
    const key = String(h.job_no);
    const entry = byJob.get(key) ?? { count: 0, active: null };
    entry.count += 1;
    if (!h.unheld_at) {
      entry.active = {
        reason: h.reason,
        held_at: h.held_at,
        hold_no: h.hold_no,
        held_by: h.heldBy?.username ?? null,
      };
    }
    byJob.set(key, entry);
  }

  for (const job of jobs) {
    const entry = byJob.get(String(job.job_no)) ?? { count: 0, active: null };
    if (typeof job.setDataValue === "function") {
      job.setDataValue("hold_count", entry.count);
      job.setDataValue("active_hold", entry.active);
    } else {
      job.hold_count = entry.count;
      job.active_hold = entry.active;
    }
  }
  return jobs;
}


/**
 * Puts a job on hold: pauses every running timer of the job, records the hold
 * and sets jobfms_job_cards.is_on_hold. One transaction.
 *
 * @param {{ jobNo: number, reason: string, user: { id: string, username: string } }} input
 * @returns {Promise<{ hold: object, timersPaused: { designer: number, worker: number } }>}
 */
export async function holdJob({ jobNo, reason, user }) {
  const text = typeof reason === "string" ? reason.trim() : "";
  if (text.length < HOLD_REASON_MIN) {
    throw fail(400, `Please give a reason of at least ${HOLD_REASON_MIN} characters.`);
  }
  if (text.length > HOLD_REASON_MAX) {
    throw fail(400, `The reason can be at most ${HOLD_REASON_MAX} characters.`);
  }

  const t = await db.sequelize.transaction();
  try {
    // Lock order (same as the designer and production flows):
    // designer assignments → job row → production worker rows → time logs.
    const designerAssignments = await JobAssignment.findAll({
      where: { job_no: jobNo, status: "in_progress", is_paused: false },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    const job = await JobCard.findByPk(jobNo, { transaction: t, lock: t.LOCK.UPDATE });
    if (!job) throw fail(404, "Job card not found.");
    if (NOT_HOLDABLE_STATUS[job.status]) throw fail(409, NOT_HOLDABLE_STATUS[job.status]);
    if (job.is_on_hold) throw fail(409, `Job #${jobNo} is already on hold.`);

    const stage = await getOpenStageName(jobNo, t);
    if (stage === "out_for_delivery" || job.production_stage === "out_for_delivery") {
      throw fail(409, "A job that is Out for Delivery cannot be put on hold.");
    }

    const holdsSoFar = await JobHold.count({ where: { job_no: jobNo }, transaction: t });
    if (holdsSoFar >= MAX_HOLDS_PER_JOB) {
      throw fail(409, `Job #${jobNo} has already been on hold ${MAX_HOLDS_PER_JOB} times. It cannot be held again.`);
    }

    const timersPaused = await pauseRunningTimersForJob(jobNo, {
      transaction: t,
      performedById: user.id,
      designerAssignments,
    });

    const hold = await JobHold.create(
      {
        job_no: jobNo,
        hold_no: holdsSoFar + 1,
        reason: text,
        held_by_id: user.id,
        held_at: new Date(),
        job_status_at_hold: job.status,
        stage_at_hold: stage,
      },
      { transaction: t },
    );

    await job.update({ is_on_hold: true }, { transaction: t });

    await ActivityLog.create(
      {
        job_no: jobNo,
        performed_by_id: user.id,
        action: "job_put_on_hold",
        meta: {
          hold_no: hold.hold_no,
          reason: text,
          job_status: job.status,
          stage,
          timers_paused: timersPaused,
        },
      },
      { transaction: t },
    );

    await t.commit();

    notifyHoldChange({ jobNo, jobStatus: job.status, kind: "hold", reason: text, actor: user })
      .catch((err) => console.warn(`Hold notifications failed for job ${jobNo}:`, err.message));

    return { hold, timersPaused };
  } catch (err) {
    if (!t.finished) await t.rollback().catch(() => {});
    throw err;
  }
}

/**
 * Takes a job off hold. When the delivery date has already passed, a new
 * future date is required; it is saved to the job and to the delivery date
 * history as change_type "unhold". When the date has not passed, no date may
 * be sent (it is changed later through a normal edit).
 * If the job was also blocked for a passed delivery date (held while blocked),
 * the new date clears that block too (clear_type "unhold").
 * Running timers are NOT resumed: the designer / workers press Resume.
 *
 * @param {{ jobNo: number, newDeliveryDate?: string|null, user: { id: string, username: string } }} input
 */
export async function unholdJob({ jobNo, newDeliveryDate = null, user }) {
  const t = await db.sequelize.transaction();
  try {
    // Lock order: active designer assignment → job row (same as the job card edit).
    const assignment = await lockActiveAssignment(jobNo, t);
    const job = await JobCard.findByPk(jobNo, { transaction: t, lock: t.LOCK.UPDATE });
    if (!job) throw fail(404, "Job card not found.");
    if (!job.is_on_hold) throw fail(409, `Job #${jobNo} is not on hold.`);

    const hold = await JobHold.findOne({
      where: { job_no: jobNo, unheld_at: null },
      order: [["hold_no", "DESC"]],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    const now = new Date();
    const datePassed = new Date(job.delivery_date).getTime() <= now.getTime();
    const dateSent = newDeliveryDate !== null && newDeliveryDate !== undefined && newDeliveryDate !== "";

    let newDate = null;
    if (datePassed) {
      if (!dateSent) {
        throw fail(400, "The delivery date has passed. Set a new delivery date to unhold the job.");
      }
      newDate = parseDeliveryInput(newDeliveryDate);
      if (!newDate) throw fail(400, "Invalid new delivery date.");
      if (newDate.getTime() <= now.getTime()) {
        throw fail(400, "The new delivery date must be in the future.");
      }
    } else if (dateSent) {
      throw fail(400, "The delivery date has not passed. Unhold the job first, then edit the job card if the date must change.");
    }

    const stage = await getOpenStageName(jobNo, t);
    const previousDate = job.delivery_date;
    const wasDeadlineBlocked = Boolean(job.is_deadline_blocked);

    if (newDate) {
      await job.update(
        { delivery_date: newDate, is_on_hold: false, is_deadline_blocked: false },
        { transaction: t },
      );
      if (wasDeadlineBlocked) {
        await closeOpenDeadlineBlock({
          jobNo,
          userId: user.id,
          clearType: "unhold",
          newDeliveryDate: newDate,
          transaction: t,
        });
      }
      await recordDeliveryDateChange({
        job_no: jobNo,
        newDate,
        previousDate,
        changeType: "unhold",
        changedById: user.id,
        jobStatus: job.status,
        stage,
        transaction: t,
      });
      const recalc = await recalculateEstimateOnDeliveryChange({
        jobNo,
        assignment,
        performedById: user.id,
        transaction: t,
      });
      if (recalc.changed) {
        t.afterCommit(() => {
          notifyEstimateChanged({ assignmentId: recalc.assignmentId, jobNo }).catch(() => {});
        });
      }
    } else {
      await job.update({ is_on_hold: false }, { transaction: t });
    }

    if (hold) {
      await hold.update(
        {
          unheld_by_id: user.id,
          unheld_at: now,
          end_reason: "unhold",
          new_delivery_date: newDate,
        },
        { transaction: t },
      );
    }

    await ActivityLog.create(
      {
        job_no: jobNo,
        performed_by_id: user.id,
        action: "job_unheld",
        meta: {
          hold_no: hold?.hold_no ?? null,
          previous_delivery_date: newDate ? previousDate : undefined,
          new_delivery_date: newDate ? newDate.toISOString() : undefined,
          deadline_block_cleared: wasDeadlineBlocked && newDate ? true : undefined,
        },
      },
      { transaction: t },
    );

    await t.commit();

    notifyHoldChange({ jobNo, jobStatus: job.status, kind: "unhold", actor: user })
      .catch((err) => console.warn(`Unhold notifications failed for job ${jobNo}:`, err.message));

    return { hold, newDeliveryDate: newDate };
  } catch (err) {
    if (!t.finished) await t.rollback().catch(() => {});
    throw err;
  }
}

/**
 * Closes the open hold of a job that is being cancelled, inside the cancel
 * transaction. The caller sets is_on_hold = false on the job itself.
 *
 * @returns {Promise<number>} rows closed (0 or 1)
 */
export async function closeOpenHoldOnCancel({ jobNo, userId, transaction }) {
  const [count] = await JobHold.update(
    { unheld_by_id: userId, unheld_at: new Date(), end_reason: "cancelled" },
    { where: { job_no: jobNo, unheld_at: null }, transaction },
  );
  return count;
}

/**
 * Push to whoever has the job now: the active designer, the Production
 * Coordinators while the job is in production, and always the Process
 * Coordinators. Never throws to the caller (the action is already committed).
 */
async function notifyHoldChange({ jobNo, jobStatus, kind, reason = "", actor }) {
  const title = kind === "hold" ? `Job #${jobNo} put on hold` : `Job #${jobNo} is off hold`;
  const body =
    kind === "hold"
      ? `${actor.username}: ${reason}`
      : `${actor.username} took the job off hold. Work can continue.`;
  const base = {
    title,
    body,
    icon: "/favicon.png",
    vibrate: [1000, 200, 1000],
    requireInteraction: true,
  };

  const tasks = [
    sendPushToDepartment("Process Coordinator", {
      ...base,
      data: { url: "/job-fms/coordinator", tag: `job-${jobNo}-hold` },
    }),
  ];

  const assignment = await JobAssignment.findOne({
    where: { job_no: jobNo, status: { [Op.in]: ["assigned", "in_progress"] } },
    attributes: ["designer_id"],
    order: [["created_at", "DESC"]],
  });
  if (assignment?.designer_id) {
    tasks.push(
      sendPushToUser(assignment.designer_id, {
        ...base,
        data: { url: "/job-fms/designer", tag: `job-${jobNo}-hold` },
      }),
    );
  }

  if (["ready_for_production", "in_production"].includes(jobStatus)) {
    tasks.push(
      sendPushToDepartment("Production Coordinator", {
        ...base,
        data: { url: "/job-fms/production", tag: `job-${jobNo}-hold` },
      }),
    );
  }

  await Promise.allSettled(tasks);
}