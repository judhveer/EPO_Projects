import { useState } from "react";
import { HoldDialog, UnholdDialog, SetNewDateDialog } from "./HoldDialogs.jsx";
import { canHoldJob, canSetNewDate } from "./holdRules.js";

/**
 * Hold / Unhold / Set new date buttons for one job, with their dialogs. Render
 * it only for CRM users (canWriteJobCards). Shows nothing when no action is possible.
 * A job blocked for a passed delivery date can still be put on hold.
 */
export default function HoldActions({ job, onDone, className = "" }) {
  const [open, setOpen] = useState(null); // "hold" | "unhold" | "newDate" | null

  const showHold = canHoldJob(job);
  const showUnhold = !!job?.is_on_hold;
  const showNewDate = canSetNewDate(job);
  if (!showHold && !showUnhold && !showNewDate) return null;

  return (
    <>
      <div className="flex flex-wrap gap-1">
        {showNewDate && (
          <button
            onClick={(e) => { e.stopPropagation(); setOpen("newDate"); }}
            className={`rounded bg-red-600 px-2 py-1 text-xs font-semibold text-white hover:bg-red-700 ${className}`}
          >
            📅 Set new date
          </button>
        )}
        {showUnhold && (
          <button
            onClick={(e) => { e.stopPropagation(); setOpen("unhold"); }}
            className={`rounded bg-green-600 px-2 py-1 text-xs font-semibold text-white hover:bg-green-700 ${className}`}
          >
            ▶ Unhold
          </button>
        )}
        {showHold && (
          <button
            onClick={(e) => { e.stopPropagation(); setOpen("hold"); }}
            className={`rounded bg-amber-500 px-2 py-1 text-xs font-semibold text-white hover:bg-amber-600 ${className}`}
          >
            ⏸ Hold
          </button>
        )}
      </div>
      {open === "hold" && <HoldDialog job={job} onClose={() => setOpen(null)} onDone={onDone} />}
      {open === "unhold" && <UnholdDialog job={job} onClose={() => setOpen(null)} onDone={onDone} />}
      {open === "newDate" && <SetNewDateDialog job={job} onClose={() => setOpen(null)} onDone={onDone} />}
    </>
  );
}