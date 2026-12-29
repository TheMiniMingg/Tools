#!/usr/bin/env node
// Whether scheduled work is paused for the arms or the observer, from the
// data repository's settings (with the ledger's settings records): a pause
// with no scope, or scope "all", covers both; scope "arms" or "observer"
// covers one; a pause whose `until` has passed is over.
//   node runner/paused.js --data-dir data --for arms|observer
// Writes paused=true|false to $GITHUB_OUTPUT (and a line to the run page).
import { appendFileSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createUsMarketCalendar } from "../adapters/mingstreet/calendar.js";
import { openCore } from "./lib/core.js";
import { effectiveSettings, activePause, describePause } from "./lib/settings.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const get = (k) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
};
const dataDir = get("data-dir");
const what = get("for");
if (!dataDir || !["arms", "observer"].includes(what)) {
  console.error("usage: paused.js --data-dir DIR --for arms|observer");
  process.exit(2);
}
const core = await openCore({ dataDir: resolve(dataDir), calendar: createUsMarketCalendar(), writer: { kind: "system", id: "paused" } });
const config = effectiveSettings(JSON.parse(readFileSync(resolve(ROOT, "runner/config/mingstreet.json"), "utf8")), core.settings(), ROOT);
await core.close();
const p = activePause(config.paused, what);
const line = `paused=${p ? "true" : "false"}\n`;
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line);
else process.stdout.write(line);
if (p) {
  const text = `Skipped: ${describePause(p)}.`;
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text.replace(/[<>|`*_[\]]/g, " ")}\n`);
  console.log(text);
}
