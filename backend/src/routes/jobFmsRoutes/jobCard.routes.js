import express from "express";
import {
    createJobCard,
    getAllJobCards,
    getJobCardByJobNo,
    updateJobCard,
    // deleteJobCard,
    getEnquiryForItems,
    cancelJobCard,
    getJobCardForFormLoad
} from "../../controllers/jobFmsController/jobCard.controller.js";

import { downloadJobCard } from "../../controllers/jobFmsController/jobcardDownload.controller.js";
import { requireDepartment } from "../../middlewares/authorize.js";

import { blockIfOnHold } from "../../middlewares/jobHoldGuard.js";
import {
  holdJobCard,
  unholdJobCard,
  getJobHolds,
} from "../../controllers/jobFmsController/jobHold.controller.js";

const router = express.Router();


// Only CRM writes job cards (create, edit incl. Direct to Production / back to
// Coordinator Review, cancel). Viewing and downloading stay open to everyone.
router.post("/", requireDepartment("CRM"), createJobCard);

router.get("/", getAllJobCards);
router.get("/:job_no", getJobCardByJobNo);
// A job on hold cannot be edited (only unheld or cancelled)
router.put("/:job_no", requireDepartment("CRM"), blockIfOnHold(), updateJobCard);
// router.delete("/:job_no", deleteJobCard);
router.patch("/:job_no/cancel", requireDepartment("CRM"), cancelJobCard);


// Hold / unhold: any CRM. Every hold of a job can be read by everyone.
router.post("/:job_no/hold", requireDepartment("CRM"), holdJobCard);
router.post("/:job_no/unhold", requireDepartment("CRM"), unholdJobCard);
router.get("/:job_no/holds", getJobHolds);


router.get("/:job_no/form-load", getJobCardForFormLoad);
router.get("/:job_no/download-card", downloadJobCard);


// list the enquiry for items:
router.get("/enquiry/items", getEnquiryForItems);

export default router;