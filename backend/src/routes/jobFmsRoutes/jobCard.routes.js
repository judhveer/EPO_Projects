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

const router = express.Router();


// Only CRM writes job cards (create, edit incl. Direct to Production / back to
// Coordinator Review, cancel). Viewing and downloading stay open to everyone.
router.post("/", requireDepartment("CRM"), createJobCard);

router.get("/", getAllJobCards);
router.get("/:job_no", getJobCardByJobNo);
router.put("/:job_no", requireDepartment("CRM"), updateJobCard);
// router.delete("/:job_no", deleteJobCard);
router.patch("/:job_no/cancel", requireDepartment("CRM"), cancelJobCard);
router.get("/:job_no/form-load", getJobCardForFormLoad);
router.get("/:job_no/download-card", downloadJobCard);


// list the enquiry for items:
router.get("/enquiry/items", getEnquiryForItems);

export default router;