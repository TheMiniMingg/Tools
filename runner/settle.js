#!/usr/bin/env node
// runner/settle.js: the after-close job (17:07 New York, retried at 18:37).
// Settles every due forecast from Mingstreet's daily closes; a missing or
// not-yet-final close leaves the forecast waiting for the next run. Settling
// twice settles once.
//
//   node runner/settle.js --data-dir <data repo checkout> [--git] [--branch main]
//        [--mode live|test|dry] [--watchdog] [--custody-dir custody (with --git)]
//        [--final-run | --not-final]
//
// The job fails (so the owner is emailed) when:
//   - Mingstreet refuses the owner key;
//   - a forecast waits for a reason that isn't "the close isn't final yet"
//     (the source failed, the history is too short, the data has no time);
//   - a forecast is still unsettled past its on-time limit (pilot rule);
//   - with --watchdog: today was a trading day and an arm has no run record,
//     which is how a scheduled run GitHub dropped shows up.
//
// Env: MCP_OWNER_KEY, MINGSTREET_MCP_URL (optional).

import { appendFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createUsMarketCalendar } from "../adapters/mingstreet/calendar.js";
import { createMcpClient } from "../adapters/mingstreet/mcp-client.js";
import { createOutcomeSource, NORMAL_WAIT } from "../adapters/mingstreet/outcome.js";
import { openCore } from "./lib/core.js";
import { DRY_INSTRUMENTS } from "./lib/dry.js";
import { onTimeLimit } from "./lib/pilot.js";
import { md } from "./lib/summary.js";
import { redact } from "./lib/secrets.js";
import { custodyCheck, anchorsMarkdown, markCustodyOk } from "./lib/custody.js";
import { prepareCustodyDir } from "./lib/custody-branch.js";
import { saveReceipt, savePending, readReceipts, receiptEntry, recoverReceipts, describeRecovery } from "./lib/receipts.js";
import { activePause } from "./lib/settings.js";
const settleReceipts = [];

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith("--") ? [...acc, [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : true]] : acc), []),
);
if (!args["data-dir"]) {
  console.error("settle: --data-dir is required");
  process.exit(2);
}
const mode = args.mode || "live";
const calendar = createUsMarketCalendar();
const now = new Date();
let core;
let custodyNote = "";
const custodyDir = args["custody-dir"] && args["custody-dir"] !== true ? resolve(String(args["custody-dir"])) : null;
let custodyDirReady = null;
let recoveryLines = [];
const recoveryProblems = [];
try {
  core = await openCore({ dataDir: resolve(args["data-dir"]), git: Boolean(args.git), branch: args.branch, calendar, writer: { kind: "system", id: "settle" } });
  // With --custody-dir DIR: the tamper check runs before anything is settled.
  if (args.git && !custodyDir) throw new Error("settling in the data repository (--git) needs --custody-dir (the tamper check)");
  // Live records live on main, dry and test ones on test-ledger.
  if (args.git && args.branch !== (mode === "live" ? "main" : "test-ledger")) throw new Error(`--mode ${mode} settles on ${mode === "live" ? "main" : "test-ledger"} (name it with --branch), not ${args.branch && args.branch !== true ? args.branch : "the checkout's branch"}`);
  if (custodyDir) {
    custodyDirReady = await prepareCustodyDir({ repo: ROOT, dir: custodyDir });
    // Pending receipts an earlier settle run today kept (fetched by the
    // workflow, runner/fetch-pending.js): pushed for the settlements the data
    // repository holds with the same fingerprint.
    // A recovery that fails never stops this run settling; the run fails
    // at the end instead, with what went wrong on its page.
    if (typeof args["recover-receipts"] === "string") {
      await core.store.sync?.().catch(() => {});
      try {
        const rr = await recoverReceipts({ store: core.store, dir: custodyDirReady, dataBranch: args.branch, fromDir: resolve(args["recover-receipts"]), workflowRun: process.env.GITHUB_RUN_ID || null });
        recoveryLines = describeRecovery(rr);
        if (rr.errors.length) recoveryProblems.push(`Pending receipts from an earlier settle run couldn't be pushed (${rr.errors.join("; ")}); their settlements don't count until "Restart tamper-check custody" pushes them with that run's id under "receipts from run".`);
        if (rr.problems.length) recoveryProblems.push("Some pending receipts from earlier settle runs need a look (listed above): nothing in them was receipted.");
      } catch (err) {
        recoveryProblems.push(`Pending receipts from earlier settle runs couldn't be read or pushed (${err?.message || err}).`);
      }
    }
    const c = await custodyCheck(core, { dir: custodyDirReady, dataBranch: args.branch, date: calendar.sessionDate(now), label: "the settle check" });
    custodyNote += c.note || "";
    if (!c.ok) throw new Error(c.error);
    markCustodyOk(appendFileSync);
  }
} catch (err) {
  const text = `## Settlement\n\n**Nothing was settled:** ${md(redact(err?.message || err), 600)}\n`;
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  console.error(text);
  process.exit(1);
}

