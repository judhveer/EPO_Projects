
import express from "express";
import {
  designerStartTask,
  designerEndTask,
  setEstimatedTime,
  getAllJobsForDesginer,
  designerPauseTask,
  designerResumeTask,
  getMyOpenJobs
} from "../../controllers/jobFmsController/designer.controller.js";

import {
  getAvailableDesigners,
  getOutgoingRequests,
  getIncomingRequests,
  getBadgeCount,
  createTransferRequest,
  cancelTransferRequest,
  acceptTransferRequest,
  rejectTransferRequest,
  dismissTransferNotification,
  cancelRequestsAndStart,
} from "../../controllers/jobFmsController/designerTransfer.controller.js";

import { requireDepartment } from "../../middlewares/authorize.js";



const router = express.Router();

// ── Job data ──────────────────────────────────────────────────────────
router.get("/jobs", getAllJobsForDesginer);

router.get("/my-open-jobs", getMyOpenJobs);

// ── Transfer request reads ─────────────────────────────────────────────
// Declared before /:job_no routes as a convention — no actual collision
// risk since these are GET and the parameterised routes are PATCH,
// but ordering specific paths before params is cleaner to read.
router.get("/available-designers",            getAvailableDesigners);
router.get("/transfer-requests/outgoing",     getOutgoingRequests);
router.get("/transfer-requests/incoming",     getIncomingRequests);
router.get("/transfer-requests/badge-count",  getBadgeCount);

// ── Transfer — mutations ──────────────────────────────────────────────
// Specific transfer-request paths must come BEFORE /:job_no paths
// to prevent Express matching "transfer-requests" as a job_no param.
// Only Designer-department users do design work (transfers, estimated time,
// start / pause / resume / end). Reading job lists stays open.
const designerOnly = requireDepartment("Designer");

router.post(  "/transfer-requests",                    designerOnly, createTransferRequest);
router.delete("/transfer-requests/:request_id",        designerOnly, cancelTransferRequest);
router.patch( "/transfer-requests/:request_id/accept", designerOnly, acceptTransferRequest);
router.patch( "/transfer-requests/:request_id/reject", designerOnly, rejectTransferRequest);
router.patch( "/transfer-requests/:request_id/dismiss", designerOnly, dismissTransferNotification);

// ── Job actions ───────────────────────────────────────────────────────
router.patch("/set-estimated-time", designerOnly, setEstimatedTime);
router.patch("/:job_no/start", designerOnly, designerStartTask);
router.patch("/:job_no/pause", designerOnly, designerPauseTask);
router.patch("/:job_no/resume", designerOnly, designerResumeTask);
router.patch("/:job_no/end", designerOnly, designerEndTask);
router.patch("/:job_no/cancel-requests-and-start", designerOnly, cancelRequestsAndStart);


export default router;
