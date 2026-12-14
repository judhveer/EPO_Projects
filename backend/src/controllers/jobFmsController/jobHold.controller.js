import db from "../../models/index.js";
import { holdJob, unholdJob } from "../../services/jobFms/jobHold.service.js";

const { JobHold, User } = db;

const parseJobNo = (value) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

const sendError = (res, err, fallback) => {
  if (err.statusCode) return res.status(err.statusCode).json({ message: err.message });
  console.error(fallback, err);
  return res.status(500).json({ message: fallback });
};

/** POST /api/fms/jobcards/:job_no/hold   body: { reason } — CRM only (route guard) */
export const holdJobCard = async (req, res) => {
  const jobNo = parseJobNo(req.params.job_no);
  if (!jobNo) return res.status(400).json({ message: "Invalid job number." });
  try {
    const { hold, timersPaused } = await holdJob({ jobNo, reason: req.body?.reason, user: req.user });
    return res.json({
      message: `Job #${jobNo} is on hold.`,
      hold: { hold_no: hold.hold_no, reason: hold.reason, held_at: hold.held_at },
      timers_paused: timersPaused,
    });
  } catch (err) {
    return sendError(res, err, "Failed to put the job on hold.");
  }
};

/** POST /api/fms/jobcards/:job_no/unhold   body: { new_delivery_date? } — CRM only (route guard) */
export const unholdJobCard = async (req, res) => {
  const jobNo = parseJobNo(req.params.job_no);
  if (!jobNo) return res.status(400).json({ message: "Invalid job number." });
  try {
    const { newDeliveryDate } = await unholdJob({
      jobNo,
      newDeliveryDate: req.body?.new_delivery_date ?? null,
      user: req.user,
    });
    return res.json({
      message: `Job #${jobNo} is off hold.`,
      new_delivery_date: newDeliveryDate,
    });
  } catch (err) {
    return sendError(res, err, "Failed to take the job off hold.");
  }
};

/** GET /api/fms/jobcards/:job_no/holds — every hold of the job, newest first (open to all) */
export const getJobHolds = async (req, res) => {
  const jobNo = parseJobNo(req.params.job_no);
  if (!jobNo) return res.status(400).json({ message: "Invalid job number." });
  try {
    const holds = await JobHold.findAll({
      where: { job_no: jobNo },
      order: [["hold_no", "DESC"]],
      include: [
        { model: User, as: "heldBy", attributes: ["id", "username"] },
        { model: User, as: "unheldBy", attributes: ["id", "username"] },
      ],
    });
    return res.json({ holds });
  } catch (err) {
    return sendError(res, err, "Failed to load the job's holds.");
  }
};