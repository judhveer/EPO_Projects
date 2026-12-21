import db from "../../models/index.js";
import { Op } from "sequelize";
import { advanceStage } from "../../utils/jobFms/stageTracking.js";
import { sendMailForFMS } from "../../email/sendMail.js";
import { DateTime } from "luxon";
import { orderConfirmationTemplate, crmJobAssignmentTemplate, coordinatorJobReviewTemplate } from "../../email/templates/emailTemplates.js";
import path from "path";
import { v4 as uuidv4 } from "uuid";

import { uploadChallanToDrive, uploadMaterialPhotoToDrive } from "../../utils/jobFms/googleDriveUpload.js"
import { sendPushToUser, sendPushToDepartment } from "../../utils/pushNotification.js";
import { assertWorkersCheckedIn } from "../../utils/jobFms/workerAttendance.js";
import { closeOpenWorkerLogs } from "../../services/jobFms/productionWorkerTimeLog.service.js";
import { attachActiveHolds } from "../../services/jobFms/jobHold.service.js";
import { closeOpenDeadlineBlock } from "../../services/jobFms/deadlineBlock.service.js";
import { findHandlingCrm } from "../../utils/jobFms/handlingCrm.js";
import { normalizeIndianMobile } from "../../utils/jobFms/indianMobile.js";



import {
  STAGE_LABELS,
  STAGES_REQUIRING_WORKERS,
  assertForwardTransition,
  assertReverseTransition,
  getValidForwardStages,
  getValidReverseStages,
  isPickupDelivery,
  isShipmentDelivery,
  StageTransitionError,
} from "../../utils/jobFms/productionTransitions.js"

const { JobCard, ActivityLog } = db;

// ─────────────────────────
// Role guard — production dashboard is owned by Production Coordinator.
// Admin is allowed for support / oversight.
// ─────────────────────────
// Production ACTIONS (advance, revert, delivered, force-complete, delivery
// override, add workers): Production Coordinator only — no Admin, no Boss.
const ALLOWED_DEPARTMENTS = ["Production Coordinator"];

function ensureProductionRole(req) {
  if (!req.user || !req.user.isActive || !ALLOWED_DEPARTMENTS.includes(req.user.department)) {
    const err = new Error("Only Production Coordinator can perform this action.");
    err.statusCode = 403;
    throw err;
  }
}

// Production VIEWS (valid stages, stage workers, worker stats): the
// Production Coordinator, plus Admin and the Boss, who can look but not act.
const VIEW_DEPARTMENTS = ["Production Coordinator", "Admin"];
const VIEW_ROLES = ["BOSS", "ADMIN"];

function ensureProductionViewer(req) {
  const u = req.user;
  if (!u || !u.isActive || !(VIEW_DEPARTMENTS.includes(u.department) || VIEW_ROLES.includes(u.role))) {
    const err = new Error("You are not allowed to view production details.");
    err.statusCode = 403;
    throw err;
  }
}

// Reusable error responder — keeps controllers DRY.
function respondToError(res, error, fallbackMsg) {
  const status = error.statusCode || (error instanceof StageTransitionError ? 422 : 500);
  if (status >= 500) console.error(fallbackMsg, error);
  return res.status(status).json({ message: error.message || fallbackMsg });
}


// ══════════════════════════════════════════════════════════════════════
//  PRODUCTION PIPELINE DASHBOARD (Tab 1)
// ══════════════════════════════════════════════════════════════════════
//  GET /api/fms/production
//  CHANGED: stageWorkers now includes status, started_at, completed_at
//           so ProductionTable can show "X/Y done" summary per job.
// ═════════
export const getJobsForProduction = async (req, res) => {
  try {
    const { page = 1, limit = 50, stage, status, execution_location, search, delivery_location } = req.query;
    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
    const offset = (pageNum - 1) * limitNum;

    const where = {
      status: { [Op.in]: ["ready_for_production", "in_production"] },
    };

    // Only allow narrowing to one of the two statuses this dashboard is
    // scoped to. Without this check, a status param could replace the
    // Op.in restriction above and expose jobs outside the intended range
    // (e.g. status=completed, status=cancelled).
    const ALLOWED_DASHBOARD_STATUSES = ["ready_for_production", "in_production"];

    if (stage) {
      where.production_stage = stage;
    }
    else if(status && ALLOWED_DASHBOARD_STATUSES.includes(status)){
      where.status = status;
    }

    if (execution_location) {
      where.execution_location = execution_location;
    }

    if(delivery_location){
      where.delivery_location = delivery_location;
    }
    // Trim first — fixes the bug where "0" or a whitespace-only search
    // silently matched job_no = -1 instead of falling through to text fields.
    // SIMPLE search (LIKE) — since no FULLTEXT
    const searchTerm = typeof search === "string" ? search.trim() : "";
    if(searchTerm){
      const orConditions = [
        { client_name: { [Op.like]: `%${searchTerm}%` } },
        { order_handled_by: { [Op.like]: `%${searchTerm}%` } },
        { assigned_designer: { [Op.like]: `%${searchTerm}%` } },
        { reference: { [Op.like]: `%${searchTerm}%` } },
      ];
      // Only add the job_no condition when the term is purely numeric —
      // avoids the old magic "-1 sentinel" entirely.
      if (/^\d+$/.test(searchTerm)) {
        orConditions.push({ job_no: Number(searchTerm) });
      }
      where[Op.or] = orConditions;
    }

    const total = await JobCard.count({ where });

    const jobCards = await JobCard.findAll({
      where,
      attributes: {
        include: [
          [
            db.sequelize.literal(`(
              SELECT COUNT(*)
              FROM jobfms_job_items ji
              WHERE ji.job_no = JobCard.job_no
            )`),
            "item_count",
          ],
        ],
      },
      include: [
        {
          model: db.JobProductionStageWorker,
          as: "stageWorkers",
          // CHANGED: added id, status, started_at, completed_at for worker status display
          attributes: [
            "id",
            "stage_name",
            "worker_name",
            "worker_id",
            "status",
            "started_at",
            "completed_at",
          ],
          required: false,
          separate: true,
          order: [["created_at", "ASC"]],
        },
        {
          model: db.DeliveryAssignment,
          as: "deliveryAssignments",
          attributes: ["id", "worker_name", "status", "challan_no", "confirmed_at"],
          required: false,
          separate: true,
        },
      ],
      limit: limitNum,
      offset,
      order: [["created_at", "DESC"]],
    });

    // hold_count + active_hold (reason) for the ON HOLD badge and the Hold button
    await attachActiveHolds(jobCards);

    res.json({ total, page: pageNum, limit: limitNum, data: jobCards });
  } catch (error) {
    return respondToError(res, error, "Unable to fetch production jobs.");
  }
};


