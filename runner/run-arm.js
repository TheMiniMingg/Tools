#!/usr/bin/env node
// runner/run-arm.js: one arm's daily forecasting run.
//
//   node runner/run-arm.js --arm A|B --data-dir <data repo checkout>
//        [--date YYYY-MM-DD] [--mode live|test|dry] [--git] [--branch main]
//        [--config runner/config/mingstreet.json] [--out result.json]
//        [--wait-for-capture]   (poll the data repo for the reference capture
//                                until shortly before the commit deadline)
//        [--reference-time ISO] (test and dry only: a reference time other
//                                than today's configured one)
//
// Env: ANTHROPIC_API_KEY; MCP_OWNER_KEY (Arm A only; Arm B refuses to run if
// it is set, so a misconfigured job can't leak Mingstreet into Arm B);
// MINGSTREET_MCP_URL (optional).
//
// Modes: live and test use the real model and services (live writes only to
// the data repo's main branch, test and dry only to test-ledger; with --git a
// mismatch stops the run); dry uses a scripted model, made-up instruments and
// no Anthropic or Mingstreet calls, to exercise the plumbing for free. A dry
// run reads the made-up capture runner/dry-capture.js saved at the capture
// job's reference time, which the workflow passes as --reference-time.
//
// Timing: the run works inside the commit window, from the reference time
// (10:15 New York; a dry or test run's --reference-time) to reference time +
// commit window.
// It never starts the model before the reference time, wraps up 5 minutes
// before the deadline, stops at it, and records a run that starts too late as
// skipped_late (a failure, so the owner is emailed).

import { writeFileSync, appendFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createUsMarketCalendar, nyTimeToDate } from "../adapters/mingstreet/calendar.js";
import { createMcpClient } from "../adapters/mingstreet/mcp-client.js";
import { createAnthropicClient } from "./lib/anthropic.js";
import { runForecastArm, buildSystemText, withheldDetails, FALLBACK_BETA, TOOL_CHANGES_BETA } from "./lib/forecast-run.js";
import { renderRunSummary, isFailure, statusText } from "./lib/summary.js";
import { openCore } from "./lib/core.js";
import { effectiveSettings, activePause } from "./lib/settings.js";
import { checkKey, redact, redactDeep } from "./lib/secrets.js";
import { runCap, captureLateness, CAPTURE_GRACE_MS } from "./lib/caps.js";
import { dryModel, DRY_INSTRUMENTS } from "./lib/dry.js";
import { readFileSync } from "node:fs";
import { custodyCheck, custodyDetails } from "./lib/custody.js";
import { prepareCustodyDir } from "./lib/custody-branch.js";
import { saveReceipt, savePending, receiptEntry, readReceipts } from "./lib/receipts.js";
import { windowProblem, refTimeProblem, QUOTE_FRESHNESS_MAX_S } from "./lib/schedule.js";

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

const runnerConfig = JSON.parse(readFileSync(resolve(ROOT, args.config || "runner/config/mingstreet.json"), "utf8"));
const pricing = JSON.parse(readFileSync(resolve(ROOT, "runner/config/pricing.json"), "utf8"));
const prompts = {
  shared: readFileSync(resolve(ROOT, "runner/prompts/shared.md"), "utf8"),
  arm: readFileSync(resolve(ROOT, `runner/prompts/arm-${arm.toLowerCase()}.md`), "utf8"),
};
const instructions = buildSystemText(prompts);
const calendar = createUsMarketCalendar();
const date = args.date || calendar.sessionDate(new Date());
const runId = `${date}-arm-${arm.toLowerCase()}-${process.env.GITHUB_RUN_ID || "local"}-${process.env.GITHUB_RUN_ATTEMPT || Date.now()}`;
const log = (m) => console.error(`[arm ${arm}] ${redact(m)}`);

