#!/usr/bin/env node
// runner/gate.js: decide whether a scheduled workflow run goes ahead.
//
//   node runner/gate.js --event schedule --schedule "50 13 * * 1-5" --at-et 09:50 [--at-et ...]
//                       [--any-day] [--date YYYY-MM-DD]
//                       [--mode-var MODE --live-var "$FORECAST_MODE" --tools-ref "$TOOLS_REF" [--now]]
//                       [--pin-if-live --live-var "$FORECAST_MODE" --tools-ref "$TOOLS_REF"]
//
// --pin-if-live (jobs without modes, like the observer): once the pilot is
// live, refuse to run code that isn't a pinned release.
//
// Writes run, date, mode, ref_time and reason to $GITHUB_OUTPUT (or stdout)
// and a line to the job summary. A gate that can't decide (bad cron string,
// a date past the holiday table) fails the job instead of skipping quietly.
// --now (test and dry dispatches only) sets the reference time to three
// minutes from now, so a test run can be made outside the 10:15 window.

import { appendFileSync } from "node:fs";
import { gate, checkMode, coverageWarning, isPinnedRef } from "./lib/schedule.js";

const args = parseArgs(process.argv.slice(2));
const event = args.event || "workflow_dispatch";
const targets = [].concat(args["at-et"] || []);
let decision;
let failed = false;
try {
  decision = gate({ event, schedule: args.schedule, targetsEt: targets, tradingDayOnly: !args["any-day"], date: args.date || undefined });
} catch (err) {
  decision = { run: false, date: "", reason: `gate error: ${err.message}` };
  failed = true;
}

let mode = typeof args.mode === "string" ? args.mode : "";
let refTime = "";
if (decision.run && "mode-var" in args) {
  const m = checkMode({ event, requested: args["mode-var"] === true ? "" : args["mode-var"], liveVar: args["live-var"] === true ? "" : args["live-var"], toolsRef: args["tools-ref"] === true ? "" : args["tools-ref"], spends: !args["no-spend"] });
  mode = m.mode;
  if (!m.ok) {
    decision = { ...decision, run: false, reason: m.reason };
    // An explicit request that can't be honoured fails; an unset schedule mode just skips.
    if (event !== "schedule" || m.mode) failed = true;
  } else if (args.now) {
    if (mode === "live") {
      decision = { ...decision, run: false, reason: "--now is for test and dry runs; live runs use the configured reference time" };
      failed = true;
    } else {
      const t = new Date(Math.ceil((Date.now() + 3 * 60_000) / 60_000) * 60_000);
      refTime = t.toISOString();
    }
  }
}

if (decision.run && args["pin-if-live"]) {
  const liveVar = args["live-var"] === true ? "" : String(args["live-var"] || "").trim();
  if (liveVar === "live" && !isPinnedRef(args["tools-ref"] === true ? "" : args["tools-ref"])) {
    decision = { ...decision, run: false, reason: "FORECAST_MODE is live, so this job needs a pinned release: set the TOOLS_REF repository variable to a release tag (like v1.0.0) or a full commit SHA" };
    failed = true;
  }
}

// Live forecasts are the pilot: without PILOT_START the weekly report runs
// no pilot checks, so say so on every live run.
const pilotWarn = decision.run && mode === "live" && "pilot-start" in args && !(typeof args["pilot-start"] === "string" && args["pilot-start"].trim()) ? "FORECAST_MODE is live but the PILOT_START repository variable isn't set, so the weekly report runs no pilot checks; set it to the pilot's first trading day (YYYY-MM-DD)" : null;
const warn = [decision.date ? coverageWarning(decision.date) : null, pilotWarn].filter(Boolean).join(" ") || null;
const out = { run: String(decision.run), date: decision.date, mode, ref_time: refTime, reason: decision.reason };
const lines = Object.entries(out).map(([k, v]) => `${k}=${String(v).replace(/[\r\n]/g, " ")}`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines.join("\n") + "\n");
else console.log(lines.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `**Gate:** ${decision.run ? "go" : failed ? "error" : "skip"}: ${decision.reason}${mode ? ` (mode ${mode})` : ""}\n\n${warn ? `**Warning:** ${warn}\n\n` : ""}`);
}
if (warn) console.error(`::warning::${warn}`);
console.error(`gate: ${decision.run ? "go" : failed ? "error" : "skip"}: ${decision.reason}`);
process.exit(failed ? 1 : 0);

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
