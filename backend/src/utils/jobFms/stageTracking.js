import models from "../../models/index.js"
import { Op } from "sequelize";
const { StageTracking } = models;

/**
 * Moves a job to a new stage in jobfms_stage_tracking.
 *
 * - Must run inside the caller's transaction. Errors are THROWN (not swallowed),
 *   so the caller's catch rolls back the whole action — stage history can never
 *   be half-saved.
 * - Closes EVERY open row of the job, not only the latest one, so an old
 *   duplicate open row (e.g. from a double-click) can never stay open forever.
 * - The closed rows and the new row share one timestamp, so there is no gap
 *   between stages.
 *
 * @param {object} options
 * @param {number} options.job_no - The job number.
 * @param {string} options.new_stage - The new stage name (must exist in the stage_name ENUM).
 * @param {string|null} options.performed_by_id - The user performing the action (null for system actions).
 * @param {string} [options.remarks] - Optional remarks.
 * @param {object} options.transaction - Sequelize transaction (required).
 * @returns {Promise<{ success: true }>} Kept for callers that check the result.
 */

export const advanceStage = async ({
  job_no,
  new_stage,
  performed_by_id,
  remarks = "",
  transaction,
}) => {
  if (!transaction) {
    throw new Error(`advanceStage(job ${job_no}): a transaction is required.`);
  }
  if (!job_no || !new_stage) {
    throw new Error("advanceStage: job_no and new_stage are required.");
  }

  const now = new Date();

  // 1️⃣ Close every open stage row of this job (locked, inside the caller's transaction)
  const openStages = await StageTracking.findAll({
    where: {
      job_no,
      ended_at: { [Op.is]: null },
    },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });

  for (const openStage of openStages) {
    const startedAt = openStage.started_at ? new Date(openStage.started_at) : now;
    await openStage.update(
      {
        ended_at: now,
        duration_minutes: Math.max(0, Math.floor((now - startedAt) / 60000)),
      },
      { transaction }
    );
  }

  // 2️⃣ Create the new stage row
  await StageTracking.create(
    {
      job_no,
      stage_name: new_stage,
      performed_by_id: performed_by_id || null,
      started_at: now,
      remarks: remarks || `Moved to stage: ${new_stage}`,
    },
    { transaction }
  );

  return { success: true };
};