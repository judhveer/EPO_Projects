import cron from "node-cron";
import { runDeadlineBlockSweep } from "../../services/jobFms/deadlineBlock.service.js";

// Every minute: blocks every job whose delivery date has passed, until the CRM
// sets a new date (approved MIS rule "Forced date update (auto-block)").
//
// Off unless DEADLINE_BLOCK_ENABLED=true, so it is switched on only after the
// frontend with the "Set new date" button is live (otherwise a CRM could not
// unblock a job).
//
// Safe with several PM2 instances: each job is blocked inside a transaction that
// locks the job row and re-checks it, so a job is never blocked twice.
export function startDeadlineBlockJob() {
  if (process.env.DEADLINE_BLOCK_ENABLED !== "true") {
    console.log("[deadlineBlockJob] Disabled (set DEADLINE_BLOCK_ENABLED=true to enable).");
    return;
  }

  cron.schedule(
    "* * * * *",
    async () => {
      try {
        const r = await runDeadlineBlockSweep();
        if (r.blocked || r.failed) {
          console.log(
            `[deadlineBlockJob] candidates=${r.candidates} blocked=${r.blocked} skipped=${r.skipped} failed=${r.failed}`,
          );
        }
      } catch (err) {
        console.error("[deadlineBlockJob] Unhandled error:", err);
      }
    },
    { timezone: "Asia/Kolkata" },
  );

  console.log("[deadlineBlockJob] Scheduled to run every minute.");
}