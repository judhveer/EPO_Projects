import { useState } from "react";
import { HoldDialog, UnholdDialog } from "./HoldDialogs.jsx";
import { canHoldJob } from "./holdRules.js";

/**
 * Hold / Unhold button for one job, with its dialog. Render it only for CRM
 * users (canWriteJobCards). Shows nothing when neither action is possible.
 */
export default function HoldActions({ job, onDone, className = "" }) {
  const [open, setOpen] = useState(null); // "hold" | "unhold" | null

  const showHold = canHoldJob(job);
  const showUnhold = !!job?.is_on_hold;
  if (!showHold && !showUnhold) return null;

  return (
    <>
      {showUnhold ? (
        <button
          onClick={(e) => { e.stopPropagation(); setOpen("unhold"); }}
          className={`rounded bg-green-600 px-2 py-1 text-xs font-semibold text-white hover:bg-green-700 ${className}`}
        >
          ▶ Unhold
        </button>
      ) : (
        <button
          onClick={(e) => { e.stopPropagation(); setOpen("hold"); }}
          className={`rounded bg-amber-500 px-2 py-1 text-xs font-semibold text-white hover:bg-amber-600 ${className}`}
        >
          ⏸ Hold
        </button>
      )}
      {open === "hold" && <HoldDialog job={job} onClose={() => setOpen(null)} onDone={onDone} />}
      {open === "unhold" && <UnholdDialog job={job} onClose={() => setOpen(null)} onDone={onDone} />}
    </>
  );
}