let outcomeSource;
if (mode === "dry") {
  // Made-up instruments settle from made-up closes: up 1% and down 1%.
  outcomeSource = {
    name: "dry",
    async getClose(subject, d) {
      if (!DRY_INSTRUMENTS.includes(subject)) return { status: "missing", code: "DRY_SKIPPED", reason: "dry mode settles only made-up instruments" };
      return { status: "ok", value: subject === "TEST-UP" ? 101 : 49.5, as_of: now.toISOString(), evidence: { source: "dry", date: d } };
    },
  };
} else {
  const mcp = createMcpClient({ url: process.env.MINGSTREET_MCP_URL || undefined, ownerKey: process.env.MCP_OWNER_KEY });
  outcomeSource = createOutcomeSource({ client: mcp, calendar });
}

let exitCode = 0;
const today = calendar.sessionDate(now);
const lines = [`## Settlement, ${today}${mode !== "live" ? ` (${mode} mode)` : ""}`, ""];
if (custodyNote) lines.push(custodyNote, "");
if (recoveryLines.length) lines.push(...recoveryLines.map((l) => md(redact(l), 400)), "");
const problems = [...recoveryProblems];
// Before the day's last settle run (18:37), a source error is retried by
// that run, so it isn't a problem yet.
const etHour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23" }).format(now));
// The 18:37 run is the last of the day; a scheduled run says which slot it
// is (a delayed 17:07 run isn't final), a run by hand goes by the clock.
const finalRun = args["final-run"] === true ? true : args["not-final"] === true ? false : etHour >= 18;
try {
  const due = await core.ledger.dueList(now);
  let out;
  try {
    out = await core.ledger.settleAuto({ outcomeSource, now });
  } finally {
    // This job's own settlement records, for its receipt on the custody
    // branch (only receipted settlements count for the pilot): every
    // settlement this process appended, also when settleAuto threw partway
    // (those are in the data repository too, and no later run would
    // receipt them).
    const seen = new Set();
    const add = (x) => {
      const e = x?.record ? receiptEntry(x, "settlement") : null;
      if (e && !seen.has(e.fingerprint)) {
        seen.add(e.fingerprint);
        settleReceipts.push(e);
      }
    };
    for (const x of core.appendLog || []) if (x?.record?.format === "ledger.settlement") add(x);
    for (const x of [...(out?.settled || []), ...(out?.corrected || [])]) add(x);
  }
  const settled = out.settled || [];
  const waiting = out.waiting || [];
  const corrected = out.corrected || [];
  // Later values that differ from a settled result after the correction
  // window: kept for a person to dispute, never applied automatically.
  const discrepancies = out.discrepancies || [];
  lines.push(
    `Due before this run: ${due.length}. Settled now: ${settled.length}. Corrections: ${corrected.length}. Still waiting: ${waiting.length}.`,
    "",
  );
  if (discrepancies.length) lines.push(`Settled results whose source value has since changed (not applied; dispute one if it matters): ${discrepancies.length}.`, "");
  if (waiting.length) {
    lines.push("| Forecast | Subject | Waiting because |", "|---|---|---|");
    for (const w of waiting) lines.push(`| ${md(w.forecast_id ?? w.id ?? "?", 80)} | ${md(w.subject ?? "?", 20)} | ${md(redact(`${w.code ? `${w.code}: ` : ""}${w.detail ?? w.reason ?? ""}`), 300)} |`);
    if (waiting.some((w) => /UNAUTHORIZED|refused the owner key/.test(String(w.detail ?? w.reason)))) problems.push("Mingstreet refused the owner key. Check MCP_OWNER_KEY.");
    // A dry run checks only its made-up instruments.
    // Other modes skip the made-up instruments dry runs leave on test-ledger
    // (they can never settle from real data).
    const checked = mode === "dry" ? waiting.filter((w) => DRY_INSTRUMENTS.includes(w.subject)) : waiting.filter((w) => !DRY_INSTRUMENTS.includes(w.subject));
    const abnormal = checked.filter((w) => !NORMAL_WAIT.has(w.code) && (finalRun || w.code !== "SOURCE_ERROR"));
    if (abnormal.length) problems.push(`${abnormal.length} forecast(s) are waiting because of a data problem, not because the close isn't final yet.`);
    const overdue = [];
    for (const w of checked) {
      const id = w.forecast_id ?? w.id;
      const v = id ? await core.ledger.getForecast?.(id) : null;
      if (v && now.getTime() > onTimeLimit(calendar, v)) overdue.push(id);
    }
    if (overdue.length) problems.push(`${overdue.length} forecast(s) are past their on-time settlement limit: ${overdue.slice(0, 10).join(", ")}${overdue.length > 10 ? ", ..." : ""}.`);
  }
  // A paused day has no runs on purpose (and a paused run records itself as
  // skipped_paused anyway), so the watchdog only checks unpaused days.
  if (args.watchdog && calendar.isTradingDay(today) && !activePause(core.settings().paused, "arms", now)) {
    const runs = await core.ledger.runs({ from: today, to: today });
    // A run record anyone could write; the arm's receipt on the custody
    // branch only the arm job can.
    const receipted = custodyDirReady ? await readReceipts(custodyDirReady, args.branch, { from: today, to: today }).catch(() => new Map()) : null;
    for (const arm of ["A", "B"]) {
      const hasReceipt = receipted ? [...receipted.values()].some((r) => r.job === `arm-${arm.toLowerCase()}`) : runs.some((r) => r.arm === arm);
      if (!runs.some((r) => r.arm === arm) || !hasReceipt) problems.push(`Arm ${arm} has no ${hasReceipt ? "run record" : "receipt on the custody branch"} for ${today}: the scheduled run never started (GitHub may have dropped it), failed its tamper check before writing anything, or couldn't save its receipt (see that run's page). A missed day can't be recovered later: a new run would need a capture of its own for a time already past, and "Re-run failed jobs" only becomes available once the whole workflow run (settle check included) has finished, after the window.`);
    }
  }
} catch (err) {
  problems.push(`Settlement failed: ${redact(err?.message || err)}`);
  console.error(redact(err?.stack || err));
}
if (problems.length) {
  exitCode = 1;
  lines.push("", ...problems.map((p) => `**${md(p, 600)}**`));
}
let published = true;
try {
  await core.close?.();
} catch (err) {
  published = false;
  exitCode = 1;
  lines.push("", `**${md(redact(`Could not publish to the data repository: ${err?.message || err}`), 600)}**`);
}
// This job's receipt: the settlements it wrote (after a failed publish, only
// those that reached the data repository, read back with their fingerprints:
// a receipt for a record that isn't there fails every later tamper check).
const settleReceipt = (records) => ({ job: "settle", run_id: null, workflow_run: process.env.GITHUB_RUN_ID || null, records });
if (!published && settleReceipts.length) {
  const present = [];
  try {
    await core.store.sync?.();
    for (const e of settleReceipts) {
      const rec = await core.store.get(e.stream, e.seq).catch(() => null);
      if (rec && rec.fingerprint === e.fingerprint) present.push(e);
    }
  } catch {}
  const rest = settleReceipts.filter((e) => !present.includes(e));
  if (rest.length) await savePending({ dataBranch: args.branch, date: calendar.sessionDate(now), receipt: settleReceipt(rest) }).catch(() => null);
  settleReceipts.splice(0, settleReceipts.length, ...present);
}
if (custodyDirReady && settleReceipts.length) {
  const rc = await saveReceipt({ dir: custodyDirReady, dataBranch: args.branch, date: calendar.sessionDate(now), receipt: settleReceipt(settleReceipts) });
  if (!rc.ok) {
    exitCode = 1;
    lines.push("", `**${md(redact(`Could not save the settlements' receipt on the custody branch (${rc.error}). ${rc.pending ? `It was kept as a pending receipt on this run's page: run "Restart tamper-check custody" with this workflow run (${process.env.GITHUB_RUN_ID || "its id"}) under "receipts from run", or the settlements won't count for the pilot.` : "The settlements won't count for the pilot."}`), 600)}**`);
  }
}
// Move the anchors past this job's own records.
if (custodyDirReady) {
  try {
    const after = await custodyCheck(core, { dir: custodyDirReady, dataBranch: args.branch, date: calendar.sessionDate(now), label: "settling" });
    if (after.ok) lines.push(anchorsMarkdown(after.anchors, { generation: after.generation }));
    else {
      exitCode = 1;
      lines.push("", `**${md(redact(after.error), 600)}**`);
    }
  } catch (err) {
    exitCode = 1;
    lines.push("", `**${md(redact(`Could not move the anchors: ${err?.message || err}`), 600)}**`);
  }
}
const text = lines.join("\n") + "\n";
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
else console.log(text);
process.exit(exitCode);
