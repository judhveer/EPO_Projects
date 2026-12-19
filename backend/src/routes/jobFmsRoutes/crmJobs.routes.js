import express from "express";

import {
  getAllJobsForCRM,
  sendToClient,
  approveJobByClient,
  clientChanges
} from "../../controllers/jobFmsController/crm.controller.js";
import { blockIfOnHold } from "../../middlewares/jobHoldGuard.js";
import { requireDepartment } from "../../middlewares/authorize.js";

const router = express.Router();

router.get("/jobs", getAllJobsForCRM);
// Approval steps: CRM only (no Boss/Admin bypass — MIS role lock; the CRM
// chooses the redesign reason). They are work on the job → blocked while it
// is on hold or blocked for a passed delivery date.
const crmOnly = requireDepartment("CRM");
router.patch("/:job_no/sent-to-client", crmOnly, blockIfOnHold(), sendToClient);
router.patch("/:job_no/approved", crmOnly, blockIfOnHold(), approveJobByClient);
router.patch("/:job_no/client-changes", crmOnly, blockIfOnHold(), clientChanges);

export default router;