// One MIS engine tick (every 5 minutes):
//   1. stage budgets (step 3.2) — first, so every generator sees fresh due times
//   2. attendance events (step 3.4a)
//   3. design / approval budget events (step 3.4b)
//   4. delivery person and forced date update events (step 3.4b)
//   5. production worker events (step 3.4c-1)
//   6. idle events: worker idle and idle hours (step 3.4c-2)
//   7. Production Coordinator events: handoffs and out for delivery (step 3.4c-3)
//   8. missed deadline shares (step 3.4d)
//   9. accuracy: CRM job card edits and designer redesigns (step 3.4e-1)
//  10. money: bills and payments (step 3.4e-2)
//  11. CRM pickup follow-up (step 3.4e-3)
//  12. per-job bonus points (step 3.6a) — last, it reads the score events
// One run at a time per process; two PM2 instances running together are safe
// because the budget sweep and the ledger lock their rows and never write the
// same row twice.

import { runStageBudgetSweep } from "./stageBudget.service.js";
import { runAttendanceEventSweep } from "./attendanceEvents.service.js";
import { runJobBudgetEventSweep } from "./jobBudgetEvents.service.js";
import { runDeliveryDateEventSweep } from "./deliveryDateEvents.service.js";
import { runProductionWorkerEventSweep } from "./productionWorkerEvents.service.js";
import { runIdleEventSweep } from "./idleEvents.service.js";
import { runCoordinatorEventSweep } from "./coordinatorEvents.service.js";
import { runDeadlineEventSweep } from "./deadlineEvents.service.js";
import { runAccuracyEventSweep } from "./accuracyEvents.service.js";
import { runMoneyEventSweep } from "./moneyEvents.service.js";
import { runPickupEventSweep } from "./pickupEvents.service.js";
import { runJobBonusSweep } from "./jobBonus.service.js";

let running = false;

/** @returns {Promise<{ skipped: true } | { budgets, attendance, jobBudgets, deliveryDates, productionWorkers, idle, coordinators, deadlines, accuracy, money, pickups, jobBonuses, ms: number }>} */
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
    const idle = await runIdleEventSweep({ now });
    const coordinators = await runCoordinatorEventSweep({ now });
    const deadlines = await runDeadlineEventSweep({ now });
    const accuracy = await runAccuracyEventSweep({ now });
    const money = await runMoneyEventSweep({ now });
    const pickups = await runPickupEventSweep({ now });
    const jobBonuses = await runJobBonusSweep({ now });
    return { budgets, attendance, jobBudgets, deliveryDates, productionWorkers, idle, coordinators, deadlines, accuracy, money, pickups, jobBonuses, ms: Date.now() - t0 };
  } finally {
    running = false;
  }
}