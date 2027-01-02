import cron from "node-cron";
import { getMisStartDate } from "../../services/mis/stageBudget.service.js";
import { runScoreEventSweep } from "../../services/mis/scoreEventSweep.service.js";

// Every 5 minutes: the MIS engine tick — stage budgets (mis_job_stage_budgets)
// first, then the score events (mis_score_events). Off until MIS_START_DATE is
// set (YYYY-MM-DD).
export function startScoreEventJob() {
  const start = getMisStartDate();
  if (!start) {
    console.log("[misScoreEventJob] Disabled (set MIS_START_DATE=YYYY-MM-DD to enable).");
    return;
  }

  cron.schedule(
    "*/5 * * * *",
    async () => {
      try {
        const r = await runScoreEventSweep();
        if (r.skipped) return;
        const b = r.budgets;
        if (b.inserted || b.failed) {
          console.log(`[misScoreEventJob] budgets jobs=${b.jobs} inserted=${b.inserted} updated=${b.updated} failed=${b.failed}`);
        }
        for (const [name, s] of [["attendance", r.attendance], ["design/approval", r.jobBudgets], ["delivery/date update", r.deliveryDates], ["production workers", r.productionWorkers], ["idle", r.idle], ["coordinators", r.coordinators], ["deadlines", r.deadlines], ["accuracy", r.accuracy], ["money", r.money], ["pickups", r.pickups], ["job bonuses", r.jobBonuses]]) {
          if (s.synced || s.failed) {
            console.log(
              `[misScoreEventJob] ${name} synced=${s.synced} inserted=${s.inserted} updated=${s.updated} restored=${s.restored} voided=${s.voided} failed=${s.failed} (${r.ms} ms)`,
            );
          }
        }
      } catch (err) {
        console.error("[misScoreEventJob] Unhandled error:", err);
      }
    },
    { timezone: "Asia/Kolkata" },
  );

  console.log(`[misScoreEventJob] Scheduled every 5 minutes: stage budgets + score events (jobs created from ${process.env.MIS_START_DATE}).`);
}