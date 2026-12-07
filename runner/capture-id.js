#!/usr/bin/env node
// runner/capture-id.js: the ID of the reference capture this job just saved,
// for the arms (job output capture_id). Read from this job's own checkout,
// right after the capture was written, without fetching: the arms then
// accept only this capture, so a capture someone else writes to the data
// repository for the same (or a changed) reference time is never used.
//   node runner/capture-id.js --data-dir data --at ISO
// Writes capture_id=<id> to $GITHUB_OUTPUT (or prints it); exits 1 if this
// checkout has no capture for that time.
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { createUsMarketCalendar } from "../adapters/mingstreet/calendar.js";
import { openCore } from "./lib/core.js";

const argv = process.argv.slice(2);
const get = (k) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
};
const at = get("at");
if (!get("data-dir") || !at || !/T.*Z$/.test(at) || !Number.isFinite(Date.parse(at))) {
  console.error("usage: capture-id.js --data-dir DIR --at ISO-TIME");
  process.exit(2);
}
const core = await openCore({ dataDir: resolve(get("data-dir")), calendar: createUsMarketCalendar(), writer: { kind: "system", id: "capture-id" } });
const cap = await core.referenceCapture(new Date(Date.parse(at)).toISOString());
await core.close?.();
if (!cap?.capture_id || !/^[A-Za-z0-9:._-]{1,128}$/.test(String(cap.capture_id))) {
  console.error(`capture-id: this checkout has no reference capture for ${at}`);
  process.exit(1);
}
const text = `capture_id=${cap.capture_id}\n`;
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, text);
else process.stdout.write(text);
