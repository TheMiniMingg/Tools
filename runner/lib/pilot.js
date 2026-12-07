// runner/lib/pilot.js: the 20-trading-day pilot's pass criteria (roadmap
// section 09): at least 95% of forecasts settled on time, every unsettled
// forecast explained, and both runs saved on at least 19 of the 20 days.
//
// "Settled on time" means settled within one calendar day of the horizon
// close (the first after-close job, with a day's slack for a late close
// feed). "Saved" means the arm's run committed every instrument on that day
// within the commit window.

export const PILOT_DAYS = 20;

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
export function pilotStatus({ calendar, start, forecasts, instruments, now = new Date(), commitWindowMinutes = 15, n = PILOT_DAYS }) {
  const days = pilotDays(calendar, start, n);
  const today = calendar.sessionDate(now);
  const elapsed = days.filter((d) => d <= today);
  const inWindow = forecasts.filter((v) => days.includes(dateOf(calendar, v)) && (v.arm === "A" || v.arm === "B"));

  const perDay = elapsed.map((d) => {
    const row = { date: d };
    for (const arm of ["A", "B"]) {
      const fs = inWindow.filter((v) => v.arm === arm && dateOf(calendar, v) === d);
      const onTime = fs.filter((v) => !(v.labels || []).includes("LATE"));
      const subjects = new Set(onTime.map((v) => bodyOf(v).subject));
      row[arm] = { saved: fs.length, on_time: onTime.length, complete: instruments.every((s) => subjects.has(s)) };
    }
    row.both_saved = row.A.complete && row.B.complete;
    return row;
  });

  const due = inWindow.filter((v) => Date.parse(horizonEndOf(calendar, v)) <= now.getTime());
  const settledOnTime = due.filter((v) => {
    const s = v.settlement;
    if (!s) return false;
    const at = Date.parse(s.written_at || s.settled_at || s.at);
    return Number.isFinite(at) && at - Date.parse(horizonEndOf(calendar, v)) <= 24 * 3600_000;
  });
  const unsettled = due.filter((v) => v.status !== "settled");
  const unexplained = unsettled.filter((v) => !(v.waiting_reason || v.closure?.reason || v.disputes?.length || v.status === "closed"));

  const daysBoth = perDay.filter((r) => r.both_saved).length;
  const shareOnTime = due.length ? settledOnTime.length / due.length : null;
  const finished = elapsed.length >= n && due.length === inWindow.length;
  return {
    start: days[0],
    end: days[days.length - 1],
    days_elapsed: elapsed.length,
    days_total: n,
    days_both_saved: daysBoth,
    days_missed: perDay.filter((r) => !r.both_saved).map((r) => r.date),
    forecasts: inWindow.length,
    due: due.length,
    settled_on_time: settledOnTime.length,
    share_settled_on_time: shareOnTime,
    unsettled: unsettled.length,
    unexplained: unexplained.map((v) => v.forecast_id),
    checks: {
      settled_on_time_95: shareOnTime === null ? null : shareOnTime >= 0.95,
      every_unsettled_explained: unexplained.length === 0,
      both_runs_19_of_20: finished ? daysBoth >= n - 1 : elapsed.length - daysBoth <= 1 ? null : false,
    },
    finished,
    passed: finished ? shareOnTime >= 0.95 && unexplained.length === 0 && daysBoth >= n - 1 : null,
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
  ];
  if (s.days_missed.length) lines.push("", `Days a run missed: ${s.days_missed.join(", ")}.`);
  if (s.unexplained.length) lines.push("", `Unexplained unsettled forecasts: ${s.unexplained.join(", ")}.`);
  return lines.join("\n") + "\n";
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
