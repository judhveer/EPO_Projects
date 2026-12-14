import express from "express";

import {
  getAllJobsForCRM,
  sendToClient,
  approveJobByClient,
  clientChanges
} from "../../controllers/jobFmsController/crm.controller.js";
import { blockIfOnHold } from "../../middlewares/jobHoldGuard.js";

const router = express.Router();

router.get("/jobs", getAllJobsForCRM);
// Approval steps are work on the job → blocked while it is on hold
router.patch("/:job_no/sent-to-client", blockIfOnHold(), sendToClient);
router.patch("/:job_no/approved", blockIfOnHold(), approveJobByClient);
router.patch("/:job_no/client-changes", blockIfOnHold(), clientChanges);

export default router;