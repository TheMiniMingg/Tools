#!/usr/bin/env node
// runner/wait-until.js: sleep until a New York time on a date, then exit.
//   node runner/wait-until.js --date 2026-12-07 --et 10:15 [--max-minutes 40]
// Exits at once if the time has passed; refuses to wait longer than the max.

import { msUntilEt } from "./lib/schedule.js";

const argv = process.argv.slice(2);
const get = (k) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const date = get("date");
const et = get("et");
const maxMin = Number(get("max-minutes") || 45);
if (!date || !et) {
  console.error("usage: wait-until.js --date YYYY-MM-DD --et HH:MM [--max-minutes N]");
  process.exit(2);
}
const ms = msUntilEt(date, et);
if (ms > maxMin * 60_000) {
  console.error(`Refusing to wait ${Math.round(ms / 60_000)} minutes for ${date} ${et} New York (max ${maxMin}).`);
  process.exit(1);
}
console.error(ms ? `Waiting ${Math.round(ms / 1000)} s until ${date} ${et} New York time.` : `${date} ${et} New York time has passed; going ahead.`);
await new Promise((r) => setTimeout(r, ms));
