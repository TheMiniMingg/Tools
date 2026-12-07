#!/usr/bin/env node
// Print the reference time (UTC ISO) for a New York date, from the data
// repository's integrity.config.json (default 10:15 when it doesn't set one).
//   node runner/ref-time.js 2026-12-07 [--data-dir data]   ->   2026-12-07T15:15:00.000Z
import { loadConfig } from "../core/shared/index.js";
import { nyTimeToDate } from "../adapters/mingstreet/calendar.js";

const argv = process.argv.slice(2);
const date = argv[0];
const i = argv.indexOf("--data-dir");
if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) {
  console.error("usage: ref-time.js YYYY-MM-DD [--data-dir DIR]");
  process.exit(2);
}
const config = await loadConfig(i >= 0 ? argv[i + 1] : "/nonexistent-dir-uses-defaults");
console.log(nyTimeToDate(date, config.reference_time).toISOString());
