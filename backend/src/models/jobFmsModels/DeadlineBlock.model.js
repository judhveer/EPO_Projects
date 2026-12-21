import { DataTypes } from "sequelize";

// How a deadline block ended:
//   date_set  — the CRM set a new delivery date ("Set new date")
//   unhold    — the job was on hold too, and the CRM unheld it with a new date
//   cancelled — the job was cancelled while blocked
//   delivered — the client collected the job at Ready to Dispatch while blocked
export const DEADLINE_BLOCK_CLEAR_TYPES = ["date_set", "unhold", "cancelled", "delivered"];

/**
 * Every time a job is blocked because its delivery date passed (approved MIS
 * rule: "Forced date update (auto-block)"). The row stays open
 * (cleared_at = NULL) until the CRM sets a new date; jobfms_job_cards.is_deadline_blocked
 * mirrors that for fast list filters and the action guard.
 *
 * A job can be blocked many times (one row per missed date, block_no 1, 2, 3...).
 * The MIS reads blocked_at → cleared_at to check the "1 working hour /
 * 11:00 AM next working day" rule for the CRM's date update.
 */
export default (sequelize) => {
  const DeadlineBlock = sequelize.define(
    "DeadlineBlock",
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
      block_no: {
        type: DataTypes.SMALLINT.UNSIGNED,
        allowNull: false,
        comment: "1 = first missed delivery date of the job, 2 = second, ...",
      },
      missed_delivery_date: {
        type: DataTypes.DATE,
        allowNull: false,
        comment: "The delivery date that passed and caused this block.",
      },
      blocked_at: {
        type: DataTypes.DATE,
        allowNull: false,
        comment: "When the sweep blocked the job (at most ~1 minute after missed_delivery_date).",
      },
      job_status_at_block: {
        type: DataTypes.STRING(40),
        allowNull: false,
        comment: "jobfms_job_cards.status when the job was blocked.",
      },
      stage_at_block: {
        type: DataTypes.STRING(40),
        allowNull: true,
        comment: "Open jobfms_stage_tracking stage when the job was blocked.",
      },
      cleared_at: {
        type: DataTypes.DATE,
        allowNull: true,
        comment: "NULL while the job is still blocked.",
      },
      cleared_by_id: {
        type: DataTypes.UUID,
        allowNull: true,
        references: { model: "users", key: "id" },
        onUpdate: "CASCADE",
        onDelete: "RESTRICT",
      },
      clear_type: {
        type: DataTypes.ENUM(...DEADLINE_BLOCK_CLEAR_TYPES),
        allowNull: true,
      },
      new_delivery_date: {
        type: DataTypes.DATE,
        allowNull: true,
        comment: "New delivery date that cleared the block (NULL when cancelled or delivered).",
      },
    },
    {
      tableName: "jobfms_deadline_blocks",
      underscored: true,
      timestamps: true,
      indexes: [
        { name: "uq_jdb_job_block", unique: true, fields: ["job_no", "block_no"] },
        { name: "idx_jdb_blocked_at", fields: ["blocked_at"] },
        { name: "idx_jdb_cleared_by_id", fields: ["cleared_by_id"] },
      ],
    }
  );

  return DeadlineBlock;
};