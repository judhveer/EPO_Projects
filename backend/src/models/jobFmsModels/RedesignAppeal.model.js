import { DataTypes } from "sequelize";

export const REDESIGN_APPEAL_STATUSES = ["pending", "accepted", "rejected"];

/**
 * A designer's appeal against a "designer_mistake" redesign reason (approved
 * MIS rule: "the designer can appeal a quality-mistake reason to sir, and sir
 * can remove the minus").
 *
 * One appeal per approval round (unique client_approval_id), filed within 7 days
 * of the CRM choosing the reason. Only the Boss decides:
 *   accepted → the minus is removed, rejected → the minus stays.
 */
export default (sequelize) => {
  const RedesignAppeal = sequelize.define(
    "RedesignAppeal",
    {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
      },
      client_approval_id: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: "jobfms_client_approvals", key: "id" },
        onUpdate: "CASCADE",
        onDelete: "RESTRICT",
        comment: "The approval round marked designer_mistake. One appeal per round.",
      },
      job_no: {
        type: DataTypes.BIGINT.UNSIGNED,
        allowNull: false,
        references: { model: "jobfms_job_cards", key: "job_no" },
        onUpdate: "CASCADE",
        onDelete: "RESTRICT",
      },
      designer_id: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: "users", key: "id" },
        onUpdate: "CASCADE",
        onDelete: "RESTRICT",
        comment: "Designer who appealed (= redesign_designer_id of the round).",
      },
      appeal_text: {
        type: DataTypes.TEXT,
        allowNull: false,
      },
      appealed_at: {
        type: DataTypes.DATE,
        allowNull: false,
      },
      status: {
        type: DataTypes.ENUM(...REDESIGN_APPEAL_STATUSES),
        allowNull: false,
        defaultValue: "pending",
        comment: "accepted = Sir removed the minus.",
      },
      decided_by_id: {
        type: DataTypes.UUID,
        allowNull: true,
        references: { model: "users", key: "id" },
        onUpdate: "CASCADE",
        onDelete: "RESTRICT",
      },
      decided_at: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      decision_note: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
    },
    {
      tableName: "jobfms_redesign_appeals",
      underscored: true,
      timestamps: true,
      indexes: [
        { name: "uq_ra_client_approval", unique: true, fields: ["client_approval_id"] },
        { name: "idx_ra_job_no", fields: ["job_no"] },
        { name: "idx_ra_designer_status", fields: ["designer_id", "status"] },
        { name: "idx_ra_status_appealed", fields: ["status", "appealed_at"] },
        { name: "idx_ra_decided_by_id", fields: ["decided_by_id"] },
      ],
    }
  );

  return RedesignAppeal;
};