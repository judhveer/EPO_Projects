import { DataTypes } from "sequelize";

// Why a delivery date version was written.
//  initial               → the date set when the job card was created
//  edit                  → the date changed by editing the job card
//  forced_after_deadline → the new date the CRM must set after a missed deadline (Phase 2)
//  unhold                → the new date set while taking a job off hold (Phase 2)
export const DELIVERY_DATE_CHANGE_TYPES = [
  "initial",
  "edit",
  "forced_after_deadline",
  "unhold",
];

// Where the row came from: written by the app, or rebuilt from old activity logs.
export const DELIVERY_DATE_SOURCES = ["app", "backfill"];

/**
 * Every version of a job's delivery date, with who set it, when, and where the
 * job was at that moment. Rows are never updated or deleted.
 */
export default (sequelize) => {
  const DeliveryDateHistory = sequelize.define(
    "DeliveryDateHistory",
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
      version_no: {
        type: DataTypes.INTEGER.UNSIGNED,
        allowNull: false,
        comment: "1 = date set at creation, then 2, 3... for every change.",
      },
      delivery_date: {
        type: DataTypes.DATE,
        allowNull: false,
        comment: "The delivery date of this version.",
      },
      previous_delivery_date: {
        type: DataTypes.DATE,
        allowNull: true,
        comment: "The delivery date before this version (NULL for version 1).",
      },
      changed_by_id: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: "users", key: "id" },
        onUpdate: "CASCADE",
        onDelete: "RESTRICT",
        comment: "User who set this version.",
      },
      changed_at: {
        type: DataTypes.DATE,
        allowNull: false,
        comment: "When this version was set.",
      },
      change_type: {
        type: DataTypes.ENUM(...DELIVERY_DATE_CHANGE_TYPES),
        allowNull: false,
      },
      job_status_at_change: {
        type: DataTypes.STRING(40),
        allowNull: true,
        comment: "jobfms_job_cards.status when the date was set (NULL for backfilled rows).",
      },
      stage_at_change: {
        type: DataTypes.STRING(40),
        allowNull: true,
        comment: "Open jobfms_stage_tracking stage when the date was set.",
      },
      source: {
        type: DataTypes.ENUM(...DELIVERY_DATE_SOURCES),
        allowNull: false,
        defaultValue: "app",
      },
      remarks: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
    },
    {
      tableName: "jobfms_delivery_date_history",
      underscored: true,
      timestamps: true,
      updatedAt: false, // history rows are never changed
      indexes: [
        { name: "uq_ddh_job_version", unique: true, fields: ["job_no", "version_no"] },
        { name: "idx_ddh_changed_by_id", fields: ["changed_by_id"] },
        { name: "idx_ddh_changed_at", fields: ["changed_at"] },
      ],
    }
  );

  return DeliveryDateHistory;
};