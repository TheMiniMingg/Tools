#!/usr/bin/env node
// runner/gate.js: decide whether a scheduled workflow run goes ahead.
//
//   node runner/gate.js --event schedule --schedule "50 13 * * 1-5" --at-et 09:50 [--at-et 12:40 ...]
//                       [--any-day] [--date YYYY-MM-DD] [--mode-var "$FORECAST_MODE"]
//
// Writes run=true|false, date=YYYY-MM-DD, mode=..., reason=... to
// $GITHUB_OUTPUT (or stdout) and a line to the job summary.

import { appendFileSync } from "node:fs";
import { gate } from "./lib/schedule.js";

const args = parseArgs(process.argv.slice(2));
const event = args.event || "workflow_dispatch";
const targets = [].concat(args["at-et"] || []);
let decision;
try {
  decision = gate({
    event,
    schedule: args.schedule,
    targetsEt: targets,
    tradingDayOnly: !args["any-day"],
    date: args.date || undefined,
  });
} catch (err) {
  decision = { run: false, date: "", reason: `gate error: ${err.message}` };
}

// Optional mode switch: scheduled runs do nothing until a mode is set.
let mode = args.mode || "";
if (decision.run && "mode-var" in args) {
  mode = String(args["mode-var"] || "").trim() || (event === "schedule" ? "" : "test");
  if (!["dry", "test", "live"].includes(mode)) {
    decision = { ...decision, run: false, reason: `mode is ${mode ? JSON.stringify(mode) : "not set"}; set the FORECAST_MODE repository variable to dry, test or live to turn scheduled runs on` };
  }
}

const out = { run: String(decision.run), date: decision.date, mode, reason: decision.reason };
const lines = Object.entries(out).map(([k, v]) => `${k}=${String(v).replace(/\n/g, " ")}`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines.join("\n") + "\n");
else console.log(lines.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `**Gate:** ${decision.run ? "go" : "skip"}: ${decision.reason}${mode ? ` (mode ${mode})` : ""}\n\n`);
}
console.error(`gate: ${decision.run ? "go" : "skip"}: ${decision.reason}`);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    const val = next === undefined || next.startsWith("--") ? true : (i++, next);
    if (key in out) out[key] = [].concat(out[key], val);
    else out[key] = val;
  }
  return out;
}
