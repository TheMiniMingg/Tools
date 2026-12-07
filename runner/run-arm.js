#!/usr/bin/env node
// runner/run-arm.js: one arm's daily forecasting run.
//
//   node runner/run-arm.js --arm A|B --data-dir <data repo checkout>
//        [--date YYYY-MM-DD] [--mode live|test|dry] [--git] [--branch main]
//        [--config runner/config/mingstreet.json] [--out result.json]
//
// Env: ANTHROPIC_API_KEY; MCP_OWNER_KEY (Arm A only; Arm B refuses to run if
// it is set, so a misconfigured job can't leak Mingstreet into Arm B);
// MINGSTREET_MCP_URL (optional).
//
// Modes: live and test use the real model and services (test writes to the
// data repo's test branch, chosen by the workflow); dry uses a scripted model,
// made-up instruments and no network, to exercise the plumbing for free.

import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createUsMarketCalendar, nyTimeToDate } from "../adapters/mingstreet/calendar.js";
import { createMcpClient } from "../adapters/mingstreet/mcp-client.js";
import { createAnthropicClient } from "./lib/anthropic.js";
import { runForecastArm, FALLBACK_BETA } from "./lib/forecast-run.js";
import { renderRunSummary, isFailure, statusText } from "./lib/summary.js";
import { openCore } from "./lib/core.js";
import { dryModel, dryCapture, DRY_INSTRUMENTS } from "./lib/dry.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = parseArgs(process.argv.slice(2));

const arm = String(args.arm || "").toUpperCase();
if (arm !== "A" && arm !== "B") die("--arm A or --arm B is required");
const mode = args.mode || "live";
if (!["live", "test", "dry"].includes(mode)) die(`unknown --mode ${mode}`);
if (!args["data-dir"]) die("--data-dir is required");
if (arm === "B" && process.env.MCP_OWNER_KEY) {
  die("MCP_OWNER_KEY is set in the Arm B job. Arm B must never have Mingstreet credentials; remove it from this job.");
}

const config = JSON.parse(readFileSync(resolve(ROOT, args.config || "runner/config/mingstreet.json"), "utf8"));
const pricing = JSON.parse(readFileSync(resolve(ROOT, "runner/config/pricing.json"), "utf8"));
const prompts = {
  shared: readFileSync(resolve(ROOT, "runner/prompts/shared.md"), "utf8"),
  arm: readFileSync(resolve(ROOT, `runner/prompts/arm-${arm.toLowerCase()}.md`), "utf8"),
};
const calendar = createUsMarketCalendar();
const date = args.date || calendar.sessionDate(new Date());
const referenceTime = nyTimeToDate(date, config.reference_time_et).toISOString();
const referenceTimeEt = `${date} ${config.reference_time_et}`;
const horizon = calendar.horizonEnd(referenceTime, config.horizon_trading_days);
const runId = `${date}-arm-${arm.toLowerCase()}-${process.env.GITHUB_RUN_ID || "local"}-${process.env.GITHUB_RUN_ATTEMPT || Date.now()}`;
const log = (m) => console.error(`[arm ${arm}] ${m}`);

const core = await openCore({
  dataDir: resolve(args["data-dir"]),
  git: Boolean(args.git),
  branch: args.branch,
  calendar,
  writer: { kind: "run", id: `arm-${arm.toLowerCase()}`, run_id: runId },
});

let result;
let started = false;
try {
  result = await main();
} catch (err) {
  log(`fatal: ${err?.stack || err}`);
  result = emptyResult(`failed_runner`, [String(err?.message || err)]);
}

// The run's end is always recorded, failures included, so a missed day shows
// as a failed run rather than a silent gap.
try {
  if (!started && !["skipped_paused", "skipped_daily_cap", "nothing_to_do"].includes(result.status)) {
    await core.ledger.startRun({ runId, arm, model: config.model, instructions: prompts.shared + "\n\n" + prompts.arm, tools: [], capUsd: result.cap_usd || 0, trigger: trigger() });
    started = true;
  }
  if (started) await core.ledger.finishRun(runId, { status: result.status, spendUsd: result.spend_usd, error: result.errors.join("; ") || null });
} catch (err) {
  result.errors.push(`could not record the run end: ${err?.message || err}`);
}
await core.close?.();

const summary = renderRunSummary({ result, runId, date, mode, referenceTimeEt, referenceTime, commitWindowMinutes: config.commit_window_minutes });
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
else console.log(summary);
if (args.out) writeFileSync(args.out, JSON.stringify({ runId, date, mode, ...result }, null, 2) + "\n");
log(statusText(result.status));
process.exit(isFailure(result.status) ? 1 : 0);

