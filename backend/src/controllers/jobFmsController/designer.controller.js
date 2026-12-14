import { Op, where } from "sequelize";
import jwt from "jsonwebtoken";
import db from "../../models/index.js";
const {
  JobCard,
  JobAssignment,
  ActivityLog,
  User,
  JobDesignTime,
  ClientApproval,
  DesignerTransferRequest,
} = db;
import { advanceStage } from "../../utils/jobFms/stageTracking.js";
import { findHandlingCrm } from "../../utils/jobFms/handlingCrm.js";
import path from "path";

import { sendMailForFMS } from "../../email/sendMail.js";
import {
  processCoordinatorDesignCompletedTemplate,
  crmDesignCompletedTemplate,
  processCoordinatorDesignStartedTemplate,
  crmDesignStartedTemplate,
} from "../../email/templates/emailTemplates.js";

import { sendPushToUser } from "../../utils/pushNotification.js";
import { assertUserCheckedInToWork } from "../../utils/jobFms/workerAttendance.js";
import { attachActiveHolds } from "../../services/jobFms/jobHold.service.js";

// Get all jobs for Designers
export const getAllJobsForDesginer = async (req, res) => {
  try {
    const total = await JobCard.count({
      where: {
        status: [
          "assigned_to_designer",
          "design_in_progress",
          "client_changes",
        ],
        assigned_designer: req.user?.username,
      },
    });

    const jobCards = await JobCard.findAll({
      where: {
        status: [
          "assigned_to_designer",
          "design_in_progress",
          "client_changes",
        ],
        assigned_designer: req.user?.username,
      },
      // For items count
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
          model: JobAssignment,
          as: "assignments",
          where: { status: { [Op.in]: ["assigned", "in_progress"] } },
          required: false,
        },
        {
          model: ClientApproval,
          as: "clientApprovals",
          separate: true,
          limit: 1,
          order: [["instance", "DESC"]],
          required: false,
        },
        // ── Transfer requests for this designer (undismissed only) ──────
        // Returned per job so the row can show inline request status
        // and the Start button knows whether to show the "cancel?" popup.
        // separate: true prevents cartesian product with the assignments join.
        {
          model: DesignerTransferRequest,
          as: "transferRequests",
          where: {
            from_designer_id: req.user.id,
            dismissed_by_requester_at: null,
          },
          required: false,
          separate: true,
          include: [
            {
              model: User,
              as: "toDesigner",
              attributes: ["id", "username"],
            },
          ],
          order: [["created_at", "DESC"]],
        }
      ],
      order: [["createdAt", "DESC"]],
    });

    if (!jobCards) {
      return res.status(404).json({
        total: 0,
        data: [],
        message: "No jobs found for the designer.",
      });
    }

    // hold_count + active_hold (reason) for the ON HOLD badge and the Hold button
    await attachActiveHolds(jobCards);

    return res.status(200).json({
      total,
      data: jobCards,
    });
  } catch (error) {
    console.error("Error fetching jobs for Process Coordinator:", error);
    res.status(500).json({ message: "Internal server error" });
  }
};




// ── Pure helper — single source of truth for the designer's maximum window ──
// First assignment (instance 1):
//   • delivery < 1 day from job creation → 4h from now
//   • 1–2 days                           → day before delivery, 19:30 IST
//   • longer                             → 50% of (created → delivery)
// Redesign (instance > 1):
//   • 50% point of (created → delivery), if it is MORE than 4h after assignment
//   • otherwise 4h after assignment
// Always capped at the delivery date. Priority never changes the result.
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const REDESIGN_MIN_WINDOW_MS = 4 * HOUR_MS;


