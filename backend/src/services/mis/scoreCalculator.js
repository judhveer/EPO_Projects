// ═══════════════════════════════════════════════════════════════════════════
//  MIS score calculator (step 3.5, decided 1 Jan 2027)
//
//  Pure: no database. Turns one period's ledger events (plus the volume facts)
//  into component rates and a score out of 100, for a person or a department.
//
//  S2  Time / Accuracy / Discipline / Money = 100 × (1 − Σ failure ÷ Σ items),
//      never below 0. A component counts only with at least 3 items in the
//      period (deadline shares add failure, not items).
//      Attendance = 100 × (1 − Σ day penalties ÷ working days); it counts with
//      at least one working day.
//  S3  A component without enough data gives its weight to the others, in
//      proportion to their weights: score = Σ(rate × weight) ÷ Σ(weights left).
//      No component left → no score.
//  S4  Full precision inside; shown with 1 decimal. The 90+ and red-flag checks
//      use the shown (rounded) score.
//  S5  Volume: Production Worker = 100 × working time ÷ (present hours − 1 hour
//      lunch per present day); Designer / CRM / Delivery = 100 × own work ÷
//      department median. Capped at 100.
//  S6  Volume has no 3-item rule: it counts whenever the person was present at
//      least one day.
//  S8  "Work" (for top performer / 90+ / red flag) = the person's ledger items
//      in the period, attendance left out. Limits: weekly ≥ 50% of the
//      department median and ≥ 3 present days; monthly ≥ 50% and ≥ 12.
//  S9  Department score: the same formula over all of the department's
//      events; no Volume.
// ═══════════════════════════════════════════════════════════════════════════

import { istWeekStart, istWeekEnd, istMonthKey } from "./scorePeriods.js";
import { istDayStartMs, IST_OFFSET_MS } from "./workingClock.js";
import { istMonthRange } from "./generators/idleEvents.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const PERIOD_TYPES = Object.freeze(["day", "week", "month", "year"]);

/** [from, to) of the IST period of `periodType` containing `date`. */
export function periodRange(periodType, date) {
  const t = new Date(date).getTime();
  if (!Number.isFinite(t)) throw new TypeError("scoreCalculator: bad date.");
  switch (periodType) {
    case "day": {
      const from = istDayStartMs(t);
      return [from, from + DAY_MS];
    }
    case "week":
      return [istWeekStart(t).getTime(), istWeekEnd(t).getTime()];
    case "month":
      return istMonthRange(istMonthKey(t));
    case "year": {
      const y = new Date(t + IST_OFFSET_MS).getUTCFullYear();
      return [Date.UTC(y, 0, 1) - IST_OFFSET_MS, Date.UTC(y + 1, 0, 1) - IST_OFFSET_MS];
    }
    default:
      throw new TypeError(`scoreCalculator: period must be one of ${PERIOD_TYPES.join(", ")}.`);
  }
}

export const MIN_ITEMS = 3;
export const RATED_COMPONENTS = Object.freeze(["time", "accuracy", "discipline", "money"]);
export const ALL_COMPONENTS = Object.freeze(["time", "accuracy", "discipline", "volume", "money", "attendance"]);

/** Component weights per department (calc doc section 2). Each row adds up to 100. */
export const DEPARTMENT_WEIGHTS = Object.freeze({
  CRM: Object.freeze({ time: 25, accuracy: 25, discipline: 10, volume: 10, money: 15, attendance: 15 }),
  Designer: Object.freeze({ time: 35, accuracy: 25, volume: 20, attendance: 20 }),
  "Process Coordinator": Object.freeze({ time: 80, attendance: 20 }),
  "Production Coordinator": Object.freeze({ time: 50, discipline: 30, attendance: 20 }),
  "Production Worker": Object.freeze({ time: 30, accuracy: 15, discipline: 20, volume: 15, attendance: 20 }),
  Delivery: Object.freeze({ time: 50, discipline: 15, volume: 15, attendance: 20 }),
  Accounts: Object.freeze({ money: 80, attendance: 20 }),
});

/** Departments whose Volume is own work ÷ department median (the Production Worker's is time-based). */
export const MEDIAN_VOLUME_DEPARTMENTS = Object.freeze(["CRM", "Designer", "Delivery"]);

/** Eligibility limits (calc doc section 5). */
export const ELIGIBILITY = Object.freeze({
  week: Object.freeze({ workShare: 0.5, presentDays: 3 }),
  month: Object.freeze({ workShare: 0.5, presentDays: 12 }),
});

export const round1 = (x) => (x === null || x === undefined ? null : Math.round(x * 10) / 10);
const clampRate = (x) => Math.min(100, Math.max(0, x));

/** Median of a list of numbers (average of the two middle values for an even count); null for an empty list. */
export function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/**
 * S2: items, failure and rate of every ledger component in a list of events.
 * @param {{ component, items, failure }[]} events active events of one person (or department) in one period
 * @returns {Record<string, { items: number, failure: number, rate: number|null, counted: boolean }>}
 */
