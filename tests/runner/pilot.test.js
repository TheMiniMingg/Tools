import { test } from "node:test";
import assert from "node:assert/strict";
import { createUsMarketCalendar } from "../../adapters/mingstreet/calendar.js";
import { pilotDays, pilotStatus, renderPilotStatus } from "../../runner/lib/pilot.js";

const calendar = createUsMarketCalendar();
const instruments = ["TSTA", "TSTB"];

function view({ arm, subject, date, settledAfterHours = 1, late = false, status = "settled", reason }) {
  const reference_time = new Date(Date.parse(`${date}T15:15:00Z`)).toISOString();
  const h = calendar.horizonEnd(reference_time, 1);
  return {
    forecast_id: `${arm}-${subject}-${date}`,
    arm,
    status,
    labels: late ? ["LATE"] : [],
    original: { body: { subject, reference_time, horizon_trading_days: 1 } },
    settlement: status === "settled" ? { written_at: new Date(Date.parse(h.end) + settledAfterHours * 3600_000).toISOString() } : null,
    waiting_reason: reason,
  };
}

test("pilot days skip weekends and holidays", () => {
  const d = pilotDays(calendar, "2026-12-21");
  assert.equal(d.length, 20);
  assert.ok(!d.includes("2026-12-25") && !d.includes("2027-01-01"));
  assert.equal(d[0], "2026-12-21");
});

test("a clean finished pilot passes; one missed day is allowed, two are not", () => {
  const days = pilotDays(calendar, "2026-12-21");
  const now = new Date("2027-02-01T00:00:00Z");
  const all = days.flatMap((date) => ["A", "B"].flatMap((arm) => instruments.map((subject) => view({ arm, subject, date }))));
  const ok = pilotStatus({ calendar, start: "2026-12-21", forecasts: all, instruments, now });
  assert.equal(ok.passed, true);
  assert.equal(ok.days_both_saved, 20);
  const oneMissed = all.filter((v) => !(v.arm === "B" && v.original.body.reference_time.startsWith(days[3])));
  assert.equal(pilotStatus({ calendar, start: "2026-12-21", forecasts: oneMissed, instruments, now }).passed, true);
  const twoMissed = oneMissed.filter((v) => !(v.arm === "A" && v.original.body.reference_time.startsWith(days[4])));
  const s = pilotStatus({ calendar, start: "2026-12-21", forecasts: twoMissed, instruments, now });
  assert.equal(s.passed, false);
  assert.deepEqual(s.days_missed, [days[3], days[4]]);
  assert.match(renderPilotStatus(s), /Did not pass/);
});

test("late forecasts don't count as saved; slow or unexplained settlements fail the pilot", () => {
  const now = new Date("2027-02-01T00:00:00Z");
  const days = pilotDays(calendar, "2026-12-21");
  let all = days.flatMap((date) => ["A", "B"].flatMap((arm) => instruments.map((subject) => view({ arm, subject, date }))));
  all[0] = view({ arm: "A", subject: "TSTA", date: days[0], late: true });
  all[5] = view({ arm: "A", subject: "TSTB", date: days[1], settledAfterHours: 50 });
  all[9] = view({ arm: "B", subject: "TSTA", date: days[2], status: "waiting" });
  const s = pilotStatus({ calendar, start: "2026-12-21", forecasts: all, instruments, now });
  assert.equal(s.per_day[0].A.complete, false);
  assert.equal(s.settled_on_time, all.length - 2);
  assert.deepEqual(s.unexplained, [all[9].forecast_id]);
  assert.equal(s.checks.every_unsettled_explained, false);
});

test("an unfinished pilot is in progress", () => {
  const s = pilotStatus({ calendar, start: "2026-12-21", forecasts: [], instruments, now: new Date("2026-12-22T12:00:00Z") });
  assert.equal(s.passed, null);
  assert.equal(s.days_elapsed, 2);
  assert.match(renderPilotStatus(s), /In progress/);
});
