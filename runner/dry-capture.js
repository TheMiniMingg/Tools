#!/usr/bin/env node
// Dry mode's reference capture: made-up prices and chains for the dry
// instruments, saved to the data repository at the given reference time just
// as the observer saves a real one, so the dry arms find, check and cite it.
//   node runner/dry-capture.js --data-dir data --git --branch test-ledger --at 2026-12-07T19:42:00.000Z
import { resolve, dirname } from "node:path";
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createUsMarketCalendar } from "../adapters/mingstreet/calendar.js";
import { openCore } from "./lib/core.js";
import { dryCaptureItems } from "./lib/dry.js";
import { effectiveSettings } from "./lib/settings.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const args = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith("--")) continue;
  const n = argv[i + 1];
  args[argv[i].slice(2)] = n === undefined || n.startsWith("--") ? true : (i++, n);
}
const at = typeof args.at === "string" ? args.at : "";
if (!args["data-dir"] || !Number.isFinite(Date.parse(at))) {
  console.error("usage: dry-capture.js --data-dir DIR [--git --branch NAME] --at ISO-TIME");
  process.exit(2);
}
if (args.git && args.branch !== "test-ledger") {
  console.error("dry-capture.js writes made-up data: with --git it writes only to --branch test-ledger");
  process.exit(2);
}
const referenceTime = new Date(at).toISOString();
const calendar = createUsMarketCalendar();
const core = await openCore({ dataDir: resolve(String(args["data-dir"])), git: Boolean(args.git), branch: args.branch, calendar, writer: { kind: "system", id: "dry-capture" } });
try {
  // The same settings the arms read, so the chain expires on their horizon date.
  const config = effectiveSettings(JSON.parse(readFileSync(resolve(ROOT, "runner/config/mingstreet.json"), "utf8")), core.settings(), ROOT);
  const horizon = calendar.horizonEnd(referenceTime, config.horizon_trading_days);
  const captureId = `dry-${referenceTime}`;
  const saved = await core.inspector.saveCapture({ captureId, referenceTime, items: dryCaptureItems({ referenceTime, horizonDate: horizon.date }) });
  // The same line the observer prints ({ capture_id, seq, fingerprint,
  // created }), to --out FILE, for runner/capture-id.js --line.
  const rec = saved?.record;
  if (typeof args.out === "string" && rec) appendFileSync(resolve(args.out), `${JSON.stringify({ capture_id: rec.body?.capture_id ?? captureId, seq: rec.seq, fingerprint: rec.fingerprint, created: saved.created === true })}\n`);
  const line = `Dry reference capture ${captureId} saved (made-up prices for the dry instruments).`;
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n\n`);
  console.log(line);
} finally {
  await core.close();
}