async function main() {
  if (!calendar.isTradingDay(date)) return emptyResult("skipped_closed", [`${date} is not a trading day`]);
  const settings = core.settings();
  if (settings.paused && mode !== "dry") return emptyResult("skipped_paused", [`paused: ${settings.paused.reason || "no reason given"}`]);

  // Spending cap: this run's cap, and what is left of today's.
  const spentToday = await core.spentOn(date);
  const capUsd = Math.min(config.caps_usd.per_run, config.caps_usd.per_trading_day - spentToday);
  if (capUsd < 0.05) return emptyResult("skipped_daily_cap", [`$${spentToday.toFixed(2)} already spent on ${date}`], capUsd);

  // Instruments and the reference capture both arms share.
  let capture;
  let subjects;
  if (mode === "dry") {
    subjects = DRY_INSTRUMENTS;
    capture = dryCapture({ date, referenceTime, horizonDate: horizon.date });
  } else {
    subjects = JSON.parse(readFileSync(resolve(ROOT, config.instruments_file), "utf8")).instruments;
    capture = await core.referenceCapture(referenceTime);
    if (!capture) return emptyResult("failed_no_capture", [`no reference capture for ${referenceTime}; the capture job must run first`], capUsd);
  }
  const instruments = subjects.map((s) => ({
    subject: s,
    reference_price: capture.instruments?.[s]?.price ?? null,
    option_expiry: capture.instruments?.[s]?.chain?.expiry ?? null,
  }));
  const missingPrice = instruments.filter((i) => !(i.reference_price > 0)).map((i) => i.subject);
  if (missingPrice.length) log(`no reference price in the capture for: ${missingPrice.join(", ")}`);

  const alreadyCommitted = await core.subjectsForecast({ date, arm });
  if (subjects.every((s) => alreadyCommitted.includes(s))) return emptyResult("nothing_to_do", [], capUsd);

  const betas = config.refusal_fallback ? [FALLBACK_BETA] : [];
  const anthropic = mode === "dry" ? dryModel(subjects) : createAnthropicClient({ apiKey: process.env.ANTHROPIC_API_KEY, betas });
  const mcp =
    arm === "A" && mode !== "dry"
      ? createMcpClient({ url: process.env.MINGSTREET_MCP_URL || undefined, ownerKey: process.env.MCP_OWNER_KEY })
      : arm === "A"
        ? dryMcp()
        : null;

  const commitPort = {
    commitForecast: (forecast, opts) => core.ledger.forRun(runId).commitForecast(forecast, opts),
    saveBlob: (text) => core.store.putBlobBytes(text),
  };

  return runForecastArm({
    arm,
    config: mode === "dry" ? { ...config, refusal_fallback: null } : config,
    pricing,
    anthropic,
    mcp,
    ledger: commitPort,
    capture,
    instruments,
    referenceTime,
    referenceTimeEt,
    referenceDate: date,
    horizonDate: horizon.date,
    horizonEnd: horizon.end,
    horizonCloseEt: closeEt(horizon.date),
    capUsd,
    alreadyCommitted,
    prompts,
    log,
    onStart: async ({ tools, instructions, model }) => {
      await core.ledger.startRun({ runId, arm, model, instructions, tools, capUsd, trigger: trigger() });
      started = true;
    },
  });
}

function closeEt(d) {
  const t = calendar.closeTime(d);
  return new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(t);
}

function trigger() {
  return { kind: process.env.GITHUB_EVENT_NAME || "manual", mode, workflow_run: process.env.GITHUB_RUN_ID || null };
}

function emptyResult(status, errors = [], capUsd = 0) {
  return {
    arm,
    status,
    model: config.model,
    models_served: [],
    forecasts: [],
    rejected: [],
    missing: [],
    errors,
    mingstreet_calls: [],
    web_pages: [],
    requests: 0,
    spend_usd: 0,
    cap_usd: Math.max(0, capUsd),
    tools: [],
  };
}

function dryMcp() {
  return {
    async listTools() {
      return { ok: true, tools: [{ name: "get_live_quotes", description: "Made-up quotes (dry run).", inputSchema: { type: "object", properties: {} } }] };
    },
    async callTool(name, a) {
      const result = { tool: name, as_of: new Date().toISOString(), results: { dry: true } };
      const text = JSON.stringify({ jsonrpc: "2.0", id: 1, result });
      return { ok: true, tool: name, args: a, result, text, sha256: null, observedAt: new Date().toISOString() };
    },
  };
}

function die(msg) {
  console.error(`run-arm: ${msg}`);
  process.exit(2);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) continue;
    const k = argv[i].slice(2);
    const n = argv[i + 1];
    out[k] = n === undefined || n.startsWith("--") ? true : (i++, n);
  }
  return out;
}
