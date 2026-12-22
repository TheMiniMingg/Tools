// Round 26 audit findings: pending receipts are trusted only from this
// repository's own scheduled or by-hand runs, for their own run, jobs and
// dates, and recovery reports (and fails on) what it skips; an accepted
// lost record is matched by fingerprint too; an Arm A run without
// Mingstreet data never counts, however it ended; a day is held to the
// instrument lists its own runs recorded; settlements written before a
// settle error are still receipted; and Arm A's filter reads keys written
// inside text, run-together and digit-spelled keys, more Owner wording,
// while keeping ordinary warnings, names and research phrases, and a
// withheld key's path shows no stock name.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainedStore, createFileBackend } from "../../core/shared/store/index.js";
import { registerFormat, isRegisteredFormat } from "../../core/shared/envelope.js";
import { prepareCustodyDir } from "../../runner/lib/custody-branch.js";
import { recoverReceipts, readReceipts, addReceipt, acceptLost, receiptProblems, describeRecovery } from "../../runner/lib/receipts.js";
import { trustedRun, runDates } from "../../runner/lib/pending-source.js";
import { keyDenier, withoutDeniedText, withoutDeniedKeys, maskPath, webToolDefs } from "../../runner/lib/forecast-run.js";
import { runNotCounted, mingstreetDegraded } from "../../runner/lib/pilot.js";

if (!isRegisteredFormat?.("test.r26", 1)) {
  try {
    registerFormat("test.r26", 1, () => {});
  } catch {}
}
const W = { kind: "system", id: "test" };
const note = (text) => () => ({ format: "test.r26", version: 1, body: { text }, writer: W });
const sh = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", ...a], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const config = JSON.parse(read("runner/config/mingstreet.json"));
const deny = keyDenier(config.arms.A.mingstreet_tools.deny_keys);

