// Round 25 audit findings: a receipt that can't be pushed is kept as a
// pending receipt (a run artifact) and pushed later, only for records the
// data repository holds; a capture with a twin ID or time is refused; the
// run end is retried; the weekly report checks receipts; the pilot leaves
// out degraded runs; a refused fetch at open still lets the check record
// it; and Arm A's filter reads JSON inside strings, links without a scheme,
// hidden keys in any spelling, while names keep their words.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainedStore, createFileBackend } from "../../core/shared/store/index.js";
import { registerFormat, isRegisteredFormat } from "../../core/shared/envelope.js";
import { prepareCustodyDir } from "../../runner/lib/custody-branch.js";
import { saveReceipt, recoverReceipts, readReceipts, addReceipt, acceptLost } from "../../runner/lib/receipts.js";
import { keyDenier, withoutDeniedText, withoutFields, maskPath } from "../../runner/lib/forecast-run.js";
import { NOT_COUNTED_RUN } from "../../runner/lib/pilot.js";

if (!isRegisteredFormat?.("test.r25", 1)) {
  try {
    registerFormat("test.r25", 1, () => {});
  } catch {}
}
const W = { kind: "system", id: "test" };
const note = (text) => () => ({ format: "test.r25", version: 1, body: { text }, writer: W });
const sh = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", ...a], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const config = JSON.parse(read("runner/config/mingstreet.json"));
const deny = keyDenier(config.arms.A.mingstreet_tools.deny_keys);
const FP = (c) => `sha256:${c.repeat(64)}`;

