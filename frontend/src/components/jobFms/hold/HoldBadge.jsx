/**
 * Badges for every job list:
 *   "⏸ ON HOLD" with the hold reason (job.is_on_hold, job.active_hold from the list APIs)
 *   "⛔ DATE PASSED" while the job is blocked because its delivery date passed
 *   (job.is_deadline_blocked) — nobody can work on it until the CRM sets a new date.
 * Shows nothing when neither applies.
 */
function formatDue(value) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function HoldBadge({ job, showReason = true }) {
  if (!job?.is_on_hold && !job?.is_deadline_blocked) return null;
  const reason = job.active_hold?.reason;
  const by = job.active_hold?.held_by;
  const due = formatDue(job.delivery_date);

  return (
    <div className="mt-1 flex flex-col items-center gap-0.5">
      {job.is_on_hold && (
        <div
          className="flex flex-col items-center"
          title={reason ? `On hold${by ? ` by ${by}` : ""}: ${reason}` : "On hold"}
        >
          <span className="px-1.5 py-0.5 rounded bg-amber-500 text-white text-[10px] font-bold tracking-wide whitespace-nowrap">
            ⏸ ON HOLD
          </span>
          {showReason && reason && (
            <span className="mt-0.5 max-w-[170px] text-[10px] leading-tight font-normal italic text-amber-700 break-words line-clamp-2">
              {reason}
            </span>
          )}
        </div>
      )}
      {job.is_deadline_blocked && (
        <div
          className="flex flex-col items-center"
          title={`Delivery date${due ? ` (${due})` : ""} has passed. Work is blocked until the CRM sets a new date.`}
        >
          <span className="px-1.5 py-0.5 rounded bg-red-600 text-white text-[10px] font-bold tracking-wide whitespace-nowrap">
            ⛔ DATE PASSED
          </span>
          {showReason && (
            <span className="mt-0.5 max-w-[170px] text-[10px] leading-tight font-normal italic text-red-700 break-words">
              {due ? `Was due ${due}. ` : ""}Waiting for CRM
            </span>
          )}
        </div>
      )}
    </div>
  );
}