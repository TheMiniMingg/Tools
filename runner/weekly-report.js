#!/usr/bin/env node
// runner/weekly-report.js: the Monday report (roadmap section 14). Builds the
// report data with the core, renders it as Markdown with the dashboard
// thread's renderReport, adds the pilot section while a pilot is set, and
// writes reports/weekly/<date>.md and reports/latest.md in the data repo.
// The workflow commits and pushes them.
//
//   node runner/weekly-report.js --data-dir <checkout> [--git --branch main]
//        [--custody-dir custody] [--days 7] [--pilot-start YYYY-MM-DD]

import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createUsMarketCalendar } from "../adapters/mingstreet/calendar.js";
import { addDays, loadAnchors, loadAnchorFile, CLOCK_TOLERANCE_MS, SETTLE_MS } from "../core/shared/index.js";
import { openCore } from "./lib/core.js";
import { createBenchmarksProvider } from "./lib/benchmarks-provider.js";
import { pilotStatus, renderPilotStatus } from "./lib/pilot.js";
import { effectiveSettings, activePause, describePause } from "./lib/settings.js";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { md as mdText } from "./lib/summary.js";
import { newStreams, verifyAgainstAnchors, lateSince, headSeqs, readWindows, SETTLE_MARGIN_MS } from "./lib/custody.js";
import { prepareCustodyDir, currentAnchorsFile, anchorsHistory, historyGuard } from "./lib/custody-branch.js";
import { coverageWarning } from "./lib/schedule.js";
import { readReceipts, receiptProblems } from "./lib/receipts.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dataBranchArg = () => (args.branch && args.branch !== true ? String(args.branch) : null);
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith("--") ? [...acc, [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : true]] : acc), []),
);
if (!args["data-dir"]) {
  console.error("weekly-report: --data-dir is required");
  process.exit(2);
}
const dataDir = resolve(args["data-dir"]);
const calendar = createUsMarketCalendar();
const now = new Date();
const today = calendar.sessionDate(now);
const from = addDays(today, -Number(args.days || 7));

const pilotStart = args["pilot-start"] && args["pilot-start"] !== true ? String(args["pilot-start"]) : null;
if (pilotStart && (!/^\d{4}-\d{2}-\d{2}$/.test(pilotStart) || !Number.isFinite(Date.parse(`${pilotStart}T00:00:00Z`)))) {
  console.error(`weekly-report: --pilot-start must be a date (YYYY-MM-DD), got ${JSON.stringify(pilotStart)}`);
  process.exit(2);
}

