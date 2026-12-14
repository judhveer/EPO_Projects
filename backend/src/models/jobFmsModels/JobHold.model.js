import { DataTypes } from "sequelize";

// How a hold ended: the CRM unheld it, or the job was cancelled while on hold.
export const JOB_HOLD_END_REASONS = ["unhold", "cancelled"];

/**
 * Every time a CRM puts a job on hold. A job can be held at most 2 times
 * (hold_no 1 and 2). The row stays open (unheld_at = NULL) while the job is on
 * hold; jobfms_job_cards.is_on_hold mirrors that for fast list filters.
 * While a job is on hold every MIS clock stops, so these rows are the source
 * of the paused windows.
 */
export default (sequelize) => {
  const JobHold = sequelize.define(
    "JobHold",
    {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
      },
      job_no: {
        type: DataTypes.BIGINT.UNSIGNED,
        allowNull: false,
        references: { model: "jobfms_job_cards", key: "job_no" },
        onUpdate: "CASCADE",
        onDelete: "RESTRICT",
      },
      hold_no: {
        type: DataTypes.TINYINT.UNSIGNED,
        allowNull: false,
        comment: "1 = first hold of the job, 2 = second (the maximum).",
      },
      reason: {
        type: DataTypes.TEXT,
        allowNull: false,
        comment: "Why the CRM put the job on hold. Shown to everyone.",
      },
      held_by_id: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: "users", key: "id" },
        onUpdate: "CASCADE",
        onDelete: "RESTRICT",
      },
      held_at: {
        type: DataTypes.DATE,
        allowNull: false,
      },
      job_status_at_hold: {
        type: DataTypes.STRING(40),
        allowNull: false,
        comment: "jobfms_job_cards.status when the hold started.",
      },
      stage_at_hold: {
        type: DataTypes.STRING(40),
        allowNull: true,
        comment: "Open jobfms_stage_tracking stage when the hold started.",
      },
      unheld_by_id: {
        type: DataTypes.UUID,
        allowNull: true,
        references: { model: "users", key: "id" },
        onUpdate: "CASCADE",
        onDelete: "RESTRICT",
      },
      unheld_at: {
        type: DataTypes.DATE,
        allowNull: true,
        comment: "NULL while the job is still on hold.",
      },
      end_reason: {
        type: DataTypes.ENUM(...JOB_HOLD_END_REASONS),
        allowNull: true,
      },
      new_delivery_date: {
        type: DataTypes.DATE,
        allowNull: true,
        comment: "New delivery date set at unhold (only when the old one had passed).",
      },
    },
    {
      tableName: "jobfms_job_holds",
      underscored: true,
      timestamps: true,
      indexes: [
        { name: "uq_jh_job_hold", unique: true, fields: ["job_no", "hold_no"] },
        { name: "idx_jh_held_by_id", fields: ["held_by_id"] },
        { name: "idx_jh_unheld_by_id", fields: ["unheld_by_id"] },
      ],
    }
  );

  return JobHold;
};