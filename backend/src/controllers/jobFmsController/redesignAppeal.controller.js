import {
  fileRedesignAppeal,
  decideRedesignAppeal,
  listMyRedesignMistakes,
  listAllRedesignAppeals,
} from "../../services/jobFms/redesignAppeal.service.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const sendError = (res, err, fallback) => {
  if (err.statusCode) return res.status(err.statusCode).json({ message: err.message });
  console.error(fallback, err);
  return res.status(500).json({ message: fallback });
};

/** GET /api/fms/redesign-appeals/mine — the designer's "designer mistake" rounds (Designer only) */
export const getMyRedesignMistakes = async (req, res) => {
  try {
    const rounds = await listMyRedesignMistakes(req.user.id);
    return res.json({ rounds });
  } catch (err) {
    return sendError(res, err, "Failed to load your redesign mistakes.");
  }
};

/** POST /api/fms/redesign-appeals — body { client_approval_id, appeal_text } (Designer only) */
export const createRedesignAppeal = async (req, res) => {
  const clientApprovalId = req.body?.client_approval_id;
  if (typeof clientApprovalId !== "string" || !UUID_RE.test(clientApprovalId)) {
    return res.status(400).json({ message: "Invalid redesign round." });
  }
  try {
    const appeal = await fileRedesignAppeal({
      clientApprovalId,
      appealText: req.body?.appeal_text,
      user: req.user,
    });
    return res.status(201).json({ message: "Your appeal was sent to Sir.", appeal });
  } catch (err) {
    return sendError(res, err, "Failed to file the appeal.");
  }
};

/** GET /api/fms/redesign-appeals — pending + decided appeals (Boss only) */
export const getRedesignAppeals = async (req, res) => {
  try {
    const { pending, decided } = await listAllRedesignAppeals();
    return res.json({ pending, decided });
  } catch (err) {
    return sendError(res, err, "Failed to load the redesign appeals.");
  }
};

/** PATCH /api/fms/redesign-appeals/:id/decide — body { decision: "accepted"|"rejected", note? } (Boss only) */
export const decideRedesignAppealHandler = async (req, res) => {
  if (!UUID_RE.test(req.params.id || "")) {
    return res.status(400).json({ message: "Invalid appeal." });
  }
  try {
    const appeal = await decideRedesignAppeal({
      appealId: req.params.id,
      decision: req.body?.decision,
      note: req.body?.note,
      user: req.user,
    });
    return res.json({
      message: appeal.status === "accepted" ? "Appeal accepted. The minus is removed." : "Appeal rejected. The minus stays.",
      appeal,
    });
  } catch (err) {
    return sendError(res, err, "Failed to decide the appeal.");
  }
};