let core = null;
let config = { ...runnerConfig, commit_window_minutes: 15, reference_time: "10:15" };
// The instrument list this run works from (recorded in its end record).
let plannedInstruments = [];
// Run records this run wrote (for its receipt), and an alarm if someone else
// had written one under this run's request IDs.
const runReceipts = [];
let runRecordAlarm = null;
let custodyDirReady = null;
// A check that threw (a git fetch or push that failed) is a check that
// couldn't run, not a tamper alarm: it is tried again like SYNC_FAILED.
async function custodyCheckSafe(core, opts) {
  try {
    return await custodyCheck(core, opts);
  } catch (err) {
    return { ok: false, reason: "SYNC_FAILED", error: `the tamper check couldn't run (${err?.message || err})` };
  }
}
// The same tamper check, run again once this run's writes are published.
let checkWithRetryAfter = null;
function ownRunRecord(out, kind, { ownRetry = false } = {}) {
  if (out && (out.foreign === true || out.mismatch === true || (out.created === false && !ownRetry))) {
    runRecordAlarm = `the ${kind.replace("_", " ")} record for this run was already in the data repository, written by someone else`;
    return;
  }
  const e = receiptEntry(out, kind, { ownRetry });
  if (e) runReceipts.push(e);
}
let referenceTime = null;
let referenceTimeEt = `${date} ${config.reference_time}`;
let result;
let started = false;
let custodyNote = "";
let custodyOk = false;
let custodyResult = null;
// The tools repository's custody branch is checked out here (a separate
// working tree), where the anchors live (runner/lib/custody-branch.js).
const custodyDir = args["custody-dir"] && args["custody-dir"] !== true ? resolve(String(args["custody-dir"])) : null;
// Live records go to main, dry and test ones to test-ledger, never mixed.
if (args.git && args.branch !== (mode === "live" ? "main" : "test-ledger")) die(`--mode ${mode} writes to ${mode === "live" ? "main" : "test-ledger"} (name it with --branch), not ${args.branch && args.branch !== true ? args.branch : "the checkout's branch"}`);
try {
  core = await openCore({
    dataDir: resolve(args["data-dir"]),
    git: Boolean(args.git),
    branch: args.branch,
    calendar,
    writer: { kind: "run", id: `arm-${arm.toLowerCase()}`, run_id: runId },
  });
  config = effectiveSettings(runnerConfig, core.settings(), ROOT);
  // Writing to the data repository (--git) always needs the tamper check.
  // A check that couldn't run cleanly (a fetch that failed, unpublished
  // work, a lost lock: not a tamper alarm) is tried twice more, 20 s apart,
  // before the day is given up.
  const checkOnce = async (label = `the Arm ${arm} check`) => await custodyCheckSafe(core, { dir: (custodyDirReady = await prepareCustodyDir({ repo: ROOT, dir: custodyDir })), dataBranch: args.branch, date, label, openWindow: typeof args["window-close"] === "string" && Number.isFinite(Date.parse(args["window-close"])) ? new Date(Date.parse(args["window-close"])).toISOString() : null });
  const checkWithRetry = async (label) => {
    let c = await checkOnce(label);
    for (let i = 0; i < 2 && !c.ok && ["SYNC_FAILED", "UNPUBLISHED", "LOCK_LOST"].includes(c.reason); i++) {
      log(`tamper check could not run cleanly (${c.reason}); trying again in 20 s`);
      await new Promise((r) => setTimeout(r, 20_000));
      c = await checkOnce(label);
    }
    return c;
  };
  checkWithRetryAfter = () => checkWithRetry(`Arm ${arm}'s writes`);
  const custody = custodyDir
    ? await checkWithRetry()
    : args.git
      ? { ok: false, error: "a run that writes to the data repository needs --custody-dir (the tamper check)" }
      : { ok: true, note: "" };
  custodyResult = custody;
  custodyNote = custody.note || "";
  custodyOk = custody.ok;
  result = custody.ok ? await main() : emptyResult("failed_custody", [custody.error]);
} catch (err) {
  log(`fatal: ${err?.stack || err}`);
  result = emptyResult("failed_runner", [String(err?.message || err)]);
}
result.errors = result.errors.map((e) => redact(e));

