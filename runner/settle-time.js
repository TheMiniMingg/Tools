#!/usr/bin/env node
// When the day's settle check runs (docs/INTERFACES.md, covered_through):
// the commit window closes at the reference time + commit window, and honest
// copies of a record can take SETTLE_MS (6 minutes) to land, so the check
// starts at close + SETTLE_MS and must cover everything dated before close.
//   node runner/settle-time.js --data-dir data --date 2026-12-07 [--ref ISO]
// Writes close=<ISO> and at=<ISO> to $GITHUB_OUTPUT (or prints them).
import { appendFileSync } from "node:fs";
import { SETTLE_MS } from "../core/shared/index.js";
import { nyTimeToDate, createUsMarketCalendar } from "../adapters/mingstreet/calendar.js";
import { openCore } from "./lib/core.js";

const argv = process.argv.slice(2);
const get = (k) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
};
const date = get("date");
const ref = get("ref");
if (!get("data-dir") || !/^\d{4}-\d{2}-\d{2}$/.test(date || "") || (ref && !Number.isFinite(Date.parse(ref)))) {
  console.error("usage: settle-time.js --data-dir DIR --date YYYY-MM-DD [--ref ISO-TIME]");
  process.exit(2);
}
const core = await openCore({ dataDir: get("data-dir"), calendar: createUsMarketCalendar(), writer: { kind: "system", id: "settle-time" } });
const config = core.settings();
await core.close?.();
const refMs = ref ? Date.parse(ref) : nyTimeToDate(date, config.reference_time).getTime();
const minutes = Number(config.commit_window_minutes);
if (!Number.isFinite(minutes) || minutes <= 0) {
  console.error(`settle-time: commit_window_minutes is ${JSON.stringify(config.commit_window_minutes)}`);
  process.exit(1);
}
const close = new Date(refMs + minutes * 60_000).toISOString();
const at = new Date(refMs + minutes * 60_000 + SETTLE_MS).toISOString();
const text = `close=${close}\nat=${at}\n`;
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, text);
else process.stdout.write(text);
