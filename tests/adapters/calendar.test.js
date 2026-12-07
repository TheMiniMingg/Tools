import { test } from "node:test";
import assert from "node:assert/strict";
import { createUsMarketCalendar, nyTimeToDate, nyParts, isEarlyClose } from "../../adapters/mingstreet/calendar.js";

const cal = createUsMarketCalendar();

test("weekends and holidays are not trading days", () => {
  assert.equal(cal.isTradingDay("2026-12-07"), true); // Monday
  assert.equal(cal.isTradingDay("2026-12-05"), false); // Saturday
  assert.equal(cal.isTradingDay("2026-12-25"), false); // Christmas
  assert.equal(cal.isTradingDay("2026-07-03"), false); // Independence Day observed
  assert.equal(cal.isTradingDay("2027-12-24"), false); // Christmas observed
  assert.equal(cal.isTradingDay("2027-12-31"), true); // 1 Jan 2028 is a Saturday, not observed
});

test("closes: 16:00 New York, 13:00 on early closes, across daylight saving", () => {
  assert.equal(cal.closeTime("2026-10-30").toISOString(), "2026-10-30T20:00:00.000Z"); // EDT
  assert.equal(cal.closeTime("2026-11-02").toISOString(), "2026-11-02T21:00:00.000Z"); // EST
  assert.equal(cal.closeTime("2026-11-27").toISOString(), "2026-11-27T18:00:00.000Z"); // early close, EST
  assert.equal(cal.closeTime("2028-07-03").toISOString(), "2028-07-03T17:00:00.000Z"); // early close, EDT
  assert.throws(() => cal.closeTime("2026-12-25"), /not a trading day/);
});

test("DL04: a one-day horizon that crosses a holiday and a daylight-saving change lands on the right close", () => {
  // Thu 25 Mar 2027 -> Good Friday 26 Mar is closed -> Mon 29 Mar.
  assert.equal(cal.addTradingDays("2027-03-25", 1), "2027-03-29");
  // Fri 12 Mar 2027 (EST) -> clocks change Sun 14 Mar -> Mon 15 Mar closes at 20:00Z (EDT).
  assert.equal(cal.addTradingDays("2027-03-12", 1), "2027-03-15");
  assert.equal(cal.closeTime("2027-03-12").toISOString(), "2027-03-12T21:00:00.000Z");
  assert.equal(cal.closeTime("2027-03-15").toISOString(), "2027-03-15T20:00:00.000Z");
  // Wed 25 Nov 2026 -> Thanksgiving -> Fri 27 Nov, an early close.
  assert.equal(cal.addTradingDays("2026-11-25", 1), "2026-11-27");
  assert.equal(isEarlyClose("2026-11-27"), true);
  assert.deepEqual(cal.horizonEnd("2026-11-25T15:15:00Z", 1), { date: "2026-11-27", end: "2026-11-27T18:00:00.000Z" });
  assert.deepEqual(cal.horizonEnd("2027-03-12T15:15:00Z", 1), { date: "2027-03-15", end: "2027-03-15T20:00:00.000Z" });
});

test("previous trading day and counting", () => {
  assert.equal(cal.prevTradingDay("2026-12-28"), "2026-12-24");
  assert.equal(cal.tradingDaysBetween("2026-12-24", "2026-12-28"), 1);
  assert.equal(cal.addTradingDays("2026-12-07", 0), "2026-12-07");
});

test("unknown years fail loudly", () => {
  assert.throws(() => cal.isTradingDay("2029-01-02"), /no holiday data for 2029-01-02/);
  assert.throws(() => cal.isTradingDay("12/07/2026"), /invalid date/);
});

test("New York wall-clock conversion", () => {
  assert.equal(nyTimeToDate("2026-12-07", "10:15").toISOString(), "2026-12-07T15:15:00.000Z");
  assert.equal(nyTimeToDate("2026-07-07", "10:15").toISOString(), "2026-07-07T14:15:00.000Z");
  assert.equal(cal.sessionDate(new Date("2026-12-08T03:00:00Z")), "2026-12-07");
  assert.equal(nyParts(new Date("2026-03-08T07:30:00Z")).time, "03:30:00"); // just after spring-forward
});
