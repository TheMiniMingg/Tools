import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zonedTimeToUtc, zonedDate, isIsoUtc, isDateString, addDays } from '../../core/shared/time.js';
import { plainCalendar, makeTradingCalendar } from '../../core/shared/calendar.js';

test('zonedTimeToUtc handles both sides of daylight saving', () => {
  // 2026: DST ends Sunday 1 Nov. 16:00 ET is 20:00Z before and 21:00Z after.
  assert.equal(zonedTimeToUtc('2026-10-30', '16:00', 'America/New_York').toISOString(), '2026-10-30T20:00:00.000Z');
  assert.equal(zonedTimeToUtc('2026-11-02', '16:00', 'America/New_York').toISOString(), '2026-11-02T21:00:00.000Z');
  assert.equal(zonedTimeToUtc('2026-12-07', '10:15', 'America/New_York').toISOString(), '2026-12-07T15:15:00.000Z');
  assert.equal(zonedDate('2026-12-08T03:00:00Z'), '2026-12-07');
});

test('date and time validators', () => {
  assert.ok(isIsoUtc('2026-12-07T15:15:00.000Z'));
  assert.ok(!isIsoUtc('2026-12-07T15:15:00+00:00'));
  assert.ok(isDateString('2028-02-29'));
  assert.ok(!isDateString('2026-02-29'));
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
});

const testExchange = makeTradingCalendar({
  name: 'test-exchange',
  timezone: 'America/New_York',
  closeTime: '16:00',
  earlyCloseTime: '13:00',
  holidays: ['2026-11-26', '2026-12-25'],
  earlyCloses: ['2026-11-27', '2026-12-24'],
  coverage: ['2026-01-01', '2027-12-31'],
});

test('trading calendar skips weekends and holidays, uses half-day closes', () => {
  assert.equal(testExchange.isTradingDay('2026-11-26'), false);
  assert.equal(testExchange.nextTradingDay('2026-11-25'), '2026-11-27');
  assert.equal(testExchange.closeTime('2026-11-27').toISOString(), '2026-11-27T18:00:00.000Z');
  assert.equal(testExchange.addTradingDays('2026-12-24', 1), '2026-12-28');
  assert.equal(testExchange.tradingDaysBetween('2026-11-25', '2026-11-30'), 2);
  assert.throws(() => testExchange.closeTime('2026-12-25'), /not a trading day/);
  assert.throws(() => testExchange.isTradingDay('2028-01-03'), /no holiday data/);
});

test('horizon end across a holiday and a DST change (DL04 calendar part)', () => {
  // Reference Wed 2026-10-28 10:15 ET (EDT); 3 trading days -> Mon 2026-11-02, after DST ended.
  const h = testExchange.horizonEnd('2026-10-28T14:15:00Z', 3);
  assert.deepEqual(h, { date: '2026-11-02', end: '2026-11-02T21:00:00.000Z' });
  // Reference Wed 2026-11-25; 1 trading day crosses Thanksgiving -> Fri half day 13:00 ET.
  assert.deepEqual(testExchange.horizonEnd('2026-11-25T15:15:00Z', 1), { date: '2026-11-27', end: '2026-11-27T18:00:00.000Z' });
});

test('plain calendar counts every day', () => {
  const c = plainCalendar();
  assert.deepEqual(c.horizonEnd('2026-12-05T12:00:00Z', 2), { date: '2026-12-07', end: '2026-12-07T23:59:59.000Z' });
  assert.equal(c.isTradingDay('2026-12-06'), true);
});

test('one horizon that crosses both a holiday and the end of daylight saving (DL04)', () => {
  const cal = makeTradingCalendar({ name: 'dl04', timezone: 'America/New_York', closeTime: '16:00', holidays: ['2026-11-02'], coverage: ['2026-01-01', '2026-12-31'] });
  // Reference Fri 30 Oct 10:15 EDT; next trading day skips the weekend (DST ends Sun 1 Nov)
  // and the Monday holiday, so the horizon is Tue 3 Nov 16:00 EST = 21:00Z.
  assert.deepEqual(cal.horizonEnd('2026-10-30T14:15:00Z', 1), { date: '2026-11-03', end: '2026-11-03T21:00:00.000Z' });
});

test('a wall time in a gap that runs past midnight lands on the last second before it, same date (Round B7 L3)', async () => {
  const { zonedTimeToUtc } = await import('../../core/shared/time.js');
  // Samoa skipped 30 December 2011 entirely: 23:59:59 on the 29th was followed by 00:00 on the 31st.
  assert.equal(zonedTimeToUtc('2011-12-30', '10:00', 'Pacific/Apia').toISOString(), '2011-12-30T09:59:59.000Z');
  assert.equal(zonedTimeToUtc('2011-12-31', '00:30', 'Pacific/Apia').toISOString(), '2011-12-30T10:30:00.000Z');
  // An ordinary spring-forward gap is unchanged: 02:30 reads as 03:30 EDT.
  assert.equal(zonedTimeToUtc('2026-03-08', '02:30', 'America/New_York').toISOString(), '2026-03-08T07:30:00.000Z');
});

test('zonedTimeToUtc refuses times that do not exist on a clock (Round C8 L2)', async () => {
  for (const t of ['25:00', '10:61', '10', '9:30', '24:00']) assert.throws(() => zonedTimeToUtc('2026-11-02', t, 'America/New_York'), (e) => e.code === 'VALIDATION', t);
  assert.equal(zonedTimeToUtc('2026-11-02', '10:15:30', 'America/New_York').toISOString(), '2026-11-02T15:15:30.000Z');
});