// The run's end is always recorded, failures and skips included (a skipped
// run is recorded with a $0 cap), so a missed day shows as a failed or
// skipped run rather than a silent gap. Only a closed market, a rerun with
// nothing left to do, and a tamper check that failed or couldn't run
// (nothing is written to a data repository that hasn't passed it) leave no
// record. The workflow's settle-check job checks the anchors again once both
// arms are done and the window has settled.
if (core && custodyOk) {
  try {
    if (!started && !["nothing_to_do", "skipped_closed"].includes(result.status)) {
      // A run that never sent a request (skipped or failed before starting) is recorded with a $0 cap.
      ownRunRecord(await core.ledger.startRun({ runId, arm, model: config.model, instructions, tools: result.tools || [], capUsd: result.requests ? result.cap_usd || 0 : 0, trigger: trigger(), details: custodyDetails(custodyResult) }), "run_start");
      started = true;
    }
    if (started) {
      // The alarm goes into the end record itself (its write_alarms), so the
      // pilot and the weekly report see it.
      if (runRecordAlarm) {
        result.write_alarms = [...(result.write_alarms || []), runRecordAlarm];
        if (!result.errors.includes(runRecordAlarm)) result.errors.push(runRecordAlarm);
        result.status = "failed_write_alarm";
      }
      // Retried with the same request (safe: the ledger returns the record
      // already written): a run with no end record loses its whole day.
      const endArgs = { status: result.status, spendUsd: result.spend_usd, error: result.errors.join("; ") || null, details: runDetails(result) };
      let end;
      let endTries = 0;
      for (let i = 0; ; i++) {
        try {
          endTries = i;
          end = await core.ledger.finishRun(runId, endArgs);
          break;
        } catch (err) {
          if (i >= 2) throw err;
          log(`could not record the run end (${err?.message || err}); trying again in 15 s`);
          await new Promise((r) => setTimeout(r, 15_000));
        }
      }
      // A retry that finds the end record already there found this run's own
      // first try (the same request, the same body, or the ledger says
      // mismatch).
      ownRunRecord(end, "run_end", { ownRetry: endTries > 0 });
      if (runRecordAlarm) {
        if (!result.errors.includes(runRecordAlarm)) result.errors.push(runRecordAlarm);
        result.status = "failed_write_alarm";
      }
    }
  } catch (err) {
    result.errors.push(redact(`could not record the run end: ${err?.message || err}`));
    if (!isFailure(result.status)) result.status = "failed_ledger";
  }
  let published = true;
  try {
    await core.close?.();
  } catch (err) {
    published = false;
    result.errors.push(redact(`could not publish to the data repository: ${err?.message || err}`));
    if (!isFailure(result.status)) result.status = "failed_ledger";
  }
  // The receipt on the custody branch: the records this run wrote. Only
  // receipted records count for the pilot and the weekly report.
  let records = [...runReceipts, ...(result.receipt_records || [])];
  const receipt = (recs) => ({ job: `arm-${arm.toLowerCase()}`, arm, run_id: runId, workflow_run: process.env.GITHUB_RUN_ID || null, records: recs });
  if (!published && records.length) {
    // Some of them may have reached the data repository before the publish
    // failed: receipt those (read back from it, fingerprint and all). The
    // rest are kept as a pending receipt, pushed later only if they turn up.
    const present = [];
    try {
      await core.store.sync?.();
      for (const e of records) {
        const rec = await core.store.get(e.stream, e.seq).catch(() => null);
        if (rec && rec.fingerprint === e.fingerprint) present.push(e);
      }
    } catch {}
    const rest = records.filter((e) => !present.includes(e));
    if (rest.length) await savePending({ dataBranch: args.branch, date, receipt: receipt(rest) }).catch(() => null);
    records = present;
  }
  if (custodyDirReady && records.length) {
    const rc = await saveReceipt({ dir: custodyDirReady, dataBranch: args.branch, date, receipt: receipt(records) });
    if (!rc.ok) {
      result.errors.push(redact(`could not save this run's receipt on the custody branch (${rc.error}); ${rc.pending ? "it was kept as a pending receipt, which the settle check pushes (or \"Restart tamper-check custody\" with this workflow run under \"receipts from run\")" : "its records won't count"}`));
      if (!isFailure(result.status)) result.status = "failed_receipt";
    }
  }
  // Anchor this run's own writes now, rather than leaving them unanchored
  // until the settle check.
  if (published && checkWithRetryAfter && args.git && started) {
    try {
      const after = await checkWithRetryAfter();
      if (!after.ok) {
        result.errors.push(redact(`the tamper check after this run's writes failed: ${after.error}`));
        if (!isFailure(result.status)) result.status = "failed_custody";
      }
    } catch (err) {
      result.errors.push(redact(`the tamper check after this run's writes could not run: ${err?.message || err}`));
      if (!isFailure(result.status)) result.status = "failed_custody";
    }
  }
}