// Chain check (roadmap section 16): every stream verified, against the
// current anchors on the custody branch (read only; the report moves
// nothing). A branch without its own file is checked against main's. The
// anchors are read first and the data checkout brought up to date after, so
// a check that runs meanwhile can't make the anchors look ahead of the data
// (a false "truncated" alarm).
let anchorsFile = null;
let anchorsFallback = false;
// The same rollback guard the daily checks apply (from the custody branch's
// own history), so an older copy put back can't make the report say clean.
let rollback = null;
let periodCommits = [];
let accepted = { commits: [], duplicates: [] };
// Records the daily checks found published late (or couldn't judge) that no
// Owner has acknowledged: they fail the report and block a pilot pass.
let lateWaiting = [];
let checkedAtAhead = null;
// The anchors file as read (own file only), for the late test on records
// that came in after the last daily check; and commit windows whose settle
// check never ran.
let ownCurrent = null;
let receiptsDir = null;
// Set while reading receipts (the pilot) or checking them (the chain check).
let receiptsReadError = null;
let receiptLost = [];
let overdueWindows = [];
if (args["custody-dir"] && args["custody-dir"] !== true) {
  const dir = await prepareCustodyDir({ repo: ROOT, dir: String(args["custody-dir"]) });
  receiptsDir = dir;
  const dataBranch = dataBranchArg() || "main";
  const found = await currentAnchorsFile({ dir, dataBranch });
  anchorsFile = found.file;
  anchorsFallback = found.fallback;
  if (anchorsFile) {
    const own = await anchorsHistory(dir, dataBranch);
    if (anchorsFallback && own.length) rollback = `anchors/${dataBranch}.json was deleted from the custody branch`;
    else {
      let current = null;
      try {
        current = await loadAnchorFile(anchorsFile);
      } catch (err) {
        rollback = `the anchors file can't be read (${err?.message || err}); it isn't one this runner wrote`;
      }
      if (current) {
        const guard = historyGuard(anchorsFallback ? await anchorsHistory(dir, "main") : own, current, { toleranceMs: CLOCK_TOLERANCE_MS });
        periodCommits = guard.periodCommits || [];
        accepted = { commits: current.acceptedCommits.map((c) => c.commit), duplicates: current.acceptedDuplicates };
        if (!anchorsFallback) {
          lateWaiting = (current.unreviewed || []).filter((u) => u.kind === "late_publish" || u.kind === "late_unjudged");
          ownCurrent = current;
          try {
            overdueWindows = (await readWindows(anchorsFile)).filter((w) => Date.parse(w.close) + SETTLE_MS + SETTLE_MARGIN_MS < now.getTime());
          } catch (err) {
            overdueWindows = [{ close: `unknown (the list of open commit windows can't be read: ${err?.message || err})` }];
          }
        }
        if (current.checkedAt && Date.parse(current.checkedAt) > now.getTime() + CLOCK_TOLERANCE_MS) checkedAtAhead = current.checkedAt;
        if (!guard.ok) rollback = guard.detail;
        else if (guard.minGeneration && current.generation < guard.minGeneration) rollback = `the anchors file is at generation ${current.generation}, but the custody branch already held generation ${guard.minGeneration} of this custody period: an older copy was put back`;
      }
    }
  }
}
if (args.git && dataBranchArg()) {
  // Fast-forward only: a rewritten branch stays as checked out, and the
  // chain check below reports it.
  try {
    execFileSync("git", ["-C", dataDir, "pull", "--ff-only", "--quiet", "origin", dataBranchArg()], { stdio: ["ignore", "ignore", "pipe"], timeout: 120_000 });
  } catch (err) {
    console.error(`weekly-report: could not bring the data checkout up to date (${String(err?.stderr || err?.message || err).trim().split("\n").pop()}); checking it as checked out`);
  }
}

// With --git the store is read through the git backend (offline), so the
// chain check includes the git history checks the daily jobs run.
const core = await openCore({ dataDir, git: Boolean(args.git), offline: true, branch: args.branch && args.branch !== true ? String(args.branch) : undefined, calendar, writer: { kind: "system", id: "weekly-report" } });
// Records that came in after the last daily check but are dated before it:
// published late, though no daily check has run since to say so.
const lateSinceCheck = ownCurrent ? await lateSince(core.store, { heads: headSeqs(ownCurrent.heads), checkedAt: ownCurrent.checkedAt, attempts: ownCurrent.attempts || [] }, now.getTime()) : [];
// What the daily checks refuse about earlier refused checks: a record one
// saw that is now gone or different, or one that couldn't record all it saw.
const attemptProblems = [];
for (const a of ownCurrent?.attempts || []) {
  if (a.partial) attemptProblems.push(`a refused check at ${a.at} couldn't record everything it saw (${a.partial})`);
  for (const [st, h] of Object.entries(a.heads || {})) {
    const rec = await core.store.get(st, h.seq).catch(() => null);
    if (rec?.fingerprint !== h.fingerprint) attemptProblems.push(`a refused check at ${a.at} saw ${st}#${h.seq}, which is ${rec ? "now a different record" : "gone"}`);
  }
}
// The effective settings (file plus the ledger's settings records), as the arms use.
const config = effectiveSettings(JSON.parse(readFileSync(resolve(ROOT, "runner/config/mingstreet.json"), "utf8")), core.settings(), ROOT);
const instruments = config.instruments;
const benchmarks = createBenchmarksProvider({ core, calendar, horizonDays: config.horizon_trading_days, freshSeconds: config.freshness_seconds?.chain ?? 1200 });
const { renderReport } = await import("../core/ledger/report-format.js");

