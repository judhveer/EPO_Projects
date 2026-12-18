import { Op, fn, col, literal } from "sequelize";
import db from "../../models/index.js";
import { attachActiveHolds } from "../../services/jobFms/jobHold.service.js";

const {
  JobCard,
  JobAssignment,
  ClientApproval,
  User,
  JobItem,
  PaperMaster,
  ItemMaster,
  WideFormatMaterial,
  JobItemCosting,
} = db;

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
export const getDashboardJobs = async (req, res) => {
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

    // 1️⃣ COUNT (FAST)
    const total = await JobCard.count({
      where: whereClause,
    });

    // 2️⃣ DATA (with joins)
    const jobs = await JobCard.findAll({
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
        // {
        //   model: JobItem,
        //   as: "items",
        //   include: [
        //     { model: PaperMaster, as: "selectedPaper" }, // <-- important
        //     { model: PaperMaster, as: "selectedCoverPaper" },
        //     { model: ItemMaster, as: "itemMaster" },
        //   ],
        // },
        {
          model: ClientApproval,
          as: "clientApprovals",
          separate: true,
          limit: 1,
          order: [["instance", "DESC"]],
          required: false,
        },
        {
          model: JobAssignment,
          as: "assignments",
          separate: true,
          order: [["instance", "DESC"]],
        },
      ],
      limit: parseInt(limit),
      offset,
      order,
    });

    // hold_count + active_hold (reason) for the ON HOLD badge and the Hold button
    await attachActiveHolds(jobs);

    res.json({
      meta: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
      },
      data: jobs,
    });
  } catch (error) {
    console.error("Error fetchig jobs: ", error);
    res.status(500).json({
      message: "Internal server error",
      error: error.message,
    });
  }
};

export const getDashboardJobDetails = async (req, res) => {
  try {
    const { jobNo } = req.params;

    const job = await JobCard.findOne({
      where: { job_no: jobNo },
      attributes: ["job_no"],
      include: [
        {
          model: JobAssignment,
          as: "assignments",
          include: [
            { model: User, as: "designer", attributes: ["username"] },
            { model: User, as: "assignedBy", attributes: ["username"] },
          ],
          order: [["assigned_at", "ASC"]],
        },
        {
          model: ClientApproval,
          as: "clientApprovals",
          include: [{ model: User, as: "handledBy", attributes: ["username"] }],
          order: [["instance", "ASC"]],
        },
      ],
    });

    if (!job) {
      return res.status(404).json({
        message: "Job not found",
      });
    }
    const data = job.toJSON();

    res.json(data);
  } catch (err) {
    console.error("Dashboard job details error:", err);
    res.status(500).json({ message: "Failed to load job details" });
  }
};

export const getJobItemsByJobNo = async (req, res) => {
  try {
    const { jobNo } = req.params;

    const items = await JobItem.findAll({
      where: { job_no: jobNo },
      include: [
        { model: PaperMaster, as: "selectedPaper" },
        { model: PaperMaster, as: "selectedCoverPaper" },
        { model: ItemMaster, as: "itemMaster" },
        { model: WideFormatMaterial, as: "selectedWideMaterial" },
        { model: JobItemCosting, as: "costing" }, 
      ],
      order: [["id", "ASC"]],
    });

    const normalizeFields = (value) => {
      if (value === null || value === undefined) return [];
      if (typeof value === "object") return value; // already parsed by MySQL/Node driver
      if (Array.isArray(value)) return value;
      if (typeof value === "string") {
        try {
          return JSON.parse(value);
        } catch {
          return [];
        }
      }
      return [];
    };

    const cleanedItems = items.map(item => {
      const json = item.toJSON();

      // Normalize costing JSON sub-fields so sidebar never crashes on null
      const costing = json.costing
        ? {
            ...json.costing,
            ms_inside_costing: normalizeFields(json.costing.ms_inside_costing),
          }
        : null;

        return {
          ...json,
          binding_types:  normalizeFields(json.binding_types),
          inside_papers:  normalizeFields(json.inside_papers),
          binding_targets: normalizeFields(json.binding_targets),
          cover_to_print: json.cover_to_print !== false, // normalize to boolean
          costing,
        }
    });

    

    res.json(cleanedItems);
  } catch (err) {
    console.error("Job items fetch error:", err);
    res.status(500).json({ message: "Failed to load job items" });
  }
};
