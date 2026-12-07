// runner/lib/pilot.js: the 20-trading-day pilot's pass criteria (roadmap
// section 09): at least 95% of forecasts settled on time, every unsettled
// forecast explained, and both runs saved on at least 19 of the 20 days.
//
// "Settled on time" means settled by the end of the next trading day's
// settle runs (that day's close + 3 hours, and never before its 18:37 settle
// run plus 20 minutes, which matters on early-close days): the same-day 17:07
// and 18:37 runs
// normally settle it, and one trading day of slack covers a late close feed
// (a weekend or holiday doesn't count against it). "Saved" means the arm's
// run committed every instrument on that day within the commit window. A day
// counts as elapsed only after its commit deadline, so a report written
// before that day's runs doesn't count it as missed.

import { nyTimeToDate } from "../../adapters/mingstreet/calendar.js";
import { DRY_INSTRUMENTS } from "./dry.js";

export const PILOT_DAYS = 20;
export const ON_TIME_SLACK_HOURS = 3;

export function pilotDays(calendar, start, n = PILOT_DAYS) {
  const days = [];
  let d = calendar.isTradingDay(start) ? start : calendar.nextTradingDay(start);
  while (days.length < n) {
    days.push(d);
    d = calendar.nextTradingDay(d);
  }
  return days;
}

// forecasts: ForecastView[]; instruments: string[]; now: Date
// lateWaiting: records the tamper check found published late (or couldn't
// judge) that no Owner has reviewed yet; the pilot can't pass while any wait.
// runs: ledger.runs() rows for the pilot (the report passes them). With
// them, a day needs every instrument that day's own trusted runs recorded
// (so changing the list later neither passes a missed day nor fails a
// complete one; a day with no trusted run is held to today's list), and a forecast counts only if a run record of its own exists,
// it was saved by that run's recorded deadline, and that run raised no write
// alarm. Contaminated forecasts never count.
// receipts: the custody branch's receipts (runner/lib/receipts.js), a Map
// fingerprint -> { kind, arm, run_id, ... }. With them, a forecast counts
// only if its arm's own receipt names it, and a settlement only if the
// settle job's receipt names it: records anyone else wrote to the data
// repository, however well dated, never count.
// Run statuses whose forecasts never count (runner/lib/summary.js).
export const NOT_COUNTED_RUN = ["degraded_mingstreet", "failed_evidence"];
// Too little Mingstreet data for an Arm A run: no working call, or fewer
// than half of two or more (runner/lib/forecast-run.js uses the same rule).
export const mingstreetDegraded = (calls, good) => good === 0 || (calls >= 2 && good / calls < 0.5);
// A run whose forecasts never count, whatever status it ended with: the
// status, the flags the runner records for every status, and (for Arm A)
// the Mingstreet call counts themselves.
export function runNotCounted(run) {
  const d = run?.details_end || {};
  if (NOT_COUNTED_RUN.includes(d.run_status)) return true;
  if (d.mingstreet_degraded === true || d.evidence_failed === true) return true;
  if (String(run?.arm) === "A") {
    const total = Number.isSafeInteger(d.mingstreet_calls_total) ? d.mingstreet_calls_total : null;
    const failed = Number.isSafeInteger(d.mingstreet_calls_failed) ? d.mingstreet_calls_failed : null;
    // No counts recorded: not shown to have had Mingstreet data.
    if (total === null || failed === null) return true;
    if ((d.forecasts ?? 1) > 0 && mingstreetDegraded(total, total - failed)) return true;
  }
  return false;
}

