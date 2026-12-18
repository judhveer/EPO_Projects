import db from "../../models/index.js";
import { Op } from "sequelize";
import { advanceStage } from "../../utils/jobFms/stageTracking.js";
import { sendMailForFMS } from "../../email/sendMail.js";
import {
  orderConfirmationTemplate,
  crmJobAssignmentTemplate,
  coordinatorJobReviewTemplate,
  productionDirectJobTemplate
} from "../../email/templates/emailTemplates.js";
import path, { resolve } from "path";
// ✅ Fix 2 — import Sequelize directly (most reliable)
import { Transaction } from "sequelize";
import { buildProductionEmail } from "../../utils/jobFms/productionEmailBuilder.js";
import {
  autoAssignJob,
  sendAssignmentNotifications,
  notifyAutoAssignSkipped,
  notifyCoordinatorsAutoAssigned,
  lockActiveAssignment,
  recalculateEstimateOnDeliveryChange,
  notifyEstimateChanged,
} from "../../services/jobFms/designerAssignment.service.js";

import { sendPushToUser, sendPushToDepartment } from "../../utils/pushNotification.js";
import { closeOpenWorkerLogs } from "../../services/jobFms/productionWorkerTimeLog.service.js";
import { findHandlingCrm, findActiveCrmByUsername } from "../../utils/jobFms/handlingCrm.js";
import { parseDeliveryInput } from "../../utils/jobFms/deliveryDateInput.js";
import { closeOpenHoldOnCancel, attachActiveHolds } from "../../services/jobFms/jobHold.service.js";
import { closeOpenDeadlineBlock } from "../../services/jobFms/deadlineBlock.service.js";
import {
  getOpenStageName,
  recordInitialDeliveryDate,
  recordDeliveryDateChange,
} from "../../services/jobFms/deliveryDateHistory.service.js";


const {
  JobCard, JobItem, ClientApproval, JobAssignment, ActivityLog, ClientDetails,
  User, ItemMaster, PaperMaster, WideFormatMaterial, JobItemCosting, Quotation,
  DesignerTransferRequest,
} = db;

function computeGST(totalAmount, discount, gstPct) {
  const subtotal = parseFloat(Number(totalAmount || 0).toFixed(2));
  const disc = parseFloat(Math.min(Number(discount || 0), subtotal).toFixed(2));
  const afterDiscount = parseFloat((subtotal - disc).toFixed(2));
  const rate = gstPct ? Number(gstPct) : 0;
  const gst_amount = parseFloat(((afterDiscount * rate) / 100).toFixed(2));
  const final_amount = parseFloat((afterDiscount + gst_amount).toFixed(2));
  return { afterDiscount, gst_amount, final_amount };
}

// Strips any numbering/perforation paper _id from binding_targets that no
// longer exists in the item's current inside_papers[]. Runs on EVERY save
// (create + update), so even if the frontend ever fails to prune (category
// reset, paper removal, race condition, stale localStorage draft, etc.),
// the DB never persists an orphaned reference. Harmless no-op for
// categories that don't use inside_papers (targets are empty arrays there).
function sanitizeBindingTargets(item) {
  if (!item.binding_targets) return item.binding_targets;
  const validIds = new Set((item.inside_papers || []).map((p) => p._id));
  return {
    numbering_paper_ids: (item.binding_targets.numbering_paper_ids || [])
      .filter((id) => validIds.has(id)),
    perforation_paper_ids: (item.binding_targets.perforation_paper_ids || [])
      .filter((id) => validIds.has(id)),
  };
}

// parseDeliveryInput lives in utils/jobFms/deliveryDateInput.js (shared with unhold).


/**
 * CREATE JOB CARD + JOB ITEMS (in a single transaction)
 */
