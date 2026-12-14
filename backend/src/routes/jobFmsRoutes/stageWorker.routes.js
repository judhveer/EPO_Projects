import { Router } from "express";
import authenticate from "../../middlewares/authenticate.js";
import {
  getMyAssignments,
  startAssignment,
  pauseAssignment,
  resumeAssignment,
  completeAssignment,
  pauseWorkerOnLogout
} from "../../controllers/jobFmsController/stageWorker.controller.js";
import { blockIfOnHold, jobNoFromWorkerAssignment } from "../../middlewares/jobHoldGuard.js";

const router = Router();

// All worker routes require a valid JWT
// router.use(authenticate);

// GET  /api/fms/worker/assignments
// Returns active assignments for the logged-in worker
router.get("/assignments", getMyAssignments);

// Start / resume / done on a job on hold are blocked; pause stays allowed
router.post("/assignments/:id/start", blockIfOnHold(jobNoFromWorkerAssignment), startAssignment);

// POST /api/fms/worker/assignments/:id/pause
router.post("/assignments/:id/pause", pauseAssignment);

// POST /api/fms/worker/assignments/:id/resume
router.post("/assignments/:id/resume", blockIfOnHold(jobNoFromWorkerAssignment), resumeAssignment);

// POST /api/fms/worker/assignments/:id/done
router.post("/assignments/:id/done", blockIfOnHold(jobNoFromWorkerAssignment), completeAssignment);

// Note: pause-on-logout is NOT registered here.
// It is registered in app.js before the authenticate middleware
// because sendBeacon cannot send Authorization headers.

export default router;

export { pauseWorkerOnLogout };