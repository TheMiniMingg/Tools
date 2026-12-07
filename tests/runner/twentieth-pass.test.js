// Round 20 audit findings: a restart keeps warnings nobody has reviewed;
// test-ledger's own acceptances survive a deleted file; by-hand requests must
// match something; a clock that ran ahead doesn't make a later restart look
// dated back; the weekly report refuses what the daily check refuses; the
// settle check's window comes from the capture job; Arm A's text checks
// strip every format character and read small capitals.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainedStore, createFileBackend } from "../../core/shared/store/index.js";
import { registerFormat, isRegisteredFormat } from "../../core/shared/envelope.js";
import { checkAndAdvanceAnchors, SETTLE_MS } from "../../core/shared/index.js";
import { custodyCheck, verifyAgainstAnchors } from "../../runner/lib/custody.js";
import { prepareCustodyDir, anchorsPathFor, historyGuard } from "../../runner/lib/custody-branch.js";
import { keyDenier, plainText } from "../../runner/lib/forecast-run.js";
import { windowProblem, settleTimes } from "../../runner/lib/schedule.js";

if (!isRegisteredFormat?.("test.r20", 1)) {
  try {
    registerFormat("test.r20", 1, () => {});
  } catch {}
}
const W = { kind: "system", id: "test" };
const note = (text) => () => ({ format: "test.r20", version: 1, body: { text }, writer: W });
const sh = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", ...a], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();

async function world(t, { clock } = {}) {
  const root = await mkdtemp(join(tmpdir(), "r20-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  sh(root, "init", "--quiet", "--bare", "-b", "main", "tools.git");
  sh(root, "clone", "--quiet", join(root, "tools.git"), "seed");
  await writeFile(join(root, "seed", "README.md"), "t\n");
  sh(join(root, "seed"), "add", ".");
  sh(join(root, "seed"), "commit", "--quiet", "-m", "init");
  sh(join(root, "seed"), "push", "--quiet", "origin", "HEAD:refs/heads/main");
  sh(root, "clone", "--quiet", "--depth", "1", `file://${join(root, "tools.git")}`, "tools");
  const store = new ChainedStore(createFileBackend({ dir: join(root, "data") }), clock ? { clock } : {});
  const core = { store, custody: (file, o = {}) => checkAndAdvanceAnchors(store, file, Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))) };
  const dir = await prepareCustodyDir({ repo: join(root, "tools"), dir: join(root, "c") });
  const commitFile = async (branch, obj, msg) => {
    await writeFile(anchorsPathFor(dir, branch), JSON.stringify(obj) + "\n");
    sh(dir, "add", "-A");
    sh(dir, "commit", "--quiet", "-m", msg);
    sh(dir, "push", "--quiet", "origin", "HEAD:refs/heads/custody");
  };
  const remove = (branch) => {
    sh(dir, "rm", "--quiet", `anchors/${branch}.json`);
    sh(dir, "commit", "--quiet", "-m", "delete");
    sh(dir, "push", "--quiet", "origin", "HEAD:refs/heads/custody");
  };
  const remote = (branch) => JSON.parse(sh(root, "--git-dir", join(root, "tools.git"), "show", `custody:anchors/${branch}.json`));
  return { root, store, core, dir, commitFile, remove, remote };
}

test("round 20: a restart keeps the warnings still waiting for review, and newest_at", async (t) => {
  const w = await world(t);
  await w.store.append("ledger", note("a"), { requestId: "a" });
  assert.equal((await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true })).ok, true);
  await w.store.append("ledger", note("b"), { requestId: "b" });
  assert.equal((await custodyCheck(w.core, { dir: w.dir, dataBranch: "main" })).ok, true);
  const cur = w.remote("main");
  // A warning waiting for review (as a check that saw a late record leaves it).
  await w.commitFile("main", { ...cur, unreviewed: [{ stream: "ledger", seq: 1, kind: "late_publish", detail: "test" }] }, "a warning");
  w.remove("main");
  const r = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true });
  assert.equal(r.ok, true, r.error);
  assert.match(r.note, /1 record warning\(s\) still waiting for review were carried over/);
  const after = w.remote("main");
  assert.deepEqual(after.unreviewed.map((u) => `${u.stream}#${u.seq}`), ["ledger#1"]);
  assert.equal(after.newest_at, cur.newest_at);
  // Acknowledging it clears it; acknowledging what isn't waiting records nothing.
  const wrong = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", checkOptions: { acknowledge: [{ stream: "ledger", seq: 0 }] } });
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /nothing was recorded: nothing waits for review at ledger#0/);
  const ack = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", checkOptions: { acknowledge: [{ stream: "ledger", seq: 1 }] } });
  assert.equal(ack.ok, true, ack.error);
  assert.deepEqual(w.remote("main").unreviewed, []);
});

