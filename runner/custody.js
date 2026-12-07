#!/usr/bin/env node
// runner/custody.js: check the tamper-check anchors and move them forward,
// for the steps that aren't an arm or settle run (the capture job before and
// after its capture, the observer, the settle check after both arms), and
// restart custody by hand.
//
//   node runner/custody.js --data-dir <data repo checkout> --git --branch main|test-ledger
//        --custody-dir custody [--date YYYY-MM-DD]
//        [--covered-through ISO]  (the settle check: fail unless the check
//                                  covers everything dated before this time)
//        [--restart]              (by hand only: start custody again)
//        [--accept-commits SHA,SHA] [--accept-duplicates stream#seq,...]
//        [--reason="text"]        (by hand only: accept what the check
//                                  refuses, after a person looked; core
//                                  acceptHistory; combinable with --restart)
//        [--acknowledge stream#seq|stream#..seq,...] [--acknowledge-streams a,b]
//        [--reset-check-time]     (by hand only: see adviceFor below)
//
// The anchors live on this repository's protected `custody` branch, one file
// per data branch (runner/lib/custody-branch.js). The arm and settle jobs
// never start custody over: when the anchors file is missing and the data
// repository has records, they fail with NO_ANCHORS_FILE. An Owner then
// checks the data repository's history (for example its commit log on
// GitHub) and runs the
// "Restart tamper-check custody" workflow, which calls this with --restart.

