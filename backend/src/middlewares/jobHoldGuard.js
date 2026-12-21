import db from "../models/index.js";
import { getHoldBlockMessage } from "../services/jobFms/jobHold.service.js";
import { getDeadlineBlockMessage } from "../services/jobFms/deadlineBlock.service.js";

// While a job is on hold, or blocked because its delivery date passed, nobody
// can work on it (approved MIS rules). These helpers find the job number of a
// request; blockIfOnHold() answers 409 with the reason when that job is on hold
// or blocked. Pausing, cancelling, billing, payment, delivery confirmation and
// every read stay allowed, so they do not use this guard.

export const jobNoFromParam = (req) => req.params?.job_no;
export const jobNoFromBody = (req) => req.body?.job_no;

export const jobNoFromWorkerAssignment = async (req) => {
    const row = await db.JobProductionStageWorker.findByPk(req.params?.id, { attributes: ["job_no"] });
    return row?.job_no;
};

export const jobNoFromTransferRequest = async (req) => {
    const row = await db.DesignerTransferRequest.findByPk(req.params?.request_id, { attributes: ["job_no"] });
    return row?.job_no;
};

// options.allowDeadlineBlocked: let the action through when the job is only
// blocked for a passed delivery date (a hold still blocks). Used for the client
// collecting the job at Ready to Dispatch — delivery is allowed while blocked.
export function blockIfOnHold(resolveJobNo = jobNoFromParam, { allowDeadlineBlocked = false } = {}) {
    return async (req, res, next) => {
        try {
            const jobNo = await resolveJobNo(req);
            // No job found here → let the action answer (400 / 404) itself
            if (jobNo === undefined || jobNo === null || jobNo === "") return next();

            const holdMessage = await getHoldBlockMessage(jobNo);
            if (holdMessage) {
                return res.status(409).json({ message: holdMessage, on_hold: true, status: false, data: null });
            }

            if (allowDeadlineBlocked) return next();

            const deadlineMessage = await getDeadlineBlockMessage(jobNo);
            if (deadlineMessage) {
                return res.status(409).json({ message: deadlineMessage, deadline_blocked: true, status: false, data: null });
            }
            return next();
        } catch (err) {
            return next(err);
        }
    };
}