const data = await core.ledger.buildReportData({ from, to: today, now, benchmarks });
let md = renderReport(data);

let pilot = null;
if (pilotStart) {
  const forecasts = await core.ledger.listForecasts({ from: pilotStart, to: today });
  const runs = await core.ledger.runs({ from: pilotStart, to: today });
  // Only records a job's receipt on the custody branch names count (null
  // when the custody branch couldn't be read: then nothing counts).
  const receipts = receiptsDir ? await readReceipts(receiptsDir, dataBranchArg() || "main", { from: pilotStart, to: today }).catch((err) => {
        receiptsReadError = err?.message || String(err);
        return new Map();
      }) : new Map();
  pilot = pilotStatus({ calendar, start: pilotStart, forecasts, instruments, now, commitWindowMinutes: config.commit_window_minutes, referenceTimeEt: config.reference_time, lateWaiting: lateWaiting.length + lateSinceCheck.length + overdueWindows.length + attemptProblems.length, runs, receipts });
  md += "\n" + renderPilotStatus(pilot);
  md += `\nInstruments the pilot requires (today's list, plus any a day's own runs recorded): ${instruments.join(", ") || "none"}.\n`;
}

// An unreadable file is checked as no anchors (and reported as a problem).
const anchorsUsable = anchorsFile && !/can't be read/.test(rollback || "");
// Commits and reused request IDs a person accepted are warnings here too, as
// in the daily checks (core checkAndAdvanceAnchors).
const verified = await verifyAgainstAnchors(core.store, { anchors: anchorsUsable ? await loadAnchors(anchorsFile) : null, accepted: anchorsUsable ? accepted : null, file: anchorsUsable && !anchorsFallback ? await loadAnchorFile(anchorsFile) : null });
// Records with no anchors to check them against fail the check too: the
// arm and settle jobs are failing then as well (NO_ANCHORS_FILE).
const unanchored = !anchorsFile && (await core.store.streams()).length > 0;
// With main's anchors standing in, a stream they don't name isn't checked:
// that fails too (as in the daily jobs).
const fallbackNew = anchorsFallback && verified.ok ? newStreams({ check: verified }) : [];
const fallbackMiss = anchorsFallback && (!verified.ok || fallbackNew.length > 0);
const baseCheck = rollback
  ? { ...verified, ok: false, problems: [{ message: `the tamper-check anchors can't be trusted: ${rollback}` }, ...(verified.problems || [])] }
  : unanchored
  ? { ...verified, ok: false, problems: [...(verified.problems || []), { message: "no tamper-check anchors were found on the custody branch, so a rewrite of the newest records can't be ruled out; see Tamper check in docs/automation.md" }] }
  : fallbackMiss
    ? { ...verified, ok: false, problems: [{ message: "test-ledger has no anchors of its own and main's no longer fit it or don't name all its streams (expected once the branches diverge, not a sign of tampering); restart custody for test-ledger" }, ...fallbackNew.map((w) => ({ message: `${w.detail || "a stream"} (main's anchors don't name it)` })), ...(verified.problems || [])] }
    : verified;
