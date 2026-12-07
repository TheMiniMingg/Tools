// Time helpers. Records store UTC ISO-8601 strings with milliseconds and a Z.
// Display uses New York time by default.

import { ValidationError } from './errors.js';

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A clock is a function returning a Date. Tests inject fixed clocks. */
export const systemClock = () => new Date();

/** Fixed or stepping clock for tests: fixedClock('2026-12-07T15:15:00Z'). */
export function fixedClock(iso) {
  let t = toDate(iso).getTime();
  const clock = () => new Date(t);
  clock.set = (v) => {
    t = toDate(v).getTime();
  };
  clock.advance = (ms) => {
    t += ms;
  };
  return clock;
}

export function isIsoUtc(s) {
  if (typeof s !== 'string' || !ISO_UTC.test(s)) return false;
  const t = Date.parse(s);
  // Round-trip the calendar part so impossible dates (2026-02-30) are refused.
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 19) === s.slice(0, 19);
}

export function isDateString(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const ISO_ZONED = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,9})?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;

/**
 * Accepts a Date, an ISO string with a time and a zone (Z or +hh:mm), or
 * epoch milliseconds (fractions dropped); returns a valid Date or throws ValidationError. Strings without a
 * zone are refused: they would mean different instants on different machines.
 */
export function toDate(v) {
  let d;
  if (v instanceof Date) d = new Date(v.getTime());
  else if (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 8.64e15) d = new Date(Math.floor(v)); // fractions of a ms are dropped
  else if (typeof v === 'string') {
    const m = ISO_ZONED.exec(v);
    if (!m || !isDateString(m[1])) throw new ValidationError(`invalid time: ${JSON.stringify(v)} (use an ISO time with a zone, like 2026-12-07T15:15:00Z)`);
    d = new Date(v);
  } else throw new ValidationError(`invalid time: ${String(v)}`);
  if (Number.isNaN(d.getTime())) throw new ValidationError(`invalid time: ${String(v)}`);
  return d;
}

/** Canonical UTC string for storage: 2026-12-07T15:15:00.000Z */
export function toIso(v) {
  return toDate(v).toISOString();
}

const partsCache = new Map();
function formatter(tz) {
  let f = partsCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    partsCache.set(tz, f);
  }
  return f;
}

/** Wall-clock parts of an instant in a time zone. */
export function zonedParts(v, tz = 'America/New_York') {
  const parts = {};
  for (const p of formatter(tz).formatToParts(toDate(v))) parts[p.type] = p.value;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}:${parts.second}`,
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

/** The calendar date (YYYY-MM-DD) of an instant in a time zone. */
export function zonedDate(v, tz = 'America/New_York') {
  return zonedParts(v, tz).date;
}

/**
 * The UTC instant of a wall-clock time in a time zone, e.g.
 * zonedTimeToUtc('2026-12-07', '10:15', 'America/New_York').
 * Handles daylight saving by iterating on the zone offset.
 */
export function zonedTimeToUtc(dateStr, timeStr, tz = 'America/New_York') {
  if (!isDateString(dateStr)) throw new ValidationError(`invalid date: ${dateStr}`);
  if (typeof timeStr !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(timeStr)) throw new ValidationError(`invalid time: ${timeStr} (use HH:MM or HH:MM:SS, 00:00 to 23:59)`);
  const [h, m, s = '0'] = timeStr.split(':');
  const target = Date.UTC(
    Number(dateStr.slice(0, 4)),
    Number(dateStr.slice(5, 7)) - 1,
    Number(dateStr.slice(8, 10)),
    Number(h),
    Number(m),
    Number(s),
  );
  let guess = target;
  for (let k = 0; k < 4; k++) {
    const p = zonedParts(guess, tz);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = asUtc - target;
    if (diff === 0) break;
    guess -= diff;
  }
  const wall = (ms) => {
    const p = zonedParts(ms, tz);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  };
  if (wall(guess) !== target) {
    // The wall time doesn't exist (skipped by a daylight-saving change): read
    // it with the offset in force before the change, which lands just after
    // the gap on the same date (02:30 on a spring-forward night becomes 03:30).
    const before = target - 86_400_000;
    guess = target - (wall(before) - before);
    const wallDate = (ms) => new Date(wall(ms)).toISOString().slice(0, 10);
    if (wallDate(guess) !== dateStr) {
      // The gap runs past midnight: use the last whole second before it, on the
      // same date (found by search, since neither offset lands there).
      let lo = target - 14 * 3_600_000; // wall time on or before dateStr in every zone
      while (wallDate(lo) > dateStr) lo -= 3_600_000;
      let hi = target + 28 * 3_600_000;
      lo = Math.floor(lo / 1000);
      hi = Math.floor(hi / 1000);
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (wallDate(mid * 1000) <= dateStr && wall(mid * 1000) < target) lo = mid;
        else hi = mid;
      }
      guess = lo * 1000;
    }
  }
  return new Date(guess);
}

/** Add n calendar days to a YYYY-MM-DD string. */
export function addDays(dateStr, n) {
  if (!isDateString(dateStr)) throw new ValidationError(`invalid date: ${JSON.stringify(dateStr)}`);
  if (!Number.isInteger(n)) throw new ValidationError(`days must be a whole number, got ${n}`);
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Day of week of a YYYY-MM-DD string, 0 = Sunday. */
export function dayOfWeek(dateStr) {
  if (!isDateString(dateStr)) throw new ValidationError(`invalid date: ${JSON.stringify(dateStr)}`);
  return new Date(`${dateStr}T00:00:00Z`).getUTCDay();
}

/** "2026-12-07 10:15:00 ET" style display string. */
export function formatNy(v) {
  const p = zonedParts(v, 'America/New_York');
  return `${p.date} ${p.time} ET`;
}
