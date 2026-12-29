#!/usr/bin/env node
// Print the instrument list the arms will forecast, comma-separated: the data
// repository's integrity.config.json (with the ledger's settings records), or
// runner/config/instruments.json when that names none, exactly as the arms
// resolve it. The workflows pass it to the observer, so the capture covers
// the same instruments the arms read.
//   node runner/instruments.js --data-dir data   ->   SPY,QQQ,NVDA,...
//   node runner/instruments.js --data-dir data --horizon-days   ->   1
//     (the horizon in trading days, for the observer's horizon chain)
import { resolve, dirname } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createUsMarketCalendar } from "../adapters/mingstreet/calendar.js";
import { openCore } from "./lib/core.js";
import { effectiveSettings, instrumentListProblem } from "./lib/settings.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const i = argv.indexOf("--data-dir");
if (i < 0 || !argv[i + 1]) {
  console.error("usage: instruments.js --data-dir DIR");
  process.exit(2);
}
const core = await openCore({ dataDir: resolve(argv[i + 1]), calendar: createUsMarketCalendar(), writer: { kind: "system", id: "instruments" } });
const config = effectiveSettings(JSON.parse(readFileSync(resolve(ROOT, "runner/config/mingstreet.json"), "utf8")), core.settings(), ROOT);
await core.close();
if (argv.includes("--horizon-days")) {
  const n = config.horizon_trading_days;
  if (!Number.isInteger(n) || n < 1) {
    console.error(`horizon_trading_days ${n} is not a positive whole number`);
    process.exit(1);
  }
  console.log(String(n));
  process.exit(0);
}
const list = config.instruments || [];
const problem = instrumentListProblem(list);
if (problem) {
  console.error(problem);
  process.exit(1);
}
console.log(list.join(","));
