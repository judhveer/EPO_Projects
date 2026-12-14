import db from "../models/index.js";
import { getHoldBlockMessage } from "../services/jobFms/jobHold.service.js";

// While a job is on hold nobody can work on it (approved MIS rule). These
// helpers find the job number of a request; blockIfOnHold() answers 409 with
// the hold reason when that job is on hold. Pausing, cancelling, billing,
// payment and every read stay allowed, so they do not use this guard.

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

export function blockIfOnHold(resolveJobNo = jobNoFromParam) {
    return async (req, res, next) => {
        try {
            const jobNo = await resolveJobNo(req);
            // No job found here → let the action answer (400 / 404) itself
            if (jobNo === undefined || jobNo === null || jobNo === "") return next();

            const message = await getHoldBlockMessage(jobNo);
            if (message) {
                return res.status(409).json({ message, on_hold: true, status: false, data: null });
            }
            return next();
        } catch (err) {
            return next(err);
        }
    };
}