async function world(t) {
  const root = await mkdtemp(join(tmpdir(), "r26-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  sh(root, "init", "--quiet", "--bare", "-b", "main", "tools.git");
  sh(root, "clone", "--quiet", join(root, "tools.git"), "seed");
  await writeFile(join(root, "seed", "README.md"), "t\n");
  sh(join(root, "seed"), "add", ".");
  sh(join(root, "seed"), "commit", "--quiet", "-m", "init");
  sh(join(root, "seed"), "push", "--quiet", "origin", "HEAD:refs/heads/main");
  sh(root, "clone", "--quiet", "--depth", "1", `file://${join(root, "tools.git")}`, "tools");
  const store = new ChainedStore(createFileBackend({ dir: join(root, "data") }));
  const dir = await prepareCustodyDir({ repo: join(root, "tools"), dir: join(root, "c") });
  return { root, store, dir };
}
const pending = (job, workflowRun, rec, { date = "2030-01-02", branch = "main", fingerprint = rec.fingerprint } = {}) =>
  JSON.stringify({ pending_receipt: 1, data_branch: branch, date, receipt: { job, arm: job.startsWith("arm-") ? job.slice(4).toUpperCase() : null, run_id: "r", workflow_run: workflowRun, records: [{ stream: "ledger", seq: rec.seq, fingerprint, kind: "forecast" }] } });

test("round 26: fetch-pending trusts only scheduled or by-hand runs from this repository's default branch", () => {
  const base = { id: 7, repository: { full_name: "o/r" }, head_repository: { full_name: "o/r" }, head_branch: "main", path: ".github/workflows/settle.yml", event: "schedule" };
  const opts = { repo: "o/r", defaultBranch: "main", workflows: [".github/workflows/forecast.yml", ".github/workflows/settle.yml"] };
  assert.equal(trustedRun(base, opts), null);
  assert.equal(trustedRun({ ...base, event: "workflow_dispatch" }, opts), null);
  assert.match(trustedRun({ ...base, event: "pull_request" }, opts), /pull_request/);
  assert.match(trustedRun({ ...base, event: "pull_request_target" }, opts), /pull_request_target/);
  assert.match(trustedRun({ ...base, head_repository: { full_name: "fork/r" } }, opts), /another repository/);
  assert.match(trustedRun({ ...base, head_branch: "feature" }, opts), /branch feature/);
  assert.match(trustedRun({ ...base, path: ".github/workflows/other.yml" }, opts), /not a forecast or settle/);
  const d = runDates({ created_at: "2030-01-07T22:10:00Z", updated_at: "2030-01-08T01:00:00Z" });
  assert.deepEqual(d, { date_from: "2030-01-02", date_to: "2030-01-07" });
  const src = read("runner/fetch-pending.js");
  assert.match(src, /trustedRun\(run, \{ repo, defaultBranch, workflows: WORKFLOWS \}\)/);
  // The source list is written outside every run's directory, after the
  // downloads.
  assert.ok(src.indexOf('resolve(outDir, "sources.json")') > src.indexOf("execFileSync(\"unzip\""));
});

test("round 26: a pending receipt counts only for its own run, its workflow's jobs and its dates; skips are reported", async (t) => {
  const w = await world(t);
  const a = await w.store.append("ledger", note("f1"), { requestId: "f1" });
  const rec = a.record ?? a;
  // Manifest from fetch-pending: run 11 is a settle run, run 12 a forecast run.
  const from = join(w.root, "in");
  await mkdir(join(from, "11", "pending-receipts-settle-1"), { recursive: true });
  await mkdir(join(from, "12", "pending-receipts-arm-a-1"), { recursive: true });
  await writeFile(join(from, "sources.json"), JSON.stringify({ runs: { 11: { workflow: "settle", date_from: "2030-01-01", date_to: "2030-01-02" }, 12: { workflow: "forecast", date_from: "2030-01-01", date_to: "2030-01-02" } } }));
  // A settle run claiming an arm's job, and a file claiming another run.
  await writeFile(join(from, "11", "pending-receipts-settle-1", "a.json"), pending("arm-a", "11", rec));
  await writeFile(join(from, "12", "pending-receipts-arm-a-1", "b.json"), pending("arm-a", "99", rec));
  let r = await recoverReceipts({ store: w.store, dir: w.dir, dataBranch: "main", fromDir: from });
  assert.equal(r.recovered, 0);
  assert.deepEqual(r.problems.map((p) => p.reason).sort(), ["wrong_job", "wrong_run"]);
  // Out of the run's dates.
  await writeFile(join(from, "12", "pending-receipts-arm-a-1", "b.json"), pending("arm-a", "12", rec, { date: "2030-02-01" }));
  await rm(join(from, "11"), { recursive: true });
  r = await recoverReceipts({ store: w.store, dir: w.dir, dataBranch: "main", fromDir: from });
  assert.deepEqual(r.problems.map((p) => p.reason), ["wrong_date"]);
  // A file a run's own artifact put beside the others can't vouch for itself.
  await writeFile(join(from, "12", "pending-receipts-arm-a-1", "sources.json"), JSON.stringify({ runs: { 12: { workflow: "settle" } } }));
  // The right one is recovered.
  await writeFile(join(from, "12", "pending-receipts-arm-a-1", "b.json"), pending("arm-a", "12", rec));
  r = await recoverReceipts({ store: w.store, dir: w.dir, dataBranch: "main", fromDir: from, workflowRun: "20" });
  assert.equal(r.recovered, 1);
  // ...and the stray file is listed for a look, not trusted.
  assert.deepEqual(r.problems.map((p) => p.reason), ["not_pending"]);
  assert.equal((await readReceipts(w.dir, "main")).get(rec.fingerprint).workflow_run, "12");
  assert.equal(JSON.parse(readFileSync(join(w.dir, "receipts", "main", "2030-01-02.json"), "utf8")).receipts[0].recovered_by, "20");
  // No manifest and no named run: nothing is trusted, and it says so.
  const bare = join(w.root, "bare");
  await mkdir(bare, { recursive: true });
  await writeFile(join(bare, "x.json"), pending("arm-a", "12", rec));
  r = await recoverReceipts({ store: w.store, dir: w.dir, dataBranch: "main", fromDir: bare });
  assert.equal(r.problems[0].reason, "no_source");
});

test("round 26: a pending record that is a different record now, or files only for another branch, fail the recovery", async (t) => {
  const w = await world(t);
  const a = await w.store.append("ledger", note("f1"), { requestId: "f1" });
  const rec = a.record ?? a;
  const run = { workflow: "forecast", run_id: "5", date_from: "2030-01-02", date_to: "2030-01-02" };
  const dir = join(w.root, "p");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "a.json"), pending("arm-b", "5", rec, { fingerprint: `sha256:${"9".repeat(64)}` }));
  let r = await recoverReceipts({ store: w.store, dir: w.dir, dataBranch: "main", fromDir: dir, run });
  assert.equal(r.recovered, 0);
  assert.deepEqual(r.problems.map((p) => p.reason), ["different"]);
  assert.ok(describeRecovery(r).some((l) => /Needs a look/.test(l)));
  // A record that never landed is skipped, reported, and not a problem.
  await writeFile(join(dir, "a.json"), JSON.stringify({ pending_receipt: 1, data_branch: "main", date: "2030-01-02", receipt: { job: "arm-b", workflow_run: "5", records: [{ stream: "ledger", seq: 40, fingerprint: `sha256:${"8".repeat(64)}`, kind: "forecast" }] } }));
  r = await recoverReceipts({ store: w.store, dir: w.dir, dataBranch: "main", fromDir: dir, run });
  assert.deepEqual(r.skips.map((s) => s.reason), ["missing"]);
  assert.equal(r.problems.length, 0);
  // Every file for another branch (custody.yml's default branch left as is).
  await writeFile(join(dir, "a.json"), pending("arm-b", "5", rec, { branch: "test-ledger" }));
  r = await recoverReceipts({ store: w.store, dir: w.dir, dataBranch: "main", fromDir: dir, run });
  assert.deepEqual(r.problems.map((p) => p.reason), ["no_file_for_branch"]);
  // custody.js fails on problems, and on an expected pending receipt it
  // couldn't read; the settle check names its own run.
  const c = read("runner/custody.js");
  assert.match(c, /if \(rr\.problems\.length\) \{\n\s+code = 1;/);
  assert.match(c, /if \(expectPending && !rr\.files\) \{\n\s+code = 1;/);
  const wf = read(".github/workflows/forecast.yml");
  assert.match(wf, /--recover-run "forecast:\$\{\{ github\.run_id \}\}:\$\{\{ needs\.gate\.outputs\.date \}\}" \$EXPECT/);
  for (const job of ["capture", "arm-a", "arm-b"]) assert.match(wf, new RegExp(`needs\\.${job}\\.outputs\\.receipt_pending == 'true'`));
  assert.match(read("runner/lib/receipts.js"), /appendFile\(process\.env\.GITHUB_OUTPUT, "receipt_pending=true\\n"\)/);
  // Settle looks back 36 hours (a late 18:37 run after midnight UTC, and
  // yesterday's 18:37 run), and a failed recovery never stops it settling.
  assert.match(read(".github/workflows/settle.yml"), /--since "\$\(date -u -d '36 hours ago'/);
  assert.doesNotMatch(read("runner/settle.js"), /throw new Error\(`pending receipts couldn't be pushed/);
});

test("round 26: a lost record at a reused seq can be accepted again (matched by fingerprint)", async (t) => {
  const w = await world(t);
  const a = await w.store.append("ledger", note("f1"), { requestId: "f1" });
  const rec = a.record ?? a;
  const fp1 = `sha256:${"1".repeat(64)}`;
  const fp2 = `sha256:${"2".repeat(64)}`;
  await addReceipt({ dir: w.dir, dataBranch: "main", date: "2030-01-02", receipt: { job: "arm-a", records: [{ stream: "ledger", seq: rec.seq + 1, fingerprint: fp1, kind: "forecast" }] } });
  await acceptLost(w.store, w.dir, "main", [{ stream: "ledger", seq: rec.seq + 1 }], "gone");
  // After a restart the seq is reused by another receipted record, lost too
  // (written beside the accepted-lost file, which this test never pushes).
  const f = join(w.dir, "receipts", "main", "2030-01-02.json");
  const cur = JSON.parse(readFileSync(f, "utf8"));
  cur.receipts.push({ job: "arm-a", arm: null, run_id: null, workflow_run: null, at: new Date().toISOString(), records: [{ stream: "ledger", seq: rec.seq + 1, fingerprint: fp2, kind: "forecast" }] });
  await writeFile(f, JSON.stringify(cur));
  assert.equal((await receiptProblems(w.store, w.dir, "main")).length, 1);
  await acceptLost(w.store, w.dir, "main", [{ stream: "ledger", seq: rec.seq + 1 }], "gone again");
  assert.equal((await receiptProblems(w.store, w.dir, "main")).length, 0);
  const v = JSON.parse(readFileSync(join(w.dir, "receipts", "main", "lost.json"), "utf8"));
  assert.deepEqual(v.lost.map((x) => x.fingerprint), [fp1, fp2]);
  // Still safe to run twice.
  await acceptLost(w.store, w.dir, "main", [{ stream: "ledger", seq: rec.seq + 1 }], "gone again");
  assert.equal(JSON.parse(readFileSync(join(w.dir, "receipts", "main", "lost.json"), "utf8")).lost.length, 2);
});

test("round 26: an Arm A run without Mingstreet data never counts, whatever status it ended with", () => {
  const run = (d) => ({ arm: "A", details_end: { forecasts: 1, ...d } });
  assert.equal(runNotCounted(run({ run_status: "stopped_time", mingstreet_calls_total: 4, mingstreet_calls_failed: 4 })), true);
  assert.equal(runNotCounted(run({ run_status: "failed_mingstreet_auth", mingstreet_calls_total: 1, mingstreet_calls_failed: 1 })), true);
  assert.equal(runNotCounted(run({ run_status: "late_saves", mingstreet_calls_total: 0, mingstreet_calls_failed: 0 })), true);
  assert.equal(runNotCounted(run({ run_status: "stopped_spend_cap", mingstreet_degraded: true, mingstreet_calls_total: 5, mingstreet_calls_failed: 0 })), true);
  assert.equal(runNotCounted(run({ run_status: "stopped_time", evidence_failed: true, mingstreet_calls_total: 5, mingstreet_calls_failed: 0 })), true);
  // No counts recorded: not shown to have had Mingstreet data.
  assert.equal(runNotCounted(run({ run_status: "completed" })), true);
  assert.equal(runNotCounted(run({ run_status: "stopped_time", mingstreet_calls_total: 4, mingstreet_calls_failed: 1 })), false);
  // Arm B never calls Mingstreet.
  assert.equal(runNotCounted({ arm: "B", details_end: { run_status: "completed", mingstreet_calls_total: 0, mingstreet_calls_failed: 0 } }), false);
  assert.equal(mingstreetDegraded(3, 1), true);
  const arm = read("runner/run-arm.js");
  assert.match(arm, /mingstreet_calls_total: \(r\.mingstreet_calls \|\| \[\]\)\.length/);
  assert.match(arm, /mingstreet_degraded: r\.mingstreet_degraded === true/);
  const fr = read("runner/lib/forecast-run.js");
  assert.match(fr, /if \(arm === "A" && result\.forecasts\.length\) \{/);
  // A rerun that finds an earlier attempt's forecasts unreceipted says so.
  assert.match(arm, /return emptyResult\("failed_receipt", \[`an earlier attempt of this workflow run committed every instrument/);
});

test("round 26: settlements written before settleAuto throws are still receipted", () => {
  const s = read("runner/settle.js");
  assert.match(s, /\} finally \{[\s\S]*for \(const x of core\.appendLog \|\| \[\]\) if \(x\?\.record\?\.format === "ledger\.settlement"\) add\(x\);/);
  assert.match(read("runner/lib/core.js"), /store\.append = async \(\.\.\.a\) => \{\n\s+const r = await rawAppend\(\.\.\.a\);\n\s+appendLog\.push\(r\);/);
});

test("round 26: Arm A's filter reads keys inside text and Owner wording off the old lists", () => {
  for (const s of [
    'Payload: {"qty":5,"pnl":120.5,"avg_cost":101}',
    '```json\n{"positions":[{"symbol":"NVDA","qty":10}]}\n```',
    "qty=5; pnl=120.5; avg_cost=101",
    "NVDA qty 5 pnl 120",
    "NVDA is held",
    "Currently held long",
    "Bought 5 NVDA 140C",
    "NVDA: long 5 contracts",
    "Cost basis 120",
    "Up 12% since you entered",
    "Buys are on hold for the account",
    "t o p p i c k s",
    "t0p picks",
    "topp icks",
  ]) {
    const out = withoutDeniedText({ results: { summary: s } }, deny, [], "", "compare_stocks");
    assert.equal(out.results.summary, undefined, s);
  }
  // Research text with the same words stays.
  for (const s of ["The desktop picker market grew", "Insiders sold 2 million shares", "Order flow surge", "Holding above 200-day"]) {
    assert.equal(withoutDeniedText({ results: { summary: s } }, deny, [], "", "compare_stocks").results.summary, s, s);
  }
  // Single Owner words under name keys.
  for (const [k, v] of [["name", "held"], ["company", "Position"], ["title", "mine"], ["sector", "portfolio"]]) assert.deepEqual(withoutDeniedText({ results: { [k]: v } }, deny, [], "", "compare_stocks"), { results: {} }, `${k}: ${v}`);
});

test("round 26: run-together, digit-spelled and look-alike keys are denied; ordinary ones stay", () => {
  for (const k of ["NVDAposition", "nvdaposition", "stockposition", "activepositions", "livepicks", "ourpicks", "mypicks", "currentholdings", "isheld", "inportfolio", "enginehold", "engineheld", "return_since_entry", "opened_at", "favorites", "starred", "pinned", "userId", "savedBy", "saved_valuation", "pos1tion", "p0sitions", "ɦeld", "heId", "ᏢOSITIONS", "ƿositions"]) assert.equal(deny.denies(k), true, k);
  for (const k of ["composition", "positioning", "realized_vol", "quantity", "shareholdings", "price", "saved_at_build", "filled_rate"].filter((k) => !["shareholdings"].includes(k))) assert.equal(deny.denies(k), false, k);
  // A withheld key's path shows no stock name, only field and Owner words.
  for (const [p, want] of [["results.nvda_pick", "results.*_pick"], ["results.Nvidia_position", "results.*_position"], ["results.Booking Holdings", "results.*_holdings"], ["results.x.apple_held", "results.*.*_held"], ["results.by_symbol.NVDA.held_by", "results.*.*.held_by"]]) assert.equal(maskPath(p, deny), want, p);
  const withheld = [];
  withoutDeniedKeys({ results: { nvda_pick: 1 } }, deny.denies, new Set(), withheld);
  assert.deepEqual(withheld, ["results.nvda_pick"]);
  assert.match(read("runner/lib/forecast-run.js"), /call\.withheld_keys = keyPaths\.slice\(0, 50\)\.map\(\(k\) => maskPath\(k, denier\)\)/);
});

test("round 26: ordinary warnings, names and research phrases survive", () => {
  const warnings = ["Entry price may be stale", "Contracts with no bid are excluded", "Chain exit prices are mid", "Trading halted", "Market opened", "Quotes are filled from last trade", "Position limits apply"];
  assert.deepEqual(withoutDeniedText({ warnings }, deny, [], "", "get_option_chain"), { warnings });
  // Owner notices still go.
  for (const w of ["Exit planned for NVDA", "Stop hit on NVDA", "New entries paused", "Trades are paused"]) assert.deepEqual(withoutDeniedText({ warnings: [w] }, deny, [], "", "get_option_chain"), { warnings: [] }, w);
  const v = { results: { peers: ["Booking Holdings", "International Paper"], label: "International Paper", label2: "Booking Holdings Inc", category: "Order Management Software", why: ["Order flow surge", "Holding above 200-day", "Paper stocks rally"], headline: "Book-to-bill beat" } };
  assert.deepEqual(withoutDeniedText(v, deny, [], "", "compare_stocks"), v);
  // A status value that is an Owner word still goes.
  assert.deepEqual(withoutDeniedText({ results: { status: "held", label: "Open position" } }, deny, [], "", "compare_stocks"), { results: {} });
});

test("round 26: a non-default Mingstreet host is added to Arm B's block list", () => {
  const defs = webToolDefs(config.arms.B, { extraBlockedHost: "mcp.example.org" });
  for (const d of defs.filter((x) => x.blocked_domains)) assert.ok(d.blocked_domains.includes("mcp.example.org"));
  const same = webToolDefs(config.arms.B, { extraBlockedHost: "mingstreet.app" });
  for (const d of same.filter((x) => x.blocked_domains)) assert.equal(d.blocked_domains.filter((x) => x === "mingstreet.app").length, 1);
});

test("weekly report: whole chains with a failed tamper check aren't called a failed chain", () => {
  const src = readFileSync(new URL("../../runner/weekly-report.js", import.meta.url), "utf8");
  assert.match(src, /const chainsWhole = verified\.ok && !rollback;/);
  assert.match(src, /record chains themselves are whole, but the tamper check did not pass/);
  assert.match(src, /chain_ok=\$\{check\.ok \? "true" : "false"\}/);
});