export function calculateMaxDesignDeadlineWithRule(
  deliveryDate,
  jobCreatedAt,
  priority, // kept so old callers don't break; no longer used
  instance = 1,
  assignedAt = null,
) {
  const now = new Date();
  const base = assignedAt ? new Date(assignedAt) : now;
  const totalMs = deliveryDate.getTime() - jobCreatedAt.getTime();
  const totalDays = totalMs / DAY_MS;

  let deadline;
  let rule;

  if (instance > 1) {
    const halfPoint = new Date(jobCreatedAt.getTime() + totalMs * 0.5);
    if (halfPoint.getTime() - base.getTime() > REDESIGN_MIN_WINDOW_MS) {
      deadline = halfPoint;
      rule = "redesign_fifty_percent";
    } else {
      deadline = new Date(base.getTime() + REDESIGN_MIN_WINDOW_MS);
      rule = "redesign_4h";
    }
  } else if (totalDays < 1) {
    deadline = new Date(base.getTime() + 4 * HOUR_MS);
    rule = "same_day_4h";
  } else if (totalDays <= 2) {
    const d = new Date(deliveryDate);
    d.setUTCDate(d.getUTCDate() - 1);
    d.setUTCHours(14, 0, 0, 0); // 19:30 IST
    deadline = d;
    rule = "next_day_1930";
  } else {
    deadline = new Date(jobCreatedAt.getTime() + totalMs * 0.5);
    rule = "fifty_percent";
  }

  // HARD CAP: never exceed delivery date
  if (deadline > deliveryDate) deadline = deliveryDate;
  return { deadline, rule };
}

// Same as before for existing callers: returns only the Date.
export function calculateMaxDesignDeadline( deliveryDate, jobCreatedAt, priority, instance = 1, assignedAt = null, ) {
  return calculateMaxDesignDeadlineWithRule(
    deliveryDate,
    jobCreatedAt,
    priority,
    instance,
    assignedAt,
  ).deadline;
}

export const setEstimatedTime = async (req, res) => {
  try {
    const { job_no, estimated_completion_time } = req.body;

    if (!estimated_completion_time) {
      return res.status(400).json({
        error: "estimated_completion_time is required",
      });
    }

    const assignment = await JobAssignment.findOne({
      where: {
        job_no,
        status: { [Op.in]: ["assigned", "in_progress"] },
      },
      order: [["created_at", "DESC"]],
      include: [
        {
          model: JobCard,
          as: "jobCard",
          attributes: ["delivery_date", "created_at", "task_priority"],
        },
      ],
    });

    if (!assignment) {
      return res.status(404).json({ 
        error: "No active assignment found" 
      });
    }

    // ── Lock: the system sets the estimate; once set it cannot be changed here.
    // (Only old assignments that still have no estimate can be set, once.)
    const LOCKED_MSG = "Estimated time is set by the system and cannot be changed.";
    if (assignment.estimated_completion_time) {
      return res.status(400).json({ error: LOCKED_MSG });
    }

    const estimatedTime = new Date(estimated_completion_time);
    const now = new Date();

    // ── Guard 0: invalid date string ────────────────────────────────────
    if (Number.isNaN(estimatedTime.getTime())) {
      return res.status(400).json({ 
        error: "Invalid estimated_completion_time." 
      });
    }

    // ── Guard 1: no past dates ──────────────────────────────────────────
    if (estimatedTime <= now) {
      return res.status(400).json({
        error: "Estimated completion time cannot be in the past.",
      });
    }

    // ── Guard 2: enforce deadline rule ──────────────────────────────────
    const deliveryDate = new Date(assignment.jobCard.dataValues.delivery_date);
    const jobCreatedAt = new Date(assignment.jobCard.dataValues.created_at);
    const priority = assignment.jobCard.dataValues.task_priority;

    const { deadline: maxAllowed, rule } = calculateMaxDesignDeadlineWithRule(
      deliveryDate,
      jobCreatedAt,
      priority,
      assignment.instance ?? 1,
      assignment.assigned_at,
    );

    if (estimatedTime > maxAllowed) {
      const maxStr = maxAllowed.toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
      });
      return res.status(400).json({
        error: `Estimated completion time cannot exceed ${maxStr} based on the delivery schedule.`,
        max_allowed_iso: maxAllowed.toISOString(),
      });
    }

    // Atomic "set only if still empty": two simultaneous requests cannot both win.
    const [affected] = await JobAssignment.update(
      { estimated_completion_time: estimatedTime },
      { where: { id: assignment.id, estimated_completion_time: null } },
    );
    if (affected === 0) {
      return res.status(400).json({ error: LOCKED_MSG });
    }
    assignment.setDataValue("estimated_completion_time", estimatedTime);

    await ActivityLog.create({
      job_no,
      performed_by_id: req.user?.id,
      action: "Set Estimated Time",
      meta: {
        estimated_completion_time: estimatedTime.toISOString(),
        max_allowed: maxAllowed.toISOString(),
        rule_applied: rule,
        instance: assignment.instance,
      },
    });

    res.json({
      message: "Estimated time set successfully",
      assignment,
      max_allowed_iso: maxAllowed.toISOString(),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to set estimated time" });
  }
};