const summary =
  renderRunSummary({ result, runId, date, mode, referenceTimeEt, referenceTime, commitWindowMinutes: config.commit_window_minutes, notes: [custodyNote, instrumentsNote()].filter(Boolean) });
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, redact(summary));
else console.log(redact(summary));
if (args.out) writeFileSync(args.out, JSON.stringify(redactDeep({ runId, date, mode, ...result, tool_definitions: undefined }), null, 2) + "\n");
log(statusText(result.status));
process.exit(isFailure(result.status) ? 1 : 0);

async function main() {
  if (!calendar.isTradingDay(date)) return emptyResult("skipped_closed", [`${date} is not a trading day`]);
  if (config.timezone !== calendar.timezone) return emptyResult("failed_config", [`integrity.config.json timezone ${config.timezone} does not match the US market calendar (${calendar.timezone})`]);
  // A pause for every run or for the arms, still in force (not past its
  // `until`); an observer-only pause doesn't stop the arms.
  const pause = activePause(config.paused, "arms");
  if (pause && mode !== "dry") return emptyResult("skipped_paused", [`paused: ${pause.reason || "no reason given"}${pause.until ? ` (until ${pause.until})` : ""}`]);

  // Keys are checked before anything is sent, with messages that never echo them.
  if (mode !== "dry") {
    const bad = [checkKey("ANTHROPIC_API_KEY", process.env.ANTHROPIC_API_KEY), ...(arm === "A" ? [checkKey("MCP_OWNER_KEY", process.env.MCP_OWNER_KEY)] : [])].filter((c) => !c.ok);
    if (bad.length) return emptyResult("failed_config", bad.map((c) => c.message));
  }

  // The commit window, from the reference time (a dry run's comes from the
  // capture job, so dry runs can run any time).
  const override = typeof args["reference-time"] === "string" && args["reference-time"] ? args["reference-time"] : null;
  if (override && mode === "live") return emptyResult("failed_config", ["--reference-time is for test and dry runs; live runs use the configured reference time"]);
  if (override && !Number.isFinite(Date.parse(override))) return emptyResult("failed_config", [`--reference-time ${override} is not a time`]);
  // A dry run reads the made-up capture saved for its reference time, so it
  // needs that time (the capture job passes it; none means the capture job
  // failed before saving the dry capture).
  if (!override && mode === "dry") return emptyResult("failed_no_capture", ["no dry capture time: the capture job failed before saving the dry capture (dry runs need --reference-time)"]);
  // The reference time the capture job used (any mode): the arms never work
  // it out again from settings someone may have changed since.
  const captureRef = typeof args["capture-ref"] === "string" && args["capture-ref"] ? args["capture-ref"] : null;
  if (captureRef && !override && (!/T.*Z$/.test(captureRef) || !Number.isFinite(Date.parse(captureRef)) || calendar.sessionDate(new Date(captureRef)) !== date)) return emptyResult("failed_config", [`--capture-ref ${captureRef} is not a time on ${date}`]);
  // Live and test runs use only the capture the capture job saved: without
  // its ID (the capture job failed or was skipped) there is nothing to use.
  const wantCaptureId = typeof args["capture-id"] === "string" && args["capture-id"] ? args["capture-id"] : null;
  if (mode !== "dry" && (!wantCaptureId || !captureRef)) return emptyResult("failed_no_capture", ["the capture job passed no capture ID and reference time (it failed or was skipped), so there is no capture this run may use"]);
  const fromSettings = nyTimeToDate(date, config.reference_time).toISOString();
  referenceTime = override ? new Date(override).toISOString() : captureRef ? new Date(captureRef).toISOString() : fromSettings;
  referenceTimeEt = override ? `${etClock(new Date(referenceTime))} (test time)` : captureRef && referenceTime !== fromSettings ? `${date} ${etClock(new Date(referenceTime))} (the capture job's time; the settings now say ${config.reference_time})` : `${date} ${config.reference_time}`;
  const refMs = Date.parse(referenceTime);
  const windowBad = windowProblem(config.commit_window_minutes) || (mode === "live" && !override ? refTimeProblem(etClock(new Date(referenceTime))) : null);
  if (windowBad) return emptyResult("failed_config", [windowBad]);
  // The window close the capture job worked out before the arms started
  // (the settle check uses the same one); never later than it.
  const givenClose = typeof args["window-close"] === "string" && args["window-close"] ? Date.parse(args["window-close"]) : null;
  if (givenClose !== null && !Number.isFinite(givenClose)) return emptyResult("failed_config", [`--window-close ${args["window-close"]} is not a time`]);
  const deadlineMs = Math.min(refMs + config.commit_window_minutes * 60_000, givenClose ?? Infinity);
  const deadlineEt = mode === "dry" ? new Date(deadlineMs).toISOString() : etClock(new Date(deadlineMs));
  const horizon = calendar.horizonEnd(referenceTime, config.horizon_trading_days);
  // A rerun after every instrument was committed has nothing to do, whatever
  // the time or what is left of the budget (a late "Re-run failed jobs" on a
  // finished day stays green).
  {
    const planned = mode === "dry" ? DRY_INSTRUMENTS : config.instruments;
    plannedInstruments = [...planned];
    const origin = planned.length ? await core.forecastsByOrigin({ date, arm, workflowRun: process.env.GITHUB_RUN_ID || null }) : { own: [], foreign: [] };
    const foreignHere = origin.foreign.filter((f) => planned.includes(f.subject));
    if (foreignHere.length) return foreignAlarm(foreignHere);
    if (planned.length && planned.every((s) => origin.own.includes(s))) {
      // An earlier attempt of this workflow run committed them; if it died
      // before its receipt, they don't count, and this page says so.
      if (custodyDirReady && mode !== "dry") {
        const have = await readReceipts(custodyDirReady, args.branch, { from: date, to: date }).catch(() => null);
        const unreceipted = (origin.ownRecords || []).filter((f) => planned.includes(f.subject) && (!have || !f.fingerprint || have.get(f.fingerprint)?.job !== `arm-${arm.toLowerCase()}`));
        if (unreceipted.length) return emptyResult("failed_receipt", [`an earlier attempt of this workflow run committed every instrument, but ${have ? "" : "the receipts couldn't be read and "}${unreceipted.length} of its forecasts (${[...new Set(unreceipted.map((f) => f.subject))].join(", ")}) have no receipt on the custody branch, so they don't count. If that attempt kept a pending receipt, the settle check (or "Restart tamper-check custody" with this run's id in "receipts from run") pushes it; otherwise they can't be recovered.`]);
      }
      return emptyResult("nothing_to_do", []);
    }
  }
  if (Date.now() >= deadlineMs - 3 * 60_000) {
    return emptyResult("skipped_late", [`started after ${deadlineEt}, too late to commit inside the ${config.commit_window_minutes}-minute window`]);
  }

  // Spending cap: this run's cap, this arm's half of the day's cap (so a
  // rerun of one arm can never use up the other arm's budget), and what is
  // left of the day's cap. Runs still open or killed count at their full cap.
  // An open Arm B run may still spend its overrun allowance; that counts
  // only against Arm B's own rerun (its half of the day), never against
  // Arm A's cap, so the two arms starting together get the same budget.
  const openExtraUsd = arm === "B" ? config.overrun_commit_allowance_usd ?? 1 : 0;
  // Dry runs cost nothing and don't count against (or wait on) test spend.
  const spentToday = mode === "dry" ? 0 : await core.spentOn(date);
  const spentArm = mode === "dry" ? 0 : await core.spentOn(date, { arm, openExtraUsd });
  let capUsd = runCap(config.caps, { spentToday, spentArm });
  if (capUsd < 0.05) return emptyResult("skipped_daily_cap", [`$${spentArm.toFixed(2)} already spent or reserved by Arm ${arm}, $${spentToday.toFixed(2)} in all, on ${date}`], capUsd);

  // The reference capture both arms share.
  let capture;
  let subjects;
  // Dry runs read the made-up capture the capture job saved (runner/dry-capture.js)
  // through the same lookup and checks as a real one.
  {
    subjects = mode === "dry" ? DRY_INSTRUMENTS : config.instruments;
    if (mode !== "dry" && config.instruments_source !== "integrity.config.json") log(`the data repository names no instruments; using the starting list in ${config.instruments_source}`);
    // The capture job names its capture's record (seq and fingerprint);
    // only that record is read.
    const capSeq = typeof args["capture-seq"] === "string" && /^\d{1,9}$/.test(args["capture-seq"]) ? Number(args["capture-seq"]) : null;
    const capFp = typeof args["capture-fp"] === "string" && /^sha256:[0-9a-f]{64}$/.test(args["capture-fp"]) ? args["capture-fp"] : null;
    if (mode !== "dry" && (capSeq === null || !capFp)) return emptyResult("failed_no_capture", ["the capture job passed no capture record (seq and fingerprint), so there is no capture this run may use"], capUsd);
    if (capSeq !== null && capFp && wantCaptureId) {
      const got = await core.captureRecord({ seq: capSeq, fingerprint: capFp, captureId: wantCaptureId, referenceTime, until: args["wait-for-capture"] ? deadlineMs - 4 * 60_000 : 0 });
      if (got.error) return emptyResult("failed_no_capture", [got.error], capUsd);
      capture = got.capture;
    } else {
      capture = args["wait-for-capture"]
        ? await core.waitForCapture(referenceTime, { until: deadlineMs - 4 * 60_000 })
        : await core.referenceCapture(referenceTime);
    }
    if (!capture) return emptyResult("failed_no_capture", [`no reference capture for ${referenceTime}; the capture job must save it first`], capUsd);
    // Only the capture the capture job saved (its job output).
    const wantId = wantCaptureId;
    if (wantId && capture.capture_id !== wantId) return emptyResult("failed_no_capture", [`the capture found for ${referenceTime} (${String(capture.capture_id).slice(0, 80)}) is not the one the capture job saved (${wantId.slice(0, 80)}); another capture for this time was written to the data repository, so none is used. Look at the data repository's recent commits`], capUsd);
    // A capture saved well after the reference time doesn't show the market
    // at the reference time, so the run doesn't use it.
    const late = captureLateness(capture, refMs);
    if (late) return emptyResult("failed_no_capture", [late], capUsd);
    // Never research before the reference time, even if a capture exists early.
    while (Date.now() < refMs) await new Promise((r) => setTimeout(r, Math.min(refMs - Date.now(), 60_000)));
    // Another run of this arm may have started while this one waited (a
    // manual run next to a late scheduled one). Read the data repository
    // again: a run of this arm started in the last 30 minutes with no end
    // record means this one stands down, and the cap is worked out again
    // from what is now spent or reserved.
    // (Dry runs neither wait on nor count against test runs.)
    if (mode !== "dry") {
      await core.sync();
      const other = await core.openRunOf(date, arm, Date.now() - 30 * 60_000, runId);
      if (other) return emptyResult("skipped_overlap", [`run ${String(other.run_id).slice(0, 120)} of Arm ${arm} started at ${String(other.started_at).slice(0, 40)} and is still open`]);
      capUsd = Math.min(capUsd, runCap(config.caps, { spentToday: await core.spentOn(date), spentArm: await core.spentOn(date, { arm, openExtraUsd }) }));
      if (capUsd < 0.05) return emptyResult("skipped_daily_cap", [`today's cap for Arm ${arm} was used up while this run waited`]);
    }
  }
  // A quote older than freshness_seconds.quote at the reference time (a
  // stale feed returning the previous close), or with no time of its own,
  // isn't a reference price.
  const quoteMaxAgeMs = Math.min(Number(config.freshness_seconds?.quote ?? 60) || 60, QUOTE_FRESHNESS_MAX_S) * 1000;
  const staleQuote = (s) => {
    const t = Date.parse(capture.instruments?.[s]?.price_as_of ?? "");
    // A quote stamped after the capture's own grace period (a capture saved
    // well after the reference time is refused anyway) isn't either.
    return !Number.isFinite(t) || t < refMs - quoteMaxAgeMs || t > refMs + CAPTURE_GRACE_MS;
  };
  const all = subjects.map((s) => ({
    subject: s,
    reference_price: staleQuote(s) ? null : capture.instruments?.[s]?.price ?? null,
    option_expiry: capture.instruments?.[s]?.chain?.expiry ?? null,
    stale: staleQuote(s),
  }));
  // An instrument without a usable reference price can't be settled, so it isn't forecast.
  const excluded = all.filter((i) => !(i.reference_price > 0)).map((i) => ({ subject: i.subject, reason: i.stale ? `the reference quote has no time of its own, is more than ${quoteMaxAgeMs / 1000} s older than the reference time, or is later than the capture's ${CAPTURE_GRACE_MS / 60_000}-minute grace` : "no reference price in the capture" }));
  const instruments = all.filter((i) => i.reference_price > 0).map(({ stale, ...i }) => i);
  if (!instruments.length) return { ...emptyResult("failed_no_capture", ["the capture has no reference prices"], capUsd), excluded };

  // Only forecasts this workflow run saved itself (an earlier attempt) are
  // taken as done; any other forecast for this arm and day is an alarm.
  const origin = await core.forecastsByOrigin({ date, arm, workflowRun: process.env.GITHUB_RUN_ID || null });
  const foreignHere = origin.foreign.filter((f) => subjects.includes(f.subject));
  if (foreignHere.length) return { ...foreignAlarm(foreignHere, capUsd), excluded };
  const alreadyCommitted = origin.own;
  if (instruments.every((i) => alreadyCommitted.includes(i.subject))) {
    // Instruments left out for a bad quote are still missing today: a rerun
    // that can't add them is a failure, not "nothing to do".
    if (excluded.length) return { ...emptyResult("incomplete", [`not forecast today (no usable reference price): ${excluded.map((e) => e.subject).join(", ")}; the rest already have forecasts`], capUsd), excluded };
    return { ...emptyResult("nothing_to_do", [], capUsd), excluded };
  }

  // Both arms send the same betas (Arm A's wrap-up is a mid-conversation
  // system message too), so the arms differ only in their tools.
  const betas = [...(config.refusal_fallback ? [FALLBACK_BETA] : []), TOOL_CHANGES_BETA];
  const anthropic = mode === "dry" ? dryModel(instruments.map((i) => i.subject), { arm }) : createAnthropicClient({ apiKey: process.env.ANTHROPIC_API_KEY, betas });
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

  const out = await runForecastArm({
    arm,
    config: mode === "dry" ? { ...config, refusal_fallback: null } : config,
    pricing: mode === "dry" ? { ...pricing, models: { ...pricing.models, "dry-run": { input: 0, output: 0, cache_write: 0, cache_read: 0 } } } : pricing,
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
    horizonCloseEt: etClock(calendar.closeTime(horizon.date)),
    capUsd,
    deadlineMs,
    deadlineEt,
    wrapUpBeforeDeadlineMinutes: config.wrap_up_before_deadline_minutes ?? 5,
    alreadyCommitted,
    prompts,
    log,
    onStart: async ({ tools, toolDefinitions, toolsSha256, model }) => {
      const toolsBlob = await core.store.putBlob(toolDefinitions);
      ownRunRecord(await core.ledger.startRun({ runId, arm, model, instructions, tools, capUsd, trigger: trigger(), details: { tools_sha256: toolsSha256, tool_definitions_blob: toolsBlob, deadline: new Date(deadlineMs).toISOString(), capture_id: capture.capture_id, instruments: [...subjects], ...custodyDetails(custodyResult) } }), "run_start");
      started = true;
      // Someone else wrote this run's start record (its deadline, its
      // instruments): forecast nothing under it.
      if (runRecordAlarm) throw new Error(runRecordAlarm);
    },
  });
  // A day with an instrument left out is a missed day for the pilot, so the
  // run says so as a failure the same day.
  if (excluded.length && out.status === "completed") {
    out.status = "incomplete";
    out.errors.push(`not forecast: ${excluded.map((x) => x.subject).join(", ")}`);
  }
  return { ...out, excluded };
}

