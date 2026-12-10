import express from "express";
import {
getAllJobsForProcessCoordinator,
assignDesigner,
getDesignerStatus, 
coordinatorSetEstimatedTime,
previewDesignerRanking
} from "../../controllers/jobFmsController/processCoordinator.controller.js";
import { requireDepartment } from "../../middlewares/authorize.js";

const router = express.Router();

router.get("/jobs", getAllJobsForProcessCoordinator);
// Only the Process Coordinator assigns designers by hand and overrides the
// estimated time. Viewing (jobs, designer status, ranking) stays open.
router.patch("/:job_no/assign", requireDepartment("Process Coordinator"), assignDesigner);
router.patch("/:job_no/set-estimated-time", requireDepartment("Process Coordinator"), coordinatorSetEstimatedTime);
router.get("/designers/status", getDesignerStatus);
router.get("/designers/ranking", previewDesignerRanking);

export default router;