// associations/jobFmsAssociations.js
export default function associateJobFmsModels(models) {
  const {
    User,
    JobCard,
    JobItem,
    JobAssignment,
    ClientApproval,
    ProductionRecord,
    Notification,
    StageTracking,
    ActivityLog,
    ClientDetails,
    ItemMaster,
    Quotation,
    JobCosting,
    BindingMaster,
    PaperMaster,
    SizeMaster,
    WideFormatMaterial,
    JobItemCosting,
    JobProductionStageWorker,
    DeliveryAssignment,
    DesignerTransferRequest,
    DeliveryDateHistory,
    JobHold,
    DeadlineBlock,
    RedesignAppeal,
    ClientCollection,
    MisJobStageBudget,
    MisScoreEvent,
    MisScoreEventRevision,
    MisBonusEvent,
    // ProductionWorkerMaster removed — table dropped, workers are now Users
  } = models;

  // 🔗 JobCard ↔ JobItem
  JobCard.hasMany(JobItem, {
    as: "items",
    foreignKey: "job_no",
    onDelete: "CASCADE",
  });
  JobItem.belongsTo(JobCard, { as: "jobCard", foreignKey: "job_no" });

  JobCard.hasMany(DesignerTransferRequest, {
    as: "transferRequests",
    foreignKey: "job_no",
    onDelete: "CASCADE",
  });

  // 🔗 JobItem ↔ ItemMaster
  ItemMaster.hasMany(JobItem, {
    as: "jobItems",
    foreignKey: "item_master_id",
  });
  JobItem.belongsTo(ItemMaster, {
    as: "itemMaster",
    foreignKey: "item_master_id",
  });

  // 🔗 JobItem ↔ PaperMaster (selected paper)
  JobItem.belongsTo(PaperMaster, {
    as: "selectedPaper",
    foreignKey: "selected_paper_id",
  });

  // 🔗 JobItem ↔ WideFormatMaterial
  JobItem.belongsTo(WideFormatMaterial, {
    as: "selectedWideMaterial",
    foreignKey: "selected_wide_material_id",
  });
  WideFormatMaterial.hasMany(JobItem, {
    as: "jobItems",
    foreignKey: "selected_wide_material_id",
  });

  // 🔗 JobItem ↔ PaperMaster (selected cover paper)
  JobItem.belongsTo(PaperMaster, {
    as: "selectedCoverPaper",
    foreignKey: "selected_cover_paper_id",
  });

  // 🔗 JobCard ↔ JobAssignment
  JobCard.hasMany(JobAssignment, {
    as: "assignments",
    foreignKey: "job_no",
    onDelete: "CASCADE",
  });
  JobAssignment.belongsTo(JobCard, { as: "jobCard", foreignKey: "job_no" });

  // 🔗 JobAssignment ↔ User
  JobAssignment.belongsTo(User, {
    as: "designer",
    foreignKey: "designer_id",
  });
  JobAssignment.belongsTo(User, {
    as: "assignedBy",
    foreignKey: "assigned_by_id",
  });

  JobAssignment.hasMany(DesignerTransferRequest, {
    as: "transferRequests",
    foreignKey: "assignment_id",
    onDelete: "CASCADE",
  });

  // 🔗 DesignerTransferRequest ↔ JobCard
  DesignerTransferRequest.belongsTo(JobCard, {
    as: "jobCard",
    foreignKey: "job_no",
  });

  // 🔗 DesignerTransferRequest ↔ JobAssignment
  DesignerTransferRequest.belongsTo(JobAssignment, {
    as: "assignment",
    foreignKey: "assignment_id",
  });

  // 🔗 DesignerTransferRequest ↔ User (requester)
  DesignerTransferRequest.belongsTo(User, {
    as: "fromDesigner",
    foreignKey: "from_designer_id",
  });

  // 🔗 DesignerTransferRequest ↔ User (recipient)
  DesignerTransferRequest.belongsTo(User, {
    as: "toDesigner",
    foreignKey: "to_designer_id",
  });

  // 🔗 ClientApproval
  if (ClientApproval) {
    JobCard.hasMany(ClientApproval, {
      as: "clientApprovals",
      foreignKey: "job_no",
      onDelete: "CASCADE",
    });
    ClientApproval.belongsTo(JobCard, {
      as: "jobCard",
      foreignKey: "job_no",
    });
    ClientApproval.belongsTo(User, {
      as: "handledBy",
      foreignKey: "handled_by_id",
    });
    // Redesign reason (designer who gets the minus, CRM who chose the reason)
    ClientApproval.belongsTo(User, { as: "redesignDesigner", foreignKey: "redesign_designer_id", onDelete: "RESTRICT", onUpdate: "CASCADE" });
    ClientApproval.belongsTo(User, { as: "redesignMarkedBy", foreignKey: "redesign_marked_by_id", onDelete: "RESTRICT", onUpdate: "CASCADE" });
  }

  // 🔗 RedesignAppeal (history is kept forever → RESTRICT, never cascade)
  if (RedesignAppeal) {
    ClientApproval.hasOne(RedesignAppeal, {
      as: "appeal",
      foreignKey: "client_approval_id",
      onDelete: "RESTRICT",
      onUpdate: "CASCADE",
    });
    RedesignAppeal.belongsTo(ClientApproval, {
      as: "clientApproval",
      foreignKey: "client_approval_id",
      onDelete: "RESTRICT",
      onUpdate: "CASCADE",
    });
    RedesignAppeal.belongsTo(JobCard, { as: "jobCard", foreignKey: "job_no", onDelete: "RESTRICT", onUpdate: "CASCADE" });
    RedesignAppeal.belongsTo(User, { as: "designer", foreignKey: "designer_id", onDelete: "RESTRICT", onUpdate: "CASCADE" });
    RedesignAppeal.belongsTo(User, { as: "decidedBy", foreignKey: "decided_by_id", onDelete: "RESTRICT", onUpdate: "CASCADE" });
  }

  // 🔗 ClientCollection (history is kept forever → RESTRICT, never cascade)
  if (ClientCollection) {
    JobCard.hasMany(ClientCollection, {
      as: "clientCollections",
      foreignKey: "job_no",
      onDelete: "RESTRICT",
      onUpdate: "CASCADE",
    });
    ClientCollection.belongsTo(JobCard, { as: "jobCard", foreignKey: "job_no", onDelete: "RESTRICT", onUpdate: "CASCADE" });
    ClientCollection.belongsTo(User, { as: "recordedBy", foreignKey: "recorded_by_id", onDelete: "RESTRICT", onUpdate: "CASCADE" });
  }

  // 🔗 MIS stage budgets (written only by the MIS sweep; kept forever)
  if (MisJobStageBudget) {
    JobCard.hasMany(MisJobStageBudget, { as: "misStageBudgets", foreignKey: "job_no", onDelete: "RESTRICT", onUpdate: "CASCADE" });
    MisJobStageBudget.belongsTo(JobCard, { as: "jobCard", foreignKey: "job_no", onDelete: "RESTRICT", onUpdate: "CASCADE" });
  }

  // 🔗 MIS score ledger (written only by the MIS ledger service; kept forever)
  if (MisScoreEvent) {
    MisScoreEvent.belongsTo(User, { as: "user", foreignKey: "user_id", onDelete: "RESTRICT", onUpdate: "CASCADE" });
    MisScoreEvent.belongsTo(User, { as: "voidedBy", foreignKey: "voided_by_id", onDelete: "RESTRICT", onUpdate: "CASCADE" });
    MisScoreEvent.belongsTo(JobCard, { as: "jobCard", foreignKey: "job_no", onDelete: "RESTRICT", onUpdate: "CASCADE" });
    JobCard.hasMany(MisScoreEvent, { as: "misScoreEvents", foreignKey: "job_no", onDelete: "RESTRICT", onUpdate: "CASCADE" });
  }
  if (MisScoreEventRevision) {
    MisScoreEvent.hasMany(MisScoreEventRevision, { as: "revisions", foreignKey: "score_event_id", onDelete: "RESTRICT", onUpdate: "CASCADE" });
    MisScoreEventRevision.belongsTo(MisScoreEvent, { as: "scoreEvent", foreignKey: "score_event_id", onDelete: "RESTRICT", onUpdate: "CASCADE" });
    MisScoreEventRevision.belongsTo(User, { as: "changedBy", foreignKey: "changed_by_id", onDelete: "RESTRICT", onUpdate: "CASCADE" });
  }
  // 🔗 MIS bonus points (written only by the MIS bonus ledger service; kept forever)
  if (MisBonusEvent) {
    MisBonusEvent.belongsTo(User, { as: "user", foreignKey: "user_id", onDelete: "RESTRICT", onUpdate: "CASCADE" });
    MisBonusEvent.belongsTo(JobCard, { as: "jobCard", foreignKey: "job_no", onDelete: "RESTRICT", onUpdate: "CASCADE" });
    JobCard.hasMany(MisBonusEvent, { as: "misBonusEvents", foreignKey: "job_no", onDelete: "RESTRICT", onUpdate: "CASCADE" });
  }

  // 🔗 ProductionRecord
  if (ProductionRecord) {
    JobCard.hasOne(ProductionRecord, {
      as: "production",
      foreignKey: "job_no",
      onDelete: "CASCADE",
    });
    ProductionRecord.belongsTo(JobCard, {
      as: "jobCard",
      foreignKey: "job_no",
    });
    ProductionRecord.belongsTo(User, {
      as: "producedBy",
      foreignKey: "produced_by_id",
    });
  }


  // 🔗 StageTracking
  if (StageTracking) {
    JobCard.hasMany(StageTracking, {
      as: "stages",
      foreignKey: "job_no",
      onDelete: "CASCADE",
    });
    StageTracking.belongsTo(JobCard, {
      as: "jobCard",
      foreignKey: "job_no",
    });
    StageTracking.belongsTo(User, {
      as: "performedBy",
      foreignKey: "performed_by_id",
    });
  }

  // 🔗 DeliveryDateHistory (history is kept forever → RESTRICT, never cascade)
  if (DeliveryDateHistory) {
    JobCard.hasMany(DeliveryDateHistory, {
      as: "deliveryDateHistory",
      foreignKey: "job_no",
      onDelete: "RESTRICT",
      onUpdate: "CASCADE",
    });
    DeliveryDateHistory.belongsTo(JobCard, {
      as: "jobCard",
      foreignKey: "job_no",
      onDelete: "RESTRICT",
      onUpdate: "CASCADE",
    });
    DeliveryDateHistory.belongsTo(User, {
      as: "changedBy",
      foreignKey: "changed_by_id",
      onDelete: "RESTRICT",
      onUpdate: "CASCADE",
    });
  }

  // 🔗 JobHold (history is kept forever → RESTRICT, never cascade)
  if (JobHold) {
    JobCard.hasMany(JobHold, {
      as: "holds",
      foreignKey: "job_no",
      onDelete: "RESTRICT",
      onUpdate: "CASCADE",
    });
    JobHold.belongsTo(JobCard, {
      as: "jobCard",
      foreignKey: "job_no",
      onDelete: "RESTRICT",
      onUpdate: "CASCADE",
    });
    JobHold.belongsTo(User, { as: "heldBy", foreignKey: "held_by_id", onDelete: "RESTRICT", onUpdate: "CASCADE" });
    JobHold.belongsTo(User, { as: "unheldBy", foreignKey: "unheld_by_id", onDelete: "RESTRICT", onUpdate: "CASCADE" });
  }

  // 🔗 DeadlineBlock (history is kept forever → RESTRICT, never cascade)
  if (DeadlineBlock) {
    JobCard.hasMany(DeadlineBlock, {
      as: "deadlineBlocks",
      foreignKey: "job_no",
      onDelete: "RESTRICT",
      onUpdate: "CASCADE",
    });
    DeadlineBlock.belongsTo(JobCard, {
      as: "jobCard",
      foreignKey: "job_no",
      onDelete: "RESTRICT",
      onUpdate: "CASCADE",
    });
    DeadlineBlock.belongsTo(User, { as: "clearedBy", foreignKey: "cleared_by_id", onDelete: "RESTRICT", onUpdate: "CASCADE" });
  }




  // 🔗 ActivityLog
  if (ActivityLog) {
    JobCard.hasMany(ActivityLog, {
      as: "activities",
      foreignKey: "job_no",
      onDelete: "CASCADE",
    });
    ActivityLog.belongsTo(JobCard, {
      as: "jobCard",
      foreignKey: "job_no",
    });
    ActivityLog.belongsTo(User, {
      as: "performedBy",
      foreignKey: "performed_by_id",
    });
  }

  // 🔗 Notification
  if (Notification) {
    Notification.belongsTo(User, { as: "user", foreignKey: "user_id" });
  }

  // 🔗 JobItem ↔ JobItemCosting
  JobItem.hasOne(models.JobItemCosting, {
    as: "costing",
    foreignKey: "job_item_id",
    onDelete: "CASCADE",
  });

  // 🔗 JobProductionStageWorker
  if (JobProductionStageWorker) {
    JobCard.hasMany(JobProductionStageWorker, {
      as: "stageWorkers",
      foreignKey: "job_no",
      onDelete: "CASCADE",
    });
    JobProductionStageWorker.belongsTo(JobCard, {
      as: "jobCard",
      foreignKey: "job_no",
    });
    // Coordinator who recorded/created the assignment
    JobProductionStageWorker.belongsTo(User, {
      as: "recorder",
      foreignKey: "recorded_by_id",
    });
    // The floor worker assigned to this stage (was ProductionWorkerMaster, now User)
    JobProductionStageWorker.belongsTo(User, {
      as: "worker",
      foreignKey: "worker_id",
    });
    // Coordinator who force-completed a stuck assignment
    JobProductionStageWorker.belongsTo(User, {
      as: "forceCompletedBy",
      foreignKey: "force_completed_by_id",
    });
  }

  // 🔗 DeliveryAssignment
  if (DeliveryAssignment) {
    JobCard.hasMany(DeliveryAssignment, {
      as: "deliveryAssignments",
      foreignKey: "job_no",
      onDelete: "CASCADE",
    });
    DeliveryAssignment.belongsTo(JobCard, {
      foreignKey: "job_no",
      as: "jobCard",
    });
    // Delivery worker (was ProductionWorkerMaster, now User)
    DeliveryAssignment.belongsTo(User, {
      foreignKey: "worker_id",
      as: "worker",
    });
    DeliveryAssignment.belongsTo(User, {
      foreignKey: "assigned_by_id",
      as: "assignedBy",
    });
    DeliveryAssignment.belongsTo(User, {
      foreignKey: "overridden_by_id",
      as: "overriddenBy",
    });
  }
}