export function pilotStatus({ calendar, start, forecasts, instruments, now = new Date(), commitWindowMinutes = 15, referenceTimeEt = "10:15", n = PILOT_DAYS, lateWaiting = 0, runs = null, receipts = null }) {
  // With receipts, a run record counts only if the arm's own receipts name
  // its start and end records (anyone with the data token can write a run
  // record, with any deadline, instruments or alarms).
  const receiptedRun = (r, kinds = ["run_start", "run_end"]) => {
    if (!receipts) return true;
    const got = new Set([...receipts.values()].filter((e) => e.run_id === r.run_id && e.arm === r.arm && e.job === `arm-${String(r.arm).toLowerCase()}`).map((e) => e.kind));
    return kinds.every((k) => got.has(k));
  };
  const trustedRuns = runs ? runs.filter((r) => receiptedRun(r, ["run_start"])) : null;
  const runById = trustedRuns ? new Map(trustedRuns.map((r) => [r.run_id, r])) : null;
  const runIdOf = (v) => (typeof v.run === "string" ? v.run : v.run?.run_id ?? null);
  const fpOf = (x) => x?.fingerprint ?? x?.record?.fingerprint ?? null;
  const counts = (v) => {
    const labels = v.labels || [];
    if (labels.includes("LATE") || labels.includes("ARM_CONTAMINATED")) return false;
    if (receipts) {
      const rc = receipts.get(fpOf(v.original));
      if (!rc || rc.kind !== "forecast" || rc.arm !== v.arm || (rc.job && rc.job !== `arm-${String(v.arm).toLowerCase()}`) || (rc.run_id && runIdOf(v) && rc.run_id !== runIdOf(v))) return false;
    }
    if (!runById) return true;
    const run = runById.get(runIdOf(v));
    if (!run || !receiptedRun(run)) return false;
    if ((run.details_end?.write_alarms || []).length) return false;
    // An Arm A that worked without Mingstreet's data, or whose evidence
    // couldn't be saved, isn't the arm the experiment compares.
    if (runNotCounted(run)) return false;
    const deadline = Date.parse(run.details_start?.deadline ?? "");
    const saved = Date.parse(v.original?.written_at ?? v.written_at ?? "");
    // No recorded deadline (or save time): not shown on time.
    if (!Number.isFinite(deadline) || !Number.isFinite(saved)) return false;
    return saved <= deadline;
  };
  const settlementCounts = (x) => !receipts || (receipts.get(fpOf(x))?.kind === "settlement" && receipts.get(fpOf(x))?.job === "settle");
  // A day with trusted run records is held to the lists its own runs
  // recorded (an instrument added later can't fail it); a day without any
  // is held to today's list.
  const neededOn = (d) => {
    const need = new Set();
    let recorded = false;
    for (const r of trustedRuns || []) {
      if (r.date !== d || r.trigger?.mode === "dry") continue;
      for (const s of [...(r.details_start?.instruments || []), ...(r.details_end?.instruments || [])]) {
        if (typeof s !== "string" || DRY_INSTRUMENTS.includes(s)) continue;
        need.add(s);
        recorded = true;
      }
    }
    if (!recorded) for (const s of instruments) need.add(s);
    return [...need];
  };
  const days = pilotDays(calendar, start, n);
  const elapsed = days.filter((d) => nyTimeToDate(d, referenceTimeEt).getTime() + commitWindowMinutes * 60_000 <= now.getTime());
  // Dry runs' made-up instruments (test-ledger only) never count toward the pilot.
  const inWindow = forecasts.filter((v) => days.includes(dateOf(calendar, v)) && (v.arm === "A" || v.arm === "B") && !DRY_INSTRUMENTS.includes(bodyOf(v).subject));

  const perDay = elapsed.map((d) => {
    const row = { date: d };
    for (const arm of ["A", "B"]) {
      const fs = inWindow.filter((v) => v.arm === arm && dateOf(calendar, v) === d);
      const onTime = fs.filter(counts);
      const subjects = new Set(onTime.map((v) => bodyOf(v).subject));
      row[arm] = { saved: fs.length, on_time: onTime.length, complete: neededOn(d).every((s) => subjects.has(s)) };
    }
    row.both_saved = row.A.complete && row.B.complete;
    return row;
  });

  // A forecast counts once it is settled, or once its on-time limit has
  // passed without a settlement; one still inside its limit is neither a
  // success nor a failure yet.
  // Only forecasts that count are held to settlement (an unreceipted, late or
  // contaminated one can neither help nor hurt the share, nor hold the
  // verdict open).
  const counted = inWindow.filter(counts);
  const due = counted.filter((v) => Date.parse(horizonEndOf(calendar, v)) <= now.getTime() && (v.settlement || now.getTime() > onTimeLimit(calendar, v)));
  const settledOnTime = due.filter((v) => {
    // The first settlement counts; a later correction doesn't make it late.
    const all = (Array.isArray(v.settlements) && v.settlements.length ? v.settlements : v.settlement ? [v.settlement] : []).filter(settlementCounts);
    const times = all.map((x) => Date.parse(x?.written_at || x?.settled_at || x?.at)).filter(Number.isFinite);
    const s = times.length ? { written_at: new Date(Math.min(...times)).toISOString() } : null;
    if (!s) return false;
    const at = Date.parse(s.written_at || s.settled_at || s.at);
    return Number.isFinite(at) && at <= onTimeLimit(calendar, v);
  });
  const unsettled = due.filter((v) => v.status !== "settled");
  const unexplained = unsettled.filter((v) => !waitingReason(v));

  const daysBoth = perDay.filter((r) => r.both_saved).length;
  const shareOnTime = due.length ? settledOnTime.length / due.length : null;
  const finished = elapsed.length >= n && due.length === counted.length;
  return {
    start: days[0],
    end: days[days.length - 1],
    days_elapsed: elapsed.length,
    days_total: n,
    days_both_saved: daysBoth,
    days_missed: perDay.filter((r) => !r.both_saved).map((r) => r.date),
    forecasts: inWindow.length,
    counted: counted.length,
    due: due.length,
    settled_on_time: settledOnTime.length,
    share_settled_on_time: shareOnTime,
    unsettled: unsettled.length,
    unexplained: unexplained.map((v) => v.forecast_id),
    checks: {
      settled_on_time_95: shareOnTime === null ? null : shareOnTime >= 0.95,
      every_unsettled_explained: unexplained.length === 0,
      both_runs_19_of_20: finished ? daysBoth >= n - 1 : elapsed.length - daysBoth <= 1 ? null : false,
      no_late_records_waiting: lateWaiting === 0,
    },
    late_waiting: lateWaiting,
    finished,
    passed: finished ? shareOnTime >= 0.95 && unexplained.length === 0 && daysBoth >= n - 1 && lateWaiting === 0 : null,
    per_day: perDay,
  };
}