// ══════════════════════════════════════════════════════════════════════
//  GET /api/fms/production/:job_no/valid-stages
//  CHANGED: now returns stage_worker_summary so coordinator can see
//           who is done / not done before deciding to advance.
// ═══════════════
export const getValidStagesForJob = async (req, res) => {
  try {
    ensureProductionViewer(req);
    const { job_no } = req.params;

    const job = await JobCard.findByPk(job_no, {
      attributes: ["job_no", "status", "production_stage", "delivery_location", "is_on_hold"],
    });

    if (!job) return res.status(404).json({ message: "Job not found" });

    const fromStage =
      job.status === "ready_for_production" ? null : job.production_stage;
    let forward = getValidForwardStages(fromStage);
    const reverse =
      job.status === "in_production" ? getValidReverseStages(fromStage) : [];

    const isPickup = isPickupDelivery(job.delivery_location);
    const isShipment = isShipmentDelivery(job.delivery_location);

    if (fromStage === "ready_to_dispatch" && isPickup) {
      forward = forward.filter((s) => s !== "out_for_delivery");
    }

    // Load delivery assignment statuses for out_for_delivery shipment jobs
    let deliveryAssignments = [];
    if (isShipment && job.production_stage === "out_for_delivery") {
      deliveryAssignments = await db.DeliveryAssignment.findAll({
        where: { job_no },
        attributes: ["id", "worker_name", "status", "challan_no", "confirmed_at"],
        order: [["created_at", "ASC"]],
      });
    }

    // CHANGED: Load per-worker assignment status for the current stage.
    // Coordinator uses this to see who has started, paused, or completed
    // before deciding to advance or force-complete stuck workers.
    let stageWorkerSummary = null;
    if (
      job.production_stage &&
      STAGES_REQUIRING_WORKERS.includes(job.production_stage)
    ) {
      const workers = await db.JobProductionStageWorker.findAll({
        where: {
          job_no,
          stage_name: job.production_stage,
          // Exclude cancelled — they are historical from reverts
          status: { [Op.notIn]: ["cancelled"] },
        },
        attributes: [
          "id",
          "worker_name",
          "worker_id",
          "status",
          "started_at",
          "paused_at",
          "completed_at",
          "total_pause_duration_seconds",
          "force_completed_by_id",
        ],
        order: [["created_at", "ASC"]],
      });

      const total = workers.length;
      const done = workers.filter((w) =>
        ["completed", "force_completed"].includes(w.status)
      ).length;

      stageWorkerSummary = {
        workers,
        total,
        done,
        all_done: total > 0 && done === total,
        has_incomplete: done < total,
      };
    }

    return res.json({
      job_no: job.job_no,
      status: job.status,
      current_production_stage: job.production_stage,
      delivery_location: job.delivery_location,
      delivery_mode: isPickup ? "pickup" : isShipment ? "shipment" : "unknown",
      forward_stages: forward.map((s) => ({ value: s, label: STAGE_LABELS[s] })),
      reverse_stages: reverse.map((s) => ({ value: s, label: STAGE_LABELS[s] })),
      // Client collects at Ready to Dispatch only (receiver name + phone required).
      // Out for Delivery is closed only by the delivery person or an override.
      can_mark_delivered:
        job.status === "in_production" &&
        !job.is_on_hold &&
        isPickup &&
        job.production_stage === "ready_to_dispatch",
      delivery_assignments: deliveryAssignments,
      can_direct_deliver:
        job.status === "in_production" &&
        !job.is_on_hold &&
        isShipment &&
        job.production_stage === "ready_to_dispatch",
      delivery_assignments: deliveryAssignments,
      // NEW field — worker completion summary for current stage
      stage_worker_summary: stageWorkerSummary,
    });
  } catch (error) {
    return respondToError(res, error, "Failed to fetch valid stages.");
  }
};


