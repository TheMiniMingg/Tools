// Calendars decide when horizons end.
//
// Interface (every calendar implements all of these; dates are 'YYYY-MM-DD'
// in the calendar's own time zone, instants are Dates or ISO strings):
//   name                        string
//   timezone                    IANA zone
//   isTradingDay(date)          boolean
//   closeTime(date)             Date: the instant the session closes (half days included)
//   sessionDate(instant)        'YYYY-MM-DD' of an instant in the calendar's zone
//   nextTradingDay(date)        first trading day strictly after date
//   prevTradingDay(date)        last trading day strictly before date
//   addTradingDays(date, n)     n-th trading day strictly after date (n >= 1); n = 0 gives date itself
//   horizonEnd(referenceTime, n)  { date, end }: the close of the n-th trading day
//                                after the reference session (end is an ISO UTC string)
//   tradingDaysBetween(a, b)    trading days d with a < d <= b
//
// plainCalendar() is the built-in default (every day counts). makeTradingCalendar()
// builds an exchange calendar from a holiday list; the Mingstreet adapter uses
// it for US markets. Because closes are computed as zoned wall-clock times and
// stored in UTC, daylight-saving changes never move a due date.

import { addDays, dayOfWeek, isDateString, toDate, zonedDate, zonedTimeToUtc } from './time.js';
import { ValidationError } from './errors.js';

function checkDate(d) {
  if (!isDateString(d)) throw new ValidationError(`invalid date: ${d}`);
}

/** Instants must be Dates or ISO strings with a time and zone; a bare date is ambiguous. */
function checkInstant(v) {
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) throw new ValidationError('invalid Date');
    return toDate(v);
  }
  const m = typeof v === 'string' && /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.exec(v);
  if (m && isDateString(m[1])) {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw new ValidationError(`invalid time ${JSON.stringify(v)}`);
    return toDate(v);
  }
  throw new ValidationError(`an instant must be a Date or an ISO time with a zone, got ${JSON.stringify(v)}`);
}

function build({ name, timezone, isTradingDay, closeClock }) {
  const cal = {
    name,
    timezone,
    isTradingDay(date) {
      checkDate(date);
      return isTradingDay(date);
    },
    closeTime(date) {
      checkDate(date);
      if (!isTradingDay(date)) throw new ValidationError(`${date} is not a trading day in ${name}`);
      return zonedTimeToUtc(date, closeClock(date), timezone);
    },
    sessionDate(instant) {
      return zonedDate(checkInstant(instant), timezone);
    },
    nextTradingDay(date) {
      checkDate(date);
      let d = date;
      for (let i = 0; i < 400; i++) {
        d = addDays(d, 1);
        if (isTradingDay(d)) return d;
      }
      throw new ValidationError(`no trading day within 400 days after ${date}`);
    },
    prevTradingDay(date) {
      checkDate(date);
      let d = date;
      for (let i = 0; i < 400; i++) {
        d = addDays(d, -1);
        if (isTradingDay(d)) return d;
      }
      throw new ValidationError(`no trading day within 400 days before ${date}`);
    },
    addTradingDays(date, n) {
      checkDate(date);
      if (!Number.isInteger(n) || n < 0 || n > 10_000) throw new ValidationError('n must be an integer from 0 to 10000');
      let d = date;
      for (let i = 0; i < n; i++) d = cal.nextTradingDay(d);
      return d;
    },
    horizonEnd(referenceTime, n) {
      if (!Number.isInteger(n) || n < 1 || n > 10_000) throw new ValidationError('horizon must be 1 to 10000 trading days');
      const date = cal.addTradingDays(cal.sessionDate(referenceTime), n);
      return { date, end: cal.closeTime(date).toISOString() };
    },
    tradingDaysBetween(a, b) {
      checkDate(a);
      checkDate(b);
      let count = 0;
      for (let d = addDays(a, 1); d <= b; d = addDays(d, 1)) if (isTradingDay(d)) count++;
      return count;
    },
  };
  return Object.freeze(cal);
}

/**
 * Plain calendar days. Every day is a "trading day" and closes at
 * `closeTime` (default 23:59:59) in `timezone` (default UTC).
 */
const CLOCK_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

function checkZone(timezone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    throw new ValidationError(`unknown time zone: ${timezone}`);
  }
}

function checkClock(field, v) {
  if (typeof v !== 'string' || !CLOCK_RE.test(v)) throw new ValidationError(`${field} must be HH:MM or HH:MM:SS, got ${v}`);
}

const seconds = (hhmmss) => {
  const [h, m, s = '0'] = hhmmss.split(':');
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
};

export function plainCalendar({ timezone = 'UTC', closeTime = '23:59:59' } = {}) {
  checkZone(timezone);
  checkClock('closeTime', closeTime);
  return build({ name: `plain:${timezone}`, timezone, isTradingDay: () => true, closeClock: () => closeTime });
}

/**
 * An exchange calendar: weekdays except holidays, closing at `closeTime`,
 * or `earlyCloseTime` on listed half days.
 * @param {object} o
 * @param {string} o.name
 * @param {string} o.timezone            e.g. 'America/New_York'
 * @param {string} o.closeTime           e.g. '16:00'
 * @param {string} [o.earlyCloseTime]    e.g. '13:00'
 * @param {string[]} [o.holidays]        'YYYY-MM-DD'
 * @param {string[]} [o.earlyCloses]     'YYYY-MM-DD'
 * @param {[string,string]} [o.coverage] first and last date the holiday list covers;
 *                                       asking outside it throws rather than guessing
 */
export function makeTradingCalendar({ name, timezone, closeTime, earlyCloseTime, holidays = [], earlyCloses = [], coverage }) {
  if (typeof name !== 'string' || !name) throw new ValidationError('calendar needs a name');
  checkZone(timezone);
  checkClock('closeTime', closeTime);
  if (earlyCloses.length || earlyCloseTime !== undefined) checkClock('earlyCloseTime', earlyCloseTime);
  const hol = new Set(holidays);
  const early = new Set(earlyCloses);
  for (const d of [...hol, ...early]) checkDate(d);
  for (const d of early) if (hol.has(d)) throw new ValidationError(`${d} is listed as both a holiday and an early close`);
  for (const d of early) {
    const w = dayOfWeek(d);
    if (w === 0 || w === 6) throw new ValidationError(`early close ${d} falls on a weekend`);
  }
  if (earlyCloses.length && seconds(earlyCloseTime) >= seconds(closeTime)) throw new ValidationError('earlyCloseTime must be before closeTime');
  if (coverage !== undefined) {
    if (!Array.isArray(coverage) || coverage.length !== 2) throw new ValidationError('coverage must be [firstDate, lastDate]');
    coverage.forEach(checkDate);
    if (coverage[0] > coverage[1]) throw new ValidationError('coverage start is after its end');
    for (const d of [...hol, ...early]) if (d < coverage[0] || d > coverage[1]) throw new ValidationError(`${d} is outside the calendar's coverage`);
  }
  const isTradingDay = (d) => {
    if (coverage && (d < coverage[0] || d > coverage[1])) throw new ValidationError(`${name} has no holiday data for ${d} (covers ${coverage[0]} to ${coverage[1]})`);
    const w = dayOfWeek(d);
    return w !== 0 && w !== 6 && !hol.has(d);
  };
  return build({ name, timezone, isTradingDay, closeClock: (d) => (early.has(d) ? earlyCloseTime : closeTime) });
}
