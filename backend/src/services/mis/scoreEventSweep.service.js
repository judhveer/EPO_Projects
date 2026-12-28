// One MIS engine tick (every 5 minutes):
//   1. stage budgets (step 3.2) — first, so every generator sees fresh due times
//   2. attendance events (step 3.4a)
//   3. design / approval budget events (step 3.4b)
//   4. delivery person and forced date update events (step 3.4b)
//   5. production worker events (step 3.4c-1)
// One run at a time per process; two PM2 instances running together are safe
// because the budget sweep and the ledger lock their rows and never write the
// same row twice.

import { runStageBudgetSweep } from "./stageBudget.service.js";
import { runAttendanceEventSweep } from "./attendanceEvents.service.js";
import { runJobBudgetEventSweep } from "./jobBudgetEvents.service.js";
import { runDeliveryDateEventSweep } from "./deliveryDateEvents.service.js";
import { runProductionWorkerEventSweep } from "./productionWorkerEvents.service.js";

let running = false;

/** @returns {Promise<{ skipped: true } | { budgets, attendance, jobBudgets, deliveryDates, productionWorkers, ms: number }>} */
export async function runScoreEventSweep({ now = new Date() } = {}) {
  if (running) return { skipped: true };
  running = true;
  const t0 = Date.now();
  try {
    const budgets = await runStageBudgetSweep({ now });
    const attendance = await runAttendanceEventSweep({ now });
    const jobBudgets = await runJobBudgetEventSweep({ now });
    const deliveryDates = await runDeliveryDateEventSweep({ now });
    const productionWorkers = await runProductionWorkerEventSweep({ now });
    return { budgets, attendance, jobBudgets, deliveryDates, productionWorkers, ms: Date.now() - t0 };
  } finally {
    running = false;
  }
}