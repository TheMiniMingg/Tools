// runner/lib/schedule.js
//
// GitHub Actions cron runs in UTC and knows nothing about daylight saving.
// Each scheduled job is listed twice, once for New York summer time (UTC-4)
// and once for winter time (UTC-5); the gate keeps only the slot whose UTC
// time is the wanted New York time today. It reads the cron string that
// fired, not the start time, so a delayed start still maps to the right slot.

import { createUsMarketCalendar, nyParts, nyTimeToDate } from "../../adapters/mingstreet/calendar.js";

// "50 13 * * 1-5" -> { minute: 50, hour: 13 }. Only fixed minute and hour
// fields are supported, which is all these workflows use.
export function parseCronTime(cron) {
  const parts = String(cron || "").trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`Not a 5-field cron expression: ${JSON.stringify(cron)}`);
  const minute = Number(parts[0]);
  const hour = Number(parts[1]);
  if (!Number.isInteger(minute) || !Number.isInteger(hour)) throw new Error(`Cron minute and hour must be fixed numbers: ${cron}`);
  return { minute, hour };
}

// New York time ('HH:MM') of a cron slot on the New York date of `now`.
export function cronSlotEt(cron, now) {
  const { minute, hour } = parseCronTime(cron);
  const d = nyParts(now).date;
  // The UTC date of the slot is the New York date (all slots here fall between
  // 10:00 and 23:59 UTC, where the two dates agree).
  const utc = new Date(`${d}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00Z`);
  const p = nyParts(utc);
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

// Decide whether a workflow run should go ahead.
//   event: github.event_name; schedule: github.event.schedule (scheduled runs)
//   targetsEt: the New York times this workflow is meant to run at
//   tradingDayOnly: skip weekends and market holidays
export function gate({ event, schedule, targetsEt, now = new Date(), tradingDayOnly = true, date, calendar = createUsMarketCalendar() }) {
  const today = date || nyParts(now).date;
  if (event === "schedule") {
    const slot = cronSlotEt(schedule, now);
    if (!targetsEt.includes(slot)) {
      return { run: false, date: today, reason: `cron slot ${schedule} is ${slot} New York time today, not ${targetsEt.join(" or ")} (the other daylight-saving slot)` };
    }
  }
  if (tradingDayOnly && !calendar.isTradingDay(today)) {
    return { run: false, date: today, reason: `${today} is not a US trading day` };
  }
  return { run: true, date: today, reason: event === "schedule" ? `scheduled slot for ${today}` : `${event} for ${today}` };
}

// Milliseconds to wait until a New York wall-clock time on date d (0 if past).
export function msUntilEt(d, hhmm, now = Date.now()) {
  return Math.max(0, nyTimeToDate(d, hhmm).getTime() - now);
}