export const createJobCard = async (req, res) => {
  console.log("createJobCard called...");
    let t = null; // opened only after validation passes, so early 400s never hold a DB connection
  try {
    const {
      client_type,
      order_source,
      client_name,
      department,
      reference,
      order_type,
      address,
      contact_number,
      email_id,
      order_handled_by,
      execution_location,
      outbound_sent_to = null, // if outbound then this fields will be required
      paper_ordered_from = null, // if outbound then this fields will be required
      receiving_date_for_mm = null, // if outbound then this fields will be required
      delivery_location,
      delivery_address,
      delivery_date,
      proof_date,
      task_priority,
      instructions,
      total_amount,
      advance_payment,
      mode_of_payment,
      payment_status,
      order_received_by,
      no_of_files,
      is_direct_to_production = false,
      discount = 0,
      gst_percentage = null,
      quotation_ref_no = null,
      job_items = [], // ✅ default empty array
    } = req.body;

    if (
      !client_type ||
      !order_source ||
      !client_name ||
      !order_type ||
      !order_handled_by ||
      !execution_location ||
      !delivery_location ||
      !delivery_date ||
      !task_priority ||
      !total_amount ||
      !mode_of_payment ||
      !job_items ||
      !contact_number ||
      !payment_status
    ) {
      return res.status(400).json({
        message: "All fields are required",
      });
    }


    // A new job never has a bill yet, so it can only start Un-paid or Half Paid.
    // Paid is marked later (after the bill), Complimentary only by Accounts.
    if (!["Un-paid", "Half Paid"].includes(payment_status)) {
      return res.status(400).json({
        message: "A new job card can only be Un-paid or Half Paid. Mark it Paid from the Accounts screen after the bill is created.",
      });
    }

    // Order Handled By must be an active CRM user — its id is the real link
    const handlingCrm = await findActiveCrmByUsername(order_handled_by);
    if (!handlingCrm) {
      return res.status(400).json({
        message: "Order Handled By must be an active CRM user.",
      });
    }

    if(!is_direct_to_production && (proof_date === null || proof_date === undefined || proof_date === "")) {
      return res.status(400).json({
        message: "Proof date is required for this job.",
      });
    }


    if (!job_items || job_items.length === 0) {
      return res.status(400).json({
        message: "You have to entered at least one job item.",
      });
    }

    if (Number(no_of_files) !== job_items.length) {
      return res.status(400).json({
        message: "No of files should be same as job items.",
      });
    }

    const parsedDelivery = parseDeliveryInput(delivery_date);
    if (!parsedDelivery) {
      return res.status(400).json({ message: "Invalid delivery date." });
    }
    if (parsedDelivery.getTime() <= Date.now()) {
      return res.status(400).json({ message: "Delivery date cannot be in the past." });
    }

    // After the existing required-fields validation block:
    if (
      gst_percentage !== null &&
      gst_percentage !== undefined &&
      gst_percentage !== "" &&
      ![5, 18].includes(Number(gst_percentage))
    ) {
      return res
        .status(400)
        .json({ message: "GST percentage must be 5 or 18" });
    }

    const { gst_amount, final_amount } = computeGST(
      total_amount,
      discount,
      gst_percentage,
    );

    const initialStage = is_direct_to_production
      ? "ready_for_production"
      : "coordinator_review";

    
    t = await db.sequelize.transaction();

    // ✅ 1. Create JobCard (auto-generates job_no via hook)
    const jobCard = await JobCard.create(
      {
        client_name,
        department: department ?? null,
        reference: reference ?? null,
        client_type,
        order_type,
        order_source,
        address,
        contact_number,
        email_id: email_id === "" ? null : email_id,
        order_received_by,
        order_handled_by: handlingCrm.username,
        order_handled_by_id: handlingCrm.id,
        created_by_id: req.user.id,
        execution_location,
        outbound_sent_to, // if outbound then this fields will be required
        paper_ordered_from, // if outbound then this fields will be required
        receiving_date_for_mm,
        delivery_date: parsedDelivery, // parsed as IST wall time — same value goes to the history
        delivery_location,
        delivery_address,
        proof_date: proof_date ?? null,
        task_priority,
        instructions,
        total_amount: Number(total_amount),
        advance_payment,
        mode_of_payment,
        payment_status,
        is_direct_to_production,
        no_of_files: Number(no_of_files),
        status: initialStage,
        current_stage: initialStage,
        discount: Number(discount) || 0,
        gst_percentage: gst_percentage ? Number(gst_percentage) : null,
        gst_amount,
        final_amount,
        quotation_ref_no: quotation_ref_no ? Number(quotation_ref_no) : null,
      },
      { transaction: t },
    );

    const job_no = jobCard.job_no;

    // if job_items are provided, create them
    if (job_items && job_items.length > 0) {
      for (const item of job_items) {
        const normalizedEnquiryFor = item.enquiry_for
          ? item.enquiry_for
              .trim() // remove leading/trailing spaces
              .replace(/\s+/g, " ") // collapse multiple spaces into one: "big  book" → "big book"
              .toLowerCase() // "BOOK" → "book"
              .replace(/\b\w/g, (c) => c.toUpperCase()) // capitalize first letter of each word: "book" → "Book"
          : "";

        if (!normalizedEnquiryFor) {
          throw new Error(
            `enquiry_for is empty for a ${item.category} item. Cannot save.`,
          );
        }

        // ── Case-insensitive search using Sequelize Op.eq on UPPER() ─────────────
        // We use sequelize.fn("UPPER") so the comparison happens at DB level.
        // This handles: "book" == "BOOK" == "Book" == "  book  "
        let item_master_id = await ItemMaster.findOne({
          where: {
            category: item.category,
            // db.sequelize.fn("UPPER", ...) tells MySQL: WHERE UPPER(item_name) = UPPER(?)
            // So "Art Paper", "ART PAPER", "art paper" all match the same row.
            item_name: db.sequelize.where(
              db.sequelize.fn("UPPER", db.sequelize.col("item_name")),
              "=",
              normalizedEnquiryFor.toUpperCase(),
            ),
          },
          attributes: ["id"],
          transaction: t,
        });

        if (!item_master_id) {
          console.log(
            "ItemMaster not found for: ",
            item.category,
            item.enquiry_for,
            item_master_id,
          );
          // Create with the normalized (clean) version — not whatever the user typed
          item_master_id = await ItemMaster.create(
            {
              category: item.category,
              item_name: normalizedEnquiryFor, // "Book Writing" not "  BOOK   writing  "
            },
            { transaction: t },
          );
        } else {
          console.log(
            `ItemMaster found: [${item.category}] "${normalizedEnquiryFor}" → id: ${item_master_id.dataValues.id}`,
          );
        }

        item.item_master_id = item_master_id.dataValues.id;

        const cs = item.costing_snapshot;

        /* ── WIDE FORMAT ── */
        if (item.category === "Wide Format") {
          if (!cs?.wf_material_id) {
            throw new Error(
              `Wide Format material ID missing for item "${item.enquiry_for}". ` +
                `Please recalculate before saving.`,
            );
          }
          item.selected_wide_material_id = Number(cs.wf_material_id);
          // Clean unrelated fields
          item.selected_paper_id = null;
          item.selected_cover_paper_id = null;
          item.cover_paper_type = null;
          item.cover_paper_gsm = null;
          item.cover_color_scheme = null;
          item.cover_press_type = null;
          item.color_scheme = "Multicolor";
        } else if (item.category === "Other") {
        /* ── OTHER ── */
          item.selected_wide_material_id = null;
          item.selected_paper_id = null;
          item.selected_cover_paper_id = null;
          item.cover_paper_type = null;
          item.cover_paper_gsm = null;
          item.cover_color_scheme = null;
          item.cover_press_type = null;
          item.color_scheme = "Multicolor";
          item.sides = null;
        } else if (item.category === "Single Sheet") {
        /* ── SINGLE SHEET & MULTIPLE SHEET ── */
          if (!cs?.ss_paper_id) {
            throw new Error(
              `Paper ID missing for Single Sheet item "${item.enquiry_for}". ` +
                `Please recalculate before saving.`,
            );
          }
          // Use selected_paper_id from costing_snapshot (resolved during calculation)
          item.selected_paper_id = Number(cs.ss_paper_id);
          item.selected_wide_material_id = null;
          item.selected_cover_paper_id = null;
          item.cover_paper_type = null;
          item.cover_paper_gsm = null;
          item.cover_color_scheme = null;
          item.cover_press_type = null;
        } else if (item.category === "Multiple Sheet") {
          if (!cs?.ms_cover_paper_id) {
            throw new Error(
              `Cover paper ID missing for Multiple Sheet item "${item.enquiry_for}". ` +
                `Please recalculate before saving.`,
            );
          }
          // selected_paper_id is NULL for Multiple Sheet — papers are in inside_papers[]
          item.selected_paper_id = null; // papers live in inside_papers[] JSON
          item.selected_wide_material_id = null;
          item.selected_cover_paper_id = Number(cs.ms_cover_paper_id);
          item.inside_pages = Number(item.inside_pages);
          item.cover_pages = Number(item.cover_pages);
        }

        // ── NEW: sanitize binding_targets against current inside_papers ──
        item.binding_targets = sanitizeBindingTargets(item);

        // ── STEP 3: Strip ALL fields that must never be sent to JobItem.create ──
        // Doing this by explicit delete is safest — it mutates the loop variable
        // so the subsequent spread is clean.
        //
        // Why both camelCase AND snake_case?
        // Frontend JSON uses snake_case (Sequelize underscored:true).
        // Belt-and-suspenders: strip both so no timestamp can ever leak through.
        const STRIP_FIELDS = [
          "id", // old UUID — Sequelize auto-generates a fresh one
          "_temp_id", // frontend-only tracking key
          "job_no", // set explicitly below — never trust client-sent value
          "created_at", // snake_case timestamp from JSON
          "updated_at", // snake_case timestamp from JSON
          "createdAt", // camelCase fallback
          "updatedAt", // camelCase fallback
          "costing_snapshot", // frontend calc data — goes to JobItemCosting, not JobItem
          "costing", // Sequelize association object — not a column
          "selectedPaper", // Sequelize eager-load — not a column
          "selectedCoverPaper",
          "selectedWideMaterial",
          "itemMaster",
          "jobCard",
          // UI-only display fields (cleanJobItems should have stripped these,
          // but strip again here as a safety net)
          "best_inside_sheet",
          "best_inside_sheet_name",
          "best_inside_dimensions",
          "best_inside_ups",
          "best_cover_sheet",
          "best_cover_dimensions",
          "best_cover_ups",
          "selected_material",
          "calculation_type",
          "rolls_or_boards_used",
          "wastage_sqft",
          "wide_ups",
          "material_info",
          "available_items",
          "available_papers",
          "available_gsm",
          "available_gsm_cover",
          "available_bindings",
          "available_sizes",
          "available_wide_materials",
          "available_wide_gsm",
          "paper_type", // display name — FK is selected_paper_id
          "paper_gsm", // display value — FK is selected_paper_id
          "cover_paper_type", // display name — FK is selected_cover_paper_id
          "cover_paper_gsm", // display value
          "wide_material_name", // display name — FK is selected_wide_material_id
          "wide_material_gsm",
          "wide_material_thickness",
        ];

        for (const field of STRIP_FIELDS) {
          delete item[field];
        }

        const createdItem = await JobItem.create(
          {
            ...item,
            // Explicit overrides — always win over the spread
            job_no: jobCard.job_no,
            selected_paper_id: item.selected_paper_id ?? null,
            selected_cover_paper_id: item.selected_cover_paper_id ?? null,
            selected_wide_material_id: item.selected_wide_material_id ?? null,

            binding_types: Array.isArray(item.binding_types)
              ? item.binding_types
              : [],
            inside_pages: item.inside_pages ? Number(item.inside_pages) : null,
            cover_pages: item.cover_pages ? Number(item.cover_pages) : null,
            cover_to_print: item.cover_to_print !== false, // default true
            no_of_foldings: item.folds_per_sheet
              ? Number(item.folds_per_sheet)
              : null,
            no_of_creases: item.creases_per_sheet
              ? Number(item.creases_per_sheet)
              : null,
            press_type:
              item.press_type === "" || item.press_type === undefined
                ? null
                : item.press_type,
            cover_press_type:
              item.cover_press_type === "" ||
              item.cover_press_type === undefined
                ? null
                : item.cover_press_type,
            cover_color_scheme:
              item.cover_color_scheme === "" ||
              item.cover_color_scheme === undefined
                ? null
                : item.cover_color_scheme,
            color_scheme: item.color_scheme?.trim() ? item.color_scheme : null,
          },
          { transaction: t },
        );

        if (cs && item.category !== "Other") {
          // For Wide Format, set wf_material_id from the resolved FK
          if (item.category === "Wide Format") {
            cs.wf_material_id = item.selected_wide_material_id;
          }
          await JobItemCosting.create(
            {
              job_no,
              job_item_id: createdItem.id,
              category: item.category,
              // Single Sheet fields
              ss_paper_id: cs.ss_paper_id || null,
              ss_ups: cs.ss_ups || null,
              ss_sheets: cs.ss_sheets || null,
              ss_sheets_with_wastage: cs.ss_sheets_with_wastage || null,
              ss_sheet_rate: cs.ss_sheet_rate || null,
              ss_sheet_cost: cs.ss_sheet_cost || null,
              ss_printing_cost: cs.ss_printing_cost || null,
              // Multiple Sheet inside fields
              ms_inside_costing: cs.ms_inside_costing ?? null,
              ms_total_inside_sheet_cost: cs.ms_total_inside_sheet_cost ?? null,
              ms_total_inside_printing_cost:
                cs.ms_total_inside_printing_cost ?? null,
              // Multiple Sheet cover fields
              ms_cover_paper_id: cs.ms_cover_paper_id ?? null,
              ms_cover_ups: cs.ms_cover_ups ?? null,
              ms_cover_sheets: cs.ms_cover_sheets ?? null,
              ms_cover_sheets_with_wastage:
                cs.ms_cover_sheets_with_wastage ?? null,
              ms_cover_sheet_rate: cs.ms_cover_sheet_rate ?? null,
              ms_cover_sheet_cost: cs.ms_cover_sheet_cost ?? null,
              ms_cover_printing_cost: cs.ms_cover_printing_cost ?? null,
              // Wide Format fields
              wf_material_id: cs.wf_material_id ?? null,
              wf_calculation_type: cs.wf_calculation_type ?? null,
              wf_rolls_or_boards_used: cs.wf_rolls_or_boards_used ?? null,
              wf_wastage_sqft: cs.wf_wastage_sqft ?? null,
              wf_ups: cs.wf_ups ?? null,
              wf_material_cost: cs.wf_material_cost ?? null,
              wf_printing_cost: cs.wf_printing_cost ?? null,
              // Binding
              binding_cost: cs.binding_cost ?? 0,
              binding_cost_per_copy: cs.binding_cost_per_copy ?? 0,
              // Summary
              total_sheet_cost: cs.total_sheet_cost ?? 0,
              total_printing_cost: cs.total_printing_cost ?? 0,
              sheet_cost_per_copy: cs.sheet_cost_per_copy ?? 0,
              printing_cost_per_copy: cs.printing_cost_per_copy ?? 0,
              unit_rate: Number(cs.unit_rate ?? 0),
              item_total: Number(cs.item_total ?? 0),
            },
            { transaction: t },
          );
        }
      }
    }

    // Log activity
    await ActivityLog.create(
      {
        job_no: job_no,
        action: "JobCard Created",
        performed_by_id: req.user?.id || null,
        meta: { job_no },
      },
      { transaction: t },
    );

    // 4. Create StageTracking entry
    await advanceStage({
      job_no,
      new_stage: initialStage,
      performed_by_id: req.user?.id || null,
      remarks: is_direct_to_production
        ? "(Job created → Ready for Production) Direct to production flag set"
        : "(Job created → Coordinator review) Job sent for coordinator review",
      transaction: t,
    });

    // 5. Delivery date history: version 1
    await recordInitialDeliveryDate({
      job: jobCard,
      deliveryDate: parsedDelivery,
      changedById: req.user.id,
      stage: initialStage,
      transaction: t,
    });

    //  Commit transaction before sending email
    await t.commit();

    // Mark quotation as approved now that the job card is created
    if (quotation_ref_no) {
      Quotation.update(
        { is_approved: true },
        { where: { quotation_ref_no: Number(quotation_ref_no) } },
      ).catch((err) => {
        // Non-fatal — job card already saved, just log it
        console.error(
          `⚠️ Job #${job_no} created but failed to mark quotation #${quotation_ref_no} as approved:`,
          err.message,
        );
      });
    }

    let autoAssign = { assigned: false, reason: "direct_to_production" };
    if (!is_direct_to_production) {
      autoAssign = await autoAssignJob({
        jobNo: job_no,
        fallbackAssignedById: req.user?.id || null,
      });
      if (autoAssign.assigned) {
        try {
          await jobCard.reload();
        } catch (e) {
          console.warn(`Could not reload job ${job_no} after auto-assign:`, e.message);
        }
      }
    }

    res.status(201).json({
      message: "JobCard created successfully",
      jobCard,
      auto_assignment: {
        assigned: autoAssign.assigned,
        designer: autoAssign.assigned ? autoAssign.designer.username : null,
        reason: autoAssign.assigned ? null : autoAssign.reason,
      },
    });

    if (autoAssign.assigned) {
      await sendAssignmentNotifications({
        job: jobCard,
        designer: autoAssign.designer,
        mode: "auto",
        estimatedCompletionTime: autoAssign.estimated_completion_time,
      });

      await notifyCoordinatorsAutoAssigned({
        job: jobCard,
        designer: autoAssign.designer,
        estimatedCompletionTime: autoAssign.estimated_completion_time,
        trigger: "creation",
      });
    } else if (!is_direct_to_production && autoAssign.reason !== "job_not_eligible") {
      await notifyAutoAssignSkipped({
        job: jobCard,
        reason: autoAssign.reason,
        excluded: autoAssign.excluded,
      });
    }

    const attachments = [
      {
        filename: "epo-logo.jpg",
        path: path.resolve("assets/epo-logo.jpg"),
        cid: "epo-logo",
      },
    ];

    // Send Email to Client (if email_id exists)
    // if (email_id) {
    //   const emailHTML = orderConfirmationTemplate({
    //     clientName: client_name,
    //     jobNo: jobCard.job_no,
    //     orderHandledBy: order_handled_by,
    //     totalAmount: total_amount,
    //     instructions,
    //   });

    //   await sendMailForFMS({
    //     to: email_id,
    //     subject: `Welcome to EPO - Order Confirmation | Job No: ${jobCard.job_no}`,
    //     html: emailHTML,
    //   });
    // }

    // 2️⃣ Notify the assigned CRM (already loaded and validated above)
    const crmUser = handlingCrm;

    // 3️⃣ Notify all Process Coordinators
    const coordinators = await User.findAll({
      where: { department: "Process Coordinator", isActive: true },
    });

    // Push notification to CRM
    if(crmUser?.id){
      sendPushToUser(crmUser?.id, {
          title: "New Job Created",
          body: `Job #${job_no} · ${jobCard.client_name}`,
          icon: "/favicon.png",
          vibrate: [1000, 200, 1000, 200, 1000],
          requireInteraction: true,
          data: { url: "/job-fms/common", tag: `job-${job_no}` },
        }).catch((err) => { 
          console.log("error: ", err);
          // fire-and-forget, never block the response
          console.warn(`Failed to send push notification to user ${crmUser?.id} (${crmUser?.username}) for job ${job_no}.`);
        });
    }

    // Push notification to Process Coordinators
    if(is_direct_to_production && coordinators.length > 0){
      console.log("sending push notification to coordinators");
      coordinators.forEach( (coordinator) => {
        sendPushToUser(coordinator.id, {
          title: "New Job Created",
          body: `Job #${job_no} · ${jobCard.client_name}`,
          icon: "/favicon.png",
          vibrate: [1000, 200, 1000, 200, 1000],
          requireInteraction: true,
          data: { url: "/job-fms/coordinator", tag: `job-${job_no}` },
        }).catch((err) => { 
          console.log("error: ", err);
          // fire-and-forget, never block the response
          console.warn(`Failed to send push notification to user ${coordinator?.id} (${coordinator?.username}) for job ${job_no}.`);
        });
      });
    }

    // Push notification to Accounts Department
    sendPushToDepartment("Accounts", {
      title: "New Job Created",
      body: `Job #${job_no} · ${jobCard.client_name} — ₹${total_amount}`,
      icon: "/favicon.png",
      vibrate: [1000, 200, 1000, 200, 1000],
      requireInteraction: true,
      data: { url: "/job-fms/accounts", tag: `job-${job_no}` },
    }).catch((err) => {
      console.warn(`Failed to send push to Accounts dept for job ${job_no}:`, err);
    });


    // Email Notification to CRM
    if (crmUser?.email) {
      const dashboardUrl = `${process.env.LEADS_URL}/jobs/${jobCard.job_no}`;

      // 2. Pass all required fields to the template
      const crmEmailHTML = crmJobAssignmentTemplate({
        crmName: order_handled_by,
        jobNo: jobCard.job_no,
        clientName: client_name,
        contactNumber: contact_number,
        clientType: client_type,
        orderType: order_type,
        orderSource: order_source,
        orderReceivedBy: order_received_by,
        executionLocation: execution_location,
        deliveryDate: delivery_date,
        deliveryLocation: delivery_location,
        taskPriority: task_priority,
        totalAmount: total_amount,
        advancePayment: advance_payment || 0, // Fallback to 0 if undefined
        paymentStatus: payment_status,
        dashboardUrl: dashboardUrl, // Computed above
      });

      await sendMailForFMS({
        to: crmUser.email,
        subject: `New Job Assigned | Job No: ${job_no}`,
        html: crmEmailHTML,
        attachments,
      }).catch(err => console.error("CRM job creation email failed:", err));
    }

    // Email Notification to Process coordinators
    const coordinatorEmails = autoAssign.assigned ? [] : coordinators.map((u) => u.email).filter(Boolean);

    if (coordinatorEmails.length > 0) {
      const coordinatorEmailHTML = coordinatorJobReviewTemplate({
        jobNo: job_no,
        clientName: client_name,
        orderType: order_type,
        crmName: order_handled_by,
        executionLocation: execution_location,
        deliveryLocation: delivery_location,
        deliveryDate: delivery_date,
        taskPriority: task_priority,
        paymentStatus: payment_status,
        dashboardUrl: `${process.env.LEADS_URL}/jobs/${job_no}`,
        isDirectToProduction: is_direct_to_production,
      });

      await sendMailForFMS({
        to: coordinatorEmails.join(","),
        // ← subject changes based on route
        subject: is_direct_to_production
          ? `🖨️ New JobCard - Direct to Production (FYI) | Job No: ${job_no}`
          : `New JobCard - Coordinator Review | Job No: ${job_no}`,
        html: coordinatorEmailHTML,
        attachments,
      }).catch(err => console.error("Process Coordinator job creation email failed:", err));
    }

    // 4️⃣ Notify Production team — ONLY when job is direct to production
    if (is_direct_to_production) {
      const productionUsers = await User.findAll({
        where: { 
          department: "Production Coordinator",
          isActive: true
        },
      });

      // Push notification to Production Coordinators.
      if(productionUsers.length > 0){
        productionUsers.forEach((productionUser) => {
          sendPushToUser(productionUser.id, {
            title: "New Job Created",
            body: `New Direct To Production job received: #${job_no} · ${jobCard.client_name}`,
            icon: "/favicon.png",
            vibrate: [1000, 200, 1000, 200, 1000],
            requireInteraction: true,
            data: { url: "/job-fms/production", tag: `job-${job_no}` },
          }).catch((err) => { 
            console.log("error: ", err);
            // fire-and-forget, never block the response
            console.warn(`Failed to send push notification to user ${productionUser?.id} (${productionUser?.username}) for job ${job_no}.`);
          });
        })
      }

      // Email to production coordinators (new format, no attachments, skips Out-Bound)
      await sendProductionJobEmail({ job_no, kind: "new" });

    }

  } catch (error) {
    console.error("❌ Error creating JobCard:", error);
    if (t && !t.finished) await t.rollback();

    if (!res.headersSent) {
      return res.status(500).json({
        message: "Internal server error",
        error: error.message,
      });
    }
  }
};

