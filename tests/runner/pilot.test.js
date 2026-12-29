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
  // The late forecast doesn't count at all (not due either); of the rest,
  // the slow one and the waiting one aren't settled on time.
  assert.equal(s.due, all.length - 1);
  assert.equal(s.settled_on_time, all.length - 3);
  assert.deepEqual(s.unexplained, [all[9].forecast_id]);
  assert.equal(s.checks.every_unsettled_explained, false);
});

test("an unfinished pilot is in progress", () => {
  const s = pilotStatus({ calendar, start: "2026-12-21", forecasts: [], instruments, now: new Date("2026-12-22T16:00:00Z") });
  assert.equal(s.passed, null);
  assert.equal(s.days_elapsed, 2);
  assert.match(renderPilotStatus(s), /In progress/);
});

test("a report written before a day's runs doesn't count that day as missed", () => {
  const days = pilotDays(calendar, "2026-12-21");
  const done = ["2026-12-21"].flatMap((date) => ["A", "B"].flatMap((arm) => instruments.map((subject) => view({ arm, subject, date }))));
  // 07:03 New York on day 2 (a Monday-style report time): day 2 hasn't run yet.
  const early = pilotStatus({ calendar, start: "2026-12-21", forecasts: done, instruments, now: new Date("2026-12-22T12:03:00Z") });
  assert.equal(early.days_elapsed, 1);
  assert.deepEqual(early.days_missed, []);
  // At 10:31 the window has closed, and a day with no forecasts is missed.
  const late = pilotStatus({ calendar, start: "2026-12-21", forecasts: done, instruments, now: new Date("2026-12-22T15:31:00Z") });
  assert.deepEqual(late.days_missed, [days[1]]);
});

test("on time means settled by the next trading day's settle runs, so weekends and holidays don't count", () => {
  // A forecast made Thursday 2026-12-24 has Monday 12-28 as its horizon (Friday is a holiday);
  // it is on time if settled by Tuesday 12-29's close + 3 hours.
  const v = view({ arm: "A", subject: "TSTA", date: "2026-12-24", settledAfterHours: 25 });
  const now = new Date("2027-01-10T00:00:00Z");
  const s = pilotStatus({ calendar, start: "2026-12-24", forecasts: [v], instruments: ["TSTA"], now, n: 1 });
  assert.equal(s.settled_on_time, 1);
  const tooSlow = view({ arm: "A", subject: "TSTA", date: "2026-12-24", settledAfterHours: 24 + 6 });
  assert.equal(pilotStatus({ calendar, start: "2026-12-24", forecasts: [tooSlow], instruments: ["TSTA"], now, n: 1 }).settled_on_time, 0);
});

test("on an early-close day the on-time limit is never before that day's 18:37 settle run has finished", () => {
  // Made Tuesday 2026-11-24, horizon Wednesday 11-25; the next trading day,
  // Friday 11-27, closes at 13:00. Close + 3 h is 16:00 New York, before the
  // 18:37 settle run, so the limit is 18:57 New York (23:57 UTC).
  const v = view({ arm: "A", subject: "TSTA", date: "2026-11-24", settledAfterHours: 0 });
  v.settlement = { written_at: "2026-11-27T23:45:00Z" };
  const now = new Date("2026-12-10T00:00:00Z");
  assert.equal(pilotStatus({ calendar, start: "2026-11-24", forecasts: [v], instruments: ["TSTA"], now, n: 1 }).settled_on_time, 1);
  v.settlement = { written_at: "2026-11-28T00:05:00Z" };
  assert.equal(pilotStatus({ calendar, start: "2026-11-24", forecasts: [v], instruments: ["TSTA"], now, n: 1 }).settled_on_time, 0);
});

test("an unsettled forecast still inside its on-time limit counts neither for nor against the pilot", () => {
  const v = view({ arm: "A", subject: "TSTA", date: "2026-12-07", status: "waiting", reason: "NOT_FINAL" });
  // Horizon 12-08; on-time limit is 12-09's close + 3 h. At 12-08 22:00 UTC it is waiting normally.
  const inside = pilotStatus({ calendar, start: "2026-12-07", forecasts: [v], instruments: ["TSTA"], now: new Date("2026-12-08T22:00:00Z"), n: 1 });
  assert.equal(inside.due, 0);
  assert.equal(inside.share_settled_on_time, null);
  assert.equal(inside.unsettled, 0);
  assert.equal(inside.finished, false);
  const after = pilotStatus({ calendar, start: "2026-12-07", forecasts: [v], instruments: ["TSTA"], now: new Date("2026-12-10T12:00:00Z"), n: 1 });
  assert.equal(after.due, 1);
  assert.equal(after.settled_on_time, 0);
  assert.equal(after.unsettled, 1);
});

test("a clean finished pilot doesn't pass while late-published records wait for review", () => {
  const days = pilotDays(calendar, "2026-12-21");
  const now = new Date("2027-02-01T00:00:00Z");
  const all = days.flatMap((date) => ["A", "B"].flatMap((arm) => instruments.map((subject) => view({ arm, subject, date }))));
  const s = pilotStatus({ calendar, start: "2026-12-21", forecasts: all, instruments, now, lateWaiting: 2 });
  assert.equal(s.passed, false);
  assert.equal(s.checks.no_late_records_waiting, false);
  assert.match(renderPilotStatus(s), /No late-published records waiting for review \| none \| 2 waiting \| \*\*no\*\*/);
  assert.equal(pilotStatus({ calendar, start: "2026-12-21", forecasts: all, instruments, now }).passed, true);
});
