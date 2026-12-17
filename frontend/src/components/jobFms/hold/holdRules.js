// Same limits as the backend (services/jobFms/jobHold.service.js)
export const MAX_HOLDS_PER_JOB = 2;
export const HOLD_REASON_MIN = 10;
export const HOLD_REASON_MAX = 500;

const NOT_HOLDABLE_STATUS = ["delivered", "completed", "cancelled"];

/** Can a CRM put this job on hold now? (The backend checks it again.) */
export function canHoldJob(job) {
  if (!job || job.is_on_hold) return false;
  if (NOT_HOLDABLE_STATUS.includes(job.status)) return false;
  if (job.production_stage === "out_for_delivery") return false;
  return (job.hold_count ?? 0) < MAX_HOLDS_PER_JOB;
}

/**
 * Can a CRM use "Set new date" now? Only for a job blocked because its delivery
 * date passed, and not on hold (a held job gets its new date through Unhold).
 */
export function canSetNewDate(job) {
  if (!job?.is_deadline_blocked || job.is_on_hold) return false;
  return !NOT_HOLDABLE_STATUS.includes(job.status);
}

/** A job nobody can work on right now: on hold, or blocked for a passed delivery date. */
export function isJobLocked(job) {
  return Boolean(job?.is_on_hold || job?.is_deadline_blocked);
}

/** Unhold needs a new date when the delivery date has already passed. */
export function deliveryDatePassed(job) {
  if (!job?.delivery_date) return false;
  return new Date(job.delivery_date).getTime() <= Date.now();
}