// adapters/mingstreet/calendar.js
//
// US equity market calendar (NYSE) for the Mingstreet adapter, built with the
// core's makeTradingCalendar: weekdays except holidays, closing at 16:00 New
// York or 13:00 on early-close days. Asking about a date outside the covered
// years throws instead of guessing, so a stale table fails loudly.
//
// Source for 2026-2028: NYSE Group, "NYSE Group Announces 2026, 2027 and 2028
// Holiday and Early Closings Calendar" (23 Dec 2025). 2025 from NYSE's 2025
// calendar, including the 9 Jan 2025 national day of mourning.

import { makeTradingCalendar, zonedParts, zonedTimeToUtc } from "../../core/shared/index.js";

export const TZ = "America/New_York";

export const HOLIDAYS = [
  // 2025
  "2025-01-01", "2025-01-09", "2025-01-20", "2025-02-17", "2025-04-18", "2025-05-26", "2025-06-19", "2025-07-04", "2025-09-01", "2025-11-27", "2025-12-25",
  // 2026
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  // 2027
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
  // 2028 (1 Jan 2028 is a Saturday and is not observed)
  "2028-01-17", "2028-02-21", "2028-04-14", "2028-05-29", "2028-06-19", "2028-07-04", "2028-09-04", "2028-11-23", "2028-12-25",
];

export const EARLY_CLOSES = ["2025-07-03", "2025-11-28", "2025-12-24", "2026-11-27", "2026-12-24", "2027-11-26", "2028-07-03", "2028-11-24"];

export const COVERAGE = ["2025-01-01", "2028-12-31"];

export function createUsMarketCalendar() {
  return makeTradingCalendar({
    name: "us-equities",
    timezone: TZ,
    closeTime: "16:00",
    earlyCloseTime: "13:00",
    holidays: HOLIDAYS,
    earlyCloses: EARLY_CLOSES,
    coverage: COVERAGE,
  });
}

export const isEarlyClose = (d) => EARLY_CLOSES.includes(d);

// New York wall-clock helpers used by the schedules.
export function nyParts(instant) {
  return zonedParts(instant, TZ);
}

export function nyTimeToDate(d, hhmm) {
  return zonedTimeToUtc(d, hhmm, TZ);
}