async function world(t) {
  const root = await mkdtemp(join(tmpdir(), "r25-"));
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

const RUN1 = { workflow: "forecast", run_id: "1", date_from: "2030-01-02", date_to: "2030-01-02" };

test("round 25: a receipt that can't be pushed is kept as a pending receipt and pushed later, only for records the data repository holds", async (t) => {
  const w = await world(t);
  const a = await w.store.append("ledger", note("f1"), { requestId: "f1" });
  const rec = a.record ?? a;
  const pendingDir = join(w.root, "pending");
  // The custody remote is unreachable for this push.
  const failed = await saveReceipt({ dir: w.dir, dataBranch: "main", date: "2030-01-02", remote: "nowhere", attempts: 1, receipt: { job: "arm-a", arm: "A", run_id: "r", workflow_run: "1", records: [{ stream: "ledger", seq: rec.seq, fingerprint: rec.fingerprint, kind: "forecast" }, { stream: "ledger", seq: 99, fingerprint: FP("e"), kind: "forecast" }] } }, { pendingDir });
  assert.equal(failed.ok, false);
  assert.ok(failed.pending);
  assert.equal((await readdir(pendingDir)).length, 1);
  // Later (the settle check, with the run's artifacts): only the record
  // that is in the data repository, with its fingerprint, is receipted.
  const r = await recoverReceipts({ store: w.store, dir: w.dir, dataBranch: "main", fromDir: join(w.root), run: RUN1, workflowRun: "2" });
  assert.equal(r.recovered, 1);
  assert.equal(r.errors.length, 0);
  const got = await readReceipts(w.dir, "main");
  assert.equal(got.size, 1);
  assert.equal(got.get(rec.fingerprint).job, "arm-a");
  // Run again: nothing new.
  assert.equal((await recoverReceipts({ store: w.store, dir: w.dir, dataBranch: "main", fromDir: pendingDir, run: RUN1 })).recovered, 0);
  // A pending file for another branch or an unknown job is skipped.
  await writeFile(join(pendingDir, "x.json"), JSON.stringify({ pending_receipt: 1, data_branch: "main", date: "2030-01-02", receipt: { job: "someone", records: [{ stream: "ledger", seq: rec.seq, fingerprint: rec.fingerprint }] } }));
  assert.equal((await recoverReceipts({ store: w.store, dir: w.dir, dataBranch: "main", fromDir: pendingDir, run: RUN1 })).recovered, 0);
  // The jobs keep them as artifacts; the settle check, the next settle run
  // and the custody workflow push them.
  const fwf = read(".github/workflows/forecast.yml");
  for (const job of ["capture", "arm-a", "arm-b"]) assert.match(fwf, new RegExp(`name: pending-receipts-${job}-\\$\\{\\{ github\\.run_attempt \\}\\}`));
  assert.match(fwf, /pattern: pending-receipts-\*/);
  assert.match(read(".github/workflows/settle.yml"), /fetch-pending\.js --out pending-in --workflow settle\.yml/);
  assert.match(read(".github/workflows/custody.yml"), /fetch-pending\.js --out pending-in --run "\$RUN"/);
  assert.match(read("runner/fetch-pending.js"), /trustedRun\(run, \{ repo, defaultBranch, workflows: WORKFLOWS \}\)/);
});

test("round 25: accepting a lost record twice is safe", async (t) => {
  const w = await world(t);
  const a = await w.store.append("ledger", note("f1"), { requestId: "f1" });
  const rec = a.record ?? a;
  await addReceipt({ dir: w.dir, dataBranch: "main", date: "2030-01-02", receipt: { job: "arm-a", records: [{ stream: "ledger", seq: rec.seq + 1, fingerprint: FP("a"), kind: "forecast" }] } });
  await acceptLost(w.store, w.dir, "main", [{ stream: "ledger", seq: rec.seq + 1 }], "gone");
  await acceptLost(w.store, w.dir, "main", [{ stream: "ledger", seq: rec.seq + 1 }], "gone");
  const v = JSON.parse(readFileSync(join(w.dir, "receipts", "main", "lost.json"), "utf8"));
  assert.equal(v.lost.length, 1);
});

test("round 25: capture twins, the run end, degraded runs, the weekly report's receipts and a refused fetch at open", () => {
  assert.match(read("runner/capture-id.js"), /twins = \(await inspectorRecords\(0\)\)/);
  // The capture's outputs come before its receipt.
  const cid = read("runner/capture-id.js");
  assert.ok(cid.indexOf("out(`capture_id=") < cid.indexOf("saveReceipt({"));
  const arm = read("runner/run-arm.js");
  assert.match(arm, /end = await core\.ledger\.finishRun\(runId, endArgs\)/);
  assert.match(arm, /ownRunRecord\(end, "run_end", \{ ownRetry: endTries > 0 \}\)/);
  assert.match(arm, /run_status: r\.status/);
  assert.deepEqual(NOT_COUNTED_RUN, ["degraded_mingstreet", "failed_evidence"]);
  assert.match(read("runner/weekly-report.js"), /receiptLost = await receiptProblems\(core\.store, receiptsDir/);
  assert.match(read("runner/lib/core.js"), /store = await openStore\(\{ \.\.\.gitOpts, sync: false \}\)/);
});

test("round 25: Arm A's filter reads JSON in strings, links without a scheme, hidden keys in any spelling; names keep their words", () => {
  const v = {
    results: {
      payload: JSON.stringify({ engine: "A", positions: [{ symbol: "NVDA", qty: 3 }] }),
      ok_json: JSON.stringify({ pe: 20 }),
      a: "mingstreet.app/positions/NVDA",
      b: "//mingstreet.app/positions/NVDA",
      c: "https://mingstreet.app/positions/NVDA ",
      d: "https://owner.mingstreet.app/NVDA",
      e: "https://mingstreet.app/%2570ositions/NVDA",
      f: "https://mingstreet.app/stocks/NVDA",
      label: "cost basis",
      name: "Booking Holdings",
      sector: "Paper & Forest Products",
      method: "Book Value",
    },
  };
  assert.deepEqual(withoutDeniedText(v, deny, [], "", "compare_stocks"), { results: { ok_json: v.results.ok_json, f: v.results.f, name: "Booking Holdings", sector: "Paper & Forest Products", method: "Book Value" } });
  for (const s of ["Your NVDA Dec 130 calls", "Engine A, B hold NVDA", "Paper P&L +120", "Trade placed 10:02", "Positions: NVDA"]) assert.equal(deny.textDenied(s), true, s);
  for (const s of ["Analysts expect positions to shift", "Engine maker Cummins holds guidance", "Search engine has 90% share"]) assert.equal(deny.textDenied(s), false, s);
  assert.deepEqual(withoutFields({ heldBy: 1, Held_By: 2, x: 3 }, ["held_by"]), { x: 3 });
  assert.equal(maskPath("results.NVDA position", deny), "results.*_position");
  assert.equal(maskPath("results.x.pick_NVDA", deny), "results.*.pick_*");
  assert.equal(maskPath("nvidia.position", deny), "*.position");
  // get_stock's social posts are third-party text, even under a "messages" key.
  const posts = { results: { data: { social: { recentMessages: ["Opened a position in NVDA today"] } } } };
  assert.deepEqual(withoutDeniedText(posts, deny, [], "", "get_stock"), posts);
});
