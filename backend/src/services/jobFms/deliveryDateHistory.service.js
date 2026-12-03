import db from "../../models/index.js";
import { DELIVERY_DATE_CHANGE_TYPES } from "../../models/jobFmsModels/DeliveryDateHistory.model.js";

const { DeliveryDateHistory, JobCard, StageTracking } = db;

const toValidDate = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * Name of the job's open stage in jobfms_stage_tracking, or null.
 *
 * @param {number} job_no
 * @param {object} transaction - Sequelize transaction.
 * @returns {Promise<string|null>}
 */
export const getOpenStageName = async (job_no, transaction) => {
  const row = await StageTracking.findOne({
    where: { job_no, ended_at: null },
    order: [["started_at", "DESC"], ["created_at", "DESC"]],
    attributes: ["stage_name"],
    transaction,
  });
  return row?.stage_name ?? null;
};

/**
 * Writes version 1 (the date set at creation) for a new job card.
 * Must run inside the same transaction that creates the job card.
 *
 * @param {object} options
 * @param {object} options.job - The JobCard instance just created.
 * @param {Date}   options.deliveryDate - The parsed delivery date.
 * @param {string} options.changedById - The user who created the job card.
 * @param {string} options.stage - The job's first stage.
 * @param {object} options.transaction - Sequelize transaction (required).
 */
export const recordInitialDeliveryDate = async ({
  job,
  deliveryDate,
  changedById,
  stage,
  transaction,
}) => {
  if (!transaction) {
    throw new Error(`recordInitialDeliveryDate(job ${job?.job_no}): a transaction is required.`);
  }
  const date = toValidDate(deliveryDate);
  if (!job?.job_no || !date || !changedById) {
    throw new Error("recordInitialDeliveryDate: job, deliveryDate and changedById are required.");
  }

  return DeliveryDateHistory.create(
    {
      job_no: job.job_no,
      version_no: 1,
      delivery_date: date,
      previous_delivery_date: null,
      changed_by_id: changedById,
      changed_at: job.createdAt || new Date(),
      change_type: "initial",
      job_status_at_change: job.status ?? null,
      stage_at_change: stage ?? null,
      source: "app",
    },
    { transaction }
  );
};

/**
 * Writes the next version when a job's delivery date changes.
 *
 * - Must run inside the caller's transaction. Errors are THROWN, so the caller
 *   rolls back the whole save: the date can never change without its history.
 * - Locks the job row first, so two saves of the same job can never get the
 *   same version number.
 * - If the job has no history yet (should not happen after the backfill), it
 *   first writes version 1 from the date before this change.
 *
 * @param {object} options
 * @param {number} options.job_no
 * @param {Date}   options.newDate - The new delivery date (parsed).
 * @param {Date}   options.previousDate - The date before this change (used only when no history exists).
 * @param {string} options.changeType - "edit" | "forced_after_deadline" | "unhold".
 * @param {string} options.changedById - The user making the change.
 * @param {string|null} options.jobStatus - jobfms_job_cards.status before this save.
 * @param {string|null} options.stage - Open stage before this save.
 * @param {string|null} [options.remarks]
 * @param {object} options.transaction - Sequelize transaction (required).
 * @returns {Promise<{ written: boolean, version_no?: number }>}
 */
export const recordDeliveryDateChange = async ({
  job_no,
  newDate,
  previousDate,
  changeType,
  changedById,
  jobStatus = null,
  stage = null,
  remarks = null,
  transaction,
}) => {
  if (!transaction) {
    throw new Error(`recordDeliveryDateChange(job ${job_no}): a transaction is required.`);
  }
  if (changeType === "initial" || !DELIVERY_DATE_CHANGE_TYPES.includes(changeType)) {
    throw new Error(`recordDeliveryDateChange: invalid changeType "${changeType}".`);
  }
  const date = toValidDate(newDate);
  if (!job_no || !date || !changedById) {
    throw new Error("recordDeliveryDateChange: job_no, newDate and changedById are required.");
  }

  // Job row first (same lock order as the rest of the job flows)
  const job = await JobCard.findByPk(job_no, {
    attributes: ["job_no", "created_by_id", "createdAt"],
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  if (!job) throw new Error(`recordDeliveryDateChange: job ${job_no} not found.`);

  let last = await DeliveryDateHistory.findOne({
    where: { job_no },
    order: [["version_no", "DESC"]],
    transaction,
  });

  // Safety net: a job without any history gets its version 1 first
  if (!last) {
    const before = toValidDate(previousDate);
    if (!before) {
      throw new Error(`recordDeliveryDateChange(job ${job_no}): no history and no previous date.`);
    }
    last = await DeliveryDateHistory.create(
      {
        job_no,
        version_no: 1,
        delivery_date: before,
        previous_delivery_date: null,
        changed_by_id: job.created_by_id,
        changed_at: job.createdAt,
        change_type: "initial",
        source: "app",
        remarks: "Version 1 written late: the job had no delivery date history.",
      },
      { transaction }
    );
  }

  // Same date as the latest version → nothing to record
  if (new Date(last.delivery_date).getTime() === date.getTime()) {
    return { written: false };
  }

  const version_no = last.version_no + 1;
  await DeliveryDateHistory.create(
    {
      job_no,
      version_no,
      delivery_date: date,
      previous_delivery_date: last.delivery_date,
      changed_by_id: changedById,
      changed_at: new Date(),
      change_type: changeType,
      job_status_at_change: jobStatus,
      stage_at_change: stage,
      source: "app",
      remarks,
    },
    { transaction }
  );

  return { written: true, version_no };
};