export function renderPilotStatus(s) {
  const yn = (v) => (v === null ? "not yet known" : v ? "yes" : "**no**");
  const pct = s.share_settled_on_time === null ? "n/a" : `${(s.share_settled_on_time * 100).toFixed(1)}%`;
  const lines = [
    `## Pilot: ${s.start} to ${s.end} (day ${s.days_elapsed} of ${s.days_total})`,
    "",
    `**${s.passed === null ? "In progress" : s.passed ? "Passed" : "Did not pass"}.**`,
    "",
    "| Check | Target | So far | Met |",
    "|---|---|---|---|",
    `| Forecasts settled on time | at least 95% | ${s.settled_on_time} of ${s.due} due (${pct}) | ${yn(s.checks.settled_on_time_95)} |`,
    `| Every unsettled forecast explained | all | ${s.unsettled} unsettled, ${s.unexplained.length} unexplained | ${yn(s.checks.every_unsettled_explained)} |`,
    `| Both runs saved every instrument | 19 of 20 days | ${s.days_both_saved} of ${s.days_elapsed} days | ${yn(s.checks.both_runs_19_of_20)} |`,
    `| No late-published records waiting for review | none | ${s.late_waiting ?? 0} waiting | ${yn(s.checks.no_late_records_waiting ?? true)} |`,
  ];
  if (s.days_missed.length) lines.push("", `Days a run missed: ${s.days_missed.join(", ")}.`);
  if (s.unexplained.length) lines.push("", `Unexplained unsettled forecasts: ${s.unexplained.join(", ")}.`);
  return lines.join("\n") + "\n";
}

// The last settle run of the day (18:37 New York) plus a margin for the job
// itself: on an early-close day (13:00 close) close + 3 hours would come
// before the settle runs, so the limit is never earlier than this.
export const LAST_SETTLE_ET = "18:37";
export const SETTLE_MARGIN_MINUTES = 20;

// Latest moment a settlement still counts as on time: the next trading day's
// close + 3 hours, and never before that day's last settle run has had time
// to finish.
export function onTimeLimit(calendar, v) {
  const b = bodyOf(v);
  const horizonDate = b.horizon_date || calendar.sessionDate(horizonEndOf(calendar, v));
  const next = calendar.nextTradingDay(horizonDate);
  const byClose = calendar.closeTime(next).getTime() + ON_TIME_SLACK_HOURS * 3600_000;
  const bySettle = nyTimeToDate(next, LAST_SETTLE_ET).getTime() + SETTLE_MARGIN_MINUTES * 60_000;
  return Math.max(byClose, bySettle);
}

// Why an unsettled forecast is unsettled, if anything recorded says so.
// (Field names follow docs/INTERFACES.md ForecastView; the older names are
// accepted while the ledger settles on one.)
export function waitingReason(v) {
  if (v.status === "closed") return v.closure?.reason || "closed";
  if (v.disputes?.length) return "disputed";
  return v.waiting_reason || v.status_reason || v.waiting?.reason || v.settlement_attempt?.reason || v.last_attempt?.reason || null;
}

function bodyOf(v) {
  return v.original?.body || v.original || v;
}
function dateOf(calendar, v) {
  return calendar.sessionDate(bodyOf(v).reference_time);
}
function horizonEndOf(calendar, v) {
  const b = bodyOf(v);
  return b.horizon_end || calendar.horizonEnd(b.reference_time, b.horizon_trading_days || 1).end;
}