const buildWhereClause = (query) => {
  const {
    status,
    order_type,
    order_handled_by,
    execution_location,
    payment_status,
    is_direct_to_production,
    search,
  } = query;

  const productionStages = [
    "printing",
    "binding",
    "quality_check",
    "packaging",
    "ready_to_dispatch",
    "out_for_delivery",
  ];

  const where = {};

  if (status) {
    if (productionStages.includes(status)) {
      // A specific production sub-stage (printing, binding, etc.)
      where.status = "in_production";
      where.production_stage = status;

    } else if (status === "in_mm") {
      // All jobs currently in the MM building — ready for or actively in production.
      // Cancelled excluded per requirement.
      where.status = { [Op.in]: ["ready_for_production", "in_production"] };

    } else if (status === "in_epo") {
      // All jobs still inside EPO office — design and approval stages only.
      // Cancelled excluded per requirement.
      where.status = {
        [Op.in]: [
          "coordinator_review",
          "assigned_to_designer",
          "design_in_progress",
          "sent_for_approval",
          "awaiting_client_response",
          "client_changes",
        ],
      };

    } else if (status === "not_delivered") {
      // Every active job that has not yet reached delivery or completion.
      // Cancelled explicitly excluded — these are jobs still needing action.
      where.status = {
        [Op.notIn]: ["delivered", "completed", "cancelled"],
      };

    } else {
      // Any single specific status value (the existing behaviour)
      where.status = status;
    }
  }


  if (order_type) where.order_type = order_type;
  if (order_handled_by) where.order_handled_by = order_handled_by;
  if (execution_location) where.execution_location = execution_location;
  if (payment_status) where.payment_status = payment_status;
  if (is_direct_to_production !== undefined && is_direct_to_production !== "") {
    where.is_direct_to_production = is_direct_to_production === "true";
  }

  // SIMPLE search (LIKE) — since no FULLTEXT
  if (search) {
    where[Op.or] = [
      { job_no: { [Op.eq]: Number(search) || -1 } },
      { client_name: { [Op.like]: `%${search}%` } },
      { order_handled_by: { [Op.like]: `%${search}%` } },
      { contact_number: { [Op.like]: `%${search}%` } },
      { email_id: { [Op.like]: `%${search}%` } },
      { assigned_designer: { [Op.like]: `%${search}%` } },
      { reference: { [Op.like]: `%${search}%` } },
    ];
  }

  // ITEM NAME search — jobs that have at least one item matching the name
  const itemSearch =
    typeof query.item_search === "string"
      ? query.item_search.trim().slice(0, 100) : "";
      
  if(itemSearch) {
    // escape LIKE wildcards typed by the user (%, _, \)
    const likeTerm = `%${itemSearch.replace(/[\\%_]/g, "\\$&")}%`;
    where.job_no = {
      [Op.in]: db.sequelize.literal(
        `(SELECT ji.job_no FROM jobfms_job_items ji WHERE ji.enquiry_for LIKE ${db.sequelize.escape(likeTerm)})`
      ),
    };
  }


  // HOLD / BLOCKED filter (job_lock). A job both held and blocked matches both.
  //   on_hold          — is_on_hold
  //   deadline_blocked — blocked because its delivery date passed
  //   locked           — either of the two (work is stopped)
  // Unknown values are ignored. Added with Op.and so it never replaces the
  // search's Op.or above.
  const jobLockWhere = {
    on_hold: { is_on_hold: true },
    deadline_blocked: { is_deadline_blocked: true },
    locked: { [Op.or]: [{ is_on_hold: true }, { is_deadline_blocked: true }] },
  }[query.job_lock];
  if (jobLockWhere) {
    where[Op.and] = [...(where[Op.and] || []), jobLockWhere];
  }

  if (query.delivery_from || query.delivery_to) {
    where.delivery_date = {};

    if (query.delivery_from) {
      where.delivery_date[Op.gte] = new Date(query.delivery_from);
    }

    if (query.delivery_to) {
      where.delivery_date[Op.lte] = new Date(query.delivery_to);
    }
  }

  if (query.created_from || query.created_to) {
    where.created_at = {};

    if (query.created_from) {
      where.created_at[Op.gte] = new Date(query.created_from);
    }

    if (query.created_to) {
      where.created_at[Op.lte] = new Date(query.created_to);
    }
  }

  return where;
};

/**
 * GET ALL JOB CARDS (with pagination & filters)
 */
export const getAllJobCards = async (req, res) => {
  console.log("getAllJobCards called...");
  try {
    const { page = 1, limit = 50 } = req.query;
    const offset = (page - 1) * limit;

    const whereClause = buildWhereClause(req.query);

    // If the search is a pure job number, that exact job comes first
    const order = [["created_at", "DESC"]];
    const searchTerm =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    if (/^\d+$/.test(searchTerm)) {
      const n = Number(searchTerm);
      if (Number.isSafeInteger(n)) {
        order.unshift([db.sequelize.literal(`(JobCard.job_no = ${n})`), "DESC"]);
      }
    }

    // Count fast
    const total = await JobCard.count({
      where: whereClause,
    });

    const jobCards = await JobCard.findAll({
      where: whereClause,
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
        //   { model: ClientApproval,
        //     as: "clientApprovals",
        //     separate: true,
        //     limit: 1,
        //     order: [["instance", "DESC"]],
        //     required: false,
        //   },
        //   { model: ProductionRecord, as: "production" },
        { model: JobAssignment, as: "assignments" },
      ],
      limit: parseInt(limit),
      offset,
      order,
    });

    // hold_count + active_hold (reason) for the ON HOLD badge and the Hold button
    await attachActiveHolds(jobCards);

    res.json({
      total,
      page: parseInt(page),
      limit: parseInt(limit),
      data: jobCards,
    });
  } catch (error) {
    console.error("Error fetching JobCards: ", error);
    res.status(500).json({
      message: "Internal server error",
      error: error.message,
    });
  }
};

/**
 * GET SINGLE JOB CARD BY ID (with relations)
 */
export const getJobCardByJobNo = async (req, res) => {
  try {
    console.log("getJobCardByJobNo called...");
    const { job_no } = req.params;

    if (!job_no) {
      return res.status(400).json({
        message: "Job No is required",
      });
    }

    const jobCard = await JobCard.findByPk(job_no, {
      include: [
        {
          model: JobItem,
          as: "items",
          include: [
            { model: PaperMaster, as: "selectedPaper" }, // <-- important
            { model: PaperMaster, as: "selectedCoverPaper" },
            { model: WideFormatMaterial, as: "selectedWideMaterial" },
            { model: ItemMaster, as: "itemMaster" },
          ],
        },
        { model: ClientApproval, as: "clientApprovals" },
        { model: JobAssignment, as: "assignments" },
        { model: ActivityLog, as: "activities" },
      ],
    });

    if (!jobCard) {
      return res.status(404).json({
        message: "JobCard not found",
      });
    }

    return res.json(jobCard);
  } catch (error) {
    console.error("Error fetching JobCard:", error);
    res.status(500).json({
      message: "Internal server error",
      error: error.message,
    });
  }
};

// jobCard.controller.js

/**
 * GET /api/fms/jobcards/:job_no/form-load
 *
 * Lean read used exclusively by the "Load from Job No" search panel.
 * Only includes JobItem + its paper/material associations.
 * Does NOT include FileAttachment, ClientApproval, ProductionRecord, etc.
 * — those are only needed on the detail/timeline view, not the form.
 *
 * JobItemCosting IS included (as "costing") so rebuildCostingSnapshotFromDB
 * can reconstruct the snapshot. This prevents the "Cover paper ID missing"
 * error when the user saves a loaded job as new without recalculating.
 * (Recalculation is also triggered on the frontend as a second safety net.)
 */

// Pass defaultValue if you want {} instead of [] for object fields.
const normalizeJsonField = (value, defaultValue = []) => {
  if (value === null || value === undefined) return defaultValue;
  if (typeof value === "object") return value; // already parsed by MySQL/Node driver
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return defaultValue;
    }
  }
  return defaultValue;
};

const normalizeJobItem = (json) => {
  const costing = json.costing
    ? {
        ...json.costing,
        // ms_inside_costing is a JSON array of per-paper calc objects
        ms_inside_costing: normalizeJsonField(json.costing.ms_inside_costing),
      }
    : null;

  return {
    ...json,
    // JSON array columns
    binding_types: normalizeJsonField(json.binding_types),
    inside_papers: normalizeJsonField(json.inside_papers),
    // binding_targets is a JSON object, not an array — default {}
    binding_targets: normalizeJsonField(json.binding_targets, {
      numbering_paper_ids: [],
      perforation_paper_ids: [],
    }),
    // Boolean — MariaDB sometimes returns 0/1 instead of true/false
    cover_to_print: json.cover_to_print !== false && json.cover_to_print !== 0,
    costing,
  };
};

export const getJobCardForFormLoad = async (req, res) => {
  try {
    const { job_no } = req.params;

    if (!job_no || !/^\d+$/.test(job_no)) {
      return res.status(400).json({ message: "Valid Job No is required." });
    }

    const jobCard = await JobCard.findByPk(job_no, {
      include: [
        {
          model: JobItem,
          as: "items",
          include: [
            { model: PaperMaster, as: "selectedPaper" },
            { model: PaperMaster, as: "selectedCoverPaper" },
            { model: ItemMaster, as: "itemMaster" },
            { model: WideFormatMaterial, as: "selectedWideMaterial" },
            // ← CRITICAL: costing must be included so rebuildCostingSnapshotFromDB works
            { model: JobItemCosting, as: "costing" },
          ],
        },
      ],
    });

    if (!jobCard) {
      return res
        .status(404)
        .json({ message: `No job found with Job No: ${job_no}` });
    }

    // Convert to plain object so we can safely mutate JSON fields
    const json = jobCard.toJSON();

    // Normalize every item's JSON columns — MariaDB 11.x returns them as strings
    json.items = (json.items || []).map(normalizeJobItem);

    return res.json(json);
  } catch (error) {
    console.error("Error in getJobCardForFormLoad:", error);
    return res.status(500).json({
      message: "Internal server error",
      error: error.message,
    });
  }
};

/**
 * Safely parses a value that may be a JSON string.
 * MariaDB 11.x stores JSON columns as longtext — Sequelize returns them as raw strings.
 * Returns parsed array/object if valid JSON, otherwise returns the original value.
 * Safe for: already-parsed arrays, null, undefined, plain non-JSON strings.
 */
const safeParseJson = (v) => {
  if (v === null || v === undefined) return v;
  if (typeof v !== "string") return v; // already parsed — array, object, number, etc.
  const trimmed = v.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      /* invalid JSON — return as-is */
    }
  }
  return v;
};

/**
 * UPDATE JOB CARD
 */