// ── Shared helper: pause any currently running job for this designer ──────────
// Called before start and resume to enforce the single-active-job rule.
// Returns the job_no that was paused (or null if nothing was running).
//
// Why JOIN through JobCard?
//   JobAssignment has no direct designer FK — the designer is tracked on
//   JobCard.assigned_designer. We find all in-progress, unpaused assignments
//   whose parent job belongs to this designer, excluding the current job.
export const autoPauseActiveJob = async (designerUsername, currentJobNo, t) => {
  // Find any in-progress, unpaused assignment for this designer (excluding current job)
  const activeAssignment = await JobAssignment.findOne({
    where: {
      status: "in_progress",
      is_paused: false,
    },
    include: [
      {
        model: JobCard,
        as: "jobCard",
        where: {
          assigned_designer: designerUsername,
          job_no: { [Op.ne]: currentJobNo }, // exclude the job being started/resumed
        },
        attributes: ["job_no"],
      },
    ],
    transaction: t,
    lock: t.LOCK.UPDATE, // row-level lock on JobAssignment
    skipLocked: false, // wait if locked — don't skip silently
  });

  if (!activeAssignment) return null;

  const pausedJobNo = activeAssignment.jobCard.dataValues.job_no;

  // Run the same pause logic as designerPauseTask
  const jobDesignTimeLog = await JobDesignTime.findOne({
    where: {
      assignment_id: activeAssignment.id,
      end_time: null,
    },
    order: [["start_time", "DESC"]],
    transaction: t,
    lock: t.LOCK.UPDATE,
  });

  const now = new Date();

  if (jobDesignTimeLog) {
    jobDesignTimeLog.end_time = now;
    jobDesignTimeLog.duration_seconds = Math.round(
      (now - new Date(jobDesignTimeLog.start_time)) / 1000,
    );
    activeAssignment.designer_duration_seconds =
      (activeAssignment.designer_duration_seconds || 0) +
      jobDesignTimeLog.duration_seconds;
    await jobDesignTimeLog.save({ transaction: t });
  }

  activeAssignment.is_paused = true;
  await activeAssignment.save({ transaction: t });

  return pausedJobNo;
};


// Check-in guard for Start / Resume. Runs BEFORE any transaction is opened, so a rejected
// request never holds a DB connection. Returns true when it has already sent the response.
async function rejectIfNotCheckedIn(req, res) {
  try {
    await assertUserCheckedInToWork(req.user?.id);
    return false;
  } catch (err) {
    if (err.code === "NOT_CHECKED_IN") {
      res.status(403).json({ error: err.message, code: err.code });
    } else {
      console.error("[checkInGuard] could not verify check-in:", err);
      res.status(500).json({
        error: "Could not verify your check-in. Please try again.",
      });
    }
    return true;
  }
}

