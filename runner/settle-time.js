#!/usr/bin/env node
// When the day's settle check runs (docs/INTERFACES.md, covered_through):
// the commit window closes at the reference time + commit window, and honest
// copies of a record can take SETTLE_MS (6 minutes) to land, so the check
// starts at close + SETTLE_MS and must cover everything dated before close.
//   node runner/settle-time.js --data-dir data --date 2026-12-07 [--ref ISO]
//   node runner/settle-time.js --close ISO
// Writes close=<ISO> and at=<ISO> to $GITHUB_OUTPUT (or prints them). The
// capture job works the close out before the arms start and passes it to
// them and to the settle check (--close), so a settings change made later in
// the data repository can't move the settle check.
import { appendFileSync } from "node:fs";
import { SETTLE_MS } from "../core/shared/index.js";
import { nyTimeToDate, createUsMarketCalendar } from "../adapters/mingstreet/calendar.js";
import { openCore } from "./lib/core.js";
import { settleTimes } from "./lib/schedule.js";

const argv = process.argv.slice(2);
const get = (k) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
};
const write = (times) => {
  const text = `close=${times.close}\nat=${times.at}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, text);
  else process.stdout.write(text);
};
const closeArg = get("close");
if (closeArg !== undefined) {
  const t = Date.parse(closeArg);
  if (!/T.*Z$/.test(closeArg) || !Number.isFinite(t)) {
    console.error(`settle-time: --close must be an ISO time in UTC, got ${JSON.stringify(closeArg)}`);
    process.exit(2);
  }
  write({ close: new Date(t).toISOString(), at: new Date(t + SETTLE_MS).toISOString() });
  process.exit(0);
}
const date = get("date");
const ref = get("ref");
if (!get("data-dir") || !/^\d{4}-\d{2}-\d{2}$/.test(date || "") || (ref && !Number.isFinite(Date.parse(ref)))) {
  console.error("usage: settle-time.js --data-dir DIR --date YYYY-MM-DD [--ref ISO-TIME]");
  process.exit(2);
}
const core = await openCore({ dataDir: get("data-dir"), calendar: createUsMarketCalendar(), writer: { kind: "system", id: "settle-time" } });
const config = core.settings();
await core.close?.();
let times;
try {
  times = settleTimes({ refMs: ref ? Date.parse(ref) : nyTimeToDate(date, config.reference_time).getTime(), commitWindowMinutes: config.commit_window_minutes, settleMs: SETTLE_MS });
} catch (err) {
  console.error(`settle-time: ${err.message}`);
  process.exit(1);
}
write(times);