function instrumentsNote() {
  return mode !== "dry" && config.instruments_source && config.instruments_source !== "integrity.config.json"
    ? `The data repository's integrity.config.json names no instruments, so this run used the starting list in ${config.instruments_source}.`
    : "";
}

// At most about 16 KB of withheld paths, so the end record stays well under
// the ledger's 64 KB limit on details; the total and a flag say when it's cut.
function runDetails(r) {
  return {
    models_served: r.models_served || [],
    tools_sha256: r.tools_sha256 || null,
    instructions_sha256: r.instructions_sha256 || null,
    requests: r.requests || 0,
    projection_misses: (r.projection_misses || []).length,
    forecasts: (r.forecasts || []).length,
    missing: r.missing || [],
    excluded: r.excluded || [],
    // Up to 50 citations that couldn't be attached to a saved source (one the
    // run never saw, a call whose response wasn't saved, or past the ledger's
    // 50 per source), so a reader can check them later.
    unmatched_citations: (r.unmatched_citations || []).slice(0, 50).map((c) => ({ subject: String(c.subject ?? "").slice(0, 20), ref: String(c.ref ?? "").slice(0, 300), why: c.response_saved === false ? "response not saved" : c.over_limit ? "over 50 for one source" : "source not seen" })),
    unmatched_citations_total: (r.unmatched_citations || []).length,
    // Sources left out of forecasts' data_used (the ledger takes 200 a
    // forecast, and a page URL of at most 2000 characters).
    data_used_trimmed: r.data_used_trimmed || 0,
    data_used_skipped: r.data_used_skipped || 0,
    mingstreet_calls_total: (r.mingstreet_calls || []).length,
    mingstreet_calls_failed: (r.mingstreet_calls || []).filter((c) => !c.ok).length,
    // Set whatever the run's status (the pilot leaves these runs out).
    mingstreet_degraded: r.mingstreet_degraded === true,
    evidence_failed: r.evidence_failed === true,
    // What Arm A's Owner-data filter held back, per call (paths only, no
    // values), so a research field hidden by mistake shows up in the record.
    ...withheldDetails(r.mingstreet_calls || []),
    ...custodyDetails(custodyResult),
    write_alarms: r.write_alarms || [],
    // The run's own status (the pilot leaves out degraded and failed-evidence runs).
    run_status: r.status,
    // The instrument list this run worked from (the pilot holds each day to it).
    instruments: plannedInstruments,
    mode,
  };
}

