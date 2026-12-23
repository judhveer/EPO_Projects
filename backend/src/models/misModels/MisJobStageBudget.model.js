import { DataTypes } from "sequelize";

export const MIS_BUDGET_STAGES = ["design", "approval", "production", "dispatch"];
export const MIS_CLOCKS = ["designer", "crm", "production", "delivery"];
// kept_previous: a new date would have cut the open stage's time, so it kept its old due time
export const MIS_BUDGET_RULES = ["share", "redesign_4h", "approval_30m", "kept_previous"];
export const MIS_BUDGET_END_REASONS = ["completed", "superseded", "cancelled"];

/**
 * One stage budget of one job, for one delivery date version and one round
 * (approved MIS rules, section 3). Written only by the MIS stage budget sweep.
 *
 * received_at / budget_ms / base_due_at are a snapshot taken the first time the
 * sweep saw the stage receive the job, and are never recalculated (a holiday
 * added later does not change them). due_at = base_due_at moved by holds.
 * overrun_ms: working time past due_at (holds excluded), set when the row ends
 * as completed or superseded; NULL while open and for cancelled rows.
 */
export default (sequelize) => {
    const MisJobStageBudget = sequelize.define(
        "MisJobStageBudget",
        {
            id: {
                type: DataTypes.UUID,
                defaultValue: DataTypes.UUIDV4,
                primaryKey: true
            },
            job_no: {
                type: DataTypes.BIGINT.UNSIGNED,
                allowNull: false,
                references: { model: "jobfms_job_cards", key: "job_no" },
                onUpdate: "CASCADE",
                onDelete: "RESTRICT",
            },
            version_no: {
                type: DataTypes.SMALLINT.UNSIGNED,
                allowNull: false,
                comment: "Delivery date version (jobfms_delivery_date_history.version_no)"
            },
            stage: {
                type: DataTypes.ENUM(...MIS_BUDGET_STAGES),
                allowNull: false
            },
            round: {
                type: DataTypes.SMALLINT.UNSIGNED,
                allowNull: false,
                comment: "1 = first; design/approval 2+ = redesign / approval rounds"
            },
            clock: {
                type: DataTypes.ENUM(...MIS_CLOCKS),
                allowNull: false
            },
            budget_rule: {
                type: DataTypes.ENUM(...MIS_BUDGET_RULES),
                allowNull: false
            },
            budget_share: {
                type: DataTypes.DECIMAL(7, 6),
                allowNull: true,
                comment: "Share of the version window (rule = share)"
            },
            window_start: {
                type: DataTypes.DATE,
                allowNull: false
            },
            window_end: {
                type: DataTypes.DATE,
                allowNull: false
            },
            received_at: {
                type: DataTypes.DATE,
                allowNull: false
            },
            budget_ms: {
                type: DataTypes.BIGINT.UNSIGNED,
                allowNull: false,
                comment: "Working milliseconds on the stage clock"
            },
            base_due_at: {
                type: DataTypes.DATE,
                allowNull: false,
                comment: "Due time before holds (snapshot)"
            },
            due_at: {
                type: DataTypes.DATE,
                allowNull: false,
                comment: "Due time after holds"
            },
            held_ms: {
                type: DataTypes.BIGINT.UNSIGNED,
                allowNull: false,
                defaultValue: 0
            },
            ended_at: {
                type: DataTypes.DATE,
                allowNull: true
            },
            end_reason: {
                type: DataTypes.ENUM(...MIS_BUDGET_END_REASONS),
                allowNull: true,
                comment: "NULL while the stage is open"
            },
            overrun_ms: {
                type: DataTypes.BIGINT.UNSIGNED,
                allowNull: true
            },
        },
        {
            tableName: "mis_job_stage_budgets",
            underscored: true,
            timestamps: true,
            indexes: [
                { name: "uq_mjsb_job_version_stage_round", unique: true, fields: ["job_no", "version_no", "stage", "round"] },
                { name: "idx_mjsb_open_due", fields: ["end_reason", "due_at"] },
            ],
        }
    );
    return MisJobStageBudget;
};