// Designer's API to START TASK
export const designerStartTask = async (req, res) => {

  if (await rejectIfNotCheckedIn(req, res)) return;

  const t = await db.sequelize.transaction();

  try {
    const { job_no } = req.params;

    const assignment = await JobAssignment.findOne({
      where: { job_no, status: "assigned" },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if (!assignment) {
      await t.rollback();
      return res.status(404).json({ error: "No assignment found to start" });
    }

    if (!assignment.estimated_completion_time) {
      await t.rollback();
      return res.status(400).json({
        error: "Please set estimated completion time before starting.",
      });
    }

    // ── Auto-pause any currently running job for this designer ────────────
    const autoPausedJobNo = await autoPauseActiveJob(
      req.user.username, // designer identifier — matches JobCard.assigned_designer
      job_no,
      t,
    );

    const startTime = new Date();
    assignment.status = "in_progress";
    assignment.designer_start_time = startTime;
    assignment.is_paused = false;
    await assignment.save({ transaction: t });

    await JobDesignTime.create(
      {
        assignment_id: assignment.id,
        start_time: startTime,
      },
      { transaction: t },
    );

    const job = await JobCard.findByPk(job_no, {
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!job) {
      throw new Error("Job not found");
    }
    job.status = "design_in_progress";
    job.current_stage = "design_in_progress";
    await job.save({ transaction: t });

    // Track Stage
    await advanceStage({
      job_no,
      new_stage: "design_in_progress",
      performed_by_id: req.user?.id || null,
      remarks: "( Designer ) Task started",
      transaction: t,
    });

    // Log Action
    await ActivityLog.create(
      {
        job_no,
        performed_by_id: req.user?.id || null,
        action: "Designer Start Task",
        meta: { assignment },
      },
      { transaction: t },
    );

    await t.commit();

    res.json({
      message: "Task started",
      assignment,
      // null when nothing was running before
      auto_paused_job_no: autoPausedJobNo,
    });

    try {
      /* ------------------ EMAIL AND PUSH NOTIFICATIONS ------------------ */

      // Fetch CRM user
      const crmUser = await findHandlingCrm(job);

      // Fetch Process Coordinators
      const coordinators = await User.findAll({
        where: { 
          department: "Process Coordinator",
          isActive: true
        },
      });

      // 📧 Push notification to Process Coordinators
      if (coordinators.length) {
        // ── Push: (fire-and-forget) ─────────────────────────────────────
        coordinators.forEach((coordinator) => {
          sendPushToUser(coordinator.id, {
            title: "Designer Started Work",
            body: `The designer has started working on Job #${job_no}.`,
            icon: "/favicon.png",
            vibrate: [1000, 200, 1000, 200, 1000],
            requireInteraction: true,
            data: { url: "/job-fms/coordinator", tag: `job-${job_no}` },
          }).catch((err) =>
            console.warn(
              `Push failed for Process coordinator on job ${job_no}:`,
              err.message,
            ),
          );
        });
      }
      // 📧 Push notification to CRM
      if (crmUser?.id) {
        sendPushToUser(crmUser?.id, {
          title: "Designer Started Work",
          body: `The designer has started working on Job #${job_no}.`,
          icon: "/favicon.png",
          vibrate: [1000, 200, 1000, 200, 1000],
          requireInteraction: true,
          data: { url: "/job-fms/common", tag: `job-${job_no}` },
        }).catch((err) =>
          console.warn(`Push failed for CRM on job ${job_no}:`, err.message),
        );
      }

      // Email
      const attachments = [
        {
          filename: "epo-logo.jpg",
          path: path.resolve("assets/epo-logo.jpg"),
          cid: "epo-logo",
        },
      ];

      // 📧 Notify Process Coordinators
      if (coordinators.length) {
        await sendMailForFMS({
          to: coordinators.map((u) => u.email),
          subject: `Design Started | Job #${job_no}`,
          html: processCoordinatorDesignStartedTemplate({
            jobNo: job_no,
            clientName: job.client_name,
            designerName: job.assigned_designer || "Designer",
            startedAt: startTime.toLocaleString(),
            estimatedCompletionTime: assignment.estimated_completion_time,
            dashboardUrl: `${process.env.LEADS_URL}/job-fms/process-coordinator`,
          }),
          attachments,
        });
      }

      // 📧 Notify CRM
      if (crmUser?.email) {
        await sendMailForFMS({
          to: crmUser.email,
          subject: `Design Started | Job #${job_no}`,
          html: crmDesignStartedTemplate({
            crmName: crmUser.username,
            jobNo: job_no,
            clientName: job.client_name,
            designerName: job.assigned_designer || "Designer",
            estimatedCompletionTime: assignment.estimated_completion_time,
            dashboardUrl: `${process.env.LEADS_URL}/job-fms/crm`,
          }),
          attachments,
        });
      }
      console.log(
        "Emails sent successfully for action designer Started the task.",
      );
    } catch (err) {
      console.error(err);
      console.error("Error in sending emails!");
    }
  } catch (err) {
    if (!t.finished) {
      await t.rollback();
    }
    console.error("designerStartTask error:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: "Failed to start task" });
    }
    return;
  }
};

export const designerPauseTask = async (req, res) => {
  console.log("designerPauseTask called:");
  const t = await db.sequelize.transaction(); // start transaction
  try {
    const { job_no } = req.params;

    const assignment = await JobAssignment.findOne({
      where: {
        job_no,
        status: "in_progress",
        is_paused: false,
      },
      transaction: t,
      lock: t.LOCK.UPDATE, // optional: prevents race conditions
    });

    if (!assignment) {
      await t.rollback();
      return res.status(404).json({
        error: "No active task found",
      });
    }

    const jobDesignTimeLog = await JobDesignTime.findOne({
      where: {
        assignment_id: assignment.id,
        end_time: null,
      },
      order: [["start_time", "DESC"]],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if (!jobDesignTimeLog) {
      await t.rollback();
      return res.status(404).json({
        error: "No active design time log found",
      });
    }

    jobDesignTimeLog.end_time = new Date();
    jobDesignTimeLog.duration_seconds = Math.round(
      (new Date() - new Date(jobDesignTimeLog.start_time)) / 1000,
    );
    assignment.designer_duration_seconds += jobDesignTimeLog.duration_seconds;
    assignment.is_paused = true;
    await assignment.save({ transaction: t });
    await jobDesignTimeLog.save({ transaction: t });

    await ActivityLog.create(
      {
        job_no,
        performed_by_id: req.user?.id || null,
        action: "Designer Pause Task",
        meta: { jobDesignTimeLog },
      },
      { transaction: t },
    );

    await t.commit(); // ✅ commit if everything succeeds

    res.json({
      message: "Task paused",
      jobDesignTimeLog,
    });
  } catch (err) {
    if (!t.finished) await t.rollback();
    console.error(err);
    res.status(500).json({ error: "Failed to pause task" });
  }
};

export const designerResumeTask = async (req, res) => {

  if (await rejectIfNotCheckedIn(req, res)) return;

  const t = await db.sequelize.transaction();
  try {
    const { job_no } = req.params;

    const assignment = await JobAssignment.findOne({
      where: {
        job_no,
        status: "in_progress",
        is_paused: true,
      },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if (!assignment) {
      await t.rollback();
      return res.status(404).json({
        error: "No paused task found to resume",
      });
    }

    // ── Auto-pause any currently running job for this designer ────────────
    const autoPausedJobNo = await autoPauseActiveJob(
      req.user.username,
      job_no,
      t,
    );

    // ── Resume this job ───────────────────────────────────────────────────
    await JobDesignTime.create(
      { assignment_id: assignment.id, start_time: new Date() },
      { transaction: t },
    );

    assignment.is_paused = false;
    await assignment.save({ transaction: t });

    await ActivityLog.create(
      {
        job_no,
        performed_by_id: req.user?.id || null,
        action: "Designer Resume Task",
        meta: { assignment, auto_paused_job: autoPausedJobNo },
      },
      { transaction: t },
    );

    await t.commit();
    return res.json({
      message: "Task resumed",
      auto_paused_job_no: autoPausedJobNo,
    });
  } catch (err) {
    if (!t.finished) await t.rollback();
    console.error("designerResumeTask error:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: "Failed to resume task" });
    }
  }
};

// Designer API to END TASK
export const designerEndTask = async (req, res) => {
  const t = await db.sequelize.transaction();

  try {
    const { job_no } = req.params;

    const assignment = await JobAssignment.findOne({
      where: { job_no, status: "in_progress" },
      transaction: t,
    });

    if (!assignment)
      return res.status(404).json({ error: "No active task found" });

    const endTime = new Date();

    // Finalize any open design time logs
    const openLog = await JobDesignTime.findOne({
      where: {
        assignment_id: assignment.id,
        end_time: null,
      },
      order: [["start_time", "DESC"]],
      transaction: t,
    });

    if (openLog) {
      openLog.end_time = endTime;
      openLog.duration_seconds = Math.round(
        (endTime - new Date(openLog.start_time)) / 1000,
      );
      await openLog.save({ transaction: t });
    }

    // Calculate total duration from JobDesignTime logs
    const designLogs = await JobDesignTime.findAll({
      where: { assignment_id: assignment.id },
      transaction: t,
    });

    let totalSeconds = calculateTotalSeconds(designLogs);

    assignment.status = "completed";
    assignment.designer_end_time = endTime;
    assignment.designer_duration_seconds = totalSeconds;
    assignment.is_paused = false;

    await assignment.save({ transaction: t });

    // Update JobCard ->
    const job = await JobCard.findByPk(job_no, {
      transaction: t,
    });
    job.status = "sent_for_approval";
    job.current_stage = "sent_for_approval";
    await job.save({ transaction: t });

    // Track Stage
    await advanceStage({
      job_no,
      new_stage: "sent_for_approval",
      performed_by_id: req.user?.id || null,
      remarks:
        "( Designer -> CRM ) Task completed and CRM has to send for approval",
      transaction: t,
    });

    // Log
    await ActivityLog.create(
      {
        job_no,
        performed_by_id: assignment.designer_id,
        action: "Designer End Task",
        meta: {
          duration_seconds: totalSeconds,
          duration_hms: new Date(totalSeconds * 1000)
            .toISOString()
            .substring(11, 19),
        },
      },
      { transaction: t },
    );

    await t.commit();
    res.json({
      message: "Task completed",
      assignment,
    });

    // Fetch CRM
    const crmUser = await findHandlingCrm(job);

    // Fetch all Process Coordinators
    const coordinators = await User.findAll({
      where: { 
        department: "Process Coordinator",
        isActive: true
      },
    });

    // 📧 Push notification to Process Coordinators
    if (coordinators.length) {
      // ── Push: (fire-and-forget) ─────────────────────────────────────
      coordinators.forEach((coordinator) => {
        sendPushToUser(coordinator.id, {
          title: "Design Completed",
          body: `The designer has completed Job #${job_no}.`,
          icon: "/favicon.png",
          vibrate: [1000, 200, 1000, 200, 1000],
          requireInteraction: true,
          data: { url: "/job-fms/coordinator", tag: `job-${job_no}` },
        }).catch((err) =>
          console.warn(
            `Push failed for Process coordinator on DesignerEndTask job ${job_no}:`,
            err.message,
          ),
        );
      });
    }
    // 📧 Push notification to CRM
    if (crmUser?.id) {
      sendPushToUser(crmUser?.id, {
        title: "Design Completed",
        body: `Design for Job #${job_no} has been completed. Please send it to the client for approval.`,
        icon: "/favicon.png",
        vibrate: [1000, 200, 1000, 200, 1000],
        requireInteraction: true,
        data: { url: "/job-fms/crm", tag: `job-${job_no}` },
      }).catch((err) =>
        console.warn(
          `Push failed for CRM on DesignerEndTask job ${job_no}:`,
          err.message,
        ),
      );
    }

    // Prepare logo attachment safely
    const attachments = [
      {
        filename: "epo-logo.jpg",
        path: path.resolve("assets/epo-logo.jpg"),
        cid: "epo-logo",
      },
    ];

    // 📧 Notify Process Coordinators
    await sendMailForFMS({
      to: coordinators.map((u) => u.email),
      subject: `Design Completed | Job #${job_no}`,
      html: processCoordinatorDesignCompletedTemplate({
        jobNo: job_no,
        clientName: job.client_name,
        designerName: job.assigned_designer || "Designer",
        completedAt: new Date().toLocaleString(),
        dashboardUrl: `${process.env.LEADS_URL}/job-fms/process-coordinator`,
      }),
      attachments,
    }).catch((err) => console.error("Coordinator email failed:", err));

    // 📧 Notify CRM
    if (crmUser?.email) {
      await sendMailForFMS({
        to: crmUser.email,
        subject: `Design Completed – Send for Client Approval | Job #${job_no}`,
        html: crmDesignCompletedTemplate({
          crmName: crmUser.username,
          jobNo: job_no,
          clientName: job.client_name,
          designerName: job.assigned_designer || "Designer",
          dashboardUrl: `${process.env.LEADS_URL}/job-fms/crm`,
        }),
        attachments,
      }).catch((err) => console.error("CRM email failed:", err));
    }
    console.log("Emails sent successfully for action designer End the task.");
  } catch (err) {
    await t.rollback();
    console.error(err);
    res.status(500).json({ error: "Failed to complete task" });
  }
};

const calculateTotalSeconds = (logs) => {
  let total = 0;

  logs.forEach((log) => {
    if (!log.start_time) return;

    const start = new Date(log.start_time);
    const end = log.end_time ? new Date(log.end_time) : new Date();

    total += Math.floor((end - start) / 1000);
  });

  return total;
};

// ── POST /api/fms/designers/pause-on-logout ───────────────────────────────────
// Called when designer explicitly logs out OR JWT expires.
// Finds any active (in_progress, not paused) assignment for this designer
// and pauses it. No job_no needed — resolved from req.user.
//
// Uses regular auth middleware (token still valid at logout time).
// For JWT expiry path: called BEFORE token is cleared, while 401 hasn't
// fired yet — this is why we call it from the logout function directly.
//
// Idempotent: safe to call multiple times. If nothing is running → no-op.
// ─────────────────────────────────────────────────────────────────────────────
export const pauseOnLogout = async (req, res) => {
  // Respond immediately — don't make logout wait for DB operations
  res.status(200).json({ ok: true });

  // All DB work happens after response is sent (fire-and-forget pattern)
  try {
    let designerUsername = req.user?.username;
    let userId = req.user?.id;

    // If req.user wasn't populated (sendBeacon path — no auth middleware hit)
    if (!designerUsername && req.body?.token) {
      try {
        const decoded = jwt.verify(req.body.token, process.env.JWT_SECRET, { ignoreExpiration: true });
        designerUsername = decoded.username;
        userId = decoded.sub;
      } catch {
        console.warn("pause-on-logout: invalid token in body, ignoring.");
        return;
      }
    }

    if (!designerUsername) return;

    // Find any active assignment for this designer via JobCard join
    const activeAssignment = await JobAssignment.findOne({
      where: {
        status: "in_progress",
        is_paused: false,
      },
      include: [
        {
          model: JobCard,
          as: "jobCard",
          where: { assigned_designer: designerUsername },
          attributes: ["job_no"],
        },
      ],
    });

    if (!activeAssignment) return; // nothing running — no-op

    const job_no = activeAssignment.jobCard.dataValues.job_no;
    const now = new Date();

    // Close the open time log
    const openLog = await JobDesignTime.findOne({
      where: { assignment_id: activeAssignment.id, end_time: null },
      order: [["start_time", "DESC"]],
    });

    if (openLog) {
      openLog.end_time = now;
      openLog.duration_seconds = Math.round(
        (now - new Date(openLog.start_time)) / 1000,
      );
      activeAssignment.designer_duration_seconds =
        (activeAssignment.designer_duration_seconds || 0) +
        openLog.duration_seconds;
      await openLog.save();
    }

    activeAssignment.is_paused = true;
    await activeAssignment.save();

    await ActivityLog.create({
      job_no,
      performed_by_id: userId ?? null,
      action: "Designer Auto-Pause (Logout)",
      meta: { trigger: "logout", username: designerUsername },
    });

    console.log(
      `pause-on-logout: Job #${job_no} paused for ${designerUsername}`,
    );
  } catch (err) {
    console.error("pause-on-logout error:", err);
  }
};




/**
 * GET /api/fms/designers/my-open-jobs
 * Read-only. Open jobs of the logged-in designer: not started, running, paused.
 * Used for the warning shown before the designer checks out (checkout is NOT blocked).
 */
export const getMyOpenJobs = async (req, res) => {
  try {
    const rows = await JobAssignment.findAll({
      where: {
        designer_id: req.user.id,
        status: { [Op.in]: ["assigned", "in_progress"] },
      },
      include: [{ 
        model: JobCard, 
        as: "jobCard", 
        attributes: ["job_no", "client_name"] 
      }],
      order: [["assigned_at", "ASC"], ["id", "ASC"]],
    });

    const assigned = rows.filter((r) => r.status === "assigned").length;
    const paused = rows.filter((r) => r.status === "in_progress" && r.is_paused).length;
    const running = rows.filter((r) => r.status === "in_progress" && !r.is_paused).length;

    return res.json({
      total: rows.length,
      assigned,
      running,
      paused,
      jobs: rows.slice(0, 10).map((r) => ({
        job_no: r.job_no,
        client_name: r.jobCard?.client_name ?? null,
        state: r.status === "assigned" ? "not_started" : r.is_paused ? "paused" : "in_progress",
      })),
    });
  } catch (err) {
    console.error("[getMyOpenJobs]", err);
    return res.status(500).json({ error: "Failed to fetch your open jobs." });
  }
};