function etClock(t) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(t);
}

function trigger() {
  return { kind: process.env.GITHUB_EVENT_NAME || "manual", mode, workflow_run: process.env.GITHUB_RUN_ID || null };
}

// Forecasts for this arm and day that this workflow run didn't write: the
// run stops, and its records say whose they are.
function foreignAlarm(foreign, capUsd = 0) {
  const list = foreign.slice(0, 10).map((f) => `${f.subject} (run ${String(f.run_id ?? "none").slice(0, 80)}, workflow run ${String(f.workflow_run ?? "none").slice(0, 40)})`).join(", ");
  return emptyResult("failed_write_alarm", [`forecasts for Arm ${arm} on ${date} were already saved by something other than this workflow run: ${list}${foreign.length > 10 ? ", ..." : ""}. Nothing more was written; look at the data repository's recent commits`], capUsd);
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
    unmatched_citations: [],
    web_pages: [],
    requests: 0,
    spend_usd: 0,
    cap_usd: Math.max(0, capUsd),
    tools: [],
    excluded: [],
  };
}

function dryMcp() {
  return {
    async listTools() {
      // Every allow-listed tool, so a dry Arm A gets past the required-tools
      // check just as a real one does.
      const names = runnerConfig.arms?.A?.mingstreet_tools?.allow || ["get_live_quotes"];
      return { ok: true, tools: names.map((name) => ({ name, description: `${name} (dry run, made-up data).`, inputSchema: { type: "object", properties: {} } })) };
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
