#!/usr/bin/env node
// Print the reference time (UTC ISO) for a New York date, from the runner config.
//   node runner/ref-time.js 2026-12-07   ->   2026-12-07T15:15:00.000Z
import { readFileSync } from "node:fs";
import { nyTimeToDate } from "../adapters/mingstreet/calendar.js";

const config = JSON.parse(readFileSync(new URL("./config/mingstreet.json", import.meta.url), "utf8"));
const date = process.argv[2];
if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) {
  console.error("usage: ref-time.js YYYY-MM-DD");
  process.exit(2);
}
console.log(nyTimeToDate(date, config.reference_time_et).toISOString());
