import db from "../../models/index.js";
import { uploadChallanToDrive, uploadMaterialPhotoToDrive, } from "../../utils/jobFms/googleDriveUpload.js";
import { sendMailForFMS } from "../../email/sendMail.js";
import path from "path";
import { sendPushToDepartment } from "../../utils/pushNotification.js";
import { advanceStage } from "../../utils/jobFms/stageTracking.js";

/**
 * GET /api/public/delivery/:token
 * Returns assignment + job info for the public challan page.
 * No auth required.
 */
export const getAssignmentByToken = async (req, res) => {
  try {
    const { token } = req.params;
    const assignment = await db.DeliveryAssignment.findOne({
      where: { upload_token: token },
      include: [
        {
          model: db.JobCard,
          as: "jobCard",
          attributes: [ "job_no", "client_name", "delivery_location", "delivery_address", "status", ],
        },
      ],
    });

    if (!assignment) {
      return res.status(404).json({
        message: "Invalid link.",
      });
    }

    if (new Date() > new Date(assignment.token_expires_at)) {
      return res.status(410).json({
        message: "This link has expired. Contact your coordinator.",
      });
    }

    if (assignment.status === "confirmed") {
      return res.json({
        already_confirmed: true,
        worker_name: assignment.worker_name,
        challan_no: assignment.challan_no,
        confirmed_at: assignment.confirmed_at,
      });
    }

    if (assignment.status === "overridden") {
      return res.json({
        overridden: true,
        worker_name: assignment.worker_name,
        message: "Your assignment has been confirmed by the coordinator.",
      });
    }

    return res.json({
      already_confirmed: false,
      worker_name: assignment.worker_name,
      job_no: assignment.jobCard?.job_no,
      client_name: assignment.jobCard?.client_name,
      delivery_location: assignment.jobCard?.delivery_location?.replace(/_/g, " ",),
      delivery_address: assignment.jobCard?.delivery_address,
      token_expires_at: assignment.token_expires_at,
    });
  } catch (err) {
    console.error("getAssignmentByToken error:", err);
    return res.status(500).json({
      message: "Something went wrong. Try again.",
    });
  }
};

/**
 * POST /api/public/delivery/:token/confirm
 * Multipart: challan_no (field) + challan_file (file).
 * No auth required — token is the credential.
 */
