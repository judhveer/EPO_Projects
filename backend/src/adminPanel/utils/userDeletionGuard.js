// Determines whether a user can be safely hard-deleted. A user is only
// deletable when they have zero rows across every table that references
// User.id — this is what makes hard delete safe: it's structurally
// impossible to delete anyone who has done real work in the system.
//
// NOTE: JobCard.assigned_designer / order_handled_by / order_received_by /
// delivery_persons_name are plain text snapshots of a username, not real
// FKs to User.id — they're intentionally NOT checked here, since deleting
// the user doesn't break them (the historical text stays valid forever).
//
// PushSubscription is also intentionally not checked — it's just a browser
// push token with no historical value, safe to leave behind either way.

// JobCard.order_handled_by_id and created_by_id ARE real FKs and are checked.
// DeliveryDateHistory.changed_by_id is a real FK too and is checked.
// JobHold.held_by_id / unheld_by_id are real FKs too and are checked.
// DeadlineBlock.cleared_by_id is a real FK too and is checked.
// ClientApproval.redesign_designer_id / redesign_marked_by_id and
// RedesignAppeal.designer_id / decided_by_id are real FKs too and are checked.
// ClientCollection.recorded_by_id is a real FK too and is checked.
// MisScoreEvent.user_id / voided_by_id and MisScoreEventRevision.changed_by_id are real FKs too and are checked.

import { Op } from "sequelize";
import db from "../../models/index.js";

/**
 * @returns {string|null} A human-readable blocker message, or null if the
 *                         user is safe to delete.
 */

export async function getDeletionBlockers(userId, transaction){
    const [activityCount, stageWorkCount, deliveryCount, billsCount, designAssignCount, jobCardLinkCount, deliveryDateChangeCount, holdCount, deadlineBlockCount, redesignReasonCount, redesignAppealCount, clientCollectionCount, misScoreEventCount] =
        await Promise.all([
            db.ActivityLog.count({ where: { performed_by_id: userId }, transaction }),
            db.JobProductionStageWorker.count({ where: { worker_id: userId }, transaction }),
            db.DeliveryAssignment.count({ where: { worker_id: userId }, transaction }),
            db.JobCard.count({ where: { bill_created_by_id: userId }, transaction }),
            db.JobAssignment.count({
                where: { [Op.or]: [{ designer_id: userId }, { assigned_by_id: userId }] },
                transaction,
            }),
            // Real FKs (ON DELETE RESTRICT): job cards this user handles or created
            db.JobCard.count({
                where: { [Op.or]: [{ order_handled_by_id: userId }, { created_by_id: userId }] },
                transaction,
            }),
            // Real FK (ON DELETE RESTRICT): delivery date versions this user set
            db.DeliveryDateHistory.count({ where: { changed_by_id: userId }, transaction }),
            // Real FKs (ON DELETE RESTRICT): holds this user put on or took off
            db.JobHold.count({
                where: { [Op.or]: [{ held_by_id: userId }, { unheld_by_id: userId }] },
                transaction,
            }),
            // Real FK (ON DELETE RESTRICT): deadline blocks this user cleared
            db.DeadlineBlock.count({ where: { cleared_by_id: userId }, transaction }),
            // Real FKs (ON DELETE RESTRICT): redesign reasons this user got or chose
            db.ClientApproval.count({
                where: { [Op.or]: [{ redesign_designer_id: userId }, { redesign_marked_by_id: userId }] },
                transaction,
            }),
            // Real FKs (ON DELETE RESTRICT): redesign appeals this user filed or decided
            db.RedesignAppeal.count({
                where: { [Op.or]: [{ designer_id: userId }, { decided_by_id: userId }] },
                transaction,
            }),
            // Real FK (ON DELETE RESTRICT): client collections this user recorded
            db.ClientCollection.count({ where: { recorded_by_id: userId }, transaction }),
            // Real FKs (ON DELETE RESTRICT): MIS score events of this user, or voided / revised by them
            Promise.all([
                db.MisScoreEvent.count({ where: { [Op.or]: [{ user_id: userId }, { voided_by_id: userId }] }, transaction }),
                db.MisScoreEventRevision.count({ where: { changed_by_id: userId }, transaction }),
            ]).then(([a, b]) => a + b),
        ]);

    const blockers = [];
    if (activityCount > 0) {
        blockers.push(`${activityCount} activity log entr${activityCount === 1 ? "y" : "ies"}`);
    }
    if (stageWorkCount > 0) {
        blockers.push(`${stageWorkCount} production stage assignment${stageWorkCount === 1 ? "" : "s"}`);
    }
    if (deliveryCount > 0) {
        blockers.push(`${deliveryCount} delivery assignment${deliveryCount === 1 ? "" : "s"}`);
    }
    if (billsCount > 0) {
        blockers.push(`${billsCount} bill${billsCount === 1 ? "" : "s"} created`);
    }
    if (designAssignCount > 0) {
        blockers.push(`${designAssignCount} design assignment${designAssignCount === 1 ? "" : "s"}`);
    }

    if (jobCardLinkCount > 0) {
        blockers.push(`${jobCardLinkCount} job card${jobCardLinkCount === 1 ? "" : "s"} handled or created`);
    }

    if (deliveryDateChangeCount > 0) {
        blockers.push(`${deliveryDateChangeCount} delivery date change${deliveryDateChangeCount === 1 ? "" : "s"}`);
    }

    if (holdCount > 0) {
        blockers.push(`${holdCount} job hold${holdCount === 1 ? "" : "s"}`);
    }

    if (deadlineBlockCount > 0) {
        blockers.push(`${deadlineBlockCount} deadline block${deadlineBlockCount === 1 ? "" : "s"} cleared`);
    }

    if (redesignReasonCount > 0) {
        blockers.push(`${redesignReasonCount} redesign reason${redesignReasonCount === 1 ? "" : "s"}`);
    }

    if (redesignAppealCount > 0) {
        blockers.push(`${redesignAppealCount} redesign appeal${redesignAppealCount === 1 ? "" : "s"}`);
    }

    if (clientCollectionCount > 0) {
        blockers.push(`${clientCollectionCount} client collection${clientCollectionCount === 1 ? "" : "s"} recorded`);
    }

    if (misScoreEventCount > 0) {
        blockers.push(`${misScoreEventCount} MIS score record${misScoreEventCount === 1 ? "" : "s"}`);
    }

    if (blockers.length === 0) return null;

    return `Cannot delete: this user has ${blockers.join(", ")}. Deactivate the account instead.`;
}