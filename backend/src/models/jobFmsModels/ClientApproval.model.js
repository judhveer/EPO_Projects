import { DataTypes } from "sequelize";

// Why the client's changes were needed (chosen by the CRM when recording them).
// Only designer_mistake gives the designer a minus; the designer can appeal it.
export const REDESIGN_REASONS = ["client_changes", "designer_mistake"];

export default (sequelize) => {
  const ClientApproval = sequelize.define(
    "ClientApproval",
    {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
      },
      job_no: {
        type: DataTypes.BIGINT.UNSIGNED,
        allowNull: false,
        references: {
          model: "jobfms_job_cards",
          key: "job_no",
        },
      },
      handled_by_id: {
        type: DataTypes.UUID,
        allowNull: false,
      },
      status: {
        type: DataTypes.ENUM("pending", "approved", "changes_requested"),
        defaultValue: "pending",
      },
      client_feedback: {
        type: DataTypes.TEXT,     // CHANGE REQUEST TEXT
      },
      redesign_reason: {
        type: DataTypes.ENUM(...REDESIGN_REASONS),
        allowNull: true,
        comment: "Set by the CRM when the client asked for changes. NULL for rounds before this feature.",
      },
      redesign_designer_id: {
        type: DataTypes.UUID,
        allowNull: true,
        references: { model: "users", key: "id" },
        onUpdate: "CASCADE",
        onDelete: "RESTRICT",
        comment: "Designer who made the design of this round (gets the minus for designer_mistake).",
      },
      redesign_marked_by_id: {
        type: DataTypes.UUID,
        allowNull: true,
        references: { model: "users", key: "id" },
        onUpdate: "CASCADE",
        onDelete: "RESTRICT",
        comment: "CRM who recorded the changes and chose the reason.",
      },
      redesign_marked_at: {
        type: DataTypes.DATE,
        allowNull: true,
        comment: "When the reason was saved. The 7-day appeal window starts here.",
      },
      sent_at: {
        type: DataTypes.DATE,
      },
      approved_at: {
        type: DataTypes.DATE,
      },
      instance: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 1,
      },
    },
    {
      tableName: "jobfms_client_approvals",
      underscored: true,
      indexes: [
        { fields: ["job_no"] },
        { fields: ["instance"] },
        { fields: ["status"] },
        { fields: ["sent_at"] },
        { fields: ["approved_at"] },
        { name: "idx_ca_redesign_designer_id", fields: ["redesign_designer_id"] },
        { name: "idx_ca_redesign_marked_by_id", fields: ["redesign_marked_by_id"] },
      ]

    }
  );

  return ClientApproval;
};