export const confirmDeliveryByToken = async (req, res) => {
  const { token } = req.params;
  const { challan_no } = req.body || {};

  // multer.fields() puts files in req.files (object), not req.file
  const challanFile = req.files?.["challan_file"]?.[0];
  const materialFile = req.files?.["material_photo"]?.[0]; // optional

  let uploadedChallanLink = null;
  let uploadedMaterialLink = null;

  // const file = req.file;
  // let uploadedLink = null;

  try {
    const assignment = await db.DeliveryAssignment.findOne({
      where: { upload_token: token },
      include: [
        {
          model: db.JobCard,
          as: "jobCard",
          attributes: ["job_no", "client_name", "status", "delivery_location"],
        },
      ],
    });

    if (!assignment) {
      return res.status(404).json({
        message: "Invalid link.",
      });
    }
    if (new Date() > new Date(assignment.token_expires_at)) {
      return res.status(410).json({
        message: "This link has expired. Contact your coordinator.",
      });
    }
    if (assignment.status !== "pending") {
      return res.status(400).json({
        message: "This delivery has already been confirmed.",
      });
    }
    if (assignment.jobCard?.status !== "in_production") {
      return res.status(400).json({
        message: "Job is no longer in production.",
      });
    }

    if (!challan_no?.trim()) {
      return res.status(400).json({
        message: "Challan number is required.",
      });
    }

    if (!challanFile) {
      return res.status(400).json({ message: "Challan file upload is required." });
    }

    // ── Upload challan (required) ──────────────────────────────────────────
    const { web_view_link: challanLink } = await uploadChallanToDrive({
      buffer: challanFile.buffer,
      filename: challanFile.originalname,
      mimeType: challanFile.mimetype,
      job_no: assignment.job_no,
    });
    uploadedChallanLink = challanLink;

    // ── Upload material photo (optional) ───────────────────────────────────
    if (materialFile) {
      try {
        const { web_view_link: photoLink } = await uploadMaterialPhotoToDrive({
          buffer: materialFile.buffer,
          filename: materialFile.originalname,
          mimeType: materialFile.mimetype,
          job_no: assignment.job_no,
        });
        uploadedMaterialLink = photoLink;
      } catch (photoErr) {
        // Material photo upload failure is non-fatal — challan is already uploaded.
        // Log it and continue; the assignment will be confirmed without the photo link.
        console.error(
          `[material-photo] Upload failed for job ${assignment.job_no}: ${photoErr.message}`
        );
      }
    }

    // DB transaction
    const t = await db.sequelize.transaction();
    try {
      // Lock order (same as markJobDelivered): job first, then its assignments.
      // Locking the job makes every confirm/override of this job run one after
      // another, so two "last" confirmations can never both miss each other.
      const job = await db.JobCard.findByPk(assignment.job_no, {
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      // Re-check the assignment under lock — it may have been confirmed or
      // overridden while the files were uploading.
      const lockedAssignment = await db.DeliveryAssignment.findOne({
        where: { id: assignment.id },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      
      if (!lockedAssignment || lockedAssignment.status !== "pending") {
        throw Object.assign(
          new Error("This delivery has already been confirmed."),
          { statusCode: 400 },
        );
      }

      if (!job || job.status !== "in_production") {
        throw Object.assign(
          new Error("Job is no longer in production."),
          { statusCode: 400 },
        );
      }

      await lockedAssignment.update(
        {
          challan_no: challan_no.trim(),
          challan_file_url: uploadedChallanLink,
          material_photo_url: uploadedMaterialLink, // null if not uploaded
          status: "confirmed",
          confirmed_at: new Date(),
        },
        { transaction: t },
      );

      await db.ActivityLog.create(
        {
          job_no: assignment.job_no,
          action: "delivery_confirmed_by_worker",
          performed_by_id: null,
          meta: {
            worker_name: assignment.worker_name,
            challan_no: challan_no.trim(),
            challan_file_url: uploadedChallanLink,
            material_photo_url: uploadedMaterialLink,
          },
        },
        { transaction: t },
      );

      // Check if ALL assignments for this job are done (confirmed or overridden).
      // A locking read always sees the latest committed rows.
      const stillPending = await db.DeliveryAssignment.findAll({
        where: {
          job_no: assignment.job_no,
          status: "pending",
        },
        attributes: ["id"],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      const pendingCount = stillPending.length;

      let finalStatus = null;

      if (pendingCount === 0) {
        // All done → move job to delivered (job is already locked above)
        if (job.status === "in_production") {
          const isAlreadySettled = ["Paid", "Complimentary"].includes(job.payment_status);
          finalStatus = isAlreadySettled ? "completed" : "delivered";

          await job.update(
            {
              status: finalStatus,
              current_stage: finalStatus,
              production_stage: null,
              delivered_at: new Date(),
              ...(isAlreadySettled ? { completed_at: new Date() } : {}),
            },
            { transaction: t },
          );

          // Stage history: the delivery person whose link confirmed the last delivery
          await advanceStage({
            job_no: assignment.job_no,
            new_stage: finalStatus,
            performed_by_id: lockedAssignment.worker_id,
            remarks: `(Delivery person confirmed → ${isAlreadySettled ? "Completed" : "Delivered"}) All delivery confirmations received`,
            transaction: t,
          });

          await db.ActivityLog.create(
            {
              job_no: assignment.job_no,
              action: isAlreadySettled ? "job_auto_completed_on_delivery" : "job_delivered",
              performed_by_id: null,
              meta: {
                mode: "shipment",
                triggered_by: "all_delivery_confirmations_received",
                auto_completed: isAlreadySettled,
                payment_status_at_delivery: job.payment_status,
              },
            },
            { transaction: t },
          );
        }
      }

      await t.commit();

      // ── Notify accounts department (non-fatal) ───────────────────────────
      if (finalStatus) {
        try {
          await sendPushToDepartment("Accounts", {
            title: finalStatus === "completed" ? "Job Completed" : "Job Delivered",
            body: `Job #${assignment.job_no} has been ${finalStatus === "completed" ? "auto-completed" : "delivered"} (all deliveries confirmed).`,
            icon: "/favicon.png",
            vibrate: [1000, 200, 1000, 200, 1000],
            requireInteraction: true,
            data: { url: "/job-fms/accounts", tag: `job-${assignment.job_no}`, },
          }).catch((err) => {
            console.warn(`Failed to send push to Accounts dept for job ${assignment.job_no}:`, err);
          });
          
        } catch (pushErr) {
          console.error(`[push] Accounts notification failed for job ${assignment.job_no}:`, pushErr.message);
        }
      }

      return res.json({
        message: "Delivery confirmed successfully. Thank you!",
        challan_no: challan_no.trim(),
        challan_file_url: uploadedChallanLink,
        material_photo_url: uploadedMaterialLink,
        all_confirmed: pendingCount === 0,
      });
    } catch (dbErr) {
      await t.rollback().catch(() => {});
      // Log orphan files for manual cleanup
      if (uploadedChallanLink) {
        console.error(`[orphan-challan] Token=${token}, Job=${assignment.job_no}, Link=${uploadedChallanLink}`);
      }
      if (uploadedMaterialLink) {
        console.error(`[orphan-material] Token=${token}, Job=${assignment.job_no}, Link=${uploadedMaterialLink}`);
      }
      throw dbErr;
    }
  } catch (err) {
    console.error("confirmDeliveryByToken error:", err);
    return res.status(err.statusCode || 500).json({
      message: err.message || "Failed to confirm delivery.",
    });
  }
};
