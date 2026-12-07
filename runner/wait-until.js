#!/usr/bin/env node
// runner/wait-until.js: sleep until a moment, then exit 0.
//   node runner/wait-until.js --date 2026-12-07 --et 10:15 [--max-minutes 40]
//   node runner/wait-until.js --at 2026-12-07T15:15:00Z  [--max-minutes 40]
//        [--max-late-minutes 3]
// Exits at once if the time has passed (exit 1 instead if it passed more than
// --max-late-minutes ago); exits 1 rather than wait longer than the max;
// exits 2 on bad arguments.

import { msUntilEt } from "./lib/schedule.js";
import { nyTimeToDate } from "../adapters/mingstreet/calendar.js";

const argv = process.argv.slice(2);
const get = (k) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const usage = (why) => {
  console.error(`wait-until: ${why}\nusage: wait-until.js (--date YYYY-MM-DD --et HH:MM | --at ISO-TIME) [--max-minutes N]`);
  process.exit(2);
};
const maxRaw = get("max-minutes");
const maxMin = maxRaw === undefined ? 45 : Number(maxRaw);
if (!Number.isFinite(maxMin) || maxMin < 0 || maxMin > 600) usage(`--max-minutes must be a number from 0 to 600, got ${JSON.stringify(maxRaw)}`);

let ms;
let label;
const at = get("at");
if (at) {
  const t = Date.parse(at);
  if (!/T.*(Z|[+-]\d\d:?\d\d)$/.test(at) || !Number.isFinite(t)) usage(`--at must be an ISO time with a zone, got ${JSON.stringify(at)}`);
  ms = Math.max(0, t - Date.now());
  label = new Date(t).toISOString();
} else {
  const date = get("date");
  const et = get("et");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "") || !/^([01]\d|2[0-3]):[0-5]\d$/.test(et || "")) usage("--date and --et are required");
  ms = msUntilEt(date, et);
  label = `${date} ${et} New York time`;
}
const lateRaw = get("max-late-minutes");
const maxLate = lateRaw === undefined ? null : Number(lateRaw);
if (lateRaw !== undefined && (!Number.isFinite(maxLate) || maxLate < 0 || maxLate > 600)) usage(`--max-late-minutes must be a number from 0 to 600, got ${JSON.stringify(lateRaw)}`);
const lateMs = Date.now() - (at ? Date.parse(at) : nyTimeToDate(get("date"), get("et")).getTime());
if (maxLate !== null && lateMs > maxLate * 60_000) {
  console.error(`${label} passed ${Math.round(lateMs / 1000)} s ago, more than the ${maxLate} minutes allowed.`);
  process.exit(1);
}
if (ms > maxMin * 60_000) {
  console.error(`Refusing to wait ${Math.round(ms / 60_000)} minutes for ${label} (max ${maxMin}).`);
  process.exit(1);
}
console.error(ms ? `Waiting ${Math.round(ms / 1000)} s until ${label}.` : `${label} has passed; going ahead.`);
// Never past setTimeout's limit (about 24.8 days); maxMin caps it far below.
await new Promise((r) => setTimeout(r, Math.min(ms, 2 ** 31 - 1)));