test("round 20: test-ledger's own acceptances survive its file being deleted; by-hand requests must match something", async (t) => {
  const w = await world(t);
  await w.store.append("ledger", note("a"), { requestId: "a" });
  assert.equal((await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true })).ok, true);
  assert.equal((await custodyCheck(w.core, { dir: w.dir, dataBranch: "test-ledger" })).ok, true);
  const sha = "b".repeat(40);
  assert.equal((await custodyCheck(w.core, { dir: w.dir, dataBranch: "test-ledger", accept: { commits: [sha], reason: "looked" } })).ok, true);
  w.remove("test-ledger");
  const restart = await custodyCheck(w.core, { dir: w.dir, dataBranch: "test-ledger", restart: true });
  assert.equal(restart.ok, true, restart.error);
  assert.deepEqual(w.remote("test-ledger").accepted_commits.map((c) => c.commit), [sha]);
  // A record that doesn't exist, or a stream that doesn't, can't be accepted or acknowledged.
  const dup = await custodyCheck(w.core, { dir: w.dir, dataBranch: "test-ledger", accept: { duplicates: [{ stream: "nosuch", seq: 3 }], reason: "x" } });
  assert.match(dup.error, /no record nosuch#3/);
  const ghost = await custodyCheck(w.core, { dir: w.dir, dataBranch: "test-ledger", checkOptions: { acknowledgeStreams: ["ghost"] } });
  assert.match(ghost.error, /no stream ghost/);
  const anchored = await custodyCheck(w.core, { dir: w.dir, dataBranch: "test-ledger", checkOptions: { acknowledgeStreams: ["ledger"] } });
  assert.match(anchored.error, /already in the anchors/);
  assert.equal(w.remote("test-ledger").accepted_duplicates.length, 0);
});

test("round 20: a check time ahead of its own commit doesn't make a later restart look dated back", () => {
  const h = [
    { commit: "c2", committedAt: "2026-12-08T10:00:00Z", startedAt: "2026-12-08T10:00:00.000Z", checkedAt: "2026-12-08T10:00:00.000Z", generation: 1, heads: {} },
    // A checker whose clock ran 3 hours ahead.
    { commit: "c1", committedAt: "2026-12-08T09:00:00Z", startedAt: "2026-12-01T00:00:00.000Z", checkedAt: "2026-12-08T12:00:00.000Z", generation: 4, heads: {} },
  ];
  const r = historyGuard(h, { started: true, startedAt: "2026-12-08T10:00:00.000Z", generation: 1, heads: {} }, { nowMs: Date.parse("2026-12-08T14:00:00Z") });
  assert.equal(r.ok, true, r.detail);
});

test("round 20: the weekly chain check refuses what the daily check refuses (no anchors; a back-dated unanchored stream)", async (t) => {
  const base = Date.now() - 3 * 3600_000;
  let now = base;
  const w = await world(t, { clock: () => new Date(now) });
  await w.store.append("ledger", note("a"), { requestId: "a" });
  const r = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true });
  assert.equal(r.ok, true, r.error);
  // A blank (never started) anchors file with records.
  const blank = await verifyAgainstAnchors(w.store, { anchors: {}, file: { started: false, newestAt: null }, nowMs: now });
  assert.equal(blank.ok, false);
  assert.ok(blank.problems.some((p) => p.kind === "NO_ANCHORS_FILE"));
  // A new stream whose first record is dated an hour before the anchored one.
  now = base - 3600_000;
  await w.store.append("x", note("old"), { requestId: "x0" });
  now = base + 5 * 60_000;
  const anchors = { ledger: w.remote("main").heads.ledger };
  const daily = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main" });
  assert.equal(daily.reason, "UNANCHORED_STREAM");
  const weekly = await verifyAgainstAnchors(w.store, { anchors, file: { started: true, newestAt: w.remote("main").newest_at }, nowMs: now });
  assert.equal(weekly.ok, false);
  assert.ok(weekly.problems.some((p) => p.kind === "UNANCHORED_STREAM" && p.stream === "x"));
});

test("round 20: the commit window is checked and comes from the capture job", () => {
  assert.equal(windowProblem(15), null);
  for (const bad of [0.01, 4, 31, "15", null]) assert.ok(windowProblem(bad), String(bad));
  assert.throws(() => settleTimes({ refMs: 0, commitWindowMinutes: 0.01, settleMs: SETTLE_MS }), /from 5 to 30/);
  const cli = new URL("../../runner/settle-time.js", import.meta.url).pathname;
  const out = spawnSync(process.execPath, [cli, "--close", "2026-12-08T15:30:00.000Z"], { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: "" } });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, `close=2026-12-08T15:30:00.000Z\nat=${new Date(Date.parse("2026-12-08T15:30:00.000Z") + SETTLE_MS).toISOString()}\n`);
  const wf = readFileSync(new URL("../../.github/workflows/forecast.yml", import.meta.url), "utf8");
  assert.match(wf, /window_close: \$\{\{ steps\.window\.outputs\.close \}\}/);
  assert.equal((wf.match(/--window-close "\$WINDOW_CLOSE"/g) || []).length, 2);
  assert.match(wf, /CLOSE: \$\{\{ needs\.capture\.outputs\.window_close \}\}/);
  assert.match(wf, /settle-time\.js --close "\$CLOSE"/);
  assert.doesNotMatch(wf, /--max-late-minutes 600/);
  const arm = readFileSync(new URL("../../runner/run-arm.js", import.meta.url), "utf8");
  assert.match(arm, /Math\.min\(refMs \+ config\.commit_window_minutes \* 60_000, givenClose \?\? Infinity\)/);
});

test("round 20: Arm A's text checks strip every format character and read small capitals", () => {
  const config = JSON.parse(readFileSync(new URL("../../runner/config/mingstreet.json", import.meta.url), "utf8"));
  const d = keyDenier(config.arms.A.mingstreet_tools.deny_keys);
  for (const k of ["ow\u{E0077}ner", "po\u{E0020}sitions", "pi؜cks", "ᴏᴡɴᴇʀ", "øwner"]) assert.equal(d.denies(k), true, k);
  for (const s of ["Own\u{E0065}er holds NVDA calls", "Top Pi؜cks: NVDA", "ᴏᴡɴᴇʀ note"]) assert.equal(d.textDenied(s), true, s);
  assert.equal(plainText("held\nby"), "held by");
});