import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createUsMarketCalendar } from "../adapters/mingstreet/calendar.js";
import { openCore } from "./lib/core.js";
import { STREAM_RE } from "../core/shared/envelope.js";
import { custodyCheck, anchorsMarkdown, markCustodyOk } from "./lib/custody.js";
import { recoverReceipts, describeRecovery } from "./lib/receipts.js";
import { prepareCustodyDir } from "./lib/custody-branch.js";
import { md } from "./lib/summary.js";
import { redact } from "./lib/secrets.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// --key value, --key=value (for free text that may start with "--"), or a
// bare --flag.
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (!a.startsWith("--")) return acc;
    const eq = a.indexOf("=");
    if (eq > 2) return [...acc, [a.slice(2, eq), a.slice(eq + 1)]];
    return [...acc, [a.slice(2), arr[i + 1] !== undefined && !arr[i + 1].startsWith("--") ? arr[i + 1] : true]];
  }, []),
);
const str = (k) => (typeof args[k] === "string" && args[k] ? args[k] : null);
// Argument errors also go on the run page (it would otherwise be blank).
const fail = (msg) => {
  console.error(`custody: ${msg}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Tamper-check custody\n\n**Nothing was done:** ${msg}\n`);
  process.exit(2);
};
// An option this release doesn't know is refused, never ignored (a pinned
// older release must not report success for something it didn't do).
const KNOWN = new Set(["data-dir", "git", "branch", "custody-dir", "date", "covered-through", "restart", "accept-commits", "accept-duplicates", "reason", "acknowledge", "acknowledge-streams", "reset-check-time", "window-close", "drop-attempts", "accept-lost", "recover-receipts", "recover-run", "expect-pending"]);
const unknown = Object.keys(args).filter((k) => !KNOWN.has(k));
if (unknown.length) fail(`unknown option(s): ${unknown.map((k) => `--${k}`).join(", ")}`);
if (!str("data-dir") || !str("custody-dir") || !str("branch") || !args.git) {
  console.error("custody: --data-dir, --git, --branch and --custody-dir are required");
  process.exit(2);
}
const branch = str("branch");
const coveredThrough = str("covered-through");
// A commit window's close (the capture job's): the custody branch keeps it
// open until a check after it has settled (runner/lib/custody.js,
// settleWindows). The settle check's own --covered-through opens it too.
const windowCloseArg = str("window-close");
if (windowCloseArg && !Number.isFinite(Date.parse(windowCloseArg))) fail(`--window-close ${windowCloseArg} is not a time`);
const openWindow = windowCloseArg || coveredThrough ? new Date(Date.parse(windowCloseArg || coveredThrough)).toISOString() : null;
if (coveredThrough && !Number.isFinite(Date.parse(coveredThrough))) {
  console.error(`custody: --covered-through ${coveredThrough} is not a time`);
  process.exit(2);
}
// What a person decided, after looking (all optional, by hand only):
//   --accept-commits SHA,SHA   data-repository commits the check refuses
//   --accept-duplicates stream#seq,...   records that reuse a request ID
//     (both need --reason, recorded with them on the custody branch)
//   --accept-lost stream#seq,...   receipted records gone from the data
//     repository, after a person looked (with --reason)
//   --acknowledge stream#seq | stream#..seq,...   record warnings looked at
//   --acknowledge-streams name,...   streams missing from the anchors, looked at
//   --reset-check-time   after a clock was fixed (the last check time was
//     ahead of this machine's clock)
const list = (k) => (args[k] === undefined || args[k] === true ? [] : String(args[k]).split(/[\s,]+/).filter(Boolean));
const STREAM = STREAM_RE;
const commits = list("accept-commits");
if (commits.some((c) => !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(c))) fail("--accept-commits takes full commit ids (40 hex characters), separated by commas; the refused check lists them in full");
const duplicates = list("accept-duplicates").map((x) => {
  const m = /^([^#\s]+)#(\d+)$/.exec(x);
  if (!m || !STREAM.test(m[1]) || Number(m[2]) < 1) fail(`--accept-duplicates takes stream#seq (for example ledger#12), not ${JSON.stringify(x)}`);
  return { stream: m[1], seq: Number(m[2]) };
});
const acknowledge = list("acknowledge").map((x) => {
  const m = /^([^#\s]+)#(\.\.)?(\d+)$/.exec(x);
  if (!m || !STREAM.test(m[1])) fail(`--acknowledge takes stream#seq or stream#..seq (everything up to seq), not ${JSON.stringify(x)}`);
  return m[2] ? { stream: m[1], through: Number(m[3]) } : { stream: m[1], seq: Number(m[3]) };
});
const acknowledgeStreams = list("acknowledge-streams");
if (acknowledgeStreams.some((x) => !STREAM.test(x))) fail("--acknowledge-streams takes stream names, separated by commas");
const resetCheckTime = args["reset-check-time"] === true;
// --drop-attempts: after reviewing what removed (or hid) records refused
// checks saw (attempt_head_lost, attempt_partial), clear that evidence.
// Never with --restart (a restart can't clear it).
const dropAttempts = args["drop-attempts"] === true;
if (dropAttempts && args.restart === true) fail("--drop-attempts can't be combined with --restart: drop the attempts first, in a run of its own");
// --accept-lost stream#seq,...: receipted records a person accepts as gone
// from the data repository (RECEIPTED_RECORD_LOST), with --reason.
// stream#seq#sha256:… names one record when a seq was reused.
const lostEntries = list("accept-lost").map((x) => {
  const m = /^([^#\s]+)#(\d+)(?:#(sha256:[0-9a-f]{64}))?$/.exec(x);
  if (!m || !STREAM.test(m[1])) fail(`--accept-lost takes stream#seq (for example ledger#12), or stream#seq#sha256:… for one record, not ${JSON.stringify(x)}`);
  return { stream: m[1], seq: Number(m[2]), ...(m[3] ? { fingerprint: m[3] } : {}) };
});
if (args["accept-lost"] !== undefined && !lostEntries.length) fail("--accept-lost needs at least one stream#seq");
if (lostEntries.length && args.restart === true) fail("--accept-lost can't be combined with --restart: accept the lost records in a run of their own");
let acceptLost = null;
if (lostEntries.length) {
  const reason = str("reason");
  if (!reason || !reason.trim() || reason.length > 1000) fail("accepting lost records needs --reason (what happened to them, up to 1000 characters)");
  acceptLost = { entries: lostEntries, reason: reason.trim() };
}
let accept = null;
if (commits.length || duplicates.length || args["accept-commits"] !== undefined || args["accept-duplicates"] !== undefined) {
  if (!commits.length && !duplicates.length) fail("--accept-commits / --accept-duplicates need at least one entry");
  const reason = str("reason");
  if (!reason || !reason.trim() || reason.length > 1000) fail("accepting commits or reused request IDs needs --reason (why they are all right, up to 1000 characters)");
  accept = { commits, duplicates, reason: reason.trim() };
} else if (args.reason !== undefined && !acceptLost) {
  fail("--reason goes with --accept-commits, --accept-duplicates or --accept-lost; nothing was given to accept");
}
const checkOptions = { acknowledge, acknowledgeStreams, resetCheckTime, ...(dropAttempts ? { dropAttempts: true } : {}) };
// --recover-run forecast:RUN_ID:DATE: every pending receipt under
// --recover-receipts is that run's (the forecast workflow's settle check,
// which downloads its own run's artifacts). Otherwise the directory needs
// the sources.json runner/fetch-pending.js writes.
let recoverRun = null;
if (str("recover-run")) {
  const m = /^(forecast|settle):(\d{1,20}):(\d{4}-\d{2}-\d{2})$/.exec(str("recover-run"));
  if (!m) fail("--recover-run takes forecast:RUN_ID:YYYY-MM-DD or settle:RUN_ID:YYYY-MM-DD");
  if (!str("recover-receipts")) fail("--recover-run goes with --recover-receipts DIR");
  recoverRun = { workflow: m[1], run_id: m[2], date_from: m[3], date_to: m[3] };
}
// --expect-pending: a job in this run kept a pending receipt, so finding
// none to read is a failure (the artifacts couldn't be downloaded).
const expectPending = args["expect-pending"] === true;
// Commits to accept must exist in the data repository (a typo would
// otherwise be recorded as an acceptance).
for (const sha of commits) {
  try {
    execFileSync("git", ["-C", resolve(str("data-dir")), "cat-file", "-e", `${sha}^{commit}`], { stdio: "ignore", timeout: 30_000 });
  } catch {
    fail(`commit ${sha} is not in the data repository's checkout; check the id against the failed run's page`);
  }
}
const byHand = [accept && "accepting", acceptLost && "accepting lost records", acknowledge.length && "acknowledging", acknowledgeStreams.length && "acknowledging streams", resetCheckTime && "resetting the check time", dropAttempts && "dropping refused-check evidence"].filter(Boolean);
const calendar = createUsMarketCalendar();
const out = [`## Tamper-check custody, ${md(branch, 40)} branch`, ""];
let code = 0;
try {
  const core = await openCore({ dataDir: resolve(str("data-dir")), git: true, branch, calendar, writer: { kind: "system", id: "custody" } });
  // Records committed in this checkout but never pushed (a job that failed
  // halfway) are not anchored, and this script never pushes them for it.
  const pending = (await core.store.unpublished?.()) || 0;
  if (pending > 0) throw new Error(`this checkout has ${pending} commit(s) that never reached the data repository; the anchors were not moved`);
  const dir = await prepareCustodyDir({ repo: ROOT, dir: str("custody-dir") });
  // --recover-receipts DIR: pending receipts this repository's jobs kept
  // (runner/fetch-pending.js, or the arms' artifacts in this run), pushed
  // for the records the data repository holds with the same fingerprint.
  const recoverDir = str("recover-receipts");
  if (recoverDir) {
    await core.store.sync?.().catch(() => {});
    const rr = await recoverReceipts({ store: core.store, dir, dataBranch: branch, fromDir: resolve(recoverDir), run: recoverRun, workflowRun: process.env.GITHUB_RUN_ID || "by hand" });
    const lines = describeRecovery(rr);
    if (lines.length) out.push(...lines.map((l) => md(redact(l), 400)), "");
    if (rr.errors.length) {
      code = 1;
      out.push(`**Some pending receipts couldn't be pushed:** ${md(redact(rr.errors.join("; ")), 600)}`, "");
    }
    if (rr.problems.length) {
      code = 1;
      out.push("**Some pending receipts need a look** (listed above): a record that is a different record now means the data repository changed after the job wrote it; a file from the wrong run, job or date was not trusted. Nothing in them was receipted.", "");
    }
    if (expectPending && !rr.files) {
      code = 1;
      out.push("**A job in this run kept a pending receipt, but none could be read here** (the artifact download failed?). Its records don't count until it is pushed: run \"Restart tamper-check custody\" with this run's id in \"receipts from run\".", "");
    }
  } else if (expectPending) {
    code = 1;
    out.push("**A job in this run kept a pending receipt, but no --recover-receipts directory was given.**", "");
  }
  // A check that couldn't run cleanly (a fetch or push that failed, a lost
  // lock: not a tamper alarm, nothing recorded) is tried twice more, 20 s
  // apart.
  const runCheck = () =>
    custodyCheck(core, { dir, dataBranch: branch, date: str("date") || calendar.sessionDate(new Date()), restart: args.restart === true, accept, acceptLost, checkOptions, openWindow, label: args.restart === true ? "a restart by hand" : byHand.length ? `${byHand.join(", ")} by hand` : coveredThrough ? "the settle check" : "a check" }).catch((err) => ({ ok: false, reason: "SYNC_FAILED", error: `the check couldn't run (${err?.message || err})` }));
  let c = await runCheck();
  for (let i = 0; i < 2 && !c.ok && ["SYNC_FAILED", "UNPUBLISHED", "LOCK_LOST"].includes(c.reason); i++) {
    await new Promise((r) => setTimeout(r, 20_000));
    c = await runCheck();
  }
  if (!c.ok) {
    code = 1;
    out.push(`**The check failed.** ${md(redact(c.error), 900)}`);
    const advice = await adviceFor(c, resolve(str("data-dir")));
    if (advice) out.push("", advice);
    if (byHand.length) {
      if (c.unsaved) out.push("", "**What you asked for in this run was not saved** (the custody branch couldn't be written). Run the workflow again with the same inputs.");
      else if (c.pushed && (accept || acceptLost)) out.push("", "The acceptance was recorded on the custody branch, but the check still fails for the reason above; running again with the same inputs is safe.");
      else out.push("", "**Nothing you asked for in this run was recorded**, because the check failed first. Deal with the reason above, then run the workflow again with the same inputs.");
    }
  } else {
    if (accept) out.push(`Accepted ${accept.commits.length} commit(s) and ${accept.duplicates.length} reused request ID(s) by hand (${md(accept.reason, 300)}); the anchors file records them, with the reason, on the custody branch.`, "");
    if (acknowledge.length || acknowledgeStreams.length) out.push(`Acknowledged by hand: ${md([...acknowledge.map((a) => `${a.stream}#${a.through !== undefined ? ".." + a.through : a.seq}`), ...acknowledgeStreams.map((x) => `stream ${x}`)].join(", "), 400)}.`, "");
    if (resetCheckTime) out.push("The last check time was set to this machine's clock (after a clock was fixed).", "");
    if (dropAttempts) out.push("The evidence of earlier refused checks was dropped by hand, after review.", "");
    if (acceptLost) out.push(`Accepted as lost by hand: ${md(acceptLost.entries.map((e) => `${e.stream}#${e.seq}${e.fingerprint ? ` (${e.fingerprint.slice(0, 19)}…)` : ""}`).join(", "), 300)} (${md(acceptLost.reason, 300)}); recorded in receipts/${md(branch, 40)}/lost.json on the custody branch. Say so in the next weekly report.`, "");
    if (c.note) out.push(md(c.note, 800), "");
    out.push(c.pushed ? `The anchors were checked and moved forward (generation ${c.generation}).` : `The anchors were checked; nothing new to anchor (generation ${c.generation}).`);
    // The settle check: everything dated before the window close must be
    // covered, so a forecast published late is sure to be flagged.
    if (coveredThrough) {
      const ok = c.covered_through && Date.parse(c.covered_through) >= Date.parse(coveredThrough);
      const why = !c.covered_through
        ? "The last check time on the custody branch is ahead of this machine's clock, so nothing can be proven on time. Fix the clock that ran ahead, then run \"Restart tamper-check custody\" once with \"reset check time\" ticked; re-running this job won't help until then."
        : "Re-run this job (it waits for the window to settle and has no time limit). A check that runs more than 10 minutes after the window settled can't prove the window's records were published in time, so it lists every record dated inside the window for an Owner's review (late_unjudged); look at them, then acknowledge them.";
      out.push("", ok ? `This check covers everything dated before ${md(c.covered_through, 40)}, which includes the commit window (closed ${md(coveredThrough, 40)}).` : `**The check doesn't cover the commit window:** it covers records dated before ${md(c.covered_through ?? "nothing (the check time is unusable)", 60)}, but the window closed ${md(coveredThrough, 40)}. A forecast published late may not be flagged. ${why} Any check that ran in between may already have anchored a late record without a warning, so look over the records dated inside the window (their written_at against when they reached the data repository).`);
      if (!ok) code = 1;
    }
    out.push(anchorsMarkdown(c.anchors, { generation: c.generation }));
    if (code === 0) markCustodyOk(appendFileSync);
  }
  await core.close?.();
} catch (err) {
  code = 1;
  out.push(`**Could not run the check:** ${md(redact(err?.message || err), 500)}`);
}
const text = out.join("\n") + "\n";
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
else console.log(text);
process.exit(code);

// What the Owner can do next, by the check's reason (never by guessing from
// its wording). Commit ids are given in full, ready for "accept commits".
async function adviceFor(c, dataDir) {
  const ids = await fullCommitIds(c, dataDir);
  const idLine = ids.length ? ` The commits, in full: ${ids.join(", ")}.` : "";
  switch (c.reason) {
    case "NO_ANCHORS_FILE":
    case "BAD_ANCHORS_FILE":
    case "CUSTODY_ROLLED_BACK":
      return "Look at the custody branch's history for what happened to the anchors file, then run this workflow again with \"restart\" ticked to start custody from the current state (the old file is kept). Accepted commits carry over.";
    case "RECEIPTED_RECORD_LOST":
      return "Records the jobs wrote and receipted are missing from the data repository or different now (listed above). Look at the data repository's history, put them back from an earlier commit if you can; only if they are truly gone, run this workflow with them in \"accept lost\" (stream#seq) and a reason. A restart doesn't clear this.";
    case "UNANCHORED_STREAM":
      return "A stream is missing from the anchors, and its first record is older than records already anchored: a stream that was dropped from the anchors, or one written with a back-dated time. Look at it in the data repository; if it is all right, run this workflow with its name in \"acknowledge streams\" (a restart is not needed).";
    case "SYNC_FAILED":
    case "UNPUBLISHED":
    case "LOCK_LOST":
      return "This is not a tamper alarm: the check couldn't run cleanly. Run it again; a restart would not change anything.";
    case "CHECK_FAILED":
      if (/attempt_head_lost|attempt_partial/.test(c.error || "")) return "An earlier refused check saw records that are now gone or different, or couldn't record everything it saw: records may have been removed after it. Look at the data repository's history since that check (the time is listed above). Once you know what happened, run this workflow with \"drop attempts\" ticked (and \"restart\" unticked); a restart can't clear this.";
      if (/history_rewritten|truncated/.test(c.error || "")) return "The data branch was rewound or rewritten (force-pushed or restored from a backup), so accepting commits can't help: the old commits aren't in the data repository any more. Put the removed commits back if you can (a clone made before the rewrite has them). If they are truly gone: first accept any receipted records listed as lost (\"accept lost\", with a reason), then run this workflow with \"restart\" ticked; the restart lists every record the old anchors named that is gone, for review.";
      if (/duplicate_request/.test(c.error || "")) return "A record reuses a request ID. After looking at it, run this workflow with it in \"accept duplicates\" (stream#seq, as listed above) and a reason; a restart won't help.";
      if (ids.length || /history|incoming commits|INCOMING_REFUSED/i.test(c.error || "")) return `The data repository's own history is refused, so a restart won't help. Either undo those commits in the data repository (restore the branch to the last good commit), or, once a person has looked at them and they are all right, run this workflow with them in "accept commits" and a reason (docs/automation.md, Tamper check).${idLine}`;
      return "Look at the problems listed above in the data repository before anything else (docs/automation.md, Tamper check).";
    default:
      return "";
  }
}

// Full ids for the commits a refusal names (core gives full ids on some
// paths and 12-character ones in its messages).
async function fullCommitIds(c, dataDir) {
  const found = new Set((c.commits || []).map((x) => (typeof x === "string" ? x : x?.commit)).filter((x) => typeof x === "string"));
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  for (const m of String(c.error || "").matchAll(/\bcommit ([0-9a-f]{7,64})\b/g)) {
    if ([...found].some((f) => f.startsWith(m[1]))) continue;
    try {
      const { stdout } = await run("git", ["-C", dataDir, "rev-parse", "--verify", "--quiet", `${m[1]}^{commit}`], { timeout: 30_000 });
      if (stdout.trim()) found.add(stdout.trim());
    } catch {}
  }
  return [...found].filter((x) => /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(x));
}
