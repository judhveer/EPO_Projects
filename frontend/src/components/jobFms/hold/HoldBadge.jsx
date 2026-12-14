/**
 * "ON HOLD" badge with the hold reason, for every job list.
 * Shows nothing when the job is not on hold.
 * job.active_hold = { reason, held_at, hold_no, held_by } is sent by the list APIs.
 */
export default function HoldBadge({ job, showReason = true }) {
  if (!job?.is_on_hold) return null;
  const reason = job.active_hold?.reason;
  const by = job.active_hold?.held_by;

  return (
    <div
      className="mt-1 flex flex-col items-center"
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
  );
}