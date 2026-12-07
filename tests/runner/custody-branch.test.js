// The tamper-check anchors on the tools repository's custody branch
// (runner/lib/custody-branch.js, runner/lib/custody.js), against real git
// repositories in a temporary directory and a real file-backed store.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, readFile, writeFile, readdir, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainedStore, createFileBackend } from "../../core/shared/store/index.js";
import { registerFormat, isRegisteredFormat } from "../../core/shared/envelope.js";
import { checkAndAdvanceAnchors } from "../../core/shared/anchors.js";
import { custodyCheck, custodyDetails } from "../../runner/lib/custody.js";
import { prepareCustodyDir, checkOnCustodyBranch, currentAnchorsFile, anchorsPathFor, anchorsHistory, historyGuard, isRace } from "../../runner/lib/custody-branch.js";
import { chmod } from "node:fs/promises";
import { spawnSync } from "node:child_process";

if (!isRegisteredFormat?.("test.custody", 1)) {
  try {
    registerFormat("test.custody", 1, () => {});
  } catch {}
}
const W = { kind: "system", id: "test" };
const note = (text) => () => ({ format: "test.custody", version: 1, body: { text }, writer: W });
const sh = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();

async function world(t) {
  const root = await mkdtemp(join(tmpdir(), "custody-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  sh(root, "init", "--quiet", "--bare", "-b", "main", "tools.git");
  sh(root, "clone", "--quiet", join(root, "tools.git"), "seed");
  await writeFile(join(root, "seed", "README.md"), "tools\n");
  sh(join(root, "seed"), "add", "README.md");
  sh(join(root, "seed"), "commit", "--quiet", "-m", "init");
  await writeFile(join(root, "seed", "README.md"), "tools 2\n");
  sh(join(root, "seed"), "commit", "--quiet", "-am", "second");
  sh(join(root, "seed"), "push", "--quiet", "origin", "HEAD:refs/heads/main");
  // As actions/checkout leaves it: shallow, detached.
  sh(root, "clone", "--quiet", "--depth", "1", `file://${join(root, "tools.git")}`, "tools");
  sh(join(root, "tools"), "checkout", "--quiet", "--detach");
  const store = new ChainedStore(createFileBackend({ dir: join(root, "data") }));
  const runs = [];
  const core = {
    store,
    ledger: { async runs() { return runs; } },
    async custody(file, { minGeneration, initialize = false, ...rest } = {}) {
      const exists = await access(file).then(() => true, () => false);
      const r = await checkAndAdvanceAnchors(store, file, { initialize, ...(minGeneration ? { minGeneration } : {}), ...rest });
      return { ...r, initialized: !exists && r.ok };
    },
  };
  const custodyDir = async (name) => prepareCustodyDir({ repo: join(root, "tools"), dir: join(root, name) });
  const remoteFile = (branch) => {
    try {
      return sh(root, "--git-dir", join(root, "tools.git"), "show", `custody:anchors/${branch}.json`);
    } catch {
      return null;
    }
  };
  return { root, store, core, runs, custodyDir, remoteFile };
}

test("the first check starts custody on an empty data repository and creates the custody branch", async (t) => {
  const w = await world(t);
  const dir = await w.custodyDir("c1");
  const c = await custodyCheck(w.core, { dir, dataBranch: "main" });
  assert.equal(c.ok, true, c.error);
  assert.equal(c.pushed, true);
  assert.equal(c.generation, 1);
  assert.match(c.note, /custody starts now/);
  assert.ok(c.started_at);
  assert.deepEqual(custodyDetails(c), { custody_generation: 1, custody_started_at: c.started_at });
  assert.equal(JSON.parse(w.remoteFile("main")).generation, 1);
});

test("checks from separate jobs share one current file; a lost push race is retried on the newer file", async (t) => {
  const w = await world(t);
  const a = await w.custodyDir("a");
  assert.equal((await custodyCheck(w.core, { dir: a, dataBranch: "main" })).ok, true);
  await w.store.append("ledger", note("one"), { requestId: "r1" });
  const b = await w.custodyDir("b");
  // Job A works from its (now stale) copy; job B checks and pushes while A
  // is checking, so A's push is rejected and A starts again from B's file.
  let raced = false;
  const r = await checkOnCustodyBranch({
    dir: a,
    dataBranch: "main",
    check: async (file) => {
      const out = await w.core.custody(file);
      if (!raced) {
        raced = true;
        const other = await custodyCheck(w.core, { dir: b, dataBranch: "main" });
        assert.equal(other.ok, true, other.error);
        assert.equal(other.generation, 2);
      }
      return out;
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
  assert.equal(r.pushed, true);
  assert.equal(r.generation, 3);
  const remote = JSON.parse(w.remoteFile("main"));
  assert.equal(remote.generation, 3);
  assert.equal(remote.heads.ledger.seq, 0);
  // The branch only ever moved forward (no force push).
  const log = sh(w.root, "--git-dir", join(w.root, "tools.git"), "log", "--oneline", "custody").trim().split("\n");
  assert.equal(log.length, 3);
});

test("a check that fails publishes nothing; a missing file with records says how to restart", async (t) => {
  const w = await world(t);
  await w.store.append("ledger", note("one"), { requestId: "r1" });
  const dir = await w.custodyDir("c");
  const c = await custodyCheck(w.core, { dir, dataBranch: "main" });
  assert.equal(c.ok, false);
  assert.match(c.error, /NO_ANCHORS_FILE/);
  assert.match(c.error, /Restart tamper-check custody/);
  assert.equal(w.remoteFile("main"), null);
  // A restart by hand starts custody from the current state.
  const r = await custodyCheck(w.core, { dir, dataBranch: "main", restart: true });
  assert.equal(r.ok, true, r.error);
  assert.match(r.note, /restarted/);
  assert.equal(JSON.parse(w.remoteFile("main")).heads.ledger.seq, 0);
});

test("a restart keeps failing anchors beside the new file on the custody branch", async (t) => {
  const w = await world(t);
  await w.store.append("ledger", note("one"), { requestId: "r1" });
  const dir = await w.custodyDir("c");
  assert.equal((await custodyCheck(w.core, { dir, dataBranch: "main", restart: true })).ok, true);
  // Someone edits the anchors so they no longer fit.
  const file = anchorsPathFor(dir, "main");
  const v = JSON.parse(await readFile(file, "utf8"));
  v.heads.ledger.fingerprint = `sha256:${"0".repeat(64)}`;
  await writeFile(file, JSON.stringify(v));
  sh(dir, "commit", "--quiet", "-am", "tamper");
  sh(dir, "push", "--quiet", "origin", "HEAD:refs/heads/custody");
  const failed = await custodyCheck(w.core, { dir, dataBranch: "main" });
  assert.equal(failed.ok, false);
  const r = await custodyCheck(w.core, { dir, dataBranch: "main", restart: true });
  assert.equal(r.ok, true, r.error);
  assert.match(r.note, /old anchors failed/);
  const names = sh(w.root, "--git-dir", join(w.root, "tools.git"), "ls-tree", "--name-only", "custody", "anchors/").trim().split("\n");
  assert.ok(names.some((n) => /^anchors\/main\.replaced-\d+\.json$/.test(n)), names.join());
  assert.ok(names.includes("anchors/main.json"));
});

test("an older copy put back on the custody branch is refused, from the branch's own history; a restart recovers", async (t) => {
  const w = await world(t);
  const dir = await w.custodyDir("c");
  assert.equal((await custodyCheck(w.core, { dir, dataBranch: "main" })).ok, true);
  await w.store.append("ledger", note("one"), { requestId: "r1" });
  const old = await readFile(anchorsPathFor(dir, "main"), "utf8");
  await w.store.append("ledger", note("two"), { requestId: "r2" });
  const second = await custodyCheck(w.core, { dir, dataBranch: "main" });
  assert.equal(second.generation, 2);
  const put = async (text, msg) => {
    await writeFile(anchorsPathFor(dir, "main"), text);
    sh(dir, "commit", "--quiet", "-am", msg);
    sh(dir, "push", "--quiet", "origin", "HEAD:refs/heads/custody");
  };
  // Committed back to generation 1 with an ordinary push.
  await put(old, "put an old copy back");
  const r = await custodyCheck(w.core, { dir, dataBranch: "main" });
  assert.equal(r.ok, false);
  assert.match(r.error, /CUSTODY_ROLLED_BACK/);
  // Without its custody start time, or dated in the future, it is refused too.
  const v = JSON.parse(old);
  delete v.started_at;
  await put(JSON.stringify(v), "no start");
  assert.match((await custodyCheck(w.core, { dir, dataBranch: "main" })).error, /no custody start time/);
  await put(JSON.stringify({ ...JSON.parse(old), started_at: "2099-01-01T00:00:00.000Z", generation: 0 }), "future");
  assert.match((await custodyCheck(w.core, { dir, dataBranch: "main" })).error, /in the future/);
  // A restart recovers: the bad file is kept, custody starts a new period,
  // and the next ordinary check passes.
  const restart = await custodyCheck(w.core, { dir, dataBranch: "main", restart: true });
  assert.equal(restart.ok, true, restart.error);
  assert.match(restart.note, /restarted.*CUSTODY_ROLLED_BACK.*kept beside/);
  const next = await custodyCheck(w.core, { dir, dataBranch: "main" });
  assert.equal(next.ok, true, next.error);
  // An older period put back after the restart is refused.
  await put(old, "old period back");
  assert.match((await custodyCheck(w.core, { dir, dataBranch: "main" })).error, /older copy was put back|custody period/);
  // Run records can't raise the bar (they live in the data repository).
  w.runs.push({ details_end: { custody_generation: 999999, custody_started_at: "2099-01-01T00:00:00.000Z" } });
  assert.equal((await custodyCheck(w.core, { dir, dataBranch: "main", restart: true })).ok, true);
  assert.equal((await custodyCheck(w.core, { dir, dataBranch: "main" })).ok, true);
});

test("historyGuard: the newest period, the highest generation in it", () => {
  const h = [
    { startedAt: "2026-12-08T00:00:00.000Z", generation: 2 },
    { startedAt: "2026-12-08T00:00:00.000Z", generation: 1 },
    { deleted: true },
    { startedAt: "2026-12-07T00:00:00.000Z", generation: 9 },
  ];
  const now = Date.parse("2026-12-09T00:00:00Z");
  assert.deepEqual(historyGuard(h, { started: true, startedAt: "2026-12-08T00:00:00.000Z", generation: 2 }, { nowMs: now }), { ok: true, minGeneration: 2, everExisted: true, periodStarts: ["2026-12-07T00:00:00.000Z", "2026-12-08T00:00:00.000Z"], periodCommits: [{ startedAt: "2026-12-07T00:00:00.000Z", firstCommitAt: null, firstCommit: null }, { startedAt: "2026-12-08T00:00:00.000Z", firstCommitAt: null, firstCommit: null }] });
  assert.equal(historyGuard(h, { started: true, startedAt: "2026-12-07T00:00:00.000Z", generation: 9 }, { nowMs: now }).ok, false);
  assert.equal(historyGuard([], { started: true, startedAt: "x" }).ok, true);
  assert.equal(historyGuard(h, { started: false }).ok, true);
});

test("test-ledger starts from main's current anchors; a stream they don't name fails and nothing is published", async (t) => {
  const w = await world(t);
  const dir = await w.custodyDir("c");
  await w.store.append("ledger", note("one"), { requestId: "r1" });
  assert.equal((await custodyCheck(w.core, { dir, dataBranch: "main", restart: true })).ok, true);
  // Same records: main's anchors fit, and test-ledger gets its own file.
  const ok = await custodyCheck(w.core, { dir, dataBranch: "test-ledger" });
  assert.equal(ok.ok, true, ok.error);
  assert.match(ok.note, /main's current anchors were used/);
  assert.ok(w.remoteFile("test-ledger"));
  assert.deepEqual(await currentAnchorsFile({ dir, dataBranch: "test-ledger" }), { file: anchorsPathFor(dir, "test-ledger"), fallback: false });

  // A third branch with a stream main's anchors don't name.
  await w.store.append("inspector", note("x"), { requestId: "x1" });
  const bad = await custodyCheck(w.core, { dir, dataBranch: "other" });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Restart tamper-check custody" for test-ledger|main's anchors don't name it/);
  assert.equal(w.remoteFile("other"), null);
  assert.deepEqual(await currentAnchorsFile({ dir, dataBranch: "other" }), { file: anchorsPathFor(dir, "main"), fallback: true });

  // test-ledger's own file deleted from the custody branch: missing, not
  // harmless divergence, and main's file isn't borrowed.
  sh(dir, "rm", "--quiet", "anchors/test-ledger.json");
  sh(dir, "commit", "--quiet", "-m", "delete");
  sh(dir, "push", "--quiet", "origin", "HEAD:refs/heads/custody");
  const gone = await custodyCheck(w.core, { dir, dataBranch: "test-ledger" });
  assert.equal(gone.ok, false);
  assert.match(gone.error, /NO_ANCHORS_FILE.*deleted from the custody branch/);
  assert.equal((await anchorsHistory(dir, "test-ledger"))[0].deleted, true);
});

test("a push the server refuses (a branch rule) is reported as such, not retried as a race", async (t) => {
  const w = await world(t);
  const dir = await w.custodyDir("c");
  assert.equal((await custodyCheck(w.core, { dir, dataBranch: "main" })).ok, true);
  const hook = join(w.root, "tools.git", "hooks", "pre-receive");
  await writeFile(hook, "#!/bin/sh\necho 'push declined due to repository rule violations' >&2\nexit 1\n", { mode: 0o755 });
  await w.store.append("ledger", note("one"), { requestId: "r1" });
  let checks = 0;
  await assert.rejects(
    checkOnCustodyBranch({ dir, dataBranch: "main", check: async (file) => { checks++; return w.core.custody(file); } }),
    /refused the push: check the custody branch's rules/,
  );
  assert.equal(checks, 1);
});

test("a branch name can't point outside the anchors folder", () => {
  assert.throws(() => anchorsPathFor("/x", "../main"));
  assert.throws(() => anchorsPathFor("/x", ".hidden"));
  assert.equal(anchorsPathFor("/x", "test-ledger"), "/x/anchors/test-ledger.json");
});

test("the workflows keep the anchors on the custody branch, never in the Actions cache", async () => {
  const dir = new URL("../../.github/workflows/", import.meta.url);
  for (const f of await readdir(dir)) {
    const wf = (await readFile(new URL(f, dir), "utf8")).replace(/\n\s+(?=--|\$\{)/g, " ");
    assert.doesNotMatch(wf, /actions\/cache|--anchors |anchors-fallback/, f);
    for (const m of wf.matchAll(/node runner\/(custody|run-arm|settle|weekly-report)\.js[^\n]*/g)) {
      if (/--git/.test(m[0])) assert.match(m[0], /--custody-dir custody/, `${f}: ${m[0].slice(0, 120)}`);
    }
  }
});

test("round 18: an anchors file the runner can't read fails cleanly, and a restart replaces it", async (t) => {
  const w = await world(t);
  const dir = await w.custodyDir("c");
  assert.equal((await custodyCheck(w.core, { dir, dataBranch: "main" })).ok, true);
  await w.store.append("ledger", note("one"), { requestId: "r1" });
  const put = async (text, msg) => {
    await writeFile(anchorsPathFor(dir, "main"), text);
    sh(dir, "commit", "--quiet", "-am", msg);
    sh(dir, "push", "--quiet", "origin", "HEAD:refs/heads/custody");
  };
  for (const [text, label] of [[JSON.stringify({ ...JSON.parse(w.remoteFile("main")), extra: 1 }), "unknown key"], ["{not json", "not JSON"]]) {
    await put(text, label);
    const r = await custodyCheck(w.core, { dir, dataBranch: "main" });
    assert.equal(r.ok, false, label);
    assert.match(r.error, /BAD_ANCHORS_FILE.*restart/s, label);
    const restart = await custodyCheck(w.core, { dir, dataBranch: "main", restart: true });
    assert.equal(restart.ok, true, `${label}: ${restart.error}`);
    assert.match(restart.note, /restarted.*BAD_ANCHORS_FILE.*kept beside/);
    assert.equal((await custodyCheck(w.core, { dir, dataBranch: "main" })).ok, true, label);
  }
  const kept = sh(w.root, "--git-dir", join(w.root, "tools.git"), "ls-tree", "--name-only", "custody", "anchors/");
  assert.equal(kept.split("\n").filter((f) => /main\.replaced-/.test(f)).length, 2);
});

test("round 18: two checks pushing at once to a slow server are a race, retried, and both pass", async (t) => {
  const w = await world(t);
  const a = await w.custodyDir("a");
  assert.equal((await custodyCheck(w.core, { dir: a, dataBranch: "main" })).ok, true);
  const hook = join(w.root, "tools.git", "hooks", "pre-receive");
  await writeFile(hook, "#!/bin/sh\ncat >/dev/null\nsleep 1\n");
  await chmod(hook, 0o755);
  await w.store.append("ledger", note("one"), { requestId: "r1" });
  const b = await w.custodyDir("b");
  const both = await Promise.all([custodyCheck(w.core, { dir: a, dataBranch: "main", label: "A" }), custodyCheck(w.core, { dir: b, dataBranch: "main", label: "B" })]);
  for (const r of both) assert.equal(r.ok, true, r.error);
  assert.equal(isRace("! [remote rejected] HEAD -> custody (failed to update ref)"), true);
  assert.equal(isRace("error: cannot lock ref 'refs/heads/custody': is at abc but expected def"), true);
  assert.equal(isRace("! [rejected] HEAD -> custody (fetch first)"), true);
  assert.equal(isRace("! [remote rejected] HEAD -> custody (push declined due to repository rule violations)"), false);
  assert.equal(isRace("! [remote rejected] HEAD -> custody (pre-receive hook declined)"), false);
  assert.equal(isRace("remote: error: GH013: Repository rule violations found for refs/heads/custody. failed to update ref"), false);
});

test("round 18: another branch whose name ends in custody doesn't count as the custody branch", async (t) => {
  const w = await world(t);
  sh(join(w.root, "seed"), "push", "--quiet", "origin", "HEAD:refs/heads/feature/custody");
  const dir = await w.custodyDir("c");
  const c = await custodyCheck(w.core, { dir, dataBranch: "main" });
  assert.equal(c.ok, true, c.error);
  assert.ok(w.remoteFile("main"));
});

test("round 18: older stream heads put back with a higher generation are refused", async (t) => {
  const w = await world(t);
  const dir = await w.custodyDir("c");
  assert.equal((await custodyCheck(w.core, { dir, dataBranch: "main" })).ok, true);
  await w.store.append("ledger", note("one"), { requestId: "r1" });
  await w.store.append("ledger", note("two"), { requestId: "r2" });
  assert.equal((await custodyCheck(w.core, { dir, dataBranch: "main" })).ok, true);
  const older = JSON.parse(sh(w.root, "--git-dir", join(w.root, "tools.git"), "show", "custody~1:anchors/main.json"));
  await w.store.append("ledger", note("three"), { requestId: "r3" });
  assert.equal((await custodyCheck(w.core, { dir, dataBranch: "main" })).ok, true);
  const cur = JSON.parse(w.remoteFile("main"));
  const put = async (obj, msg) => {
    await writeFile(anchorsPathFor(dir, "main"), JSON.stringify(obj) + "\n");
    sh(dir, "commit", "--quiet", "-am", msg);
    sh(dir, "push", "--quiet", "origin", "HEAD:refs/heads/custody");
  };
  // Stream heads from an older version, generation bumped past the current one.
  await put({ ...older, generation: cur.generation + 5 }, "bumped");
  const r = await custodyCheck(w.core, { dir, dataBranch: "main" });
  assert.equal(r.ok, false);
  assert.match(r.error, /CUSTODY_ROLLED_BACK.*(behind|no anchor for stream ledger|already anchored it)/s);
  // A stream dropped from the heads is refused too.
  await put({ ...cur, generation: cur.generation + 6, heads: {} }, "dropped");
  assert.match((await custodyCheck(w.core, { dir, dataBranch: "main" })).error, /no anchor for stream ledger/);
  // A new period is accepted by the daily checks but always shows in the
  // history the weekly report lists.
  const h = historyGuard(await anchorsHistory(dir, "main"), { started: true, startedAt: new Date().toISOString(), heads: {} });
  assert.equal(h.ok, true);
  assert.equal(h.periodStarts.length, 1);
});

test("round 18: commits a person accepts are recorded with the reason on the custody branch", async (t) => {
  const w = await world(t);
  const dir = await w.custodyDir("c");
  assert.equal((await custodyCheck(w.core, { dir, dataBranch: "main" })).ok, true);
  const sha = "a".repeat(40);
  const c = await custodyCheck(w.core, { dir, dataBranch: "main", accept: { commits: [sha], reason: "web-editor edit, reverted" }, label: "accepting 1 commit(s) by hand" });
  assert.equal(c.ok, true, c.error);
  const file = JSON.parse(w.remoteFile("main"));
  assert.deepEqual(file.accepted_commits.map((x) => [x.commit, x.reason]), [[sha, "web-editor edit, reverted"]]);
  assert.ok(file.generation >= 2);
  // The command line checks its arguments before touching anything.
  const cli = new URL("../../runner/custody.js", import.meta.url).pathname;
  const run = (...a) => spawnSync(process.execPath, [cli, "--data-dir", "/nonexistent", "--git", "--branch", "main", "--custody-dir", "/nonexistent", ...a], { encoding: "utf8" });
  assert.equal(run("--accept-commits", "abc", "--reason", "x").status, 2);
  assert.equal(run("--accept-commits", sha).status, 2);
  const wf = await readFile(new URL("../../.github/workflows/custody.yml", import.meta.url), "utf8");
  assert.match(wf, /ACCEPT: \$\{\{ inputs\.accept_commits \}\}/);
  assert.doesNotMatch(wf, /run:[^\n]*\$\{\{ inputs\./);
});
