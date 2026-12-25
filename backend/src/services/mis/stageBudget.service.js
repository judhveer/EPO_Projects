import { Op } from "sequelize";
import db from "../../models/index.js";
import { planStageBudgets } from "./stageBudgetPlan.js";
import { getCompanyHolidayCalendar } from "./holidayCalendar.service.js";
import { isPickupDelivery } from "../../utils/jobFms/productionTransitions.js";

const { JobCard, StageTracking, DeliveryDateHistory, JobHold, MisJobStageBudget } = db;

// Fields recalculated on every run (the snapshot fields never change).
const DYNAMIC_FIELDS = ["due_at", "held_ms", "ended_at", "end_reason", "overrun_ms"];

/**
 * MIS launch date from MIS_START_DATE ("YYYY-MM-DD", India time). Only jobs created
 * on or after it get budgets. null = not set → the MIS engine is off.
 * @returns {Date|null}
 */
export function getMisStartDate() {
  const raw = (process.env.MIS_START_DATE || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const d = new Date(`${raw}T00:00:00+05:30`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Loads one job's recorded timeline in the shape the planner needs. */
async function loadTimeline(jobNo, transaction) {
  const job = await JobCard.findByPk(jobNo, {
    attributes: ["job_no", "createdAt", "delivery_date", "is_direct_to_production", "delivery_location", "execution_location"],
    transaction,
  });
  if (!job) return null;
  const [stageRows, versionRows, holdRows, savedRows] = await Promise.all([
    StageTracking.findAll({ where: { job_no: jobNo }, attributes: ["stage_name", "started_at"], raw: true, transaction }),
    DeliveryDateHistory.findAll({ where: { job_no: jobNo }, attributes: ["version_no", "changed_at", "delivery_date"], raw: true, transaction }),
    JobHold.findAll({ where: { job_no: jobNo }, attributes: ["held_at", "unheld_at"], raw: true, transaction }),
    MisJobStageBudget.findAll({ where: { job_no: jobNo }, transaction }),
  ]);
  return {
    job: {
      job_no: Number(job.job_no),
      created_at: job.createdAt,
      delivery_date: job.delivery_date,
      is_direct_to_production: Boolean(job.is_direct_to_production),
      is_pickup: isPickupDelivery(job.delivery_location),
      is_outbound: job.execution_location === "Out-Bound",
    },
    stageRows,
    versionRows,
    holdRows,
    savedRows,
  };
}

// DATETIME columns keep whole seconds only, so dates are compared to the second;
// BIGINT columns come back as strings.
const sameValue = (a, b) => {
  if (a instanceof Date || b instanceof Date) {
    if (!a || !b) return !a && !b;
    return Math.floor(new Date(a).getTime() / 1000) === Math.floor(new Date(b).getTime() / 1000);
  }
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  if (typeof a === "string" && typeof b === "string") return a === b;
  return Number(a) === Number(b);
};

/**
 * Brings one job's budget rows up to date: inserts rows for stages it has newly
 * received (snapshot) and updates the moving fields of existing rows. Never
 * deletes a row. Safe to run again and again, and from two PM2 instances at
 * once (unique key + same result).
 *
 * @returns {Promise<{ inserted: number, updated: number }>}
 */
export async function syncJobStageBudgets(jobNo, { calendar, now = new Date() } = {}) {
  const cal = calendar ?? (await getCompanyHolidayCalendar());
  const t = await db.sequelize.transaction();
  try {
    const tl = await loadTimeline(jobNo, t);
    if (!tl) {
      await t.rollback();
      return { inserted: 0, updated: 0 };
    }
    const savedByKey = new Map(tl.savedRows.map((r) => [`${r.version_no}|${r.stage}|${r.round}`, r]));
    const planned = planStageBudgets({ ...tl, calendar: cal, now, saved: savedByKey });

    let inserted = 0;
    let updated = 0;
    for (const row of planned) {
      const existing = savedByKey.get(row.key);
      if (!existing) {
        const { key, ...values } = row;
        // ignoreDuplicates: another instance may have inserted the same row a moment ago
        await MisJobStageBudget.bulkCreate([values], { transaction: t, ignoreDuplicates: true });
        inserted += 1;
        continue;
      }
      const changes = {};
      for (const f of DYNAMIC_FIELDS) {
        if (!sameValue(existing[f], row[f])) changes[f] = row[f];
      }
      if (Object.keys(changes).length > 0) {
        await existing.update(changes, { transaction: t });
        updated += 1;
      }
    }
    await t.commit();
    return { inserted, updated };
  } catch (err) {
    if (!t.finished) await t.rollback().catch(() => {});
    throw err;
  }
}

let sweepRunning = false;

/**
 * Every job created on/after MIS_START_DATE that still needs work: not finished,
 * no budget rows yet, or an open budget row. Out-Bound direct jobs have no
 * measured stage and are skipped.
 */
export async function runStageBudgetSweep({ now = new Date() } = {}) {
  const summary = { jobs: 0, inserted: 0, updated: 0, failed: 0, stopped: null };
  const start = getMisStartDate();
  if (!start) {
    summary.stopped = "mis_start_date_not_set";
    return summary;
  }
  if (sweepRunning) {
    summary.stopped = "previous_run_still_active";
    return summary;
  }
  sweepRunning = true;
  try {
    const calendar = await getCompanyHolidayCalendar();
    const jobs = await JobCard.findAll({
      attributes: ["job_no"],
      where: {
        createdAt: { [Op.gte]: start },
        [Op.not]: { execution_location: "Out-Bound", is_direct_to_production: true },
        [Op.or]: [
          { status: { [Op.notIn]: ["delivered", "completed", "cancelled"] } },
          db.sequelize.literal("NOT EXISTS (SELECT 1 FROM mis_job_stage_budgets b WHERE b.job_no = `JobCard`.`job_no`)"),
          db.sequelize.literal("EXISTS (SELECT 1 FROM mis_job_stage_budgets b WHERE b.job_no = `JobCard`.`job_no` AND b.end_reason IS NULL)"),
        ],
      },
      order: [["job_no", "ASC"]],
      raw: true,
    });

    for (const { job_no: jobNo } of jobs) {
      summary.jobs += 1;
      try {
        const r = await syncJobStageBudgets(jobNo, { calendar, now });
        summary.inserted += r.inserted;
        summary.updated += r.updated;
      } catch (err) {
        summary.failed += 1;
        console.error(`[misStageBudget] Job ${jobNo} failed:`, err.message);
      }
    }
    return summary;
  } finally {
    sweepRunning = false;
  }
}