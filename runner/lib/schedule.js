// runner/lib/schedule.js
//
// GitHub Actions cron runs in UTC and knows nothing about daylight saving.
// Each scheduled job is listed twice, once for New York summer time (UTC-4)
// and once for winter time (UTC-5); the gate keeps only the slot whose UTC
// time is the wanted New York time today. It reads the cron string that
// fired, not the start time, so a delayed start still maps to the right slot.

import { createUsMarketCalendar, nyParts, nyTimeToDate, COVERAGE } from "../../adapters/mingstreet/calendar.js";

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

// Days until the holiday table runs out; a warning when it is close.
export function coverageWarning(today, { warnDays = 60, coverage = COVERAGE } = {}) {
  const left = Math.round((Date.parse(`${coverage[1]}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  return left <= warnDays
    ? `The market holiday table in adapters/mingstreet/calendar.js ends on ${coverage[1]} (${left} days away). Add the next years' NYSE holidays and early closes before then, or scheduled runs will fail.`
    : null;
}

// Mode rules for a run that passed the schedule gate.
//   requested: the mode asked for (repository variable for scheduled runs,
//              the dispatch input otherwise)
//   liveVar:   the FORECAST_MODE repository variable (to block test runs on
//              a live day: they would spend outside the live day cap)
//   toolsRef:  the TOOLS_REF repository variable (live runs need a pinned
//              release: a tag like v1.2.0 or a full commit SHA)
// A full release tag (v1.2.3, v1.2.3-rc.1) or a full commit SHA. Short tags
// like v1 usually move, so they don't count as pinned.
export function isPinnedRef(ref) {
  return /^(v\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?|[0-9a-f]{40})$/.test(String(ref || "").trim());
}

// spends: false for jobs that spend nothing (settle, the weekly report), so
// test records can still be settled and reported once live has started.
export function checkMode({ event, requested, liveVar, toolsRef, spends = true }) {
  // Exact values only: the workflows compare the raw variable (concurrency
  // groups, branches), so "live " must not count as live anywhere.
  for (const [name, v] of [["mode", requested], ["FORECAST_MODE", liveVar]]) {
    if (v != null && String(v) !== String(v).trim()) {
      return { ok: false, mode: String(v).trim(), reason: `${name} ${JSON.stringify(String(v))} has spaces around it; set it to exactly dry, test or live` };
    }
  }
  const mode = String(requested || "") || (event === "schedule" ? "" : "test");
  if (!["dry", "test", "live"].includes(mode)) {
    return { ok: false, mode, reason: `mode is ${mode ? JSON.stringify(mode) : "not set"}; set the FORECAST_MODE repository variable to dry, test or live to turn scheduled runs on` };
  }
  if (spends && mode === "test" && String(liveVar || "") === "live") {
    return { ok: false, mode, reason: "test runs are blocked while FORECAST_MODE is live, because their spending would not count toward the live day cap; use dry, or pause the live runs first" };
  }
  if (mode === "live" && String(liveVar || "") !== "live") {
    return { ok: false, mode, reason: "live runs are only allowed once the pilot has started (the FORECAST_MODE repository variable is live); use test or dry until then" };
  }
  if (mode === "live" && !isPinnedRef(toolsRef)) {
    return { ok: false, mode, reason: "live runs need a pinned release: set the TOOLS_REF repository variable to a release tag (like v1.0.0) or a full commit SHA" };
  }
  return { ok: true, mode, reason: "" };
}

// The settle check's times: the commit window closes at reference time +
// window; the check starts SETTLE_MS later and must cover the close.
// The commit window the arms and the settle check use, in minutes: from the
// settings, but only within these limits (anyone who can write the data
// repository can change the settings, so a window outside them stops the
// day loudly rather than move the settle check).
export const WINDOW_LIMITS = Object.freeze({ min: 10, max: 30 });
// The reference time the 09:50 schedule serves (ET, HH:MM). Live runs
// refuse a setting outside it: the capture job's waits, the window and the
// settle check's timeout are sized for it.
export const REF_TIME_LIMITS = { min: "10:00", max: "10:20" };
export function refTimeProblem(hhmm) {
  if (typeof hhmm !== "string" || !/^\d{2}:\d{2}$/.test(hhmm) || hhmm < REF_TIME_LIMITS.min || hhmm > REF_TIME_LIMITS.max) return `reference_time is ${JSON.stringify(hhmm)}; the schedule serves ${REF_TIME_LIMITS.min} to ${REF_TIME_LIMITS.max} ET (change the cron lines and these limits together)`;
  return null;
}
// The most a reference quote may lag the reference time (seconds), whatever
// the settings say.
export const QUOTE_FRESHNESS_MAX_S = 120;

export function windowProblem(commitWindowMinutes) {
  const minutes = Number(commitWindowMinutes);
  if (typeof commitWindowMinutes !== "number" || !Number.isFinite(minutes) || minutes < WINDOW_LIMITS.min || minutes > WINDOW_LIMITS.max) return `commit_window_minutes is ${JSON.stringify(commitWindowMinutes)}; it must be a number from ${WINDOW_LIMITS.min} to ${WINDOW_LIMITS.max}`;
  return null;
}

export function settleTimes({ refMs, commitWindowMinutes, settleMs }) {
  const minutes = Number(commitWindowMinutes);
  if (!Number.isFinite(refMs)) throw new Error("no reference time");
  const bad = windowProblem(commitWindowMinutes);
  if (bad) throw new Error(bad);
  if (!Number.isFinite(settleMs) || settleMs <= 0) throw new Error("no settle time");
  const closeMs = refMs + minutes * 60_000;
  return { close: new Date(closeMs).toISOString(), at: new Date(closeMs + settleMs).toISOString() };
}
