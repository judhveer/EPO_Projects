import express from "express";
import { requireDepartment, requireRole } from "../../middlewares/authorize.js";
import {
  getMyRedesignMistakes,
  createRedesignAppeal,
  getRedesignAppeals,
  decideRedesignAppealHandler,
} from "../../controllers/jobFmsController/redesignAppeal.controller.js";

const router = express.Router();

const designerOnly = requireDepartment("Designer");
const bossOnly = requireRole("BOSS");

// Designer: own "designer mistake" rounds, and appealing one of them
router.get("/mine", designerOnly, getMyRedesignMistakes);
router.post("/", designerOnly, createRedesignAppeal);

// Sir (BOSS role) only: every appeal, and the decision
router.get("/", bossOnly, getRedesignAppeals);
router.patch("/:id/decide", bossOnly, decideRedesignAppealHandler);

export default router;