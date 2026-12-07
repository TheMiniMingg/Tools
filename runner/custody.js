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
//        [--accept-commits SHA,SHA --reason "text"]
//                                 (by hand only: accept data-repository
//                                  commits the check refuses, after a person
//                                  looked at them; core acceptHistory)
//
// The anchors live on this repository's protected `custody` branch, one file
// per data branch (runner/lib/custody-branch.js). The arm and settle jobs
// never start custody over: when the anchors file is missing and the data
// repository has records, they fail with NO_ANCHORS_FILE. An Owner then
// checks the data repository's history (for example its commit log on
// GitHub, or `integrity doctor` once the CLI is in place) and runs the
// "Restart tamper-check custody" workflow, which calls this with --restart.

import { appendFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createUsMarketCalendar } from "../adapters/mingstreet/calendar.js";
import { openCore } from "./lib/core.js";
import { custodyCheck, anchorsMarkdown, markCustodyOk } from "./lib/custody.js";
import { prepareCustodyDir } from "./lib/custody-branch.js";
import { md } from "./lib/summary.js";
import { redact } from "./lib/secrets.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith("--") ? [...acc, [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : true]] : acc), []),
);
const str = (k) => (typeof args[k] === "string" && args[k] ? args[k] : null);
if (!str("data-dir") || !str("custody-dir") || !str("branch") || !args.git) {
  console.error("custody: --data-dir, --git, --branch and --custody-dir are required");
  process.exit(2);
}
const branch = str("branch");
const coveredThrough = str("covered-through");
if (coveredThrough && !Number.isFinite(Date.parse(coveredThrough))) {
  console.error(`custody: --covered-through ${coveredThrough} is not a time`);
  process.exit(2);
}
// Commits to accept: full ids, as the refusal lists them, with a reason.
let accept = null;
if (args["accept-commits"] !== undefined) {
  const commits = String(args["accept-commits"] === true ? "" : args["accept-commits"]).split(/[\s,]+/).filter(Boolean);
  const reason = str("reason");
  if (!commits.length || commits.some((c) => !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(c))) {
    console.error("custody: --accept-commits takes full commit ids (40 hex characters), separated by commas, as the refused check lists them");
    process.exit(2);
  }
  if (!reason || !reason.trim() || reason.length > 1000) {
    console.error("custody: --accept-commits needs --reason (why these commits are all right, up to 1000 characters)");
    process.exit(2);
  }
  if (args.restart === true) {
    console.error("custody: use either --restart or --accept-commits, not both");
    process.exit(2);
  }
  accept = { commits, reason: reason.trim() };
}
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
  const c = await custodyCheck(core, { dir, dataBranch: branch, date: str("date") || calendar.sessionDate(new Date()), restart: args.restart === true, accept, label: args.restart === true ? "a restart by hand" : accept ? `accepting ${accept.commits.length} commit(s) by hand` : coveredThrough ? "the settle check" : "a check" });
  if (!c.ok) {
    code = 1;
    out.push(`**The check failed.** ${md(redact(c.error), 900)}`);
    if (/NO_ANCHORS_FILE|BAD_ANCHORS_FILE/.test(c.error || "")) out.push("", "Run the workflow again with the restart box ticked to start custody from the current state.");
    else if (/incoming commits|INCOMING_REFUSED|history/i.test(c.error || "")) out.push("", "The data repository's own history is refused, so a restart won't help. Either undo those commits in the data repository (restore the branch to the last good commit), or, once a person has looked at them and they are all right, run this workflow with their full commit ids in \"accept commits\" and a reason (docs/automation.md, Tamper check).");
  } else {
    if (accept) out.push(`Accepted ${accept.commits.length} commit(s) by hand (${md(accept.reason, 300)}); the anchors file records them, with the reason, on the custody branch.`, "");
    if (c.note) out.push(md(c.note, 800), "");
    out.push(c.pushed ? `The anchors were checked and moved forward (generation ${c.generation}).` : `The anchors were checked; nothing new to anchor (generation ${c.generation}).`);
    // The settle check: everything dated before the window close must be
    // covered, so a forecast published late is sure to be flagged.
    if (coveredThrough) {
      const ok = c.covered_through && Date.parse(c.covered_through) >= Date.parse(coveredThrough);
      out.push("", ok ? `This check covers everything dated before ${md(c.covered_through, 40)}, which includes the commit window (closed ${md(coveredThrough, 40)}).` : `**The check doesn't cover the commit window:** it covers records dated before ${md(c.covered_through ?? "nothing (the check time is unusable)", 60)}, but the window closed ${md(coveredThrough, 40)}. A forecast published late may not be flagged; run this workflow's settle check again.`);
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
