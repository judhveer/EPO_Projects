import { DataTypes } from "sequelize";

// Departments the MIS scores (approved rules, section 1). Nobody else gets events.
export const MIS_COVERED_DEPARTMENTS = [
    "CRM",
    "Designer",
    "Process Coordinator",
    "Production Coordinator",
    "Production Worker",
    "Delivery",
    "Accounts",
];
// Volume is not stored here: it is calculated from working time / output (step 3.5).
export const MIS_COMPONENTS = ["time", "accuracy", "discipline", "money", "attendance"];
export const MIS_EVENT_STATUSES = ["active", "voided"];
// recalc: the engine no longer sees the event (may come back);
// appeal / sir: removed by a decision — never recreated by the engine.
export const MIS_VOID_SOURCES = ["recalc", "appeal", "sir"];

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
 * One scored event (calculation doc: every component is a rate
 * 100 × (1 − failure ÷ items)). Written only by the MIS ledger service.
 * Rows are never deleted: a removed event is "voided" with who/when/why, and
 * every change is kept in mis_score_event_revisions.
 */
export default (sequelize) => {
    const MisScoreEvent = sequelize.define(
        "MisScoreEvent",
        {
            id: {
                type: DataTypes.UUID,
                defaultValue: DataTypes.UUIDV4,
                primaryKey: true
            },
            event_key: {
                type: DataTypes.STRING(191),
                allowNull: false,
                comment: "Deterministic key: the same event is never written twice"
            },
            scope_key: {
                type: DataTypes.STRING(100),
                allowNull: false,
                comment: "Group the generator rebuilds together, e.g. job:12434"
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
                comment: "Department of the user when the event happened (snapshot)"
            },
            component: {
                type: DataTypes.ENUM(...MIS_COMPONENTS),
                allowNull: false
            },
            event_type: {
                type: DataTypes.STRING(50),
                allowNull: false
            },
            items: {
                type: DataTypes.DECIMAL(6, 3),
                allowNull: false
            },
            failure: {
                type: DataTypes.DECIMAL(6, 4),
                allowNull: false
            },
            event_at: {
                type: DataTypes.DATE,
                allowNull: false,
                comment: "When the event was decided"
            },
            job_no: {
                type: DataTypes.BIGINT.UNSIGNED,
                allowNull: true,
                references: { model: "jobfms_job_cards", key: "job_no" },
                onUpdate: "CASCADE",
                onDelete: "RESTRICT",
            },
            version_no: {
                type: DataTypes.SMALLINT.UNSIGNED,
                allowNull: true
            },
            details: jsonText("details"),
            appealable_until: {
                type: DataTypes.DATE,
                allowNull: true
            },
            appeal_ref_id: {
                type: DataTypes.UUID,
                allowNull: true
            },
            status: {
                type: DataTypes.ENUM(...MIS_EVENT_STATUSES),
                allowNull: false,
                defaultValue: "active"
            },
            void_source: {
                type: DataTypes.ENUM(...MIS_VOID_SOURCES),
                allowNull: true
            },
            voided_at: {
                type: DataTypes.DATE,
                allowNull: true
            },
            voided_by_id: {
                type: DataTypes.UUID,
                allowNull: true,
                references: { model: "users", key: "id" },
                onUpdate: "CASCADE",
                onDelete: "RESTRICT",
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
            tableName: "mis_score_events",
            underscored: true,
            timestamps: true,
            indexes: [
                { name: "uq_mse_event_key", unique: true, fields: ["event_key"] },
                { name: "idx_mse_user_event_at", fields: ["user_id", "event_at"] },
                { name: "idx_mse_department_event_at", fields: ["department", "event_at"] },
                { name: "idx_mse_scope_key", fields: ["scope_key"] },
                { name: "idx_mse_job_no", fields: ["job_no"] },
                { name: "idx_mse_appeal_ref_id", fields: ["appeal_ref_id"] },
                { name: "idx_mse_voided_by_id", fields: ["voided_by_id"] },
            ],
        }
    );
    return MisScoreEvent;
};