export function ledgerComponents(events) {
  const sums = {};
  for (const c of [...RATED_COMPONENTS, "attendance"]) sums[c] = { items: 0, failure: 0 };
  for (const e of events) {
    const s = sums[e.component];
    if (!s) continue;
    s.items += Number(e.items);
    s.failure += Number(e.failure);
  }
  const out = {};
  for (const [c, s] of Object.entries(sums)) {
    const min = c === "attendance" ? 1 : MIN_ITEMS;
    const counted = s.items >= min;
    out[c] = { items: s.items, failure: round4(s.failure), rate: counted ? clampRate(100 * (1 - s.failure / s.items)) : null, counted };
  }
  return out;
}

const round4 = (x) => Math.round(x * 10000) / 10000;

/**
 * S5/S6: the Volume rate.
 * @param {object} input
 * @param {string} input.department
 * @param {number} input.presentDays
 * @param {number} [input.ownWork]       Designer / CRM / Delivery: own count in the period
 * @param {number|null} [input.medianWork] department median of that count
 * @param {number} [input.workedMs]      Production Worker: recorded working time
 * @param {number} [input.presentMs]     Production Worker: present time minus 1 hour lunch per present day
 * @returns {number|null} rate, or null when Volume does not apply / cannot be measured
 */
export function volumeRate({ department, presentDays, ownWork = 0, medianWork = null, workedMs = 0, presentMs = 0 }) {
  if (!presentDays || presentDays < 1) return null;
  if (department === "Production Worker") {
    if (!(presentMs > 0)) return null;
    return clampRate((100 * workedMs) / presentMs);
  }
  if (!MEDIAN_VOLUME_DEPARTMENTS.includes(department)) return null;
  if (medianWork === null || medianWork <= 0) return ownWork > 0 ? 100 : null;
  return clampRate((100 * ownWork) / medianWork);
}

/**
 * S3: the weighted score from component rates.
 * @param {string} department
 * @param {Record<string, number|null>} rates  rate per component (null = not enough data)
 * @param {{ withoutVolume?: boolean }} [options]
 * @returns {{ score: number|null, shown: number|null, weightsUsed: Record<string, number> }}
 */
export function weightedScore(department, rates, { withoutVolume = false } = {}) {
  const weights = DEPARTMENT_WEIGHTS[department];
  if (!weights) throw new TypeError(`scoreCalculator: no weights for department "${department}".`);
  let sum = 0;
  let total = 0;
  const weightsUsed = {};
  for (const [c, w] of Object.entries(weights)) {
    if (withoutVolume && c === "volume") continue;
    const r = rates[c];
    if (r === null || r === undefined) continue;
    sum += r * w;
    total += w;
    weightsUsed[c] = w;
  }
  if (total === 0) return { score: null, shown: null, weightsUsed };
  const score = sum / total;
  return { score, shown: round1(score), weightsUsed };
}

/** S8: the person's "work" — ledger items in the period, attendance left out. */
export function workOf(events) {
  return events.reduce((s, e) => (e.component === "attendance" ? s : s + Number(e.items)), 0);
}

/**
 * S8: may this person's period count for top performer / 90+ / red flag?
 * @param {"day"|"week"|"month"|"year"} periodType
 * @returns {{ eligible: boolean|null, reasons: string[] }} eligible = null when the period has no limits
 */
export function eligibility(periodType, { work, medianWork, presentDays }) {
  const limits = ELIGIBILITY[periodType];
  if (!limits) return { eligible: null, reasons: [] };
  const reasons = [];
  const needed = medianWork === null ? 0 : limits.workShare * medianWork;
  if (work < needed) reasons.push(`work ${work} below ${round1(needed)} (50% of the department median ${round1(medianWork)})`);
  if (presentDays < limits.presentDays) reasons.push(`present ${presentDays} days, needs ${limits.presentDays}`);
  return { eligible: reasons.length === 0, reasons };
}

/**
 * One person's score for one period.
 *
 * @param {object} input
 * @param {string} input.department
 * @param {object[]} input.events          the person's active events in the period
 * @param {object} input.volume            volumeRate() input without department
 * @returns {{ components: object, score: number|null, shown: number|null, weightsUsed: object }}
 */
export function personScore({ department, events, volume }) {
  const components = ledgerComponents(events);
  const vRate = DEPARTMENT_WEIGHTS[department]?.volume ? volumeRate({ department, ...volume }) : null;
  components.volume = { rate: vRate, counted: vRate !== null, ...(volume ?? {}) };
  const rates = Object.fromEntries(ALL_COMPONENTS.map((c) => [c, components[c]?.counted ? components[c].rate : null]));
  return { components: roundComponents(components), ...weightedScore(department, rates) };
}

/** S9: a department's score from all its events together (no Volume). */
export function departmentScore({ department, events }) {
  const components = ledgerComponents(events);
  const rates = Object.fromEntries(RATED_COMPONENTS.concat("attendance").map((c) => [c, components[c].counted ? components[c].rate : null]));
  return { components: roundComponents(components), ...weightedScore(department, rates, { withoutVolume: true }) };
}

function roundComponents(components) {
  const out = {};
  for (const [c, v] of Object.entries(components)) out[c] = { ...v, shown: round1(v.rate) };
  return out;
}