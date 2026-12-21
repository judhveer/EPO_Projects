import { DataTypes } from "sequelize";

export const CLIENT_COLLECTION_TYPES = ["pickup", "shipment"];

/**
 * Who collected a job in person at Ready to Dispatch (approved MIS rules):
 *   pickup   — a planned client pickup ("Mark as Delivered")
 *   shipment — we were to deliver, but the client collected it ("Client collected").
 *              Nobody gets a minus for it.
 * The receiver's name and a 10-digit Indian mobile number are required.
 */
export default (sequelize) => {
  const ClientCollection = sequelize.define(
    "ClientCollection",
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
      delivery_type: {
        type: DataTypes.ENUM(...CLIENT_COLLECTION_TYPES),
        allowNull: false,
        comment: "pickup = planned client pickup; shipment = we were to deliver, client collected instead",
      },
      receiver_name: {
        type: DataTypes.STRING(100),
        allowNull: false,
      },
      receiver_phone: {
        type: DataTypes.CHAR(10),
        allowNull: false,
        comment: "10-digit Indian mobile, without +91 / 0",
      },
      collected_at: {
        type: DataTypes.DATE,
        allowNull: false,
      },
      recorded_by_id: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: "users", key: "id" },
        onUpdate: "CASCADE",
        onDelete: "RESTRICT",
        comment: "Production Coordinator who recorded the collection",
      },
      stage_at_collection: {
        type: DataTypes.STRING(40),
        allowNull: false,
      },
      was_deadline_blocked: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
        comment: "true = collected while blocked for a passed delivery date (block closed as delivered)",
      },
      remarks: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
    },
    {
      tableName: "jobfms_client_collections",
      underscored: true,
      timestamps: true,
      indexes: [
        { name: "idx_cc_job_no", fields: ["job_no"] },
        { name: "idx_cc_collected_at", fields: ["collected_at"] },
        { name: "idx_cc_recorded_by_id", fields: ["recorded_by_id"] },
      ],
    }
  );

  return ClientCollection;
};