// Receipted records missing from the data repository or different now (as
// every daily check refuses), and receipts that can't be read at all.
if (receiptsDir) {
  try {
    receiptLost = await receiptProblems(core.store, receiptsDir, dataBranchArg() || "main");
  } catch (err) {
    receiptsReadError = err?.message || String(err);
  }
}
const extraProblems = [
  ...(receiptLost.length ? [{ message: `${receiptLost.length} record(s) that jobs wrote and receipted are missing from the data repository or different now (RECEIPTED_RECORD_LOST): ${receiptLost.slice(0, 5).map((u) => `${u.stream}#${u.seq}`).join(", ")}${receiptLost.length > 5 ? ", ..." : ""}; see the daily checks' advice` }] : []),
  ...(receiptsReadError ? [{ message: `the receipts on the custody branch can't be read (${receiptsReadError}), so nothing can be counted for the pilot` }] : []),
  ...attemptProblems.slice(0, 10).map((m) => ({ message: `${m}: records may have been removed since; see the daily checks' advice (drop attempts after review)` })),
  ...(lateSinceCheck.length ? [{ message: `${lateSinceCheck.length} record(s) reached the data repository after the last tamper check but are dated before it (published late): ${lateSinceCheck.slice(0, 5).map((u) => `${u.stream}#${u.seq}`).join(", ")}${lateSinceCheck.length > 5 ? ", ..." : ""}. The next check lists them for review` }] : []),
  ...(overdueWindows.length ? [{ message: `no check ran after the commit window(s) closing ${overdueWindows.slice(0, 5).map((w) => w.close).join(", ")} settled, so records dated inside them can't be shown to have been published in time; the next check lists them for review` }] : []),
  ...(lateWaiting.length ? [{ message: `${lateWaiting.length} record(s) were published late (dated before a check that didn't see them) and no Owner has reviewed them yet: ${lateWaiting.slice(0, 5).map((u) => `${u.stream}#${u.seq}`).join(", ")}${lateWaiting.length > 5 ? ", ..." : ""}. Look at them, then acknowledge them with "Restart tamper-check custody"` }] : []),
  ...(checkedAtAhead ? [{ message: `the last check time on the custody branch (${checkedAtAhead}) is ahead of this clock, so the settle checks can't prove anything on time; fix the clock that ran ahead, then run "Restart tamper-check custody" with "reset check time" ticked` }] : []),
];
const check = extraProblems.length ? { ...baseCheck, ok: false, problems: [...(baseCheck.problems || []), ...extraProblems] } : baseCheck;
const chainProblems = (check.problems || []).map((p) => p?.message || p?.code || JSON.stringify(p));
// The chains themselves can be whole while the tamper check still fails (no
// anchors, receipts, late records): say which, so the heading doesn't read as
// a broken chain next to a report header that says the chains pass.
const chainsWhole = verified.ok && !rollback;
const failHeading = chainsWhole
  ? "**The record chains themselves are whole, but the tamper check did not pass:**"
  : "**The data repository failed its chain check:**";
md += `\n## Chain check\n\n${check.ok ? `Every record chain checks out${anchorsFile ? " against the tamper-check anchors" : " (no anchors were available, so a rewrite of the newest records can't be ruled out)"}.` : `${failHeading}\n\n${chainProblems.slice(0, 20).map((p) => `- ${mdText(p, 300)}`).join("\n")}`}\n`;
// Record warnings (late publication, clock problems) the anchor checks set
// aside for a person: listed until an Owner acknowledges them.
const unreviewed = anchorsUsable ? (await loadAnchorFile(anchorsFile)).unreviewed || [] : [];
// Every custody start in the custody branch's history this week (a restart
// by hand, or anything else that started a new period): changes made to the
// history before a restart can no longer be detected, so none goes unsaid.
// Listed by when each period reached the custody branch (its first commit),
// not by the start time the file claims.
const weekStartMs = Date.parse(`${from}T00:00:00Z`);
const restartsThisWeek = periodCommits.slice(1).filter((p) => p.firstCommitAt && Date.parse(p.firstCommitAt) >= weekStartMs);
if (restartsThisWeek.length) md += `\n**Tamper-check custody started again this week** (${restartsThisWeek.map((p) => mdText(`${p.firstCommitAt}, custody branch commit ${String(p.firstCommit).slice(0, 12)}`, 80)).join("; ")}): a change made to the data repository's history before then can no longer be detected. Check the custody branch's history for who started it and why.\n`;
const acceptedWarnings = (verified.warnings || []).filter((w) => w?.kind === "accepted_history" || w?.kind === "accepted_duplicate");
if (acceptedWarnings.length) md += `\n${acceptedWarnings.length} history problem(s) were reviewed and accepted by a person earlier (accepted commits or reused request IDs; the reasons are in the anchors file on the custody branch).\n`;
if (unreviewed.length) md += `\n**${unreviewed.length} record warning(s) wait for an Owner's review** (late publication or clock problems): ${unreviewed.slice(0, 10).map((u) => mdText(`${u.stream} #${u.seq} ${u.kind}${u.detail ? ` (${u.detail})` : ""}`, 200)).join("; ")}${unreviewed.length > 10 ? "; ..." : ""}. Once looked at, acknowledge them with the "Restart tamper-check custody" workflow ("acknowledge").\n`;

// Trading days in the report's week where an arm has no run record at all
// (a dropped schedule, not a failed run, which has its own record). Days
// before the first run ever recorded (or the pilot start) aren't listed. A
// paused day has its own skipped_paused record, so it isn't listed either.
// Dry runs (test-ledger only) don't stand in for a scheduled run.
const notDry = (r) => r.trigger?.mode !== "dry";
const firstRun = (await core.ledger.runs({ from: "2000-01-01", to: today })).filter(notDry).map((r) => r.date).sort()[0] ?? null;
const listFrom = [from, firstRun, pilotStart].filter(Boolean).sort().at(-1);
const runs = (await core.ledger.runs({ from, to: today })).filter(notDry);
const missed = [];
if (firstRun) {
  for (let d = listFrom; d < today; d = addDays(d, 1)) {
    if (!calendar.isTradingDay(d)) continue;
    for (const arm of ["A", "B"]) if (!runs.some((r) => r.arm === arm && r.date === d)) missed.push(`${d} Arm ${arm}`);
  }
}
if (missed.length) md += `\n**Runs that never started:** ${missed.join(", ")}.\n`;
{
  const p = activePause(config.paused, "arms", now) || activePause(config.paused, "observer", now);
  if (p) md += `\n${mdText(describePause(p).replace(/^./, (c) => c.toUpperCase()), 300)}.\n`;
}
const warn = coverageWarning(today);
if (warn) md += `\n**Warning:** ${warn}\n`;
md += `\n_Generated ${now.toISOString()} by the weekly report job. Open the dashboard with \`integrity open\` for details._\n`;

const dir = join(dataDir, "reports", "weekly");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `${today}.md`), md);
writeFileSync(join(dataDir, "reports", "latest.md"), md);
// The run page gets a pointer, not the report: forecasts stay in the private data repository.
if (process.env.GITHUB_STEP_SUMMARY) {
  // The run page keeps what the data repository's writers can't change: the
  // chain result and the report's fingerprint (compare it with the file).
  const sha = createHash("sha256").update(md).digest("hex");
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Weekly report ${today}\n\nSaved to the data repository as reports/weekly/${today}.md (sha256 ${sha}). Chain check: ${check.ok ? "passed" : "FAILED"}.${pilot ? ` Pilot: ${pilot.passed === true ? "passed" : pilot.passed === false ? "**not passed**" : "not finished"} (${pilot.days_both_saved} of ${pilot.days_elapsed} days with both runs saved, ${pilot.settled_on_time} of ${pilot.due} forecasts settled on time, ${pilot.late_waiting} late records waiting).` : ""}${missed.length ? ` Runs that never started: ${missed.length}.` : ""}${check.ok ? "" : chainsWhole ? `\n\n**The tamper check did not pass (${chainProblems.length} problems; the record chains themselves are whole); see the report.**` : `\n\n**The data repository failed its chain check (${chainProblems.length} problems); see the report.**`}${warn ? `\n\n**Warning:** ${warn}` : ""}\n`);
}
// The workflow commits the report first, then fails the job (so the Owners
// are emailed) when the chain check failed.
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `chain_ok=${check.ok ? "true" : "false"}\n`);
console.error(`weekly-report: wrote reports/weekly/${today}.md`);
