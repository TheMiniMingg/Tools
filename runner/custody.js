#!/usr/bin/env node
// runner/custody.js: restart tamper-check custody by hand.
//
//   node runner/custody.js --data-dir <data repo checkout> --anchors <file> [--git --branch main] --restart
//
// The arm and settle jobs never start custody over: when the anchors are
// missing from the Actions cache (evicted after 7 days without use, or
// deleted) and the data repository has records, they fail with
// NO_ANCHORS_FILE. An Owner then checks the data repository's history (for
// example its commit log on GitHub, or `integrity doctor` once the CLI is in
// place) and runs the "Restart tamper-check custody" workflow, which calls
// this. Without --restart it only checks and moves the anchors forward, like
// any job (the anchors job after the arms and the observer use it that way).

import { appendFileSync } from "node:fs";
import { access, rename } from "node:fs/promises";
import { resolve } from "node:path";
import { openStore, checkAndAdvanceAnchors, ValidationError } from "../core/shared/index.js";
import { anchorsMarkdown, custodyError, markCustodyOk, newStreams, problemText } from "./lib/custody.js";
import { md } from "./lib/summary.js";
import { redact } from "./lib/secrets.js";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith("--") ? [...acc, [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : true]] : acc), []),
);
if (!args["data-dir"] || !args.anchors || args.anchors === true) {
  console.error("custody: --data-dir and --anchors are required");
  process.exit(2);
}
const file = resolve(String(args.anchors));
const out = [`## Tamper-check custody${args.branch ? `, ${md(args.branch, 40)} branch` : ""}`, ""];
let code = 0;
try {
  const store = await openStore(
    args.git
      ? { type: "git", dir: resolve(args["data-dir"]), push: true, ...(args.branch ? { branch: args.branch } : {}), author: { name: "mingstreet-tools runner", email: "runner@mingstreet-tools.invalid" } }
      : { type: "files", dir: resolve(args["data-dir"]) },
  );
  // Records committed in this checkout but never pushed (a job that failed
  // halfway) are not anchored, and this script never pushes them for it.
  const pending = (await store.unpublished?.()) || 0;
  if (pending > 0) throw new Error(`this checkout has ${pending} commit(s) that never reached the data repository; the anchors were not moved`);
  const exists = await access(file).then(() => true, () => false);
  let restart = !exists && args.restart === true;
  // A malformed anchors file counts as a failed check (so --restart can replace it).
  let r;
  try {
    r = await checkAndAdvanceAnchors(store, file, { initialize: restart });
    // With main's anchors standing in for test-ledger's, a stream they don't
    // name can't be checked: fail (restart test-ledger) rather than save
    // unchecked anchors as test-ledger's own. The advanced file isn't saved.
    if (r.ok && args["anchors-fallback"] && newStreams(r).length) r = { ok: false, reason: "CHECK_FAILED", check: { problems: newStreams(r).map((w) => `${w.detail || "a stream"} (main's anchors don't name it)`) } };
  } catch (err) {
    // Only a file that can't be read as anchors; anything else (a lock
    // timeout, a git error) is a failed run, never a reason to restart.
    if (!exists || !(err instanceof ValidationError || err instanceof SyntaxError)) throw err;
    r = { ok: false, reason: "BAD_ANCHORS_FILE", detail: String(err?.message || err).slice(0, 300) };
  }
  // With --restart, anchors that fail the check are replaced too (an Owner
  // has looked at why). The old file is kept beside it for the record.
  if (!r.ok && exists && args.restart === true && r.reason !== "UNPUBLISHED") {
    const failed = r;
    await rename(file, `${file}.replaced-${Date.now()}`);
    restart = true;
    r = await checkAndAdvanceAnchors(store, file, { initialize: true });
    if (r.ok) out.push(`The old anchors failed the check (${md(failed.reason, 40)}) and were replaced.`, "");
  }
  if (r.ok) {
    out.push(restart ? "**Custody restarted** from the data repository's current state. Anything changed in its history before now can no longer be detected; say so in the next weekly report." : exists ? "The anchors were found, checked and moved forward. Nothing was restarted." : "The data repository has no records yet; custody starts now.");
    out.push(anchorsMarkdown(r.anchors));
    markCustodyOk(appendFileSync);
  } else {
    code = 1;
    const problems = (r.check?.problems || []).slice(0, 10).map(problemText);
    out.push(`**The check failed (${md(r.reason, 40)}).** ${md(redact(args["anchors-fallback"] ? custodyError(r, { fallback: true }) : r.detail || ""), 600)}`, "", ...problems.map((p) => `- ${md(redact(p), 300)}`));
    if (r.reason === "NO_ANCHORS_FILE") out.push("", "Run the workflow again with the restart box ticked to start custody from the current state.");
  }
} catch (err) {
  code = 1;
  out.push(`**Could not run the check:** ${md(redact(err?.message || err), 500)}`);
}
const text = out.join("\n") + "\n";
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
else console.log(text);
process.exit(code);