export const updateJobCard = async (req, res) => {
  console.log("updateJobCard called...");
  const { job_no } = req.params;
  const { job_items = [], ...updates } = req.body;

    // ── Server-owned fields ───────────────────────────────────────────────────
  // The edit form sends the whole job back (a stale copy from when it was
  // opened). These fields are changed only by Accounts / Production / Delivery
  // flows, never by editing the job card, so drop them. Otherwise a form left
  // open would overwrite a bill or production stage changed in the meantime.
  const SERVER_OWNED_FIELDS = [
    "bill_created",
    "bill_type",
    "bill_created_at",
    "bill_created_by_id",
    "delivered_at",
    "completed_at",
    "production_stage",
    "production_stage_started_at",
    "delivery_persons_name",
    // workflow state: changed only by assignment / stage flows, never by editing the form
    "status",
    "current_stage",
    "assigned_designer",
    // user links: set only by the server (created_by_id never changes;
    // order_handled_by_id follows order_handled_by below)
    "order_handled_by_id",
    "created_by_id",
    // changed only by the Quality Check send-back flow
    "rework_round",
    // set only by the JobCard beforeSave hook when payment becomes Paid
    "paid_at",
    // changed only by hold / unhold / cancel
    "is_on_hold",
    // changed only by the deadline sweep / set new date / unhold / cancel
    "is_deadline_blocked",
  ];
  SERVER_OWNED_FIELDS.forEach((f) => delete updates[f]);

  // PRE-FLIGHT READS (outside transaction — no locks held yet)
  // Fetching the current state before we start writing keeps the
  // transaction window narrow and prevents long-held read locks from
  // blocking other writers.
  let jobCard;
  try {
    jobCard = await JobCard.findByPk(job_no, {
      include: [
        {
          model: JobItem,
          as: "items",
          include: [
            {
              model: PaperMaster,
              as: "selectedPaper",
              attributes: ["id", "paper_name", "gsm"],
            },
            {
              model: PaperMaster,
              as: "selectedCoverPaper",
              attributes: ["id", "paper_name", "gsm"],
            },
            {
              model: WideFormatMaterial,
              as: "selectedWideMaterial",
              attributes: ["id", "material_name", "gsm", "thickness_mm"],
            },
          ],
        },
        { model: JobAssignment, as: "assignments" },
      ],
    });
  } catch (readErr) {
    console.error("Pre-flight read failed:", readErr);
    return res
      .status(500)
      .json({ message: "Failed to read job card", error: readErr.message });
  }

  if (!jobCard) {
    return res.status(404).json({
      message: "JobCard not found",
    });
  }

  // ── Items rule (same as createJobCard) ────────────────────────────────────
  // Without this, an edit could save a job with no items (or silently delete all
  // of them when job_items is missing from the request).
  if (!Array.isArray(job_items) || job_items.length === 0) {
    return res.status(400).json({
      message: "You have to enter at least one job item.",
    });
  }
  const effectiveNoOfFiles =
    "no_of_files" in updates ? updates.no_of_files : jobCard.no_of_files;
  if (Number(effectiveNoOfFiles) !== job_items.length) {
    return res.status(400).json({
      message: "No of files should be same as job items.",
    });
  }

  // ── Payment lock ──────────────────────────────────────────────────────────
  // Complimentary jobs: set only by Accounts (Complimentary bill). Their payment
  // fields never change from this form — not even when the amount changes.
  // Paid jobs: payment fields are owned by Accounts. They can only be touched
  // from this form if the payable amount REALLY changed
  // (final = total - discount + GST, compared to what is stored in the DB).
  const SETTLED_PAYMENT = ["Paid", "Complimentary"];
  if (jobCard.payment_status === "Complimentary") {
    delete updates.payment_status;
    delete updates.mode_of_payment;
    delete updates.advance_payment;
  } else if (jobCard.payment_status === "Paid") {
    const cents = (n) => Math.round(Number(n || 0) * 100);
    const oldFinal = cents(
      computeGST(
        jobCard.total_amount ?? 0,
        jobCard.discount ?? 0,
        jobCard.gst_percentage,
      ).final_amount,
    );
    const newFinal = cents(
      computeGST(
        updates.total_amount ?? jobCard.total_amount ?? 0,
        updates.discount ?? jobCard.discount ?? 0,
        "gst_percentage" in updates ? updates.gst_percentage : jobCard.gst_percentage,
      ).final_amount,
    );

    if (oldFinal === newFinal) {
      // Amount did not really change → ignore any payment change in the payload
      delete updates.payment_status;
      delete updates.mode_of_payment;
      delete updates.advance_payment;
    } else if (SETTLED_PAYMENT.includes(updates.payment_status)) {
      // Amount changed but the job is still being saved as Paid/Complimentary
      return res.status(400).json({
        message:
          "The payable amount changed on a settled job. Set Payment Status to Half Paid or Un-paid.",
      });
    }
  }


  // A NEW payment status chosen on this form:
  //  • Complimentary → never (only the Accounts Complimentary bill sets it)
  //  • Paid          → only once the bill is created
  if ("payment_status" in updates && updates.payment_status !== jobCard.payment_status) {
    if (!["Paid", "Half Paid", "Un-paid"].includes(updates.payment_status)) {
      return res.status(400).json({
        message: "Payment Status can be Half Paid or Un-paid here. Complimentary is set by Accounts.",
      });
    }
    if (updates.payment_status === "Paid" && jobCard.bill_created !== "yes") {
      return res.status(400).json({
        message: "Cannot mark as Paid before the bill is created.",
      });
    }
  }

  // ── Snapshot old state for diff (pure JS, no DB) ─────────────────────────
  const oldJobCardData = jobCard.toJSON();
  const TRACKED_JOBCARD_FIELDS = [
    "client_name",
    "client_type",
    "order_type",
    "order_source",
    "address",
    "contact_number",
    "email_id",
    "department",
    "reference",
    "execution_location",
    "delivery_location",
    "delivery_address",
    "delivery_date",
    "proof_date",
    "task_priority",
    "instructions",
    "total_amount",
    "advance_payment",
    "mode_of_payment",
    "payment_status",
    "no_of_files",
    "order_received_by",
    "order_handled_by",
    "is_direct_to_production",
    "outbound_sent_to",
    "paper_ordered_from",
    "receiving_date_for_mm",
    "discount",
    "gst_percentage",
  ];

  // ── Epoch bounds — any number in this range is treated as a date, not an amount
  // Jan 1 2000 → Jan 1 2100. Guards against quantities/amounts being mis-read as dates.
  const EPOCH_MIN = 946684800000; // new Date("2000-01-01").getTime()
  const EPOCH_MAX = 4102444800000; // new Date("2100-01-01").getTime()
  // ── Fields that store date-only (no time component) ───────────────────────────
  // These compare/display only the YYYY-MM-DD part, ignoring time.
  const DATE_ONLY_FIELDS = new Set(["proof_date", "receiving_date_for_mm"]);

  // ── Place this ONCE, before jobCardChanges and before modifiedItems ───────────
  // Normalizes a value for equality comparison:
  //   - null / undefined / "" → sentinel "__EMPTY__"
  //   - Numeric strings / decimals → Number (0.00 === 0, 494.00 === 494)
  //   - Date strings / Date objects → UTC epoch ms (same moment = same number)
  //   - Arrays → sorted JSON string
  //   - Everything else → trimmed string
  const normForDiff = (v, fieldName = "") => {
    if (v === null || v === undefined || v === "") return "__EMPTY__";

    // ── Arrays ────────────────────────────────────────────────────────────────
    if (Array.isArray(v)) return JSON.stringify([...v].sort());

    // ── JSON array/object string (MariaDB stores JSON columns as longtext) ────
    if (
      typeof v === "string" &&
      (v.trim().startsWith("[") || v.trim().startsWith("{"))
    ) {
      try {
        const parsed = JSON.parse(v);
        if (Array.isArray(parsed)) return JSON.stringify([...parsed].sort());
        if (typeof parsed === "object") return JSON.stringify(parsed);
      } catch {
        /* not valid JSON — fall through */
      }
    }

    if (typeof v === "boolean") return String(v);

    // ── Epoch number → treat as date ──────────────────────────────────────────
    // MUST come before Number() check — epoch ms is a valid number but should
    // be compared as a date, not as a quantity.
    // new Date(epochMs) is the cleanest way to convert.
    if (typeof v === "number" && v >= EPOCH_MIN && v <= EPOCH_MAX) {
      const d = new Date(v);
      if (!isNaN(d.getTime())) {
        // Date-only fields: compare just YYYY-MM-DD (ignore time zone shifts)
        if (DATE_ONLY_FIELDS.has(fieldName))
          return d.toISOString().slice(0, 10);
        // Datetime: round to minute — frontend datetime-local has minute precision only
        return String(Math.floor(d.getTime() / 60000));
      }
    }

    // ── Date string ───────────────────────────────────────────────────────────
    // Covers: "2026-04-17T18:03", "Fri Apr 17 2026 18:03:00 GMT+0530...", "2026-04-16"
    // new Date(string) handles all of these natively.
    if (typeof v === "string" && /\d{4}/.test(v)) {
      const d = new Date(v);
      if (!isNaN(d.getTime())) {
        if (DATE_ONLY_FIELDS.has(fieldName))
          return d.toISOString().slice(0, 10);
        return String(Math.floor(d.getTime() / 60000));
      }
    }

    // ── Date object ───────────────────────────────────────────────────────────
    if (v instanceof Date && !isNaN(v.getTime())) {
      if (DATE_ONLY_FIELDS.has(fieldName)) return v.toISOString().slice(0, 10);
      return String(Math.floor(v.getTime() / 60000));
    }

    // ── Regular number / decimal ──────────────────────────────────────────────
    // "0.00" → 0, "494.00" → 494, "3694" → 3694
    const asNum = Number(v);
    if (!isNaN(asNum) && String(v).trim() !== "") return String(asNum);

    return String(v).trim();
  };

  // Build readable field-level diff for JobCard
  const jobCardChanges = {};
  TRACKED_JOBCARD_FIELDS.forEach((field) => {
    const oldVal = oldJobCardData[field];
    const newVal = updates[field];
    if (newVal === undefined) return; // field not sent — unchanged
    if (normForDiff(oldVal, field) !== normForDiff(newVal, field)) {
      jobCardChanges[field] = { from: oldVal ?? null, to: newVal ?? null };
    }
  });

  // ── Delivery date: only checked when it REALLY changed ─────────────────────
  // (an already-overdue job must still be editable for other fields)
  if (jobCardChanges.delivery_date) {
    const newDelivery = parseDeliveryInput(updates.delivery_date);
    if (!newDelivery) {
      return res.status(400).json({ message: "Invalid delivery date." });
    }
    if (newDelivery.getTime() <= Date.now()) {
      return res.status(400).json({ message: "Delivery date cannot be in the past." });
    }
    // Save the parsed date (IST wall time) — the same value goes to the history
    updates.delivery_date = newDelivery;
  }


  // ── Order Handled By: only checked when it REALLY changed ─────────────────
  // (an old job whose CRM was later deactivated must still be editable)
  if (jobCardChanges.order_handled_by) {
    const handlingCrm = await findActiveCrmByUsername(updates.order_handled_by);
    if (!handlingCrm) {
      return res.status(400).json({ message: "Order Handled By must be an active CRM user." });
    }
    updates.order_handled_by = handlingCrm.username;
    updates.order_handled_by_id = handlingCrm.id;
  }

  // Build item diff maps for email
  // Flatten association-derived fields into the item snapshot so diff works correctly.
  // paper_type / paper_gsm / wide_material_name are NOT DB columns — they live in
  // the eager-loaded association objects. Without this, old values always appear
  // "empty" causing false-positive diffs on every save.
  const oldItemMap = new Map(
    (jobCard.items || []).map((i) => {
      const raw = i.toJSON();
      return [
        i.id,
        {
          ...raw,
          // Flatten association → flat field (same keys the frontend sends)
          paper_type: raw.selectedPaper?.paper_name ?? null,
          paper_gsm: raw.selectedPaper?.gsm ?? null,
          cover_paper_type: raw.selectedCoverPaper?.paper_name ?? null,
          cover_paper_gsm: raw.selectedCoverPaper?.gsm ?? null,
          wide_material_name: raw.selectedWideMaterial?.material_name ?? null,
          wide_material_gsm: raw.selectedWideMaterial?.gsm ?? null,
          wide_material_thickness:
            raw.selectedWideMaterial?.thickness_mm ?? null,
        },
      ];
    }),
  );
  const incomingItemMap = new Map(
    job_items.filter((i) => i.id).map((i) => [i.id, i]),
  );

  const existingItemIds = [...oldItemMap.keys()];
  const updatedItemIds = [...incomingItemMap.keys()];
  const itemsToDelete = existingItemIds.filter(
    (id) => !updatedItemIds.includes(id),
  );
  const newItems = job_items.filter((i) => !i.id);
  // Diff for modified items (field level, human-readable)
  const TRACKED_ITEM_FIELDS = [
    "category",
    "enquiry_for",
    "size",
    "quantity",
    "uom",
    "sides",
    "paper_type",
    "paper_gsm",
    "color_scheme",
    "press_type",
    "inside_pages",
    "cover_pages",
    "cover_paper_type",
    "cover_paper_gsm",
    "cover_color_scheme",
    "cover_press_type",
    "cover_to_print",
    "binding_types",
    "unit_rate",
    "item_total",
    "wide_material_name",
    "wide_material_gsm",
    "wide_material_thickness",
    "item_instructions",
  ];
  const modifiedItems = [];
  incomingItemMap.forEach((newItem, id) => {
    if (!oldItemMap.has(id)) return;
    const oldItem = oldItemMap.get(id);
    const changes = {};

    TRACKED_ITEM_FIELDS.forEach((field) => {
      let oldVal = oldItem[field];
      let newVal = newItem[field];

      // MariaDB stores JSON columns (binding_types, binding_targets, inside_papers)
      // as longtext strings. Parse both sides so comparison works correctly.
      if (
        field === "binding_types" ||
        field === "binding_targets" ||
        field === "inside_papers"
      ) {
        oldVal = safeParseJson(oldVal);
        newVal = safeParseJson(newVal);
      }

      if (normForDiff(oldVal, field) !== normForDiff(newVal, field)) {
        changes[field] = { from: oldVal ?? null, to: newVal ?? null };
      }
    });

    if (Object.keys(changes).length > 0) {
      modifiedItems.push({
        enquiry_for: newItem.enquiry_for || oldItem.enquiry_for,
        changes,
      });
    }
  });

  const removedItems = itemsToDelete.map((id) => ({
    enquiry_for: oldItemMap.get(id)?.enquiry_for || `Item #${id}`,
    category: oldItemMap.get(id)?.category || "",
  }));

  const addedItems = newItems.map((i) => ({
    enquiry_for: i.enquiry_for || "(unnamed)",
    category: i.category || "",
  }));

  const jobItemChanges = {
    added: addedItems,
    removed: removedItems,
    modified: modifiedItems,
  };
  // ── Determine stage transition ────────────────────────────────────────────
  const wasDirectToProduction = jobCard.is_direct_to_production === true;
  const nowDirectToProduction = updates.is_direct_to_production === true;
  const nowRevertedFromProd =
    wasDirectToProduction && updates.is_direct_to_production === false;
  const nowMovingToProduction = !wasDirectToProduction && nowDirectToProduction;

  // Rule 1: Direct-to-production can only be SET when the job is waiting for coordinator review. Once a designer has been assigned or the job has moved further through the pipeline, the artwork is no longer "pre-review" — the coordinator/designer must finish their stage.
  // Rule 2: Unchecking direct-to-production is only meaningful while the job is still in the "production" stage that was set by this flag. If the job reached production via the normal workflow it was never flagged as direct-to-production, so this path cannot be reached.
  if (nowMovingToProduction) {
    // Allowed in coordinator_review, or in assigned_to_designer (re-checked under
    // a row lock inside the transaction: the designer must NOT have started).
    if (!["coordinator_review", "assigned_to_designer"].includes(jobCard.status)) {
      const stageLabel = (jobCard.status || "unknown").replace(/_/g, " ");
      return res.status(400).json({
        message:
          `Cannot mark as Direct to Production: job is currently in "${stageLabel}" stage. ` +
          `Direct to Production can only be set in Coordinator Review, or after a designer is assigned but before the designer starts.`,
      });
    }
  }

  if (nowRevertedFromProd) {
    // Only allow revert if the job is actually in the production stage
    // that was set by the direct-to-production flag.
    if (jobCard.status !== "ready_for_production") {
      return res.status(400).json({
        message:
          `Cannot uncheck Direct to Production: job is in "${(jobCard.status || "").replace(/_/g, " ")}" stage, not in Ready for Production. ` +
          `Only jobs currently in Ready for Production can be reverted to Coordinator Review.`,
      });
    }
  }

    // ── Production email: items BEFORE this edit ──
  // Only when production has already received this job.
  const productionAlreadyNotified =
    ["ready_for_production", "in_production"].includes(jobCard.status) &&
    jobCard.execution_location !== "Out-Bound";
  const oldItemsForEmail =
    productionAlreadyNotified && !nowRevertedFromProd
      ? await loadItemsForProductionEmail(job_no).catch((e) => {
          console.error("Old items snapshot for production email failed:", e.message);
          return null;
        })
      : null;

  // ─────────────────────────────────────────────────────────────────────────
  // TRANSACTION — writes only
  // ─────────────────────────────────────────────────────────────────────────
  const t = await db.sequelize.transaction({
    // READ COMMITTED prevents phantom reads causing unnecessary lock escalation.
    // SERIALIZABLE would be correct but causes far more deadlocks under load.
    isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED,
  });

  try {
    // Filled only when a not-yet-started designer assignment is removed.
    let removedAssignment = null;

    // Where the job is BEFORE this save (read before any stage move below) —
    // stored with the delivery date history.
    const stageBeforeSave = jobCardChanges.delivery_date
      ? await getOpenStageName(job_no, t)
      : null;

    if (nowMovingToProduction) {
      const wasAssigned = jobCard.status === "assigned_to_designer";

      if (wasAssigned) {
        // Same lock order as designerStartTask: assignments first, then job.
        const assignments = await JobAssignment.findAll({
          where: { job_no },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        const lockedJob = await JobCard.findByPk(job_no, {
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        const designerStarted = assignments.some((a) =>
          ["in_progress", "completed"].includes(a.status),
        );

        if (!lockedJob || lockedJob.status !== "assigned_to_designer" || designerStarted) {
          await t.rollback();
          return res.status(400).json({
            message:
              "Cannot mark as Direct to Production: the designer has already started working on this job.",
          });
        }

        const waiting = assignments.filter((a) => a.status === "assigned");
        for (const a of waiting) {
          a.status = "cancelled";
          a.remarks = [a.remarks, "Cancelled: job marked Direct to Production before the designer started"]
            .filter(Boolean)
            .join(" | ");
          await a.save({ transaction: t });
        }

        // Pending transfer requests on those assignments are void now.
        let pendingTransfers = [];
        if (waiting.length > 0) {
          pendingTransfers = await DesignerTransferRequest.findAll({
            where: {
              assignment_id: { [Op.in]: waiting.map((a) => a.id) },
              status: "pending",
            },
            include: [{ model: User, as: "toDesigner", attributes: ["id", "username"] }],
            transaction: t,
          });
          if (pendingTransfers.length > 0) {
            await DesignerTransferRequest.update(
              { status: "cancelled", dismissed_by_requester_at: new Date() },
              {
                where: { id: { [Op.in]: pendingTransfers.map((r) => r.id) } },
                transaction: t,
              },
            );
          }
        }

        updates.assigned_designer = null;
        removedAssignment = {
          designerIds: [...new Set(waiting.map((a) => a.designer_id))],
          transferRecipientIds: [
            ...new Set(pendingTransfers.map((r) => r.toDesigner?.id).filter(Boolean)),
          ],
          summary: {
            assignment_ids: waiting.map((a) => a.id),
            designer_ids: [...new Set(waiting.map((a) => a.designer_id))],
            cancelled_transfer_request_ids: pendingTransfers.map((r) => r.id),
          },
        };
      }

      updates.status = "ready_for_production";
      updates.current_stage = "ready_for_production";
      await advanceStage({
        job_no,
        new_stage: "ready_for_production",
        performed_by_id: req.user?.id || null,
        remarks: wasAssigned
          ? "(Job updated → Direct to Production, designer assignment cancelled, ready for production)"
          : "(Job updated → Direct to Production, ready for production)",
        transaction: t,
      });
    }

    if (nowRevertedFromProd) {
      // Validated above: job.status === "production"
      // Revert the flag and send back to coordinator review.
      updates.status = "coordinator_review";
      updates.current_stage = "coordinator_review";
      await advanceStage({
        job_no,
        new_stage: "coordinator_review",
        performed_by_id: req.user?.id || null,
        remarks:
          "(Job updated → Direct to Production unchecked, reverted to Coordinator Review)",
        transaction: t,
      });
    }

    // ── GST recompute ─────────────────────────────────────────────────────
    const billingFieldChanged =
      "total_amount" in updates ||
      "discount" in updates ||
      "gst_percentage" in updates;

    if (billingFieldChanged) {
      // Validate GST if it was sent
      if (
        updates.gst_percentage !== undefined &&
        updates.gst_percentage !== null &&
        updates.gst_percentage !== "" &&
        ![5, 18].includes(Number(updates.gst_percentage))
      ) {
        await t.rollback();
        return res
          .status(400)
          .json({ message: "GST percentage must be 5 or 18" });
      }

      // Use updated values if present, otherwise fall back to current DB values
      const latestTotal = Number(
        updates.total_amount ?? jobCard.total_amount ?? 0,
      );
      const latestDisc = Number(updates.discount ?? jobCard.discount ?? 0);
      const latestGstPct =
        "gst_percentage" in updates
          ? updates.gst_percentage
          : jobCard.gst_percentage;

      const { gst_amount, final_amount } = computeGST(
        latestTotal,
        latestDisc,
        latestGstPct,
      );

      updates.gst_amount = gst_amount;
      updates.final_amount = final_amount;
    }

    // ── Delivery date really changed → recalc the estimate of the job's active assignment.
    // Lock the assignment BEFORE the job row (same order as designerStartTask → no deadlock).
    const deliveryDateChanged = Boolean(jobCardChanges.delivery_date);
    const assignmentToRecalc = deliveryDateChanged
      ? await lockActiveAssignment(job_no, t)
      : null;

    await jobCard.update(updates, { transaction: t });

    // ── Delivery date history: a new version for every real change ─────────
    if (deliveryDateChanged) {
      await recordDeliveryDateChange({
        job_no,
        newDate: updates.delivery_date,
        previousDate: oldJobCardData.delivery_date,
        changeType: "edit",
        changedById: req.user.id,
        jobStatus: oldJobCardData.status,
        stage: stageBeforeSave,
        transaction: t,
      });
    }

    if (assignmentToRecalc) {
      const recalc = await recalculateEstimateOnDeliveryChange({
        jobNo: job_no,
        assignment: assignmentToRecalc,
        performedById: req.user?.id || null,
        transaction: t,
      });
      if (recalc.changed) {
        // Fires only if the whole update commits; a rollback sends nothing.
        t.afterCommit(() => {
          notifyEstimateChanged({
            assignmentId: recalc.assignmentId,
            jobNo: job_no,
          }).catch(() => {});
        });
      }
    }

    // ── Helpers (defined inside try so they share transaction `t`) ─────────
    async function resolvePaperIds(item) {
      const cs = item.costing_snapshot;
      if (item.category === "Wide Format") {
        if (!cs?.wf_material_id) {
          throw new Error(
            `Wide Format material ID missing for item "${item.enquiry_for}". ` +
              `Please recalculate before saving.`,
          );
        }
        item.selected_wide_material_id = Number(cs.wf_material_id);
        item.selected_paper_id = null;
        item.selected_cover_paper_id = null;
        item.cover_paper_type = null;
        item.cover_paper_gsm = null;
        item.cover_color_scheme = null;
        item.cover_press_type = null;
        item.color_scheme = "Multicolor";
        return;
      }

      if (item.category === "Other") {
        item.selected_wide_material_id = null;
        item.selected_paper_id = null;
        item.selected_cover_paper_id = null;
        item.cover_paper_type = null;
        item.cover_paper_gsm = null;
        item.cover_color_scheme = null;
        item.cover_press_type = null;
        item.color_scheme = "Multicolor";
        item.sides = null;
        return;
      }
      if (item.category === "Single Sheet") {
        if (!cs?.ss_paper_id) {
          throw new Error(
            `Paper ID missing for Single Sheet item "${item.enquiry_for}". ` +
              `Please recalculate before saving.`,
          );
        }
        item.selected_paper_id = Number(cs.ss_paper_id);
        item.selected_wide_material_id = null;
        item.selected_cover_paper_id = null;
        item.cover_paper_type = null;
        item.cover_paper_gsm = null;
        item.cover_color_scheme = null;
        item.cover_press_type = null;
        return;
      }
      if (item.category === "Multiple Sheet") {
        if (!cs?.ms_cover_paper_id) {
          throw new Error(
            `Cover paper ID missing for Multiple Sheet item "${item.enquiry_for}". ` +
              `Please recalculate before saving.`,
          );
        }
        item.selected_paper_id = null; // Multiple Sheet doesn't have single selected_paper_id — papers are in inside_papers[]
        item.selected_wide_material_id = null;
        item.selected_cover_paper_id = Number(cs.ms_cover_paper_id);
        item.inside_pages = Number(item.inside_pages);
        item.cover_pages = Number(item.cover_pages);
        return;
      }
    }

    // ── Shared: upsert JobItemCosting ──
    async function upsertCosting(jobItemId, item) {
      const cs = item.costing_snapshot;
      if (!cs || item.category === "Other") return;
      if (item.category === "Wide Format")
        cs.wf_material_id = item.selected_wide_material_id;

      const costingData = {
        job_no,
        job_item_id: jobItemId,
        category: item.category,
        ss_paper_id: cs.ss_paper_id ?? null,
        ss_ups: cs.ss_ups ?? null,
        ss_sheets: cs.ss_sheets ?? null,
        ss_sheets_with_wastage: cs.ss_sheets_with_wastage ?? null,
        ss_sheet_rate: cs.ss_sheet_rate ?? null,
        ss_sheet_cost: cs.ss_sheet_cost ?? null,
        ss_printing_cost: cs.ss_printing_cost ?? null,
        ms_inside_costing: cs.ms_inside_costing ?? null,
        ms_total_inside_sheet_cost: cs.ms_total_inside_sheet_cost ?? null,
        ms_total_inside_printing_cost: cs.ms_total_inside_printing_cost ?? null,
        ms_cover_paper_id: cs.ms_cover_paper_id ?? null,
        ms_cover_ups: cs.ms_cover_ups ?? null,
        ms_cover_sheets: cs.ms_cover_sheets ?? null,
        ms_cover_sheets_with_wastage: cs.ms_cover_sheets_with_wastage ?? null,
        ms_cover_sheet_rate: cs.ms_cover_sheet_rate ?? null,
        ms_cover_sheet_cost: cs.ms_cover_sheet_cost ?? null,
        ms_cover_printing_cost: cs.ms_cover_printing_cost ?? null,
        wf_material_id: cs.wf_material_id ?? null,
        wf_calculation_type: cs.wf_calculation_type ?? null,
        wf_rolls_or_boards_used: cs.wf_rolls_or_boards_used ?? null,
        wf_wastage_sqft: cs.wf_wastage_sqft ?? null,
        wf_ups: cs.wf_ups ?? null,
        wf_material_cost: cs.wf_material_cost ?? null,
        wf_printing_cost: cs.wf_printing_cost ?? null,
        binding_cost: cs.binding_cost ?? 0,
        binding_cost_per_copy: cs.binding_cost_per_copy ?? 0,
        total_sheet_cost: cs.total_sheet_cost ?? 0,
        total_printing_cost: cs.total_printing_cost ?? 0,
        sheet_cost_per_copy: cs.sheet_cost_per_copy ?? 0,
        printing_cost_per_copy: cs.printing_cost_per_copy ?? 0,
        unit_rate: Number(cs.unit_rate ?? 0),
        item_total: Number(cs.item_total ?? 0),
      };

      // findOrCreate avoids INSERT + UPDATE race — safe under concurrency.
      const [existing, created] = await JobItemCosting.findOrCreate({
        where: { job_item_id: jobItemId },
        defaults: costingData,
        transaction: t,
      });
      if (!created) {
        await existing.update(costingData, { transaction: t });
      }
    }

    // ── Strip DB-unknown fields helper ──
    const toSafeItem = (item) => {
      const {
        // ── DB identity — never trust client-sent values ──────────────────────
        id: _id,
        _temp_id: _tempId,
        job_no: _jobNo,
        created_at: _ca,
        updated_at: _ua,
        createdAt: _Cat,
        updatedAt: _Uat,
        item_master_id: _imi, // resolved fresh below

        selectedPaper,
        selectedCoverPaper,
        selectedWideMaterial,
        itemMaster,
        jobCard: _jc,
        costing,
        costing_snapshot,
        available_items,
        available_papers,
        available_gsm,
        available_gsm_cover,
        available_bindings,
        available_sizes,
        available_wide_materials,
        available_wide_gsm,
        best_inside_sheet,
        best_inside_sheet_name,
        best_inside_dimensions,
        best_inside_ups,
        best_cover_sheet,
        best_cover_dimensions,
        best_cover_ups,
        selected_material,
        calculation_type,
        rolls_or_boards_used,
        wastage_sqft,
        wide_ups,
        material_info,
        is_calculating,
        calc_error,
        ...safe
      } = item;
      return safe;
    };

    // Sanitizes fields that are MySQL ENUMs — empty string is not a valid ENUM value.
    // Applies to both update-existing and add-new item paths.
    const sanitizeItemEnums = (item) => ({
      ...item,
      press_type: item.press_type || null,
      color_scheme: item.color_scheme?.trim() ? item.color_scheme : null,
      cover_press_type: item.cover_press_type || null,
      cover_color_scheme: item.cover_color_scheme || null,
      cover_to_print: item.cover_to_print !== false, // ensure boolean, never undefined
      no_of_foldings: item.folds_per_sheet
        ? Number(item.folds_per_sheet)
        : null,
      no_of_creases: item.creases_per_sheet
        ? Number(item.creases_per_sheet)
        : null,
    });

    const normalizeEnquiryFor = (raw) =>
      (raw || "")
        .trim()
        .replace(/\s+/g, " ")
        .toLowerCase()
        .replace(/\b\w/g, (c) => c.toUpperCase());

    // ── Delete removed items ──
    // Sort ascending so MySQL locks rows in a predictable order → fewer deadlocks.
    const sortedItemsToDelete = [...itemsToDelete].sort((a, b) => a - b);
    if (sortedItemsToDelete.length > 0) {
      await JobItem.destroy({
        where: { id: sortedItemsToDelete },
        transaction: t,
      });
    }
    // ── Update existing items (ascending id order — consistent lock order) ──
    const sortedExistingUpdates = job_items
      .filter((i) => i.id && existingItemIds.includes(i.id))
      .sort((a, b) => a.id - b.id);

    for (const item of sortedExistingUpdates) {
      const enquiryFor = normalizeEnquiryFor(item.enquiry_for);

      // findOrCreate: safe under concurrency — unique constraint on (category, item_name)
      const [itemMaster] = await ItemMaster.findOrCreate({
        where: { category: item.category, item_name: enquiryFor },
        defaults: { category: item.category, item_name: enquiryFor },
        transaction: t,
      });
      item.item_master_id = itemMaster.id;

      await resolvePaperIds(item);
      item.binding_types = Array.isArray(item.binding_types)
        ? item.binding_types
        : [];

      // ── NEW: sanitize binding_targets against current inside_papers ──
      item.binding_targets = sanitizeBindingTargets(item);

      await JobItem.update(sanitizeItemEnums(toSafeItem(item)), {
        where: { id: item.id },
        transaction: t,
      });

      await upsertCosting(item.id, item);
    }

    // ── Add new items ──
    for (const item of newItems) {
      const enquiryFor = normalizeEnquiryFor(item.enquiry_for);
      if (!enquiryFor)
        throw new Error(
          `enquiry_for is empty for a ${item.category} item. Cannot save.`,
        );

      const [itemMaster] = await ItemMaster.findOrCreate({
        where: { category: item.category, item_name: enquiryFor },
        defaults: { category: item.category, item_name: enquiryFor },
        transaction: t,
      });
      item.item_master_id = itemMaster.id;

      await resolvePaperIds(item);
      item.binding_types = Array.isArray(item.binding_types)
        ? item.binding_types
        : [];
      
      // ── NEW: sanitize binding_targets against current inside_papers ──
      item.binding_targets = sanitizeBindingTargets(item);
      item.inside_pages = item.inside_pages ? Number(item.inside_pages) : null;
      item.cover_pages = item.cover_pages ? Number(item.cover_pages) : null;

      const created = await JobItem.create(
        { ...sanitizeItemEnums(toSafeItem(item)), job_no },
        { transaction: t },
      );

      await upsertCosting(created.id, item);
    }

    // ── Activity log ─────────────────────────────────────────────────────
    let actionLabel = "JobCard Updated";
    if (nowMovingToProduction) actionLabel = "Job marked Direct to Production";
    if (nowRevertedFromProd) actionLabel = "Job reverted to Coordinator Review";

    await ActivityLog.create(
      {
        job_no,
        action: actionLabel,
        performed_by_id: req.user?.id || null,
        meta: {
          jobCardChanges,
          jobItemChanges,
          stage_transition: nowMovingToProduction
            ? `${oldJobCardData.status} → ready_for_production`
            : nowRevertedFromProd
              ? "ready_for_production → coordinator_review"
              : null,
          ...(removedAssignment && { designer_assignment_cancelled: removedAssignment.summary }),
        },
      },
      { transaction: t },
    );

    await t.commit();

    // ── Designer(s) whose not-yet-started assignment was removed: push only ──
    if (removedAssignment) {
      const by = req.user?.username || "Job Writer";
      removedAssignment.designerIds.forEach((id) => {
        sendPushToUser(id, {
          title: "Job Removed From Your List",
          body: `Job #${job_no} was marked Direct to Production by ${by}. No design work needed.`,
          icon: "/favicon.png",
          vibrate: [1000, 200, 1000, 200, 1000],
          requireInteraction: true,
          data: { url: "/job-fms/designer", tag: `job-${job_no}` },
        }).catch((err) =>
          console.warn(`Push failed for designer ${id} on job ${job_no}:`, err.message),
        );
      });
      removedAssignment.transferRecipientIds.forEach((id) => {
        sendPushToUser(id, {
          title: "Transfer Request Withdrawn",
          body: `Job #${job_no} moved to Direct to Production, transfer request is no longer needed.`,
          icon: "/favicon.png",
          vibrate: [500, 100, 500],
          data: { url: "/job-fms/designer", tag: `job-${job_no}` },
        }).catch((err) =>
          console.warn(`Push failed for transfer recipient ${id} on job ${job_no}:`, err.message),
        );
      });
    }
    
    // ── Direct to Production unticked → auto-assign a designer ────────────
    // autoAssignJob never throws. If nobody is eligible the job stays in
    // coordinator_review and the Process Coordinators get a push to assign manually.
    let autoAssign = null;
    if (nowRevertedFromProd) {
      autoAssign = await autoAssignJob({
        jobNo: job_no,
        fallbackAssignedById: req.user?.id || null,
      });
    }

    // ── Fetch final state for response + email (outside transaction) ──────
    // (fetched AFTER auto-assign so status/assignments are up to date)
    const updatedJobCard = await JobCard.findByPk(job_no, {
      include: [
        { model: JobItem, as: "items" },
        { model: JobAssignment, as: "assignments" },
      ],
    });


    res.json({
      message: "JobCard and items updated successfully",
      updatedJobCard,
      ...(autoAssign && {
        auto_assignment: {
          assigned: autoAssign.assigned,
          designer: autoAssign.assigned ? autoAssign.designer.username : null,
          reason: autoAssign.assigned ? null : autoAssign.reason,
        },
      }),
    });

    if (autoAssign?.assigned) {
      await sendAssignmentNotifications({
        job: updatedJobCard,
        designer: autoAssign.designer,
        mode: "auto",
        estimatedCompletionTime: autoAssign.estimated_completion_time,
      });
      await notifyCoordinatorsAutoAssigned({
        job: updatedJobCard,
        designer: autoAssign.designer,
        estimatedCompletionTime: autoAssign.estimated_completion_time,
        trigger: "untick",
      });
    } else if (autoAssign && autoAssign.reason !== "job_not_eligible") {
      await notifyAutoAssignSkipped({
        job: updatedJobCard,
        reason: autoAssign.reason,
        excluded: autoAssign.excluded,
      });
    }

    // ── Email notification (fire-and-forget — never blocks response) ──────
    const hasAnyChange =
      Object.keys(jobCardChanges).length > 0 ||
      addedItems.length > 0 ||
      removedItems.length > 0 ||
      modifiedItems.length > 0;

        // ── Production email ──
    if (nowMovingToProduction) {
      sendProductionJobEmail({ job_no, kind: "new" });
    } else if (nowRevertedFromProd) {
      sendProductionJobEmail({ job_no, kind: "withdrawn" });
    } else if (oldItemsForEmail) {
      sendProductionJobEmail({
        job_no,
        kind: "corrected",
        oldItems: oldItemsForEmail,
        headerChanged: {
          delivery_date: !!jobCardChanges.delivery_date,
          client_name: !!jobCardChanges.client_name,
          order_handled_by: !!jobCardChanges.order_handled_by,
        },
      });
    }

    if (hasAnyChange || nowMovingToProduction || nowRevertedFromProd) {
      sendJobNotificationEmail({
        job: updatedJobCard,
        subject: `JobCard Updated | Job No: ${job_no}`,
        actionType: "updated",
        jobCardChanges,
        jobItemChanges,
        stageTransition: nowMovingToProduction
          ? "ready_for_production"
          : nowRevertedFromProd
            ? autoAssign?.assigned
              ? "reverted_auto_assigned"
              : "coordinator_review"
            : null,
        performedBy: req.user?.username || "Job Writer",
      }).catch((emailErr) => {
        // Email failure must NEVER fail the API response
        console.error("Email send failed (non-fatal):", emailErr.message);
      });
    }
  } catch (error) {
    // t.rollback() is safe to call even if already committed — Sequelize no-ops it
    await t.rollback().catch(() => {});
    console.error("Error updating JobCard:", error);
    if (res.headersSent) return;
    return res.status(500).json({
      message:
        error.message?.includes("missing") || error.message?.includes("empty")
          ? error.message // business rule error — safe to surface
          : "Internal server error",
      error: error.message,
    });
  }
};

/**
 * CANCEL JOB
 */
export const cancelJobCard = async (req, res) => {
  const { job_no } = req.params;
  if (!job_no) {
    return res.status(400).json({
      message: "Job number required",
    });
  }

  // Jobs that are finished (or already cancelled) must never be cancelled.
  const NOT_CANCELLABLE = {
    delivered: "Cannot cancel this job: it is already delivered.",
    completed: "Cannot cancel this job: it is already completed.",
    cancelled: "This job is already cancelled.",
  };

  // Transaction opens only after the cheap validation, so an early 400 never holds a DB connection.
  const t = await db.sequelize.transaction();

  try {
    const job = await JobCard.findByPk(job_no, {
      include: [{ model: JobAssignment, as: "assignments" }],
      transaction: t,
    });

    if (!job) {
      await t.rollback();
      return res.status(400).json({
        message: "Job not found",
      });
    }

    if (NOT_CANCELLABLE[job.status]) {
      await t.rollback();
      return res.status(409).json({ message: NOT_CANCELLABLE[job.status] });
    }

    const now = new Date();

    // ── Lock order (same as designerStartTask): assignments → production → job ──

    // 0. Pending transfer requests, locked FIRST (acceptTransferRequest locks request → assignment → job)
    const pendingTransfers = await db.DesignerTransferRequest.findAll({
      where: { job_no, status: "pending" },
      attributes: ["id", "to_designer_id"],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    // 1. Designer assignments that are still active
    const activeAssignments = await JobAssignment.findAll({
      where: { job_no, status: { [Op.in]: ["assigned", "in_progress"] } },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    // 2. Production-stage workers still holding this job
    const activeWorkers = await db.JobProductionStageWorker.findAll({
      where: { job_no, status: { [Op.in]: ["assigned", "in_progress", "paused"] } },
      attributes: ["id", "worker_id"],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    // 3. Delivery links not used yet
    const pendingDeliveries = await db.DeliveryAssignment.findAll({
      where: { job_no, status: "pending" },
      attributes: ["id", "worker_id"],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    // 4. The job row, locked. Re-check the status: it may have changed since the first read.
    // is_on_hold / is_deadline_blocked are read here (locked), not from the first read:
    // the deadline sweep may have blocked the job in between.
    const lockedJob = await JobCard.findByPk(job_no, {
      attributes: ["job_no", "status", "is_on_hold", "is_deadline_blocked"],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!lockedJob || NOT_CANCELLABLE[lockedJob.status]) {
      await t.rollback();
      return res.status(409).json({
        message:
          NOT_CANCELLABLE[lockedJob?.status] ?? "Job is no longer cancellable.",
      });
    }
    const prevStatus = lockedJob.status; // needed to know if production already had this job

    // ── Designer assignments → cancelled ──────────────────────────────────
    if (activeAssignments.length > 0) {
      // A designer who was mid-run has an open JobDesignTime log. Close it at cancel time and
      // bank its seconds into designer_duration_seconds (same bookkeeping as designerPauseTask),
      // otherwise that last run would never be counted. Locks: assignments (held above) -> logs.
      const openDesignLogs = await db.JobDesignTime.findAll({
        where: {
          assignment_id: { [Op.in]: activeAssignments.map((a) => a.id) },
          end_time: null,
        },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      const secondsByAssignment = new Map();
      for (const log of openDesignLogs) {
        const start = new Date(log.start_time);
        const end = now < start ? start : now;
        const secs = Math.max(0, Math.round((end - start) / 1000));
        log.end_time = end;
        log.duration_seconds = secs;
        await log.save({ transaction: t });
        secondsByAssignment.set(
          log.assignment_id,
          (secondsByAssignment.get(log.assignment_id) || 0) + secs,
        );
      }

      for (const a of activeAssignments) {
        const added = secondsByAssignment.get(a.id) || 0;
        if (added > 0) {
          await a.update(
            { designer_duration_seconds: (a.designer_duration_seconds || 0) + added },
            { transaction: t },
          );
        }
      }

      await JobAssignment.update(
        { status: "cancelled" },
        {
          where: { id: { [Op.in]: activeAssignments.map((a) => a.id) } },
          transaction: t,
        },
      );
    }

    if (pendingTransfers.length > 0) {
      await db.DesignerTransferRequest.update(
        { status: "cancelled", dismissed_by_requester_at: now },
        {
          where: { id: { [Op.in]: pendingTransfers.map((r) => r.id) } },
          transaction: t,
        },
      );
    }

    // ── Production workers → cancelled (so the job vanishes from their list) ──
    if (activeWorkers.length > 0) {
      await db.JobProductionStageWorker.update(
        {
          status: "cancelled",
          cancelled_at: now,
          cancelled_reason: "Job cancelled by Job Writer.",
        },
        {
          where: { id: { [Op.in]: activeWorkers.map((w) => w.id) } },
          transaction: t,
        },
      );

      // Close the running time-log of any worker who was mid-run when the job was cancelled.
      // (The worker rows are already locked above, so the lock order stays rows -> logs.)
      await closeOpenWorkerLogs(
        activeWorkers.map((w) => w.id),
        { endAt: now, reason: "cancelled", transaction: t },
      );
    }

    // ── Unused delivery links → overridden (same as a stage revert) ───────
    if (pendingDeliveries.length > 0) {
      await db.DeliveryAssignment.update(
        {
          status: "overridden",
          overridden_by_id: req.user?.id || null,
          overridden_at: now,
          override_reason: "Job cancelled.",
        },
        {
          where: { id: { [Op.in]: pendingDeliveries.map((d) => d.id) } },
          transaction: t,
        },
      );
    }


    job.current_stage = "cancelled";
    job.status = "cancelled";

    // A job cancelled while on hold: close its open hold (end_reason "cancelled").
    // changed(..., true): the first (unlocked) read may hold a stale false, and
    // Sequelize skips a field set to the value it already has.
    if (lockedJob.is_on_hold) {
      await closeOpenHoldOnCancel({ jobNo: job.job_no, userId: req.user.id, transaction: t });
      job.is_on_hold = false;
      job.changed("is_on_hold", true);
    }

    // A job cancelled while blocked for a passed delivery date: close the block
    if (lockedJob.is_deadline_blocked) {
      await closeOpenDeadlineBlock({
        jobNo: job.job_no,
        userId: req.user.id,
        clearType: "cancelled",
        transaction: t,
      });
      job.is_deadline_blocked = false;
      job.changed("is_deadline_blocked", true);
    }

    await job.save({ transaction: t });

    await advanceStage({
      job_no,
      new_stage: "cancelled",
      performed_by_id: req.user?.id || null,
      remarks: "(Job cancelled) Job has been cancelled by Job Writer",
      transaction: t,
    });

    await ActivityLog.create(
      {
        job_no,
        action: "Job Cancelled",
        performed_by_id: req.user?.id || null,
        meta: {
          previous_status: prevStatus,
          cancelled_designer_assignment_ids: activeAssignments.map((a) => a.id),
          cancelled_transfer_request_ids: pendingTransfers.map((r) => r.id),
          cancelled_production_assignment_ids: activeWorkers.map((w) => w.id),
          overridden_delivery_assignment_ids: pendingDeliveries.map((d) => d.id),
        },
      },
      { transaction: t },
    );

    await t.commit();

    res.status(200).json({
      message: "Successfully cancelled the job",
    });

    // 🔔 Push to everyone who was holding the job (fire-and-forget, never affects the response)
    const pushCancelled = (userId, url, body) =>
      sendPushToUser(userId, {
        title: "Job Cancelled",
        body,
        icon: "/favicon.png",
        vibrate: [1000, 200, 1000, 200, 1000],
        requireInteraction: true,
        data: { url, tag: `job-${job_no}` },
      }).catch((err) =>
        console.warn(`Cancel push failed for user ${userId} on job ${job_no}:`, err.message),
      );

    const cancelBody = `Job #${job_no} · ${job.client_name} has been cancelled. Please stop all work on it.`;

    const designerIds = new Set(activeAssignments.map((a) => a.designer_id));
    designerIds.forEach((id) => pushCancelled(id, "/job-fms/designer", cancelBody));

    const transferRecipientIds = new Set(
      pendingTransfers.map((r) => r.to_designer_id).filter((id) => id && !designerIds.has(id)),
    );
    transferRecipientIds.forEach((id) =>
      pushCancelled(
        id,
        "/job-fms/designer",
        `Job #${job_no} was cancelled, so the transfer request sent to you is void.`,
      ),
    );

    const productionWorkerIds = new Set(
      activeWorkers.map((w) => w.worker_id).filter(Boolean),
    );
    productionWorkerIds.forEach((id) => pushCancelled(id, "/worker", cancelBody));

    const deliveryWorkerIds = new Set(
      pendingDeliveries
        .map((d) => d.worker_id)
        .filter((id) => id && !productionWorkerIds.has(id)),
    );
    deliveryWorkerIds.forEach((id) =>
      pushCancelled(id, "/delivery-dashboard", cancelBody),
    );

    // 🔔 Push to Production — only if the job had already reached production
    notifyProductionJobCancelled({ job_no, prevStatus });

    // 🔔 Notify CRM + Coordinators + Designer
    sendJobNotificationEmail({
      job,
      subject: `🚫 JobCard Cancelled | Job No: ${job_no}`,
      actionType: "cancelled",
    }).catch((emailErr) => {
      console.error("Cancel email failed (non-fatal):", emailErr.message);
    });
  } catch (error) {
    if (!t.finished) {
      await t.rollback().catch(() => {});
    }
    console.error("Error cancelling job: ", error);
    if (res.headersSent) return;
    return res.status(500).json({
      message: "Internal server error",
      error: error.message,
    });
  }
};

export const getEnquiryForItems = async (req, res) => {
  console.log("getEnquiryForItems called...");
  try {
    const { category } = req.query;

    let where = {};
    if (category) {
      where.category = category;
    }

    const items = await ItemMaster.findAll({ where });

    return res.json(items);
  } catch (err) {
    console.error("Failed to fetch enquiry items:", err);
    res.status(500).json({ message: "Failed to load enquiry items" });
  }
};

function renderCancelledEmail(job, color) {
  return `
    <h2 style="color:${color};">❌ JobCard Cancelled</h2>
    <p>
      The following job has been <strong>CANCELLED</strong>.
      Please stop all further processing.
    </p>
  `;
}

/**
 * Renders the "what changed" section of the update email.
 * Produces a human-readable HTML block showing:
 *   - Stage transition (if any)
 *   - JobCard field changes
 *   - Items added
 *   - Items removed
 *   - Items modified (field level)
 */
function renderUpdatedChanges(
  job,
  jobCardChanges,
  jobItemChanges,
  stageTransition,
  performedBy,
) {
  const sections = [];

  // ── Stage transition banner ───────────────────────────────────────────
  if (stageTransition === "production" || stageTransition === "ready_for_production") {
    sections.push(`
      <div style="background:#fef9c3;border:1px solid #eab308;border-radius:6px;padding:12px;margin-bottom:16px">
        <p style="margin:0;font-weight:bold;color:#713f12">
          🏭 This job has been marked <span style="color:#16a34a">Direct to Production</span>
          and moved to the Production stage.
        </p>
      </div>
    `);
  } else if (stageTransition === "coordinator_review") {
    sections.push(`
      <div style="background:#fef9c3;border:1px solid #eab308;border-radius:6px;padding:12px;margin-bottom:16px">
        <p style="margin:0;font-weight:bold;color:#713f12">
          🔄 "Direct to Production" was <span style="color:#dc2626">unchecked</span>.
          This job has been <strong>reverted to Coordinator Review</strong>.
        </p>
      </div>
    `);
  } else if (stageTransition === "reverted_auto_assigned") {
    sections.push(`
      <div style="background:#fef9c3;border:1px solid #eab308;border-radius:6px;padding:12px;margin-bottom:16px">
        <p style="margin:0;font-weight:bold;color:#713f12">
          🔄 "Direct to Production" was <span style="color:#dc2626">unchecked</span>.
          The job was sent back from production and has been
          <strong>automatically assigned to designer ${job.assigned_designer || "—"}</strong>.
        </p>
      </div>
    `);
  }

  // Fields to display without time
  const DATE_ONLY_DISPLAY = new Set(["proof_date", "receiving_date_for_mm"]);

  // ── Epoch bounds — any number in this range is treated as a date, not an amount
  // Jan 1 2000 → Jan 1 2100. Guards against quantities/amounts being mis-read as dates.
  const EPOCH_MIN = 946684800000; // new Date("2000-01-01").getTime()
  const EPOCH_MAX = 4102444800000; // new Date("2100-01-01").getTime()

  // ── Helper: format a value for display ────────────────────────────────
  const fmt = (v, fieldName = "") => {
    if (v === null || v === undefined || v === "") {
      return '<em style="color:#aaa">empty</em>';
    }
    if (typeof v === "boolean") return v ? "Yes" : "No";

    if (Array.isArray(v)) {
      return v.length > 0 ? v.join(", ") : '<em style="color:#aaa">none</em>';
    }

    // JSON array/object string (MariaDB longtext)
    if (
      typeof v === "string" &&
      (v.trim().startsWith("[") || v.trim().startsWith("{"))
    ) {
      try {
        const parsed = JSON.parse(v);
        if (Array.isArray(parsed)) {
          return parsed.length > 0
            ? parsed.join(", ")
            : '<em style="color:#aaa">none</em>';
        }
      } catch {
        /* fall through */
      }
    }

    // ── NEW: Date object (Sequelize toJSON() returns DATE columns as Date instances) ──
    // MUST come before Number() check — Number(new Date()) = epoch ms = raw number if missed.
    if (v instanceof Date && !isNaN(v.getTime())) {
      if (DATE_ONLY_DISPLAY.has(fieldName)) {
        return v.toLocaleDateString("en-IN", {
          day: "2-digit",
          month: "short",
          year: "numeric",
          timeZone: "Asia/Kolkata",
        });
      }
      return v.toLocaleString("en-IN", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
        timeZone: "Asia/Kolkata",
      });
    }

    // Epoch number (e.g. stored as bigint in some MariaDB configs)
    if (typeof v === "number" && v >= EPOCH_MIN && v <= EPOCH_MAX) {
      const d = new Date(v);
      if (!isNaN(d.getTime())) {
        if (DATE_ONLY_DISPLAY.has(fieldName)) {
          return d.toLocaleDateString("en-IN", {
            day: "2-digit",
            month: "short",
            year: "numeric",
            timeZone: "Asia/Kolkata",
          });
        }
        return d.toLocaleString("en-IN", {
          day: "2-digit",
          month: "short",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hour12: true,
          timeZone: "Asia/Kolkata",
        });
      }
    }

    // Date string
    if (typeof v === "string" && /\d{4}/.test(v)) {
      const d = new Date(v);
      if (!isNaN(d.getTime())) {
        if (DATE_ONLY_DISPLAY.has(fieldName)) {
          return d.toLocaleDateString("en-IN", {
            day: "2-digit",
            month: "short",
            year: "numeric",
            timeZone: "Asia/Kolkata",
          });
        }
        return d.toLocaleString("en-IN", {
          day: "2-digit",
          month: "short",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hour12: true,
          timeZone: "Asia/Kolkata",
        });
      }
    }

    // Regular number — strip unnecessary decimal zeros
    const asNum = Number(v);
    if (!isNaN(asNum) && String(v).trim() !== "") {
      return asNum % 1 === 0 ? String(asNum) : asNum.toFixed(2);
    }

    return String(v);
  };

  // ── JobCard field changes ─────────────────────────────────────────────
  const fieldEntries = Object.entries(jobCardChanges);
  if (fieldEntries.length > 0) {
    const rows = fieldEntries
      .map(([field, { from, to }]) => {
        const label = field
          .replace(/_/g, " ")
          .replace(/\b\w/g, (c) => c.toUpperCase());
        return `
        <tr>
          <td style="padding:6px 8px;border:1px solid #e2e8f0;font-weight:600;white-space:nowrap">
            ${label}
          </td>
          <td style="padding:6px 8px;border:1px solid #e2e8f0;color:#dc2626;text-decoration:line-through">
            ${fmt(from, field)}
          </td>
          <td style="padding:6px 8px;border:1px solid #e2e8f0;color:#16a34a;font-weight:600">
            ${fmt(to, field)}
          </td>
        </tr>
      `;
      })
      .join("");

    sections.push(`
      <h3 style="color:#2563eb;margin-bottom:6px">📋 Job Card Changes</h3>
      <table border="0" cellpadding="0" cellspacing="0"
        style="width:100%;border-collapse:collapse;font-size:13px;margin-bottom:16px">
        <thead>
          <tr style="background:#f1f5f9">
            <th style="padding:6px 8px;border:1px solid #e2e8f0;text-align:left">Field</th>
            <th style="padding:6px 8px;border:1px solid #e2e8f0;text-align:left">Old Value</th>
            <th style="padding:6px 8px;border:1px solid #e2e8f0;text-align:left">New Value</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    `);
  }

  // ── Added items ───────────────────────────────────────────────────────
  if (jobItemChanges.added?.length > 0) {
    const rows = jobItemChanges.added
      .map(
        (i) => `
      <tr>
        <td style="padding:6px 8px;border:1px solid #e2e8f0">
          <span style="color:#16a34a;font-weight:bold">➕ Added</span>
        </td>
        <td style="padding:6px 8px;border:1px solid #e2e8f0">${i.enquiry_for}</td>
        <td style="padding:6px 8px;border:1px solid #e2e8f0;color:#64748b">${i.category}</td>
      </tr>
    `,
      )
      .join("");

    sections.push(`
      <h3 style="color:#16a34a;margin-bottom:6px">➕ Items Added (${jobItemChanges.added.length})</h3>
      <table border="0" cellpadding="0" cellspacing="0"
        style="width:100%;border-collapse:collapse;font-size:13px;margin-bottom:16px">
        <thead>
          <tr style="background:#f0fdf4">
            <th style="padding:6px 8px;border:1px solid #e2e8f0;text-align:left">Action</th>
            <th style="padding:6px 8px;border:1px solid #e2e8f0;text-align:left">Item</th>
            <th style="padding:6px 8px;border:1px solid #e2e8f0;text-align:left">Category</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    `);
  }

  // ── Removed items ─────────────────────────────────────────────────────
  if (jobItemChanges.removed?.length > 0) {
    const rows = jobItemChanges.removed
      .map(
        (i) => `
      <tr>
        <td style="padding:6px 8px;border:1px solid #e2e8f0">
          <span style="color:#dc2626;font-weight:bold">➖ Removed</span>
        </td>
        <td style="padding:6px 8px;border:1px solid #e2e8f0">${i.enquiry_for}</td>
        <td style="padding:6px 8px;border:1px solid #e2e8f0;color:#64748b">${i.category}</td>
      </tr>
    `,
      )
      .join("");

    sections.push(`
      <h3 style="color:#dc2626;margin-bottom:6px">➖ Items Removed (${jobItemChanges.removed.length})</h3>
      <table border="0" cellpadding="0" cellspacing="0"
        style="width:100%;border-collapse:collapse;font-size:13px;margin-bottom:16px">
        <thead>
          <tr style="background:#fef2f2">
            <th style="padding:6px 8px;border:1px solid #e2e8f0;text-align:left">Action</th>
            <th style="padding:6px 8px;border:1px solid #e2e8f0;text-align:left">Item</th>
            <th style="padding:6px 8px;border:1px solid #e2e8f0;text-align:left">Category</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    `);
  }

  // ── Modified items ────────────────────────────────────────────────────
  if (jobItemChanges.modified?.length > 0) {
    const itemBlocks = jobItemChanges.modified
      .map((modItem) => {
        const fieldRows = Object.entries(modItem.changes)
          .map(([field, { from, to }]) => {
            const label = field
              .replace(/_/g, " ")
              .replace(/\b\w/g, (c) => c.toUpperCase());
            return `
        <tr>
          <td style="padding:5px 8px;border:1px solid #e2e8f0;font-size:12px">${label}</td>
          <td style="padding:5px 8px;border:1px solid #e2e8f0;color:#dc2626;text-decoration:line-through;font-size:12px">
            ${fmt(from, field)}
          </td>
          <td style="padding:5px 8px;border:1px solid #e2e8f0;color:#16a34a;font-weight:600;font-size:12px">
            ${fmt(to, field)}
          </td>
        </tr>
      `;
          })
          .join("");

        return `
        <div style="margin-bottom:12px">
          <p style="margin:0 0 4px;font-weight:bold;color:#1e40af">
            ✏️ ${modItem.enquiry_for}
          </p>
          <table border="0" cellpadding="0" cellspacing="0"
            style="width:100%;border-collapse:collapse;font-size:13px">
            <thead>
              <tr style="background:#f8fafc">
                <th style="padding:5px 8px;border:1px solid #e2e8f0;text-align:left">Field</th>
                <th style="padding:5px 8px;border:1px solid #e2e8f0;text-align:left">Old</th>
                <th style="padding:5px 8px;border:1px solid #e2e8f0;text-align:left">New</th>
              </tr>
            </thead>
            <tbody>${fieldRows}</tbody>
          </table>
        </div>
      `;
      })
      .join("");

    sections.push(`
      <h3 style="color:#d97706;margin-bottom:8px">✏️ Items Modified (${jobItemChanges.modified.length})</h3>
      <div style="margin-bottom:16px">${itemBlocks}</div>
    `);
  }

  // ── No changes (should not happen since we guard before calling, but safe fallback) ──
  if (sections.length === 0) {
    sections.push(
      `<p style="color:#64748b">No field-level changes detected. Job metadata was updated.</p>`,
    );
  }

  return `
    <h2 style="color:#2563eb">🔄 Job Card Updated — Job No: ${job.job_no}</h2>
    <p style="color:#64748b;margin-bottom:16px">
      The following changes were made to Job <strong>#${job.job_no}</strong>
      (Client: <strong>${job.client_name}</strong>) by <strong>${performedBy}</strong>:
    </p>
    ${sections.join("")}
  `;
}

/**
 * Stage → which roles receive the notification email.
 *
 * "coordinator_review" → Process Coordinators + CRM
 * "production"         → Production team + Process Coordinators + CRM
 * null / other         → Process Coordinators + CRM + Designer (if assigned)
 */
const STAGE_ROLE_MAP = {
  ready_for_production: ["Production", "Process Coordinator", "CRM"],
  coordinator_review: ["Process Coordinator", "CRM"],
  // Direct-to-production unticked AND a designer was auto-assigned:
  // nothing left for the Process Coordinator to do, only the CRM is informed.
  reverted_auto_assigned: ["CRM"],
};





// =====================================================
// 4. ✉️ Helper: Sends notification mail to CRM, Coordinators, Designer for Updated / Cancelled Job
// =====================================================
async function sendJobNotificationEmail({
  job,
  subject,
  actionType,
  jobCardChanges = {},
  jobItemChanges = {},
  stageTransition = null,
  performedBy = "System",
}) {
  try {
    const {
      job_no,
      order_handled_by,
      delivery_date,
      task_priority,
      // client_name,
      // order_type,
      // execution_location,
    } = job;

    // ── Resolve recipient roles based on new stage ────────────────────────
    const targetRoles = STAGE_ROLE_MAP[stageTransition] || [
      "Process Coordinator",
      "CRM",
    ];
    const includeDesigner = !stageTransition; // only include designer on plain updates

    // ── Fetch CRM user (the person named in order_handled_by) ─────────────
    const crmUser = await findHandlingCrm(job);

    // ── Fetch Process Coordinators ─────────────────────────────────────────
    const coordinators = targetRoles.includes("Process Coordinator")
      ? await User.findAll({ where: { department: "Process Coordinator", isActive: true } })
      : [];

    // ── Fetch Production team ──────────────────────────────────────────────
    const productionUsers = targetRoles.includes("Production")
      ? await User.findAll({ where: { department: "Production Coordinator", isActive: true } })
      : [];

    // ── Fetch Designer (only the CURRENT holder of the job) ───────────────
    // job.assignments has no guaranteed order and can include cancelled/old rows,
    // so pick the newest assignment that is still active.
    let designerUser = null;
    if (includeDesigner && Array.isArray(job.assignments) && job.assignments.length > 0) {
      const currentAssignment = job.assignments
        .filter((a) => ["assigned", "in_progress"].includes(a.status))
        .sort((a, b) => (b.instance || 0) - (a.instance || 0) || (b.id || 0) - (a.id || 0))[0];

      designerUser = currentAssignment?.designer_id
        ? await User.findOne({ where: { id: currentAssignment.designer_id } })
        : null;
    }


    // ── Deduplicate recipients ─────────────────────────────────────────────
    const seen = new Set();
    const recipients = [
      ...(crmUser?.email ? [crmUser.email] : []),
      ...coordinators.map((u) => u.email).filter(Boolean),
      ...(actionType === "cancelled" ? productionUsers.map((u) => u.email).filter(Boolean) : []),
      ...(designerUser?.email ? [designerUser.email] : []),
    ].filter((email) => {
      if (seen.has(email)) return false;
      seen.add(email);
      return true;
    });

    if (recipients.length === 0) {
      console.warn("⚠️ No recipients found for job notification.");
      return;
    }

    const isCancelled = actionType === "cancelled";
    const mainContent = isCancelled
      ? renderCancelledEmail(job)
      : renderUpdatedChanges(
          job,
          jobCardChanges,
          jobItemChanges,
          stageTransition,
          performedBy,
        );

    // ── Push notifications (fire-and-forget, same pattern as createJobCard) ──
    const pushPayload = {
      title: isCancelled ? 'Job Cancelled' : 'Job Updated',
      body: isCancelled
        ? `Job #${job_no} · ${job.client_name} has been cancelled.`
        : `Job #${job_no} · ${job.client_name} has been updated. Please review the changes.`,
      icon: '/favicon.png',
      vibrate: [1000, 200, 1000, 200, 1000],
      requireInteraction: true,
    };

    if (crmUser?.id) {
      sendPushToUser(crmUser.id, {
        ...pushPayload,
        data: { 
          url: '/job-fms/common', 
          tag: `job-${job_no}` 
        },
      }).catch((err) =>
        console.warn(`Push failed for CRM ${crmUser.username} on job ${job_no}:`, err.message)
      );
    }

    coordinators.forEach((coordinator) => {
      sendPushToUser(coordinator.id, {
        ...pushPayload,
        data: { 
          url: '/job-fms/common', 
          tag: `job-${job_no}` 
        },
      }).catch((err) =>
        console.warn(`Push failed for coordinator ${coordinator.username} on job ${job_no}:`, err.message)
      );
    });

    productionUsers.forEach((user) => {
      sendPushToUser(user.id, {
        ...pushPayload,
        data: {
          url: '/job-fms/production', 
          tag: `job-${job_no}` 
        }
      }).catch((err) => {
        console.warn(`Push failed for production user ${user.username} on job ${job_no}:`, err.message)
      })
    });

    if (designerUser?.id) {
      sendPushToUser(designerUser.id, {
        ...pushPayload,
        data: { 
          url: '/job-fms/designer', 
          tag: `job-${job_no}` 
        },
      }).catch((err) =>
        console.warn(`Push failed for designer ${designerUser.username} on job ${job_no}:`, err.message)
      );
    }
    console.log("successfully send the push notification to the users.");

    
    // ── Build HTML ─────────────────────────────────────────────────────────
    const emailHTML = `
      <div style="font-family:Arial,sans-serif;color:#333;line-height:1.6;max-width:720px;margin:auto">
        <img src="cid:epo-logo" height="50" style="margin-bottom:20px" />

        ${mainContent}

        <table border="1" cellpadding="8" cellspacing="0"
          style="border-collapse:collapse;width:100%;font-size:14px;margin-top:20px">
          <tr><th align="left">Job No</th>        <td>${job.job_no}</td></tr>
          <tr><th align="left">Client</th>         <td>${job.client_name}</td></tr>
          <tr><th align="left">Order Type</th>     <td>${job.order_type}</td></tr>
          <tr><th align="left">Handled By</th>     <td>${job.order_handled_by}</td></tr>
          <tr><th align="left">Delivery Date</th>  <td>${delivery_date ? new Date(delivery_date).toLocaleString() : "—"}</td></tr>
          <tr><th align="left">Priority</th>       <td>${task_priority}</td></tr>
          <tr><th align="left">Updated By</th>     <td>${performedBy}</td></tr>
        </table>

        <hr style="border:none;border-top:1px solid #ccc;margin:20px 0" />
        <p style="font-size:13px;color:#888">— Automated Notification | Eastern Panorama Offset</p>
      </div>
    `;

    const attachments = [
      {
        filename: "epo-logo.jpg",
        path: path.resolve("assets/epo-logo.jpg"),
        cid: "epo-logo",
      },
    ];

    await sendMailForFMS({
      to: recipients,
      subject,
      html: emailHTML,
      attachments,
    });
    console.log(`📧 Job update notification sent to: ${recipients.join(", ")}`);

  } catch (err) {
    console.error("❌ Failed to send job push notification and email:", err.message);
  }
}



// ── Production email helpers ──────────────────────────────────────────────
const parseJsonField = (v, fallback) => {
  if (v === null || v === undefined) return fallback;
  if (typeof v === "string") {
    try { return JSON.parse(v); } catch { return fallback; }
  }
  return v;
};

// Same query as getJobItemsByJobNo, so email == JobItemsSidebar
async function loadItemsForProductionEmail(job_no) {
  const items = await JobItem.findAll({
    where: { job_no },
    include: [
      { model: PaperMaster, as: "selectedPaper" },
      { model: PaperMaster, as: "selectedCoverPaper" },
      { model: WideFormatMaterial, as: "selectedWideMaterial" },
      { model: JobItemCosting, as: "costing" },
    ],
    order: [["id", "ASC"]],
  });

  return items.map((item) => {
    const json = item.toJSON();
    return {
      ...json,
      binding_types: parseJsonField(json.binding_types, []),
      inside_papers: parseJsonField(json.inside_papers, []),
      binding_targets: parseJsonField(json.binding_targets, null),
      cover_to_print: json.cover_to_print !== false,
      costing: json.costing
        ? { ...json.costing, ms_inside_costing: parseJsonField(json.costing.ms_inside_costing, []) }
        : null,
    };
  });
}

// kind: "new" | "corrected" | "withdrawn". Never throws.
export async function sendProductionJobEmail({ job_no, kind, oldItems = null, headerChanged = {} }) {
  try {
    const job = await JobCard.findByPk(job_no);
    if (!job) return;
    if (job.execution_location === "Out-Bound") return; // no production mail/push for Out-Bound

    const productionUsers = await User.findAll({
      where: { department: "Production Coordinator", isActive: true },
    });
    if (productionUsers.length === 0) return;

    const items = kind === "withdrawn" ? [] : await loadItemsForProductionEmail(job_no);
    const mail = buildProductionEmail({
      kind,
      job: job.toJSON(),
      items,
      oldItems: oldItems || [],
      headerChanged,
    });
    if (!mail) return; // nothing production cares about changed → no mail, no push

    // Push — corrections and withdrawals only ("new" already has its own push)
    const pushByKind = {
      corrected: {
        title: "Job Corrected",
        body: `Job #${job_no} · ${job.client_name} — details were corrected. Please check your email.`,
      },
      withdrawn: {
        title: "Job Withdrawn",
        body: `Job #${job_no} · ${job.client_name} has been withdrawn and sent back to review. Please do not start / stop work on this job.`,
      },
    };
    const push = pushByKind[kind];
    if (push) {
      productionUsers.forEach((u) =>
        sendPushToUser(u.id, {
          ...push,
          icon: "/favicon.png",
          vibrate: [1000, 200, 1000, 200, 1000],
          requireInteraction: true,
          data: { url: "/job-fms/production", tag: `job-${job_no}` },
        }).catch((err) =>
          console.warn(`Push failed for production user ${u.username} on job ${job_no}:`, err.message),
        ),
      );
    }

    const emails = productionUsers.map((u) => u.email).filter(Boolean);
    if (emails.length > 0) {
      await sendMailForFMS({ to: emails.join(","), subject: mail.subject, html: mail.html });
      console.log(`📧 Production ${kind} mail sent for job ${job_no}`);
    }
  } catch (err) {
    console.error(`❌ Production ${kind} mail failed for job ${job_no}:`, err.message);
  }
}


// Push to production when a job that already reached production is cancelled.
// prevStatus = job status BEFORE it was set to "cancelled".
async function notifyProductionJobCancelled({ job_no, prevStatus }) {
  try {
    if (!["ready_for_production", "in_production"].includes(prevStatus)) return;

    const job = await JobCard.findByPk(job_no, {
      attributes: ["job_no", "client_name", "execution_location"],
    });
    if (!job || job.execution_location === "Out-Bound") return;

    const productionUsers = await User.findAll({
      where: { department: "Production Coordinator", isActive: true },
    });

    productionUsers.forEach((u) =>
      sendPushToUser(u.id, {
        title: "Job Cancelled",
        body: `Job #${job_no} · ${job.client_name} has been cancelled. Please stop work on this job.`,
        icon: "/favicon.png",
        vibrate: [1000, 200, 1000, 200, 1000],
        requireInteraction: true,
        data: { url: "/job-fms/production", tag: `job-${job_no}` },
      }).catch((err) =>
        console.warn(`Cancel push failed for ${u.username} on job ${job_no}:`, err.message),
      ),
    );
  } catch (err) {
    console.error(`❌ Production cancel push failed for job ${job_no}:`, err.message);
  }
}


/**
 * DELETE JOB CARD
 */
// export const deleteJobCard = async (req, res) => {
//   console.log("deleteJobCard called...");
//   try {
//     const { job_no } = req.params;

//     if (!job_no) {
//       return res.status(400).json({
//         message: "Job number required",
//       });
//     }

//     const jobCard = await JobCard.findByPk(job_no, {
//       include: [{ model: JobAssignment, as: "assignments" }],
//     });
//     if (!jobCard) {
//       return res.status(404).json({
//         message: "JobCard not found",
//       });
//     }

//     await ActivityLog.create({
//       job_no,
//       action: "JobCard Deleted",
//       performed_by_id: req.user?.id || null,
//     });

//     const clientDetails = await ClientDetails.findOne({
//       where: {
//         client_name: jobCard.client_name,
//       },
//     });

//     if (clientDetails) {
//       if (clientDetails.total_jobs > 0) {
//         clientDetails.total_jobs--;

//         if (clientDetails.total_jobs <= 3) {
//           clientDetails.client_relation = "NBD";
//         }
//       }
//       await clientDetails.save();
//     }

//     res.json({
//       message: "JobCard deleted successfully",
//     });

//     // 🔔 Notify CRM + Coordinators
//     await sendJobNotificationEmail({
//       job: jobCard,
//       subject: `❌ JobCard Deleted | Job No: ${job_no}`,
//       actionType: "deleted",
//     });

//     await jobCard.destroy(); // Cascade deletes all JobItems
//   } catch (error) {
//     console.error("Error deleting JobCard:", error);
//     res.status(500).json({
//       message: "Internal server error",
//       error: error.message,
//     });
//   }
// };
