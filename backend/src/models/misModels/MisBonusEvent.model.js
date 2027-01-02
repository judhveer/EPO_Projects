import { DataTypes } from "sequelize";

export const MIS_BONUS_STATUSES = ["active", "voided"];

const jsonText = (field) => ({
    type: DataTypes.TEXT("long"),
    allowNull: true,
    get() {
        const raw = this.getDataValue(field);
        if (raw === null || raw === undefined) return null;
        if (typeof raw !== "string") return raw;
        try { return JSON.parse(raw); } catch { return null; }
    },
    set(value) {
        this.setDataValue(field, value === null || value === undefined ? null : JSON.stringify(value));
    },
});

/**
 * One bonus award (calculation doc section 7). Bonus points are a separate
 * balance, never part of the score out of 100, and never negative.
 * Written only by the MIS bonus ledger service. Rows are never deleted: a
 * bonus the engine no longer gives (while its week is open) is "voided".
 */
export default (sequelize) => {
    const MisBonusEvent = sequelize.define(
        "MisBonusEvent",
        {
            id: {
                type: DataTypes.UUID,
                defaultValue: DataTypes.UUIDV4,
                primaryKey: true
            },
            bonus_key: {
                type: DataTypes.STRING(191),
                allowNull: false,
                comment: "Deterministic key: the same bonus is never given twice"
            },
            scope_key: {
                type: DataTypes.STRING(100),
                allowNull: false,
                comment: "Group the generator rebuilds together, e.g. job:12434:bonus"
            },
            user_id: {
                type: DataTypes.UUID,
                allowNull: false,
                references: { model: "users", key: "id" },
                onUpdate: "CASCADE",
                onDelete: "RESTRICT",
            },
            department: {
                type: DataTypes.STRING(64),
                allowNull: false,
                comment: "Department of the user when the bonus was given (snapshot)"
            },
            bonus_type: {
                type: DataTypes.STRING(50),
                allowNull: false
            },
            points: {
                type: DataTypes.DECIMAL(6, 2),
                allowNull: false
            },
            awarded_at: {
                type: DataTypes.DATE,
                allowNull: false,
                comment: "When the bonus was earned"
            },
            job_no: {
                type: DataTypes.BIGINT.UNSIGNED,
                allowNull: true,
                references: { model: "jobfms_job_cards", key: "job_no" },
                onUpdate: "CASCADE",
                onDelete: "RESTRICT",
            },
            details: jsonText("details"),
            status: {
                type: DataTypes.ENUM(...MIS_BONUS_STATUSES),
                allowNull: false,
                defaultValue: "active"
            },
            voided_at: {
                type: DataTypes.DATE,
                allowNull: true
            },
            void_reason: {
                type: DataTypes.STRING(255),
                allowNull: true
            },
            revision: {
                type: DataTypes.INTEGER.UNSIGNED,
                allowNull: false,
                defaultValue: 1
            },
        },
        {
            tableName: "mis_bonus_events",
            underscored: true,
            timestamps: true,
            indexes: [
                { name: "uq_mbe_bonus_key", unique: true, fields: ["bonus_key"] },
                { name: "idx_mbe_user_awarded_at", fields: ["user_id", "awarded_at"] },
                { name: "idx_mbe_department_awarded_at", fields: ["department", "awarded_at"] },
                { name: "idx_mbe_scope_key", fields: ["scope_key"] },
                { name: "idx_mbe_job_no", fields: ["job_no"] },
            ],
        }
    );
    return MisBonusEvent;
};