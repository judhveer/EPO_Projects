import cron from "node-cron";
import { getMisStartDate } from "../../services/mis/stageBudget.service.js";
import { runScoreEventSweep } from "../../services/mis/scoreEventSweep.service.js";

// Every 5 minutes: builds the MIS score events (mis_score_events) from the
// recorded data. Off until MIS_START_DATE is set (YYYY-MM-DD).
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
        const a = r.attendance;
        if (a.synced || a.failed) {
          console.log(
            `[misScoreEventJob] attendance days=${a.days} synced=${a.synced} inserted=${a.inserted} updated=${a.updated} restored=${a.restored} voided=${a.voided} failed=${a.failed} (${r.ms} ms)`,
          );
        }
      } catch (err) {
        console.error("[misScoreEventJob] Unhandled error:", err);
      }
    },
    { timezone: "Asia/Kolkata" },
  );

  console.log(`[misScoreEventJob] Scheduled every 5 minutes (events from ${process.env.MIS_START_DATE}).`);
}