import db from "../../models/index.js";

const { Holiday, HolidayApplicability } = db;

// Decided 22 Dec 2026: only company holidays — active holidays whose
// applicability is "ALL" — stop the MIS clocks. A holiday for some people only
// (INDIVIDUAL / DEPARTMENT / OFFICE scope) does not: the office was running.

const CACHE_TTL_MS = 5 * 60 * 1000;
let cache = null; // { loadedAt, keys: Set<string> }

/**
 * Loads every active company holiday ("ALL" applicability) as a calendar for
 * the working clock. Cached for 5 minutes, so one engine run reads the
 * holidays once.
 *
 * @param {{ fresh?: boolean, transaction?: object }} [options] fresh: skip the cache
 * @returns {Promise<{ isHoliday: (dateKey: string) => boolean, dates: string[] }>}
 */
export async function getCompanyHolidayCalendar({ fresh = false, transaction } = {}) {
  const now = Date.now();
  if (!fresh && cache && now - cache.loadedAt < CACHE_TTL_MS) {
    return toCalendar(cache.keys);
  }

  const rows = await Holiday.findAll({
    where: { active: true },
    attributes: ["date"],
    include: [
      {
        model: HolidayApplicability,
        as: "applicability",
        attributes: [],
        required: true,
        where: { scope_type: "ALL" },
      },
    ],
    transaction,
  });

  const keys = new Set(rows.map((r) => String(r.date).slice(0, 10)));
  cache = { loadedAt: now, keys };
  return toCalendar(keys);
}

/** Forget the cached holidays (e.g. right after HR adds one, or in tests). */
export function clearHolidayCalendarCache() {
  cache = null;
}

function toCalendar(keys) {
  const frozen = new Set(keys);
  return Object.freeze({
    isHoliday: (dateKey) => frozen.has(dateKey),
    dates: [...frozen].sort(),
  });
}