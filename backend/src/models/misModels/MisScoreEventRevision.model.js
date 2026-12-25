import { DataTypes } from "sequelize";

export const MIS_REVISION_ACTIONS = ["updated", "voided", "restored"];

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

/** Every change to a score event: what it was, what it became, why, and who (NULL = the engine). */
export default (sequelize) => {
    const MisScoreEventRevision = sequelize.define(
        "MisScoreEventRevision",
        {
            id: {
                type: DataTypes.UUID,
                defaultValue: DataTypes.UUIDV4,
                primaryKey: true
            },
            score_event_id: {
                type: DataTypes.UUID,
                allowNull: false,
                references: { model: "mis_score_events", key: "id" },
                onUpdate: "CASCADE",
                onDelete: "RESTRICT",
            },
            action: {
                type: DataTypes.ENUM(...MIS_REVISION_ACTIONS),
                allowNull: false
            },
            before_values: jsonText("before_values"),
            after_values: jsonText("after_values"),
            reason: {
                type: DataTypes.STRING(255),
                allowNull: true
            },
            changed_by_id: {
                type: DataTypes.UUID,
                allowNull: true,
                references: { model: "users", key: "id" },
                onUpdate: "CASCADE",
                onDelete: "RESTRICT",
            },
            changed_at: {
                type: DataTypes.DATE,
                allowNull: false
            },
        },
        {
            tableName: "mis_score_event_revisions",
            underscored: true,
            timestamps: true,
            indexes: [
                { name: "idx_mser_score_event_id", fields: ["score_event_id"] },
                { name: "idx_mser_changed_by_id", fields: ["changed_by_id"] },
            ],
        }
    );
    return MisScoreEventRevision;
};