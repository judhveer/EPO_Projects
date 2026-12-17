import { DataTypes } from "sequelize";


export default (sequelize) => {
  const JobCard = sequelize.define(
    "JobCard",
    {
      job_no: {
        type: DataTypes.BIGINT.UNSIGNED,
        primaryKey: true,
        allowNull: true,
        autoIncrement: false,
      },
      client_name: {
        type: DataTypes.STRING,
        allowNull: false,
        set(value) {
          this.setDataValue("client_name", value ? value.toUpperCase() : null);
        },
      },
      department: {
        type: DataTypes.STRING,
        allowNull: true,
        set(value) {
          this.setDataValue("department", value ? value.toUpperCase() : null);
        },
      },
      reference: {
        type: DataTypes.STRING,
        allowNull: true,
        set(value) {
          this.setDataValue("reference", value ? value.toUpperCase() : null);
        },
      },
      client_type: {
        type: DataTypes.ENUM("Govt", "Pvt", "Institution", "Other"),
        allowNull: false,
      },
      order_type: {
        type: DataTypes.ENUM(
          "Work Order",
          "Project Based Order",
          "Job Order"
        ),
        allowNull: false,
      },
      order_source: {
        type: DataTypes.ENUM(
          "Email",
          "WhatsApp",
          "ClientReference",
          "WalkIn",
          "Call"
        ),
        allowNull: false,
      },
      address: {
        type: DataTypes.TEXT,
      },
      contact_number: {
        type: DataTypes.BIGINT,
      },
      email_id: {
        type: DataTypes.STRING,
        allowNull: true,
        validate: {
          isEmail: true,
        },
      },
      order_received_by: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      order_handled_by: {
        type: DataTypes.STRING,
        allowNull: false,
        comment: "Username snapshot of the handling CRM (display text). The real link is order_handled_by_id.",
      },
      order_handled_by_id: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { 
          model: "users", 
          key: "id" 
        },
        onUpdate: "CASCADE",
        onDelete: "RESTRICT",
        comment: "User ID of the CRM handling the job.",
      },
      created_by_id: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: "users", key: "id" },
        onUpdate: "CASCADE",
        onDelete: "RESTRICT",
        comment: "User ID of the person who wrote (created) the job card.",
      },
      execution_location: {
        type: DataTypes.ENUM("In-Bound", "Out-Bound"),
        allowNull: false,
      },
      delivery_date: {
        type: DataTypes.DATE,
        allowNull: false,
      },
      delivery_location: {
        type: DataTypes.ENUM(
          "EPO_TO_CUSTOMER_SHIPMENT",
          "EPO_TO_CUSTOMER_PICKUP",
          "MM_TO_CUSTOMER_SHIPMENT",
          "MM_TO_CUSTOMER_PICKUP",
          "MM_TO_EPO_TO_CUSTOMER_SHIPMENT",
          "MM_TO_EPO_TO_CUSTOMER_PICKUP",
        ),
        allowNull: false,
      },


      delivery_address: {
        type: DataTypes.TEXT,
      },
      proof_date: {
        type: DataTypes.DATEONLY,
      },
      task_priority: {
        type: DataTypes.ENUM("Urgent", "High", "Medium", "Low"),
        allowNull: false,
      },
      instructions: {
        type: DataTypes.TEXT,
      },
      total_amount: {
        type: DataTypes.DECIMAL(12, 2),
      },
      advance_payment: {
        type: DataTypes.DECIMAL(10, 2),
      },
      mode_of_payment: {
        type: DataTypes.ENUM(
          "cash",
          "upi",
          "neft",
          "rtgs",
          "pfms",
          "cheque",
          "imps"
        ),
      },
      payment_status: {
        type: DataTypes.ENUM("Paid", "Half Paid", "Un-paid", "Complimentary"),
      },

      paid_at: {
        type: DataTypes.DATE,
        allowNull: true,
        comment: "When payment_status became Paid. Kept while it stays Paid, cleared when it leaves Paid. Set only by the beforeSave hook.",
      },

      status: {
        type: DataTypes.ENUM(
          "coordinator_review",
          "assigned_to_designer",
          "design_in_progress",
          "sent_for_approval",
          "awaiting_client_response",
          "client_changes",
          "ready_for_production",
          // "approved",
          // "production",
          "in_production",
          "delivered",
          "completed",
          "cancelled"
        ),
        defaultValue: "coordinator_review",
        allowNull: false,
      },
      current_stage: {
        type: DataTypes.STRING(),
        // type: DataTypes.ENUM("PENDING", "COMPLETED", "CANCELLED", "IN-PROGRESS"),
        // default: "PENDING",
        //  enum: ["pending", "in-progress", "completed", "cancelled"],
        // default: "pending",
      },
      is_direct_to_production: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      no_of_files: {
        type: DataTypes.INTEGER,
      },
      assigned_designer: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      outbound_sent_to: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      paper_ordered_from: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      receiving_date_for_mm: {
        type: DataTypes.DATEONLY,
        allowNull: true,
      },
      discount: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: false,
        default: 0.0
      },
      gst_percentage: {
        type: DataTypes.DECIMAL(5, 2),
        allowNull: true,
        defaultValue: null,
        validate: {
          isIn: {
            args: [[null, 5, 18]],
            msg: "GST percentage must be 5, 18, or null",
          },
        },
        comment: "5.00 = 5%, 18.00 = 18%, NULL = no GST",
      },
      gst_amount: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: false,
        defaultValue: 0.0,
        comment: "total_amount × gst_percentage / 100",
      },
      final_amount: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: false,
        defaultValue: 0.0,
        comment: "total_amount - discount + gst_amount",
      },
      completed_at: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      quotation_ref_no: {
        type: DataTypes.INTEGER.UNSIGNED,
        allowNull: true,
        references: {
          model: "jobfms_quotations",
          key: "quotation_ref_no",
        },
        onUpdate: "CASCADE",
        onDelete: "SET NULL",
      },
      production_stage: {
        type: DataTypes.ENUM(
          "printing",
          "binding",
          "quality_check",
          "packaging",
          "ready_to_dispatch",
          "out_for_delivery"
        ),
        allowNull: true,
        defaultValue: null,
        comment: "Sub-stage within in_production. NULL when status is not in_production.",
      },
      production_stage_started_at: {
        type: DataTypes.DATE,
        allowNull: true,
        comment: "Timestamp when the current production_stage began. Used for stage-duration reports.",
      },

      is_on_hold: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
        comment: "True while the job has an open row in jobfms_job_holds. Changed only by hold / unhold / cancel.",
      },

      is_deadline_blocked: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
        comment: "True while the job has an open row in jobfms_deadline_blocks. Changed only by the deadline sweep / set new date / unhold / cancel.",
      },

      rework_round: {
        type: DataTypes.SMALLINT.UNSIGNED,
        allowNull: false,
        defaultValue: 0,
        comment: "Quality Check send-backs so far. 0 = original work; +1 each time QC sends the job back.",
      },

      delivered_at: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      bill_created: {
        type: DataTypes.ENUM("no", "yes", "complimentary"),
        allowNull: false,
        defaultValue: "no",
        comment: "no=unbilled, yes=billed, complimentary=no charge",
      },
      bill_type: {
        type: DataTypes.ENUM("GST Bill", "Bill of Supply"),
        allowNull: true,
        defaultValue: null,
        comment: "Required when bill_created=yes. NULL for no/complimentary.",
      },
      bill_created_at: {
        type: DataTypes.DATE,
        allowNull: true,
        comment: "Timestamp when accountant created the bill.",
      },
      bill_created_by_id: {
        type: DataTypes.UUID,
        allowNull: true,
        comment: "User ID of the accountant who created the bill.",
      },
      delivery_persons_name: {
        type: DataTypes.STRING(500),
        allowNull: true,
        comment: "Captured when entering out_for_delivery (shipment only).",
      },

    },
    {
      tableName: "jobfms_job_cards",
      underscored: true,
      indexes: [
        // 🔍 SEARCH Fields
        { fields: ["client_name"] },
        { fields: ["order_handled_by"] },
        { name: "idx_jc_handled_by_id_status", fields: ["order_handled_by_id", "status"] },
        { name: "idx_jc_created_by_id", fields: ["created_by_id"] },
        { fields: ["contact_number"] },
        { fields: ["email_id"] },

        // 🎛 FILTERS Fields
        { fields: ["order_type"] },
        { fields: ["execution_location"] },
        { fields: ["payment_status"] },
        { fields: ["is_direct_to_production"] },
        { fields: ["bill_created"] },
        { fields: ["bill_type"] },

        // ── Date range filter ──────────────────────────────────────────────
        { fields: ["delivery_date"] },

        // ── Main composite index ───────────────────────────────────────────
        // Covers: WHERE status = ? AND production_stage = ? ORDER BY created_at DESC
        // Leftmost prefix also covers: WHERE status = ? alone
        // and: WHERE status = ? AND production_stage = ? alone
        // Replaces the three separate indexes that caused index_merge + filesort.
        {
          name: "idx_status_stage_created",
          fields: ["status", "production_stage", "created_at"],
        },
      ],
    }
  );

  // Auto-generation
  JobCard.addHook("beforeCreate", async (job) => {
    if (!job.job_no) {
      const latest = await JobCard.findOne({
        order: [["job_no", "DESC"]],
      });
      const nextNo = latest ? Number(latest.job_no) + 1 : 10870;
      job.job_no = nextNo;
    }
  });

  JobCard.addHook("beforeSave", (job) => {
    if (job.status !== "in_production" && job.production_stage !== null) {
      job.production_stage = null;
      job.production_stage_started_at = null;
    }
  });


  // Paid-on date — one place for every screen that changes payment_status
  // (job card create/edit, Accounts payment, Complimentary bill):
  //  • becomes "Paid"        → paid_at = now
  //  • stays "Paid"          → paid_at unchanged (e.g. only mode_of_payment edited)
  //  • leaves "Paid"         → paid_at = null
  // Runs on create and on instance save/update. JobCard.update() (static) does
  // NOT run it, so payment_status must never be changed with a static update.
  JobCard.addHook("beforeSave", (job) => {
    if (!job.isNewRecord && !job.changed("payment_status")) return;

    if (job.payment_status === "Paid") {
      if (job.isNewRecord || job.previous("payment_status") !== "Paid") {
        job.paid_at = new Date();
      }
    } else {
      job.paid_at = null;
    }
  });

  // Automatically create/update client record when a JobCard is created
  JobCard.addHook("afterCreate", async (job, options) => {
    const { ClientDetails } = sequelize.models;
    const transaction = options.transaction;

    let client = await ClientDetails.findOne({
      where: { client_name: job.client_name },
      transaction,
    });

    if (!client) {
      await ClientDetails.create(
        {
          client_name: job.client_name,
          client_type: job.client_type,
          address: job.address,
          contact_number: job.contact_number,
          email_id: job.email_id,
          total_jobs: 1,
        },
        { transaction }
      );
    } else {
      client.set({
        client_type: job.client_type,
        address: job.address,
        contact_number: job.contact_number,
        email_id: job.email_id,
        total_jobs: client.total_jobs + 1,
      });
      await client.save({ transaction });
    }
  });

  // Association via client_name
  JobCard.associate = (models) => {
    JobCard.belongsTo(models.ClientDetails, {
      foreignKey: "client_name",
      targetKey: "client_name",
      as: "client",
    });

    JobCard.hasMany(models.JobItem, {
      as: "items",
      foreignKey: "job_no",
      onDelete: "CASCADE",
    });

    JobCard.hasMany(models.JobAssignment, {
      as: "assignments",
      foreignKey: "job_no",
      onDelete: "CASCADE",
    });

    JobCard.belongsTo(models.Quotation, {
      foreignKey: "quotation_ref_no",
      as: "quotation",
    });

    JobCard.hasOne(models.JobCosting, {
      as: "costing",
      foreignKey: "job_card_id",
    });

    JobCard.hasMany(models.JobProductionStageWorker, {
      as: "stageWorkers",
      foreignKey: "job_no",
      onDelete: "CASCADE",
    });

  };

  return JobCard;
};
