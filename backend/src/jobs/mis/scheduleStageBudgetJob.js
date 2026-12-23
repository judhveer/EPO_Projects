import cron from "node-cron";
import { runStageBudgetSweep, getMisStartDate } from "../../services/mis/stageBudget.service.js";

// Every 5 minutes: keeps the MIS stage budgets (mis_job_stage_budgets) up to date
// from the recorded timestamps. Off until MIS_START_DATE is set (YYYY-MM-DD).
export function startStageBudgetJob() {
  const start = getMisStartDate();
  if (!start) {
    console.log("[misStageBudgetJob] Disabled (set MIS_START_DATE=YYYY-MM-DD to enable).");
    return;
  }

  cron.schedule(
    "*/5 * * * *",
    async () => {
      try {
        const r = await runStageBudgetSweep();
        if (r.inserted || r.failed) {
          console.log(`[misStageBudgetJob] jobs=${r.jobs} inserted=${r.inserted} updated=${r.updated} failed=${r.failed}`);
        }
      } catch (err) {
        console.error("[misStageBudgetJob] Unhandled error:", err);
      }
    },
    { timezone: "Asia/Kolkata" },
  );

  console.log(`[misStageBudgetJob] Scheduled every 5 minutes (jobs created from ${process.env.MIS_START_DATE}).`);
}