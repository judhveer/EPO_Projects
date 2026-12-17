import db from "../../models/index.js";
import { setNewDeliveryDateAfterDeadline } from "../../services/jobFms/deadlineBlock.service.js";

const { DeadlineBlock, User } = db;

const parseJobNo = (value) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

const sendError = (res, err, fallback) => {
  if (err.statusCode) return res.status(err.statusCode).json({ message: err.message });
  console.error(fallback, err);
  return res.status(500).json({ message: fallback });
};

/**
 * POST /api/fms/jobcards/:job_no/set-new-delivery-date
 * body: { new_delivery_date: "YYYY-MM-DDTHH:mm" } — CRM only (route guard)
 */
export const setNewDeliveryDate = async (req, res) => {
  const jobNo = parseJobNo(req.params.job_no);
  if (!jobNo) return res.status(400).json({ message: "Invalid job number." });
  try {
    const { newDeliveryDate } = await setNewDeliveryDateAfterDeadline({
      jobNo,
      newDeliveryDate: req.body?.new_delivery_date ?? null,
      user: req.user,
    });
    return res.json({
      message: `Job #${jobNo} has a new delivery date. Work can continue.`,
      new_delivery_date: newDeliveryDate,
    });
  } catch (err) {
    return sendError(res, err, "Failed to set the new delivery date.");
  }
};

/** GET /api/fms/jobcards/:job_no/deadline-blocks — every block of the job, newest first (open to all) */
export const getDeadlineBlocks = async (req, res) => {
  const jobNo = parseJobNo(req.params.job_no);
  if (!jobNo) return res.status(400).json({ message: "Invalid job number." });
  try {
    const blocks = await DeadlineBlock.findAll({
      where: { job_no: jobNo },
      order: [["block_no", "DESC"]],
      include: [{ model: User, as: "clearedBy", attributes: ["id", "username"] }],
    });
    return res.json({ blocks });
  } catch (err) {
    return sendError(res, err, "Failed to load the job's deadline blocks.");
  }
};