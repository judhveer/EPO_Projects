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
import { isPickupDelivery } from "../../utils/jobFms/productionTransitions.js";
import { sendPushToUser, sendPushToDepartment } from "../../utils/pushNotification.js";

const { JobCard, DeadlineBlock, JobAssignment, ActivityLog } = db;

// Approved MIS rule "Forced date update (auto-block)": when a delivery date
// passes, the job is blocked, its running timers pause and nobody can work on
// it until the CRM sets a new date. Not blocked:
//   - delivered / completed / cancelled jobs
//   - jobs on hold (unhold already asks for a new date when the date passed)
//   - Out for Delivery (only the delivery is left; the delivery rule judges it)
//   - pickup jobs at Ready to Dispatch (the work is done; the client collects)
const FINISHED_STATUSES = ["delivered", "completed", "cancelled"];

// Max jobs blocked in one sweep run; the next run (1 minute later) takes the rest.
const SWEEP_MAX_JOBS_PER_RUN = 200;

// Push bodies list at most this many job numbers.
const MAX_JOBS_IN_PUSH = 15;

const fail = (statusCode, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

/**
 * True when a job whose date has passed must NOT be blocked because of its
 * production stage (Out for Delivery, or a pickup job at Ready to Dispatch).
 *
 * @param {{ production_stage?: string|null, delivery_location?: string|null }} job
 */
export function isExemptFromDeadlineBlock(job) {
  if (!job) return true;
  if (job.production_stage === "out_for_delivery") return true;
  if (job.production_stage === "ready_to_dispatch" && isPickupDelivery(job.delivery_location)) return true;
  return false;
}

/**
 * The message shown when someone tries to work on a blocked job, or null when
 * the job is not blocked (or does not exist — the action itself then answers 404).
 *
 * @param {number|string} jobNo
 * @returns {Promise<string|null>}
 */
export async function getDeadlineBlockMessage(jobNo) {
  const job = await JobCard.findByPk(jobNo, {
    attributes: ["job_no", "is_deadline_blocked", "order_handled_by"],
  });
  if (!job?.is_deadline_blocked) return null;
  const crm = job.order_handled_by ? ` (${job.order_handled_by})` : "";
  return `Job #${job.job_no}: the delivery date has passed. Waiting for the CRM${crm} to set a new delivery date.`;
}

/**
 * Blocks ONE job whose delivery date has passed. One transaction:
 * pause every running timer, open a jobfms_deadline_blocks row, set
 * is_deadline_blocked, write the activity log.
 *
 * Every condition is checked again under the row lock, so two PM2 instances
 * (or a CRM hold / cancel at the same moment) can never block a job twice or
 * block a job that is no longer eligible.
 *
 * @param {number} jobNo
 * @param {Date} [now]
 * @returns {Promise<null | { jobNo: number, jobStatus: string, blockNo: number,
 *   missedDate: Date, handledById: string|null, timersPaused: { designer: number, worker: number } }>}
 *   null when the job was not blocked (no longer eligible).
 */
export async function blockJobForMissedDeadline(jobNo, now = new Date()) {
  const t = await db.sequelize.transaction();
  try {
    // Lock order (same as hold): designer assignments → job row → worker rows → time logs.
    const designerAssignments = await JobAssignment.findAll({
      where: { job_no: jobNo, status: "in_progress", is_paused: false },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    const job = await JobCard.findByPk(jobNo, { transaction: t, lock: t.LOCK.UPDATE });
    const eligible =
      job &&
      !FINISHED_STATUSES.includes(job.status) &&
      !job.is_on_hold &&
      !job.is_deadline_blocked &&
      job.delivery_date &&
      new Date(job.delivery_date).getTime() <= now.getTime() &&
      !isExemptFromDeadlineBlock(job);

    if (!eligible) {
      await t.rollback();
      return null;
    }

    const stage = await getOpenStageName(jobNo, t);

    const timersPaused = await pauseRunningTimersForJob(jobNo, {
      transaction: t,
      performedById: null,
      designerAssignments,
      trigger: "deadline_block",
    });

    const lastBlockNo = (await DeadlineBlock.max("block_no", { where: { job_no: jobNo }, transaction: t })) || 0;
    const missedDate = new Date(job.delivery_date);

    const block = await DeadlineBlock.create(
      {
        job_no: jobNo,
        block_no: lastBlockNo + 1,
        missed_delivery_date: missedDate,
        blocked_at: now,
        job_status_at_block: job.status,
        stage_at_block: stage,
      },
      { transaction: t },
    );

    await job.update({ is_deadline_blocked: true }, { transaction: t });

    await ActivityLog.create(
      {
        job_no: jobNo,
        performed_by_id: null, // system
        action: "job_deadline_blocked",
        meta: {
          block_no: block.block_no,
          missed_delivery_date: missedDate.toISOString(),
          job_status: job.status,
          stage,
          production_stage: job.production_stage,
          timers_paused: timersPaused,
        },
      },
      { transaction: t },
    );

    await t.commit();

    return {
      jobNo: Number(jobNo),
      jobStatus: job.status,
      blockNo: block.block_no,
      missedDate,
      handledById: job.order_handled_by_id ?? null,
      timersPaused,
    };
  } catch (err) {
    if (!t.finished) await t.rollback().catch(() => {});
    throw err;
  }
}

let sweepRunning = false; // overlap guard inside one process

/**
 * Finds every job whose delivery date has passed and blocks it.
 * Run every minute by jobs/jobFMS/scheduleDeadlineBlockJob.js.
 * Notifications are sent once per run, grouped per person, so the first run
 * after deploy (many old overdue jobs) sends one summary push per person, not dozens.
 *
 * @param {{ now?: Date }} [options]
 * @returns {Promise<{ candidates: number, blocked: number, skipped: number, failed: number, stopped: string|null }>}
 */
export async function runDeadlineBlockSweep({ now = new Date() } = {}) {
  const summary = { candidates: 0, blocked: 0, skipped: 0, failed: 0, stopped: null };
  if (sweepRunning) {
    summary.stopped = "previous_run_still_active";
    return summary;
  }
  sweepRunning = true;

  try {
    const rows = await JobCard.findAll({
      where: {
        status: { [Op.notIn]: FINISHED_STATUSES },
        is_on_hold: false,
        is_deadline_blocked: false,
        delivery_date: { [Op.lte]: now },
      },
      attributes: ["job_no", "production_stage", "delivery_location"],
      order: [["delivery_date", "ASC"], ["job_no", "ASC"]],
      limit: SWEEP_MAX_JOBS_PER_RUN,
    });

    const candidates = rows.filter((j) => !isExemptFromDeadlineBlock(j));
    summary.candidates = candidates.length;

    const blocked = [];
    for (const row of candidates) {
      try {
        const result = await blockJobForMissedDeadline(row.job_no, now);
        if (result) {
          blocked.push(result);
          summary.blocked += 1;
        } else {
          summary.skipped += 1;
        }
      } catch (err) {
        summary.failed += 1;
        console.error(`[deadlineBlock] Failed to block job ${row.job_no}:`, err.message);
      }
    }

    if (blocked.length > 0) {
      notifyDeadlineBlocks(blocked).catch((err) =>
        console.warn("[deadlineBlock] Block notifications failed:", err.message),
      );
    }

    return summary;
  } finally {
    sweepRunning = false;
  }
}

/**
 * The CRM sets a new delivery date for a blocked job ("📅 Set new date").
 * One transaction: save the date, write history version "forced_after_deadline"
 * (NOT an edit minus), close the block row, clear is_deadline_blocked,
 * recalculate the designer's estimate. Timers are NOT resumed.
 *
 * A job that is on hold too is cleared through Unhold (which asks for the date).
 *
 * @param {{ jobNo: number, newDeliveryDate: string, user: { id: string, username: string } }} input
 */
export async function setNewDeliveryDateAfterDeadline({ jobNo, newDeliveryDate, user }) {
  const dateSent = newDeliveryDate !== null && newDeliveryDate !== undefined && newDeliveryDate !== "";
  if (!dateSent) throw fail(400, "Please choose the new delivery date.");
  const newDate = parseDeliveryInput(newDeliveryDate);
  if (!newDate) throw fail(400, "Invalid new delivery date.");

  const t = await db.sequelize.transaction();
  try {
    // Lock order: active designer assignment → job row (same as the job card edit / unhold).
    const assignment = await lockActiveAssignment(jobNo, t);
    const job = await JobCard.findByPk(jobNo, { transaction: t, lock: t.LOCK.UPDATE });
    if (!job) throw fail(404, "Job card not found.");
    if (FINISHED_STATUSES.includes(job.status)) {
      throw fail(409, `Job #${jobNo} is ${job.status}. Its delivery date cannot be changed here.`);
    }
    if (job.is_on_hold) {
      throw fail(409, `Job #${jobNo} is on hold. Unhold it and set the new date there.`);
    }
    if (!job.is_deadline_blocked) {
      throw fail(409, `Job #${jobNo} is not blocked. Use Edit to change its delivery date.`);
    }

    const now = new Date();
    if (newDate.getTime() <= now.getTime()) {
      throw fail(400, "The new delivery date must be in the future.");
    }

    const block = await DeadlineBlock.findOne({
      where: { job_no: jobNo, cleared_at: null },
      order: [["block_no", "DESC"]],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    const stage = await getOpenStageName(jobNo, t);
    const previousDate = job.delivery_date;

    await job.update({ delivery_date: newDate, is_deadline_blocked: false }, { transaction: t });

    await recordDeliveryDateChange({
      job_no: jobNo,
      newDate,
      previousDate,
      changeType: "forced_after_deadline",
      changedById: user.id,
      jobStatus: job.status,
      stage,
      transaction: t,
    });

    if (block) {
      await block.update(
        {
          cleared_at: now,
          cleared_by_id: user.id,
          clear_type: "date_set",
          new_delivery_date: newDate,
        },
        { transaction: t },
      );
    }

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

    await ActivityLog.create(
      {
        job_no: jobNo,
        performed_by_id: user.id,
        action: "deadline_block_cleared",
        meta: {
          block_no: block?.block_no ?? null,
          clear_type: "date_set",
          previous_delivery_date: new Date(previousDate).toISOString(),
          new_delivery_date: newDate.toISOString(),
          minutes_blocked: block ? Math.round((now - new Date(block.blocked_at)) / 60000) : null,
        },
      },
      { transaction: t },
    );

    await t.commit();

    notifyDeadlineCleared({ jobNo, jobStatus: job.status, newDate, actor: user })
      .catch((err) => console.warn(`Deadline-clear notifications failed for job ${jobNo}:`, err.message));

    return { block, newDeliveryDate: newDate };
  } catch (err) {
    if (!t.finished) await t.rollback().catch(() => {});
    throw err;
  }
}

/**
 * Closes the open block of a job inside the caller's transaction (unhold with
 * a new date, cancel, or the client collecting the job). The caller sets
 * is_deadline_blocked = false on the job.
 *
 * @param {{ jobNo: number, userId: string, clearType: "unhold"|"cancelled"|"delivered",
 *           newDeliveryDate?: Date|null, transaction: object }} input
 * @returns {Promise<number>} rows closed (0 or 1)
 */
export async function closeOpenDeadlineBlock({ jobNo, userId, clearType, newDeliveryDate = null, transaction }) {
  if (!transaction) throw new Error("closeOpenDeadlineBlock: a transaction is required.");
  if (!["unhold", "cancelled", "delivered"].includes(clearType)) {
    throw new Error(`closeOpenDeadlineBlock: invalid clearType "${clearType}".`);
  }
  const [count] = await DeadlineBlock.update(
    {
      cleared_at: new Date(),
      cleared_by_id: userId,
      clear_type: clearType,
      new_delivery_date: newDeliveryDate,
    },
    { where: { job_no: jobNo, cleared_at: null }, transaction },
  );
  return count;
}

// ── Notifications ─────────────────────────────────────────────────────────────

const pushBase = (title, body) => ({
  title,
  body,
  icon: "/favicon.png",
  vibrate: [1000, 200, 1000],
  requireInteraction: true,
});

const jobList = (jobNos) => {
  const shown = jobNos.slice(0, MAX_JOBS_IN_PUSH).map((n) => `#${n}`).join(", ");
  const more = jobNos.length > MAX_JOBS_IN_PUSH ? ` +${jobNos.length - MAX_JOBS_IN_PUSH} more` : "";
  return shown + more;
};

/**
 * One push per person per sweep run:
 *   - the handling CRM of each job (must set the new date)
 *   - the active designer of each job
 *   - Production Coordinators for jobs in ready_for_production / in_production
 *   - Process Coordinators for every job
 * One job → "Job #123 ..."; several → "5 jobs blocked: #1, #2, ...".
 */
async function notifyDeadlineBlocks(blocked) {
  const jobNos = blocked.map((b) => b.jobNo);

  const crmJobs = new Map(); // userId → [jobNo]
  for (const b of blocked) {
    if (!b.handledById) continue;
    const list = crmJobs.get(b.handledById) ?? [];
    list.push(b.jobNo);
    crmJobs.set(b.handledById, list);
  }

  const assignments = await JobAssignment.findAll({
    where: { job_no: { [Op.in]: jobNos }, status: { [Op.in]: ["assigned", "in_progress"] } },
    attributes: ["job_no", "designer_id"],
  });
  const designerJobs = new Map();
  for (const a of assignments) {
    if (!a.designer_id) continue;
    const list = designerJobs.get(a.designer_id) ?? [];
    if (!list.includes(Number(a.job_no))) list.push(Number(a.job_no));
    designerJobs.set(a.designer_id, list);
  }

  const productionJobs = blocked
    .filter((b) => ["ready_for_production", "in_production"].includes(b.jobStatus))
    .map((b) => b.jobNo);

  const forOthers = (list, url) => {
    const title = list.length === 1
      ? `Job #${list[0]} blocked: delivery date passed`
      : `${list.length} jobs blocked: delivery date passed`;
    const body = list.length === 1
      ? "Work is paused until the CRM sets a new delivery date."
      : `${jobList(list)}. Work is paused until the CRM sets new delivery dates.`;
    return { ...pushBase(title, body), data: { url, tag: list.length === 1 ? `job-${list[0]}-deadline` : "jobs-deadline" } };
  };

  const tasks = [];

  for (const [userId, list] of crmJobs) {
    const title = list.length === 1
      ? `Job #${list[0]}: delivery date passed`
      : `${list.length} jobs: delivery date passed`;
    const body = list.length === 1
      ? "The job is blocked. Confirm with the client and set a new delivery date."
      : `${jobList(list)}. Confirm with the clients and set new delivery dates.`;
    tasks.push(
      sendPushToUser(userId, {
        ...pushBase(title, body),
        data: { url: "/job-fms/writer", tag: list.length === 1 ? `job-${list[0]}-deadline` : "jobs-deadline" },
      }),
    );
  }

  for (const [userId, list] of designerJobs) {
    tasks.push(sendPushToUser(userId, forOthers(list, "/job-fms/designer")));
  }

  if (productionJobs.length > 0) {
    tasks.push(sendPushToDepartment("Production Coordinator", forOthers(productionJobs, "/job-fms/production")));
  }

  tasks.push(sendPushToDepartment("Process Coordinator", forOthers(jobNos, "/job-fms/coordinator")));

  await Promise.allSettled(tasks);
}

/** After "Set new date": tell whoever has the job that work can continue. */
async function notifyDeadlineCleared({ jobNo, jobStatus, newDate, actor }) {
  const when = newDate.toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  const base = pushBase(
    `Job #${jobNo}: new delivery date`,
    `${actor.username} set the new delivery date to ${when}. Work can continue.`,
  );
  const tag = `job-${jobNo}-deadline`;

  const tasks = [
    sendPushToDepartment("Process Coordinator", { ...base, data: { url: "/job-fms/coordinator", tag } }),
  ];

  const assignment = await JobAssignment.findOne({
    where: { job_no: jobNo, status: { [Op.in]: ["assigned", "in_progress"] } },
    attributes: ["designer_id"],
    order: [["created_at", "DESC"]],
  });
  if (assignment?.designer_id) {
    tasks.push(sendPushToUser(assignment.designer_id, { ...base, data: { url: "/job-fms/designer", tag } }));
  }

  if (["ready_for_production", "in_production"].includes(jobStatus)) {
    tasks.push(sendPushToDepartment("Production Coordinator", { ...base, data: { url: "/job-fms/production", tag } }));
  }

  await Promise.allSettled(tasks);
}