// ══════════════════════════════════════════════════════════════════════
//  POST /api/fms/production/:job_no/advance-stage
//
//  CHANGED:
//  1. Workers fetched from User model (not ProductionWorkerMaster)
//  2. Validation by department ("Production Worker" / "Delivery")
//     instead of role — workers are now role-independent
//  3. worker_name stored as w.username (not worker_code-name)
//  4. status: "assigned" added to bulkCreate
//  5. Auto force-completes any incomplete workers from the FROM stage
//     when coordinator advances (they see the warning in modal and decide)
// ════════
export const advanceProductionStage = async (req, res) => {
  const t = await db.sequelize.transaction();
  try {
    ensureProductionRole(req);
    const { job_no } = req.params;
    const { to_stage, remarks, worker_ids = [] } = req.body || {};

    if (!job_no)
      throw Object.assign(new Error("Job number required"), { statusCode: 400 });
    if (!to_stage)
      throw Object.assign(new Error("to_stage is required"), { statusCode: 400 });
    if (!Array.isArray(worker_ids))
      throw Object.assign(new Error("worker_ids must be an array"), { statusCode: 400 });

    if (STAGES_REQUIRING_WORKERS.includes(to_stage) && worker_ids.length === 0) {
      throw Object.assign(
        new Error(`At least one worker is required for ${STAGE_LABELS[to_stage]}.`),
        { statusCode: 400 }
      );
    }

    if (to_stage === "out_for_delivery" && worker_ids.length === 0) {
      throw Object.assign(
        new Error("At least one delivery worker is required."),
        { statusCode: 400 }
      );
    }

    const job = await db.JobCard.findByPk(job_no, {
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!job)
      throw Object.assign(new Error("Job not found"), { statusCode: 404 });

    if (!["ready_for_production", "in_production"].includes(job.status)) {
      throw Object.assign(
        new Error(
          `Cannot advance: job is "${job.status}", not in production phase.`
        ),
        { statusCode: 400 }
      );
    }

    const fromStage =
      job.status === "ready_for_production" ? null : job.production_stage;
    assertForwardTransition(fromStage, to_stage);

    if (
      to_stage === "out_for_delivery" &&
      !isShipmentDelivery(job.delivery_location)
    ) {
      throw Object.assign(
        new Error(`Cannot enter Out for Delivery: job is pickup-based.`),
        { statusCode: 400 }
      );
    }

    // CHANGED: Fetch workers from User model — no role, validate by department
    let selectedWorkers = [];
    if (worker_ids.length > 0) {
      selectedWorkers = await db.User.findAll({
        where: { id: worker_ids, isActive: true },
        attributes: ["id", "username", "email", "department"],
        transaction: t,
      });

      if (selectedWorkers.length !== worker_ids.length) {
        throw Object.assign(
          new Error("One or more selected workers not found or inactive."),
          { statusCode: 400 }
        );
      }

      if (to_stage !== "out_for_delivery") {
        // Production stages: must be "Production Worker" department
        const wrongDept = selectedWorkers.find(
          (w) => w.department !== "Production Worker"
        );
        if (wrongDept) {
          throw Object.assign(
            new Error(
              `User "${wrongDept.username}" is not a Production Worker.`
            ),
            { statusCode: 400 }
          );
        }
      } else {
        // Delivery stage: "Delivery" department OR "Production Worker".
        // Production Workers keep their department — this only lets them
        // be picked for a delivery assignment.
        const wrongDept = selectedWorkers.find(
          (w) => !["Delivery", "Production Worker"].includes(w.department)
        );
        if (wrongDept) {
          throw Object.assign(
            new Error(
              `User "${wrongDept.username}" cannot be assigned a delivery.`
            ),
            { statusCode: 400 }
          );
        }
        // Only Delivery-department workers receive the challan link by
        // email. Production Workers use their dashboard, so no email needed.
        const noEmail = selectedWorkers.find(
          (w) => w.department === "Delivery" && !w.email
        );
        if (noEmail) {
          throw Object.assign(
            new Error(
              `Delivery worker "${noEmail.username}" has no email address. Update their profile first.`
            ),
            { statusCode: 400 }
          );
        }
      }

      // Every NEW assignment must go to a worker who is checked in now.
      // Existing assignments are never touched by this check.
      await assertWorkersCheckedIn(selectedWorkers, t);
    }




    let autoForcedCount = 0;
    // CHANGED: Auto force-complete any remaining incomplete worker assignments
    // from the FROM stage when coordinator advances.
    // This handles the case where coordinator advances despite incomplete workers.
    if (fromStage && STAGES_REQUIRING_WORKERS.includes(fromStage)) {
      const now = new Date();
      const incompleteAssignments = await db.JobProductionStageWorker.findAll({
        where: {
          job_no,
          stage_name: fromStage,
          status: { [Op.in]: ["assigned", "in_progress", "paused"] },
        },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      if (incompleteAssignments.length > 0) {

        for(const a of incompleteAssignments){
          // Capture BEFORE a.update(): update() overwrites a.status on the instance.
          const prevStatus = a.status;
          if(prevStatus === "assigned"){
            // Worker was assigned but never pressed START.
            // No work was done — cancel cleanly.
            // force_completed should only apply to workers who actually started.
            await a.update(
              {
                status: "cancelled",
                cancelled_at: now,
                cancelled_reason: `Stage advanced to ${STAGE_LABELS[to_stage] || to_stage} before worker started.`,
              },
              { transaction: t }
            );

            await db.ActivityLog.create(
              {
                job_no,
                action: "worker_assignment_cancelled_on_advance",
                performed_by_id: req.user?.id || null,
                meta: {
                  assignment_id: a.id,
                  worker_name: a.worker_name,
                  reason: `Coordinator advanced to ${STAGE_LABELS[to_stage] || to_stage}. Worker had not started.`,
                },
              },
              { transaction: t }
            );
          }
          else{
            // Worker started (in_progress or paused) — force complete with correct end time.
            const completedAt = a.status === "paused" && a.paused_at ? new Date(a.paused_at) : now;
            await a.update(
              {
                status: "force_completed",
                completed_at: completedAt,
                paused_at: null,
                force_completed_by_id: req.user?.id || null,
              },
              { transaction: t }
            );

            // Close the running time-log (in_progress only; a paused row has no open run)
            await closeOpenWorkerLogs([a.id], {
              endAt: completedAt,
              reason: "force_completed",
              transaction: t,
            });

            // Count only workers who actually started (assigned ones were simply cancelled)
            autoForcedCount += 1;

            // ── ADDED: record reason in ActivityLog so scoring has context ──
            await db.ActivityLog.create(
              {
                job_no,
                action: "worker_assignment_force_completed",
                performed_by_id: req.user?.id || null,
                meta: {
                  assignment_id: a.id,
                  worker_name: a.worker_name,
                  previous_status: prevStatus,
                  completed_at: completedAt,
                  reason: `Auto force-completed: coordinator advanced stage from ${STAGE_LABELS[fromStage] || fromStage} to ${STAGE_LABELS[to_stage] || to_stage}.`,
                },
              },
              { transaction: t }
            );
          }
        }
      }
    }

    await job.update(
      {
        status: "in_production",
        current_stage: "in_production",
        production_stage: to_stage,
        production_stage_started_at: new Date(),
      },
      { transaction: t }
    );

    // CHANGED: worker_name = w.username, status = "assigned" (new field)
    if (STAGES_REQUIRING_WORKERS.includes(to_stage) && selectedWorkers.length > 0) {
      await db.JobProductionStageWorker.bulkCreate(
        selectedWorkers.map((w) => ({
          job_no,
          stage_name: to_stage,
          worker_name: w.username,
          worker_id: w.id,
          recorded_by_id: req.user?.id || null,
          status: "assigned",
          rework_round: job.rework_round, // job row is locked above
        })),
        { transaction: t }
      );
    }

    // ── out_for_delivery path ─────────────────────────────────────────────
    if (to_stage === "out_for_delivery" && selectedWorkers.length > 0) {
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 4 * 24 * 60 * 60 * 1000);

      const assignments = await db.DeliveryAssignment.bulkCreate(
        selectedWorkers.map((w) => ({
          job_no,
          worker_id: w.id,
          worker_name: w.username,   // CHANGED: was worker_code-name
          worker_email: w.email || null,
          upload_token: uuidv4(),
          token_expires_at: expiresAt,
          status: "pending",
          assigned_by_id: req.user?.id || null,
        })),
        { transaction: t, returning: true }
      );

      // CHANGED: delivery_persons_name uses username
      await job.update(
        {
          delivery_persons_name: selectedWorkers
            .map((w) => w.username)
            .join(", "),
        },
        { transaction: t }
      );

      await advanceStage({
        job_no,
        new_stage: to_stage,
        performed_by_id: req.user?.id || null,
        remarks: `(Production → ${STAGE_LABELS[to_stage]})${remarks ? ": " + remarks.trim() : ""}`,
        transaction: t,
      });

      await db.ActivityLog.create(
        {
          job_no,
          action: "production_stage_advanced",
          performed_by_id: req.user?.id || null,
          meta: {
            from_stage: fromStage,
            to_stage,
            delivery_workers: selectedWorkers.map((w) => w.username),
            remarks: remarks?.trim() || null,
          },
        },
        { transaction: t }
      );

      await t.commit();

      // Send emails after commit (fire-and-forget)
      const frontendUrl = process.env.LEADS_URL || process.env.LEADS_URL;
      for (const assignment of assignments) {
        const worker = selectedWorkers.find((w) => w.id === assignment.worker_id);
        if (!worker) continue;
        
        // Production Workers get a push + dashboard card instead (below)
        if (worker.department !== "Delivery") continue;

        const uploadLink = `${frontendUrl}/delivery/confirm/${assignment.upload_token}`;
        const expiryStr = new Date(
          assignment.token_expires_at
        ).toLocaleDateString("en-IN", {
          day: "2-digit",
          month: "short",
          year: "numeric",
          timeZone: "Asia/Kolkata",
        });

        sendMailForFMS({
          to: worker.email,
          subject: `Delivery Assignment — Job #${job_no} | ${job.client_name}`,
          html: `
            <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#333">
              <h2 style="color:#1d4ed8">📦 Delivery Assignment</h2>
              <p>Hello <strong>${worker.username}</strong>,</p>
              <p>You have been assigned to deliver the following order:</p>
              <table style="border-collapse:collapse;width:100%;font-size:14px">
                <tr><td style="padding:6px 12px;border:1px solid #e5e7eb;font-weight:bold">Job No</td><td style="padding:6px 12px;border:1px solid #e5e7eb">${job_no}</td></tr>
                <tr><td style="padding:6px 12px;border:1px solid #e5e7eb;font-weight:bold">Client</td><td style="padding:6px 12px;border:1px solid #e5e7eb">${job.client_name}</td></tr>
                <tr><td style="padding:6px 12px;border:1px solid #e5e7eb;font-weight:bold">Delivery Location</td><td style="padding:6px 12px;border:1px solid #e5e7eb">${job.delivery_location?.replace(/_/g, " ")}</td></tr>
                ${job.delivery_address ? `<tr><td style="padding:6px 12px;border:1px solid #e5e7eb;font-weight:bold">Address</td><td style="padding:6px 12px;border:1px solid #e5e7eb">${job.delivery_address}</td></tr>` : ""}
              </table>
              <p style="margin-top:20px">After delivering, please upload the challan using the link below:</p>
              <p style="text-align:center;margin:24px 0">
                <a href="${uploadLink}" style="background:#16a34a;color:white;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:15px">
                  Upload Challan &amp; Confirm Delivery
                </a>
              </p>
              <p style="color:#dc2626;font-size:13px">⚠️ This link expires on <strong>${expiryStr}</strong>. Do not share this link.</p>
              <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0"/>
              <p style="color:#6b7280;font-size:12px">— Eastern Panorama Offset Production Team</p>
            </div>
          `,
        })
          .then(() => {
            db.DeliveryAssignment.update(
              { email_sent: true, email_sent_at: new Date() },
              { where: { id: assignment.id } }
            );
          })
          .catch((emailErr) => {
            console.error(
              `[email-fail] Delivery assignment email failed for worker ${worker.email}:`,
              emailErr.message
            );
          });
      }

      // Push to EVERY assigned worker so they notice without refreshing.
      // Delivery workers get it in addition to their email; Production
      // Workers get it instead of one. Each is sent to their own dashboard.
      // Fire-and-forget — never blocks the response.
      selectedWorkers.forEach((w) => {
        sendPushToUser(w.id, {
          title: "New Delivery Assigned",
          body: `Job #${job_no} · ${job.client_name} | For Delivery`,
          icon: "/favicon.png",
          vibrate: [1000, 200, 1000, 200, 1000],
          requireInteraction: true,
          data: {
            url: w.department === "Delivery" ? "/delivery-dashboard" : "/worker",
            tag: `job-${job_no}-delivery`,
          },
        }).catch((err) =>
          console.warn(
            `Push failed for delivery assignment to ${w.username} (job ${job_no}):`,
            err.message
          )
        );
      });

      const productionDeliveryWorkers = selectedWorkers.filter(
        (w) => w.department === "Production Worker"
      );

      const emailedCount = selectedWorkers.length - productionDeliveryWorkers.length;
      const deliveryMessage =
        `Stage advanced to ${STAGE_LABELS[to_stage]}.` +
        (emailedCount > 0
          ? ` Emails sent to ${emailedCount} delivery worker(s).`
          : "") +
        (productionDeliveryWorkers.length > 0
          ? ` ${productionDeliveryWorkers.length} production worker(s) notified on their dashboard.`
          : "");

      return res.json({
        message: deliveryMessage,
        job_no,
        production_stage: to_stage,
        auto_force_completed: autoForcedCount,
      });
    }

    // ── Non-delivery stage commit ─────────────────────────────────────────
    await advanceStage({
      job_no,
      new_stage: to_stage,
      performed_by_id: req.user?.id || null,
      remarks: `(Production → ${STAGE_LABELS[to_stage]})${remarks ? ": " + remarks.trim() : ""}`,
      transaction: t,
    });

    await db.ActivityLog.create(
      {
        job_no,
        action: "production_stage_advanced",
        performed_by_id: req.user?.id || null,
        meta: {
          from_stage: fromStage,
          to_stage,
          workers: selectedWorkers.map((w) => w.username),
          remarks: remarks?.trim() || null,
        },
      },
      { transaction: t }
    );

    await t.commit();

    // ── Fire push notifications after commit (fire-and-forget) ──────────
    // We notify AFTER commit so the DB is consistent when worker opens the app
    if(STAGES_REQUIRING_WORKERS.includes(to_stage) && selectedWorkers.length > 0){
      // Notify assigned workers of their new assignment
      const stageLabel = STAGE_LABELS[to_stage] || to_stage;
      selectedWorkers.forEach( (w) => {
        sendPushToUser(w.id, {
          title: "New Job Assigned",
          body: `Job #${job_no} · ${job.client_name} | ${stageLabel}`,
          icon: "/favicon.png",
          vibrate: [1000, 200, 1000, 200, 1000],
          requireInteraction: true,
          data: { url: "/worker", tag: `job-${job_no}` },
        }).catch((err) => { 
          console.log("error: ", err);
          // fire-and-forget, never block the response
          console.warn(`Failed to send push notification to user ${w.id} (${w.username}) for job ${job_no} stage assignment.`);
        });
      });
    }



    return res.json({
      message: `Stage advanced to ${STAGE_LABELS[to_stage]}.`,
      job_no,
      production_stage: to_stage,
      auto_force_completed: autoForcedCount,
    });
  } catch (error) {
    await t.rollback().catch(() => {});
    return respondToError(res, error, "Failed to advance stage.");
  }
};

// ══════════════════════════════════════════════════════════════════════
//  POST /api/fms/production/:job_no/revert-stage
//
//  CHANGED:
//  1. Cancels assigned/in_progress/paused assignments for the FROM stage
//  2. If reverting from out_for_delivery, marks pending delivery
//     assignments as overridden (they are stale)
//  3. Workers fetched from User model, validated by department
//  4. worker_name uses w.username, status: "assigned" on new records
// ═══════════
export const revertProductionStage = async (req, res) => {
  const t = await db.sequelize.transaction();
  try {
    ensureProductionRole(req);
    const { job_no } = req.params;
    const { to_stage, remarks, worker_ids = [] } = req.body;

    if (!job_no)
      throw Object.assign(new Error("Job number required"), { statusCode: 400 });
    if (!to_stage)
      throw Object.assign(new Error("to_stage is required"), { statusCode: 400 });
    if (!remarks?.trim()) {
      throw Object.assign(
        new Error("Remarks are required for stage reverts."),
        { statusCode: 400 }
      );
    }
    if (!Array.isArray(worker_ids)) {
      throw Object.assign(
        new Error("worker_ids must be an array of IDs"),
        { statusCode: 400 }
      );
    }

    const job = await JobCard.findByPk(job_no, {
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!job)
      throw Object.assign(new Error("Job not found"), { statusCode: 404 });

    if (job.status !== "in_production") {
      throw Object.assign(
        new Error(
          "Reverse movement is only allowed when the job is in production."
        ),
        { statusCode: 400 }
      );
    }

    const fromStage = job.production_stage;
    assertReverseTransition(fromStage, to_stage);

    const now = new Date();



    // ── Assignment handling depends on whether we are reverting FROM quality_check ──
    // Any revert FROM QC = defect was detected by the QC worker(s).
    // Workers who were actively working get credit (defect_reported).
    // Workers who were assigned but never started get cancelled (no work done).
    // For all other stages, keep the existing blanket-cancel behaviour.

    if(fromStage === "quality_check") {
      // ── Handle QC workers individually based on their current state ──────────
      const activeQcAssignments = await db.JobProductionStageWorker.findAll({
        where: {
          job_no,
          stage_name: "quality_check",
          status: { [Op.in]: ["in_progress", "paused", "assigned"] },
        },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      
      for(const a of activeQcAssignments) {
        if (["in_progress", "paused"].includes(a.status)) {
          // Worker did productive inspection work — credit them for detecting the defect.
          // Time logic: same as force-complete (paused → use paused_at, in_progress → now).
          const completedAt = a.status === "paused" && a.paused_at ? new Date(a.paused_at) : now;
          
          await a.update(
            {
              status: "defect_reported",
              completed_at: completedAt,
              paused_at: null,
            },
            { transaction: t }
          );

          // Close the running time-log at the same moment
          await closeOpenWorkerLogs([a.id], {
            endAt: completedAt,
            reason: "defect_reported",
            transaction: t,
          });

        }
        else{
          // Worker was assigned but never started — genuinely no work done.
          await a.update(
            {
              status: "cancelled",
              cancelled_at: now,
              cancelled_reason: `Stage reverted from Quality Check to ${STAGE_LABELS[to_stage] || to_stage}: ${remarks.trim()}`,
            },
            { transaction: t }
          );
        }
      }

      // ── Mark the workers whose work QC rejected as caused_rework ──────────
      // Only the LATEST finished work of the TO stage (e.g. Printing) is the
      // work QC just checked. Workers of an earlier round were already marked
      // for their own send-back and must not be marked again.
      // Multiple workers may have worked on that round together — all share
      // responsibility.
      const latestFinishedRound = await db.JobProductionStageWorker.max("rework_round", {
        where: {
          job_no,
          stage_name: to_stage,
          status: { [Op.in]: ["completed", "force_completed"] },
        },
        transaction: t,
      });

      if (latestFinishedRound !== null && latestFinishedRound !== undefined) {
        await db.JobProductionStageWorker.update(
          { caused_rework: true },
          {
            where: {
              job_no,
              stage_name: to_stage,
              rework_round: latestFinishedRound,
              status: { [Op.in]: ["completed", "force_completed"] },
            },
            transaction: t,
          }
        );
      }

    }
    else {

      // ── Standard revert: cancel all active assignments for the FROM stage ────
      // Lock the rows first so we know exactly which ones are cancelled,
      // then close the open time-log runs of those rows.
      const stageAssignments = await db.JobProductionStageWorker.findAll({
        where: {
          job_no,
          stage_name: fromStage,
          status: { [Op.in]: ["assigned", "in_progress", "paused"] },
        },
        attributes: ["id"],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      // ── Standard revert: cancel all active assignments for the FROM stage ────
      await db.JobProductionStageWorker.update(
        {
          status: "cancelled",
          cancelled_at: now,
          cancelled_reason: `Stage reverted from ${STAGE_LABELS[fromStage] || fromStage} to ${STAGE_LABELS[to_stage] || to_stage} by coordinator. Remarks: ${remarks.trim()}`,
        },
        {
          where: {
            job_no,
            stage_name: fromStage,
            status: { [Op.in]: ["assigned", "in_progress", "paused"] },
          },
          transaction: t,
        }
      );

      await closeOpenWorkerLogs(
        stageAssignments.map((a) => a.id),
        { endAt: now, reason: "cancelled", transaction: t }
      );
  
    }


    const updates = {
      production_stage: to_stage,
      production_stage_started_at: new Date(),
    };

    // A Quality Check send-back opens the next rework round. Every assignment
    // created from now on (this revert and the stages after it) carries it.
    // A coordinator revert from any other stage is a correction, not a defect:
    // the round stays the same.
    if (fromStage === "quality_check") {
      updates.rework_round = (job.rework_round || 0) + 1;
    }

    if (fromStage === "out_for_delivery") {
      updates.delivery_persons_name = null;

      // CHANGED: Mark pending delivery assignments as overridden.
      // Delivery workers who got the email link can no longer act on it
      // since the job is being pulled back into production.
      await db.DeliveryAssignment.update(
        {
          status: "overridden",
          overridden_by_id: req.user?.id || null,
          overridden_at: now,
          override_reason: `Stage reverted: job returned to production from Out for Delivery.`,
        },
        {
          where: { job_no, status: "pending" },
          transaction: t,
        }
      );
    }

    await job.update(updates, { transaction: t });

    // CHANGED: Fetch from User model, validate by department
    let selectedWorkers = [];
    if (STAGES_REQUIRING_WORKERS.includes(to_stage) && worker_ids.length > 0) {
      selectedWorkers = await db.User.findAll({
        where: { id: worker_ids, isActive: true },
        attributes: ["id", "username", "email", "department"],
        transaction: t,
      });

      const wrongDept = selectedWorkers.find(
        (w) => w.department !== "Production Worker"
      );
      if (wrongDept) {
        throw Object.assign(
          new Error(`User "${wrongDept.username}" is not a Production Worker.`),
          { statusCode: 400 }
        );
      }
      // New assignment → worker must be checked in now.
      await assertWorkersCheckedIn(selectedWorkers, t);
    }

    // CHANGED: worker_name = w.username, status starts as "assigned"
    if (STAGES_REQUIRING_WORKERS.includes(to_stage) && selectedWorkers.length > 0) {
      await db.JobProductionStageWorker.bulkCreate(
        selectedWorkers.map((w) => ({
          job_no,
          stage_name: to_stage,
          worker_name: w.username,
          worker_id: w.id,
          recorded_by_id: req.user?.id || null,
          status: "assigned",
          rework_round: job.rework_round, // already the new round after job.update above
        })),
        { transaction: t }
      );
    }

    await advanceStage({
      job_no,
      new_stage: to_stage,
      performed_by_id: req.user?.id || null,
      remarks: `(Reverted ${STAGE_LABELS[fromStage]} → ${STAGE_LABELS[to_stage]}): ${remarks.trim()}`,
      transaction: t,
    });

    await ActivityLog.create(
      {
        job_no,
        action: fromStage === "quality_check"
          ? "quality_defect_detected"
          : "production_stage_reverted",
        performed_by_id: req.user?.id || null,
        meta: {
          from_stage: fromStage,
          to_stage,
          workers: selectedWorkers.map((w) => w.username),
          remarks: remarks.trim(),
          ...(fromStage === "quality_check" && {
            rework_attributed_to_stage: to_stage,
            rework_round: job.rework_round,
          }),
        },
      },
      { transaction: t }
    );

    await t.commit();
    return res.json({
      message: `Stage reverted to ${STAGE_LABELS[to_stage]}.`,
      job_no,
      production_stage: to_stage,
    });
  } catch (error) {
    await t.rollback().catch(() => {});
    return respondToError(res, error, "Failed to revert stage.");
  }
};


//  POST /api/fms/production/:job_no/mark-delivered
//  body: { receiver_name, receiver_phone, remarks? }
//
//  The client collects the job in person at Ready to Dispatch (approved MIS rules):
//    - pickup job   → "Mark as Delivered"
//    - shipment job → "Client collected" (we were to deliver; nobody gets a minus)
//  Receiver name + 10-digit Indian mobile are required and saved in
//  jobfms_client_collections. The handling CRM is notified.
//  Out for Delivery is never closed here: only the delivery person confirms,
//  or the coordinator overrides that delivery person's assignment.
//  Allowed while the job is blocked for a passed delivery date (the block is
//  closed as "delivered"); not allowed on hold (route guard + re-check here).
export const markJobDelivered = async (req, res) => {
  const t = await db.sequelize.transaction();
  try{
    ensureProductionRole(req);
    const { job_no } = req.params;
    const body = req.body || {};
    const remarks = typeof body.remarks === "string" ? body.remarks.trim() : "";
    const receiverName = typeof body.receiver_name === "string" ? body.receiver_name.trim().replace(/\s+/g, " ") : "";
    const receiverPhone = normalizeIndianMobile(body.receiver_phone);

    if (!job_no) { 
      throw Object.assign(
        new Error("Job number required"), 
        { statusCode: 400 }
      );
    }

    if (receiverName.length < 2 || receiverName.length > 100) {
      throw Object.assign(
        new Error("Receiver name is required (2 to 100 characters)."),
        { statusCode: 400 }
      );
    }

    if (!receiverPhone) {
      throw Object.assign(
        new Error("Enter a valid 10-digit Indian mobile number for the receiver."),
        { statusCode: 400 }
      );
    }

    const job = await JobCard.findByPk(job_no, {
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if(!job) {
      throw Object.assign(
        new Error("Job not found"), 
        { statusCode: 404 }
      );
    }

    // Re-checked under the row lock (the route guard runs before this transaction)
    if (job.is_on_hold) {
      throw Object.assign(
        new Error(`Job #${job_no} is on hold. The CRM must unhold it first.`),
        { statusCode: 409 }
      );
    }

    if (job.status !== "in_production") {
      throw Object.assign(
        new Error(`Cannot mark delivered: job is "${job.status}", not in production.`),
        { statusCode: 400 }
      );
    }

    const isPickup = isPickupDelivery(job.delivery_location);
    const isShipment = isShipmentDelivery(job.delivery_location);
    if (!isPickup && !isShipment) {
      throw Object.assign(
        new Error(`Invalid delivery_location: ${job.delivery_location}`),
        { statusCode: 400 }
      );
    }

    if (job.production_stage !== "ready_to_dispatch") {
      throw Object.assign(
        new Error(
          job.production_stage === "out_for_delivery"
            ? "Job is Out for Delivery: only the delivery person can confirm it (or override the delivery assignment)."
            : `Cannot mark delivered: job must be in "Ready to Dispatch" (current: ${STAGE_LABELS[job.production_stage] || "none"}).`
        ),
        { statusCode: 400 }
      );
    }

    const deliveryType = isPickup ? "pickup" : "shipment";
    const now = new Date();
    const wasDeadlineBlocked = Boolean(job.is_deadline_blocked);

    // Client collected while blocked for a passed date: close the block as "delivered"
    // (the missed deadline is still counted by the MIS).
    if (wasDeadlineBlocked) {
      await closeOpenDeadlineBlock({
        jobNo: job.job_no,
        userId: req.user.id,
        clearType: "delivered",
        transaction: t,
      });
    }

    const collection = await db.ClientCollection.create(
      {
        job_no: job.job_no,
        delivery_type: deliveryType,
        receiver_name: receiverName,
        receiver_phone: receiverPhone,
        collected_at: now,
        recorded_by_id: req.user.id,
        stage_at_collection: job.production_stage,
        was_deadline_blocked: wasDeadlineBlocked,
        remarks: remarks || null,
      },
      { transaction: t }
    );

    // Edge case: if payment was already settled before delivery,
    // skip "delivered" and go straight to "completed".
    const isAlreadySettled = ["Paid", "Complimentary"].includes(job.payment_status);
    const finalStatus = isAlreadySettled ? "completed" : "delivered";

    await job.update(
      {
        status: finalStatus,
        current_stage: finalStatus,
        production_stage: null, // clear sub-stage on phase transition
        delivered_at: now,
        is_deadline_blocked: false,
        ...(isAlreadySettled ? { completed_at: now } : {}),
      },
      { transaction: t }
    );

    const modeLabel = isPickup ? "Pickup" : "Client collected (shipment)";
    await advanceStage({
      job_no,
      new_stage: finalStatus,
      performed_by_id: req.user?.id || null,
      remarks: `(${modeLabel} → ${isAlreadySettled ? "Completed" : "Delivered"}) Collected by ${receiverName} (${receiverPhone})${remarks ? ": " + remarks : ""}`,
      transaction: t,
    });

    await ActivityLog.create(
      {
        job_no,
        action: isAlreadySettled ? "job_auto_completed_on_delivery" : "job_delivered",
        performed_by_id: req.user?.id || null,
        meta: {
          mode: isPickup ? "pickup" : "client_collected",
          delivery_location: job.delivery_location,
          client_collection_id: collection.id,
          receiver_name: receiverName,
          receiver_phone: receiverPhone,
          deadline_block_cleared: wasDeadlineBlocked || undefined,
        },
      },
      { transaction: t }
    );

    await t.commit();

    // ── Notify accounts department (non-fatal) ─────────────────────────────
    sendPushToDepartment("Accounts", {
      title: isAlreadySettled ? "Job Completed" : "Job Delivered",
      body: `Job #${job_no} has been ${isAlreadySettled ? "auto-completed" : "delivered"} (${isPickup ? "pickup" : "client collected"}).`,
      icon: "/favicon.png",
      vibrate: [1000, 200, 1000, 200, 1000],
      requireInteraction: true,
      data: { url: "/job-fms/accounts", tag: `job-${job_no}` },
    }).catch((err) => {
      console.warn(`Failed to send push to Accounts dept for job ${job_no}:`, err?.message);
    });

    // ── Notify the handling CRM (pickup follow-up is hers) ──────────────────
    findHandlingCrm(job, { attributes: ["id", "isActive"] })
      .then((crm) => {
        if (!crm || crm.isActive === false) return;
        return sendPushToUser(crm.id, {
          title: `Job #${job_no} collected`,
          body: `Job #${job_no} · ${job.client_name} was collected by ${receiverName} (${receiverPhone})${isPickup ? "" : " instead of being delivered"}.`,
          icon: "/favicon.png",
          vibrate: [1000, 200, 1000],
          requireInteraction: true,
          data: { url: "/job-fms/writer", tag: `job-${job_no}-collected` },
        });
      })
      .catch((err) => console.warn(`Failed to notify the CRM for job ${job_no}:`, err?.message));

    return res.json({
      message: isAlreadySettled
        ? "Job delivered and auto-completed (payment was already settled)."
        : "Job marked as delivered.",
      job_no,
      status: finalStatus,
      auto_completed: isAlreadySettled,
    });
  }
  catch(error){
    await t.rollback().catch(() => {});
    return respondToError(res, error, "Failed to mark job as delivered.");
  }
}

// ══════════════════════════════════════════════════════════════════════
//  GET /api/fms/production/:job_no/stage-workers
//  CHANGED: added id and status to response for coordinator visibility
// ════════
export const getStageWorkersForJob = async (req, res) => {
  try {
    ensureProductionViewer(req);
    const { job_no } = req.params;

    const rows = await db.JobProductionStageWorker.findAll({
      where: { job_no },
      // CHANGED: added id and status
      attributes: ["id", "stage_name", "worker_name", "worker_id", "status", "created_at"],
      order: [["created_at", "DESC"]],
    });

    const grouped = {};
    for (const row of rows) {
      if (!grouped[row.stage_name]) grouped[row.stage_name] = [];

      const exists = grouped[row.stage_name].some(
        (n) =>
          n.worker_id === row.worker_id ||
          n.name.toLowerCase() === row.worker_name?.toLowerCase()
      );

      if (!exists) {
        grouped[row.stage_name].push({
          id: row.id,                    // CHANGED: added id
          name: row.worker_name,
          worker_id: row.worker_id,
          status: row.status,            // CHANGED: added status
        });
      }
    }

    return res.json(grouped);
  } catch (error) {
    return respondToError(res, error, "Failed to fetch stage workers.");
  }
};

// ══════════════════════════════════════════════════════════════════════
//  POST /api/fms/production/:job_no/worker-assignments/:assignment_id/force-complete
//  NEW FUNCTION
//
//  Coordinator manually force-completes a stuck worker assignment.
//  Time logic:
//    - paused     → completed_at = paused_at (work stopped when they paused)
//    - in_progress → completed_at = NOW()
//    - assigned   → completed_at = NOW() (never started, just skip it)
// ═════════

export const forceCompleteWorkerAssignment = async (req, res) => {
  const t = await db.sequelize.transaction();
  try {
    ensureProductionRole(req);
    const { job_no, assignment_id } = req.params;
    const { reason } = req.body || {};

    if (!reason?.trim()) {
      throw Object.assign(
        new Error("Reason is required for force completion."),
        { statusCode: 400 }
      );
    }

    const assignment = await db.JobProductionStageWorker.findOne({
      where: { id: assignment_id, job_no },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if (!assignment) {
      throw Object.assign(new Error("Assignment not found."), {
        statusCode: 404,
      });
    }

    if (!["assigned", "in_progress", "paused"].includes(assignment.status)) {
      throw Object.assign(
        new Error(
          `Cannot force-complete: current status is '${assignment.status}'. Already done or cancelled.`
        ),
        { statusCode: 400 }
      );
    }

    const now = new Date();

    // Time logic: use paused_at if paused, NOW() otherwise
    const completedAt =
      assignment.status === "paused" && assignment.paused_at
        ? new Date(assignment.paused_at)
        : now;

    await assignment.update(
      {
        status: "force_completed",
        completed_at: completedAt,
        paused_at: null,
        force_completed_by_id: req.user?.id || null,
      },
      { transaction: t }
    );

    await closeOpenWorkerLogs([assignment.id], {
      endAt: completedAt,
      reason: "force_completed",
      transaction: t,
    });

    await db.ActivityLog.create(
      {
        job_no,
        action: "worker_assignment_force_completed",
        performed_by_id: req.user?.id || null,
        meta: {
          assignment_id,
          worker_name: assignment.worker_name,
          reason: reason.trim(),
          previous_status: assignment.status,
          completed_at: completedAt,
        },
      },
      { transaction: t }
    );

    await t.commit();
    return res.json({
      message: `Assignment for "${assignment.worker_name}" force-completed.`,
      assignment,
    });
  } catch (err) {
    await t.rollback().catch(() => {});
    return respondToError(res, err, "Failed to force-complete assignment.");
  }
};



/**
 * POST /api/fms/production/:job_no/delivery-assignments/:assignment_id/override
 * Coordinator manually marks one assignment as done when delivery person is unreachable.
 */
export const overrideDeliveryAssignment = async (req, res) => {
  const { job_no, assignment_id } = req.params;
  const { override_reason, challan_no } = req.body || {};
  const challanFile = req.files?.["challan_file"]?.[0];
  const materialFile = req.files?.["material_photo"]?.[0];

  let uploadedChallanLink = null;
  let uploadedMaterialLink = null;

  try {
    ensureProductionRole(req);

    if (!override_reason?.trim()) {
      throw Object.assign(
        new Error("Override reason is required."), 
        { statusCode: 400 }
      );
    }

    if (!challan_no?.trim()) {
      throw Object.assign(
        new Error("Challan number is required."), 
        { statusCode: 400 }
      );
    }

    if (!challanFile) {
      throw Object.assign(
        new Error("Challan file is required."), 
        { statusCode: 400 }
      );
    }

    // Pre-flight read — no lock yet, file uploads happen before transaction
    const assignment = await db.DeliveryAssignment.findOne({
      where: { 
        id: assignment_id, 
        job_no 
      },
    });

    if (!assignment) {
      throw Object.assign(
        new Error("Assignment not found."), 
        { statusCode: 404 }
      );
    }

    if (assignment.status !== "pending") {
      throw Object.assign(
        new Error("Assignment is already confirmed or overridden."), 
        { statusCode: 400 }
      );
    }

    // ── Upload challan (required) ──────────────────────────────────────────
    const { web_view_link: challanLink } = await uploadChallanToDrive({
      buffer: challanFile.buffer,
      filename: challanFile.originalname,
      mimeType: challanFile.mimetype,
      job_no,
    });
    uploadedChallanLink = challanLink;

    // ── Upload material photo (optional) ───────────
    if (materialFile) {
      try {
        const { web_view_link: photoLink } = await uploadMaterialPhotoToDrive({
          buffer: materialFile.buffer,
          filename: materialFile.originalname,
          mimeType: materialFile.mimetype,
          job_no,
        });
        uploadedMaterialLink = photoLink;
      } catch (photoErr) {
        console.error(
          `[material-photo] Override upload failed for job ${job_no}: ${photoErr.message}`
        );
        // Non-fatal — continue without material photo
      }
    }

    // ── DB transaction ────────────
    const t = await db.sequelize.transaction();


   try{
      // Lock order (same as markJobDelivered): job first, then its assignments.
      // Locking the job makes every confirm/override of this job run one after
      // another, so two "last" closes can never both miss each other.
      const job = await db.JobCard.findByPk(job_no, {
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!job) {
        throw Object.assign(
          new Error("Job not found."),
          { statusCode: 404 }
        );
      }

      // Re-fetch with lock for safe concurrent update
      const lockedAssignment = await db.DeliveryAssignment.findOne({
        where: { 
          id: assignment_id, 
          job_no 
        },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      if (!lockedAssignment) {
        throw Object.assign(
          new Error("Assignment not found."), 
          { statusCode: 404 }
        );
      }
      if (lockedAssignment.status !== "pending") {
        throw Object.assign(
          new Error("Assignment was already actioned by someone else."),
          { statusCode: 400 }
        );
      }

      await lockedAssignment.update(
        {
          challan_no: challan_no.trim(),
          challan_file_url: uploadedChallanLink,
          material_photo_url: uploadedMaterialLink,
          status: "overridden",
          overridden_by_id: req.user?.id || null,
          overridden_at: new Date(),
          override_reason: override_reason.trim(),
        },
        { transaction: t }
      );

      await db.ActivityLog.create(
        {
          job_no,
          action: "delivery_assignment_overridden",
          performed_by_id: req.user?.id || null,
          meta: { 
            assignment_id, 
            worker_name: lockedAssignment.worker_name, 
            override_reason: override_reason.trim(),
            challan_no: challan_no.trim(),
            challan_file_url: uploadedChallanLink,
            material_photo_url: uploadedMaterialLink, 
          },
        },
        { transaction: t }
      );


      // Check if all assignments are now done.
      // A locking read always sees the latest committed rows.
      const stillPending = await db.DeliveryAssignment.findAll({
        where: { job_no, status: "pending" },
        attributes: ["id"],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      const pendingCount = stillPending.length;

      let finalStatus = null;     // ← hoisted so it's readable after commit

      if (pendingCount === 0) {
        // job is already locked above
        if (job.status === "in_production") {
          const isAlreadySettled = ["Paid", "Complimentary"].includes(job.payment_status);
          finalStatus = isAlreadySettled ? "completed" : "delivered";

          await job.update({ 
            status: finalStatus, 
            current_stage: finalStatus, 
            production_stage: null, 
            delivered_at: new Date(),
            ...(isAlreadySettled ? { completed_at: new Date() } : {}), 
          },
            { transaction: t }
          );


          // Stage history: the coordinator whose override closed the last delivery
          await advanceStage({
            job_no,
            new_stage: finalStatus,
            performed_by_id: req.user?.id || null,
            remarks: `(Coordinator override → ${isAlreadySettled ? "Completed" : "Delivered"}) All delivery assignments closed`,
            transaction: t,
          });

          await db.ActivityLog.create(
            {
              job_no,
              action: isAlreadySettled ? "job_auto_completed_on_delivery" : "job_delivered",
              performed_by_id: req.user?.id || null,
              meta: { 
                mode: "shipment", 
                triggered_by: "coordinator_override_completed_all", 
                auto_completed: isAlreadySettled,
                payment_status_at_delivery: job.payment_status,
              },
            },
            { transaction: t }
          );
        }
      }

      await t.commit();

      // ── Notify accounts department (non-fatal) ───────────────────────────
      if (finalStatus) {
        try {
          await sendPushToDepartment("Accounts", {
            title: finalStatus === "completed" ? "Job Completed" : "Job Delivered",
            body: `Job #${job_no} has been ${finalStatus === "completed" ? "auto-completed" : "delivered"} (coordinator override).`,
            icon: "/favicon.png",
            vibrate: [1000, 200, 1000, 200, 1000],
            requireInteraction: true,
            data: { url: "/job-fms/accounts", tag: `job-${job_no}` },
          }).catch((err) => {
            console.warn(`Failed to send push to Accounts dept for job ${job_no}:`, err);
          });

        } catch (pushErr) {
          console.error(`[push] Accounts notification failed for job ${job_no}:`, pushErr.message);
        }
      }

      return res.json({
        message: "Assignment overridden successfully.",
        all_confirmed: pendingCount === 0,
      });

    }
    catch (dbErr){
      await t.rollback().catch( () => {});
      if (uploadedChallanLink) {
        console.error(
          `[orphan-challan] Override DB rollback. Job=${job_no}, Assignment=${assignment_id}, Link=${uploadedChallanLink}`
        );
      }
      if (uploadedMaterialLink) {
        console.error(
          `[orphan-material] Override DB rollback. Job=${job_no}, Assignment=${assignment_id}, Link=${uploadedMaterialLink}`
        );
      }
      throw dbErr;
    }

  } catch (error) {
    return respondToError(res, error, "Failed to override assignment.");
  }
};

// ══════════════════════════════════════════════════════════════════════
//  GET /api/fms/production/worker-stats
//  Returns all Production Workers with their assignment statistics.
//  Used by the Workers tab in the Production Coordinator dashboard.
// ══════════════════════════════════════════════════════════════════════
export const getWorkerStats = async (req, res) => {
  try {
    ensureProductionViewer(req);

    // All active Production Workers
    const allWorkers = await db.User.findAll({
      where: { 
        department: { [Op.in]: ["Production Worker", "Delivery"] },
        isActive: true 
      },
      attributes: ["id", "username", "department"],
      order: [["department", "ASC"], ["username", "ASC"]],
    });

    if (allWorkers.length === 0) {
      return res.json({
        workers: [],
        overview: { total: 0, working: 0, paused: 0, idle: 0 },
      });
    }

    const productionIds = allWorkers
      .filter((w) => w.department === "Production Worker")
      .map((w) => w.id);

    // Deliveries can be done by Delivery workers AND by Production Workers,
    // so delivery stats / pending deliveries are looked up for everyone.
    const allIds = allWorkers.map((w) => w.id);

    // ── Production Worker stats ──────────


    // All-time + today stats in a single GROUP BY query
    const productionStats = productionIds.length > 0 ? await db.JobProductionStageWorker.findAll({
          attributes: [
              "worker_id",
              [db.sequelize.fn("COUNT", db.sequelize.col("id")), "total_assignments"],
              [db.sequelize.literal("SUM(CASE WHEN status IN ('completed','force_completed') THEN 1 ELSE 0 END)"), "total_done"],
              [db.sequelize.literal("SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END)"), "self_completed"],
              [db.sequelize.literal("SUM(CASE WHEN status = 'force_completed' THEN 1 ELSE 0 END)"), "force_completed"],
              [db.sequelize.literal("SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END)"), "cancelled"],
              [db.sequelize.literal("SUM(CASE WHEN status IN ('completed','force_completed') AND DATE(completed_at) = CURDATE() THEN 1 ELSE 0 END)"), "done_today"],
              // NEW: QC defect detections (positive metric for QC workers)
              [db.sequelize.literal("SUM(CASE WHEN status = 'defect_reported' THEN 1 ELSE 0 END)"), "defects_reported"],
              // NEW: Assignments where this worker's output failed QC and caused rework
              [db.sequelize.literal("SUM(CASE WHEN caused_rework = 1 THEN 1 ELSE 0 END)"), "rework_caused"],
            ],
            // out_for_delivery is tracked in DeliveryAssignment — never count a
            // stale stage-worker row for it here (it would double-count).
            where: {
              worker_id: { [Op.in]: productionIds },
              stage_name: { [Op.ne]: "out_for_delivery" },
            },
            group: ["worker_id"],
            raw: true,
          }) : [];


    // FIX: Fetch ALL active assignments, order in_progress first so priority
    // selection always sees the highest-status assignment first per worker.
    const activeProductionAssignments =
      productionIds.length > 0
        ? await db.JobProductionStageWorker.findAll({
            where: {
              worker_id: { [Op.in]: productionIds },
              stage_name: { [Op.ne]: "out_for_delivery" },
              status: { [Op.in]: ["in_progress", "paused", "assigned"] },
            },
            attributes: ["worker_id", "job_no", "stage_name", "status", "started_at"],
            include: [
              {
                model: db.JobCard,
                as: "jobCard",
                attributes: ["job_no", "client_name"],
              },
            ],
            // in_progress must come first so it always wins the priority check
            order: [
              [db.sequelize.literal("FIELD(JobProductionStageWorker.status,'in_progress','paused','assigned')"), "ASC"],
            ],
          })
        : [];

    // ── Delivery Worker stats ───
    const deliveryStats = allIds.length > 0 ? await db.DeliveryAssignment.findAll({
            attributes: [
              "worker_id",
              [db.sequelize.fn("COUNT", db.sequelize.col("id")), "total_assignments"],
              [db.sequelize.literal("SUM(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END)"), "total_done"],
              // Coordinator uploaded on their behalf = equivalent of force_completed
              [db.sequelize.literal("SUM(CASE WHEN status = 'overridden' THEN 1 ELSE 0 END)"), "force_completed"],
              [db.sequelize.literal("SUM(CASE WHEN status = 'confirmed' AND DATE(confirmed_at) = CURDATE() THEN 1 ELSE 0 END)"), "done_today"],
            ],
            where: { worker_id: { [Op.in]: allIds } },
            group: ["worker_id"],
            raw: true,
          }) : [];

    // Delivery workers with pending assignments = currently out delivering
    const activeDeliveries = allIds.length > 0 ? await db.DeliveryAssignment.findAll({
            where: {
              worker_id: { [Op.in]: allIds },
              status: "pending",
            },
            attributes: ["worker_id", "job_no", "status"],
            // oldest first, so the "primary" pending delivery is stable
            order: [["created_at", "ASC"]],
            include: [
              {
                model: db.JobCard,
                as: "jobCard",
                attributes: ["job_no", "client_name"],
              },
            ],
          }) : [];

    // Build lookup maps
    const productionStatsMap = {};
    for (const s of productionStats) productionStatsMap[s.worker_id] = s;
    
    // FIX: Group all active assignments per worker, keeping highest-priority
    // status as "primary" (in_progress > paused > assigned).
    // Because of ORDER BY FIELD above, in_progress records arrive first, so
    // the first insertion is already highest priority — subsequent insertions
    // only replace if they have strictly higher priority.
    const STATUS_PRIORITY = { in_progress: 3, paused: 2, assigned: 1 };

    const activeProductionMap = {};
    for (const a of activeProductionAssignments) {
      if (!activeProductionMap[a.worker_id]) {
        activeProductionMap[a.worker_id] = { primary: a, total: 1 };
      } else {
        activeProductionMap[a.worker_id].total++;
        const existing = activeProductionMap[a.worker_id].primary;
        if (
          (STATUS_PRIORITY[a.status] || 0) >
          (STATUS_PRIORITY[existing.status] || 0)
        ) {
          activeProductionMap[a.worker_id].primary = a;
        }
      }
    }

    const deliveryStatsMap = {};
    for (const s of deliveryStats) deliveryStatsMap[s.worker_id] = s;

    // Group pending deliveries per worker
    const activeDeliveryMap = {};
    for (const d of activeDeliveries) {
      if (!activeDeliveryMap[d.worker_id]) {
        activeDeliveryMap[d.worker_id] = { primary: d, total: 1 };
      } else {
        activeDeliveryMap[d.worker_id].total++;
      }
    }


    // ── Merge ─────────────────────────────────────────────────────────────
    const n = (v) => parseInt(v) || 0;

    const result = allWorkers.map((w) => {
      if (w.department === "Production Worker") {
        const s = productionStatsMap[w.id] || {};
        const active = activeProductionMap[w.id] || null;
        const primary = active?.primary || null;
        // additional_count = paused/assigned jobs the worker also holds
        const additionalCount = active ? active.total - 1 : 0;

        // Deliveries this Production Worker was given (same tables/rules a
        // Delivery worker's numbers use).
        const d = deliveryStatsMap[w.id] || {};
        const pendingDelivery = activeDeliveryMap[w.id] || null;

        // Status priority: in-progress production work, then out delivering,
        // then paused, then assigned.
        let liveStatus = primary?.status || null;
        if (liveStatus !== "in_progress" && pendingDelivery) {
          liveStatus = "delivering";
        }

        // Only CONFIRMED deliveries count as done. Coordinator-overridden ones
        // count in Force ✓ and Total Jobs only — exactly as for Delivery workers.
        const deliveryDone = n(d.total_done);

        return {
          id: w.id,
          username: w.username,
          department: "Production Worker",
          live_status: liveStatus,
          current: primary
            ? {
                job_no: primary.job_no,
                client_name: primary.jobCard?.client_name || "—",
                stage_name: primary.stage_name,
                status: primary.status,
                started_at: primary.started_at,
                additional_count: additionalCount,
              }
            : null,
          current_delivery: pendingDelivery
            ? {
                job_no: pendingDelivery.primary.job_no,
                client_name: pendingDelivery.primary.jobCard?.client_name || "—",
                additional_count: pendingDelivery.total - 1,
              }
            : null,
          stats: {
            total_assignments: n(s.total_assignments) + n(d.total_assignments),
            total_done:        n(s.total_done) + deliveryDone,
            self_completed:    n(s.self_completed) + deliveryDone,
            force_completed:   n(s.force_completed) + n(d.force_completed),
            done_today:        n(s.done_today) + n(d.done_today),
            defects_reported:  n(s.defects_reported),
            rework_caused:     n(s.rework_caused),
            // how many of Total ✓ were confirmed deliveries (shown as "(🚚 n)")
            delivery_done:     deliveryDone,
          },
        };
      }

      // Delivery worker
      const s = deliveryStatsMap[w.id] || {};
      const active = activeDeliveryMap[w.id] || null;
      const additionalCount = active ? active.total - 1 : 0;

      return {
        id: w.id,
        username: w.username,
        department: "Delivery",
        live_status: active ? "delivering" : null,
        // Treat pending deliveries as "in_progress" for display consistency
        current: active
          ? {
              job_no: active.primary.job_no,
              client_name: active.primary.jobCard?.client_name || "—",
              stage_name: "out_for_delivery",
              status: "in_progress",
              started_at: null,
              additional_count: additionalCount,
            }
          : null,
        stats: {
          total_assignments: parseInt(s.total_assignments) || 0,
          total_done:        parseInt(s.total_done)        || 0,
          self_completed:    parseInt(s.total_done)        || 0,
          force_completed:   parseInt(s.force_completed)   || 0,
          done_today:        parseInt(s.done_today)        || 0,
          defects_reported:  0,  // Delivery workers do not do QC
          rework_caused:     0,  // Delivery workers do not produce print output
        },
      };
    });

    const working = result.filter((w) => ["in_progress", "delivering"].includes(w.live_status)).length;
    const paused  = result.filter((w) => w.live_status === "paused").length;
    const idle    = result.filter((w) => !w.live_status).length;

    return res.json({
      workers: result,
      overview: { total: allWorkers.length, working, paused, idle },
    });
  } catch (err) {
    return respondToError(res, err, "Failed to fetch worker stats.");
  }
};




// ══════════════════════════════════════════════════════════════════════
//  POST /api/fms/production/:job_no/assign-additional-workers
//  Assigns extra workers to the CURRENTLY ACTIVE stage of a job.
//  Used when a coordinator needs more hands on a stage already in progress.
//  Does NOT advance or revert the stage — purely additive.
//  Rules:
//  - Job must be in_production
//  - Current stage must be one that requires workers (not out_for_delivery)
//  - Workers must be "Production Worker" department and active
//  - Workers must NOT already have an active (assigned/in_progress/paused)
//    assignment for this job+stage — prevents duplicate active assignments
// ══════════════════════════════════════════════════════════════════════
export const assignAdditionalWorkers = async (req, res) => {
  const t = await db.sequelize.transaction();
  try {
    ensureProductionRole(req);
    const { job_no } = req.params;
    const { worker_ids = [] } = req.body;

    if (!Array.isArray(worker_ids) || worker_ids.length === 0) {
      throw Object.assign(
        new Error("At least one worker is required."),
        { statusCode: 400 }
      );
    }

    const job = await db.JobCard.findByPk(job_no, {
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if (!job) {
      throw Object.assign(new Error("Job not found."), { statusCode: 404 });
    }

    if (job.status !== "in_production") {
      throw Object.assign(
        new Error("Job is not currently in production."),
        { statusCode: 400 }
      );
    }

    const currentStage = job.production_stage;

    // out_for_delivery uses DeliveryAssignment — not handled here
    if (!STAGES_REQUIRING_WORKERS.includes(currentStage)) {
      throw Object.assign(
        new Error(`Stage "${currentStage}" does not support additional worker assignment.`),
        { statusCode: 400 }
      );
    }

    // Validate workers exist, are active, and are Production Workers
    const selectedWorkers = await db.User.findAll({
      where: { id: worker_ids, isActive: true },
      attributes: ["id", "username", "email", "department"],
      transaction: t,
    });

    if (selectedWorkers.length !== worker_ids.length) {
      throw Object.assign(
        new Error("One or more selected workers were not found or are inactive."),
        { statusCode: 400 }
      );
    }

    const wrongDept = selectedWorkers.find(
      (w) => w.department !== "Production Worker"
    );
    if (wrongDept) {
      throw Object.assign(
        new Error(`User "${wrongDept.username}" is not a Production Worker.`),
        { statusCode: 400 }
      );
    }

    // New assignment → worker must be checked in now.
    await assertWorkersCheckedIn(selectedWorkers, t);

    // Block if any selected worker is already actively on this stage
    // (assigned/in_progress/paused = still working, cannot double-assign)
    // completed/force_completed/cancelled are fine — they can be re-assigned
    const alreadyActive = await db.JobProductionStageWorker.findAll({
      where: {
        job_no,
        stage_name: currentStage,
        worker_id: { [Op.in]: worker_ids },
        status: { [Op.in]: ["assigned", "in_progress", "paused"] },
      },
      attributes: ["worker_id", "worker_name"],
      transaction: t,
    });

    if (alreadyActive.length > 0) {
      const names = alreadyActive.map((a) => a.worker_name).join(", ");
      throw Object.assign(
        new Error(
          `These workers are already actively assigned to this stage: ${names}`
        ),
        { statusCode: 400 }
      );
    }

    // Create new assignments — status starts as "assigned"
    await db.JobProductionStageWorker.bulkCreate(
      selectedWorkers.map((w) => ({
        job_no,
        stage_name: currentStage,
        worker_name: w.username,
        worker_id: w.id,
        recorded_by_id: req.user?.id || null,
        status: "assigned",
        rework_round: job.rework_round, // job row is locked above
      })),
      { transaction: t }
    );

    await db.ActivityLog.create(
      {
        job_no,
        action: "additional_workers_assigned",
        performed_by_id: req.user?.id || null,
        meta: {
          stage: currentStage,
          workers: selectedWorkers.map((w) => w.username),
        },
      },
      { transaction: t }
    );

    await t.commit();

    // Notify newly assigned workers — fire-and-forget, never block response
    const stageLabel = STAGE_LABELS[currentStage] || currentStage;
    selectedWorkers.forEach((w) => {
      sendPushToUser(w.id, {
        title: "New Job Assigned",
        body: `Job #${job_no} · ${job.client_name} | ${stageLabel}`,
        icon: "/favicon.png",
        vibrate: [1000, 200, 1000, 200, 1000],
        requireInteraction: true,
        data: { url: "/worker", tag: `job-${job_no}` },
      }).catch(() => {});
    });

    return res.json({
      message: `${selectedWorkers.length} worker(s) assigned to ${stageLabel}.`,
      assigned: selectedWorkers.map((w) => ({
        id: w.id,
        username: w.username,
      })),
    });
  } catch (error) {
    await t.rollback().catch(() => {});
    return respondToError(res, error, "Failed to assign additional workers.");
  }
};