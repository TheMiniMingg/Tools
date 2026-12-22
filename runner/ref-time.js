#!/usr/bin/env node
// Print the reference time (UTC ISO) for a New York date, from the effective
// settings: the data repository's integrity.config.json overlaid with the
// ledger's settings records, the same settings the arms read (default 10:15).
//   node runner/ref-time.js 2026-12-07 [--data-dir data]   ->   2026-12-07T15:15:00.000Z
import { loadConfig } from "../core/shared/index.js";
import { nyTimeToDate, createUsMarketCalendar } from "../adapters/mingstreet/calendar.js";
import { openCore } from "./lib/core.js";
import { refTimeProblem } from "./lib/schedule.js";

const argv = process.argv.slice(2);
const date = argv[0];
const i = argv.indexOf("--data-dir");
if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) {
  console.error("usage: ref-time.js YYYY-MM-DD [--data-dir DIR]");
  process.exit(2);
}
const config = i >= 0 ? (await openCore({ dataDir: argv[i + 1], calendar: createUsMarketCalendar(), writer: { kind: "system", id: "ref-time" } })).settings() : await loadConfig("/nonexistent-dir-uses-defaults");
const bad = refTimeProblem(config.reference_time);
if (bad) {
  console.error(`ref-time: ${bad}`);
  process.exit(1);
}
console.log(nyTimeToDate(date, config.reference_time).toISOString());
