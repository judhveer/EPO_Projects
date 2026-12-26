// Runs every MIS event generator in turn (step 3.4). One run at a time per
// process; two PM2 instances running together are safe because the ledger
// locks rows and never writes the same event twice.

import { runAttendanceEventSweep } from "./attendanceEvents.service.js";

let running = false;

/** @returns {Promise<{ skipped: true } | { attendance: object, ms: number }>} */
export async function runScoreEventSweep({ now = new Date() } = {}) {
  if (running) return { skipped: true };
  running = true;
  const t0 = Date.now();
  try {
    const attendance = await runAttendanceEventSweep({ now });
    return { attendance, ms: Date.now() - t0 };
  } finally {
    running = false;
  }
}