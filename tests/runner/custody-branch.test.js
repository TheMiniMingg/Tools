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
import { prepareCustodyDir, checkOnCustodyBranch, currentAnchorsFile, recordedCustody, anchorsPathFor } from "../../runner/lib/custody-branch.js";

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
  sh(root, "clone", "--quiet", join(root, "tools.git"), "tools");
  await writeFile(join(root, "tools", "README.md"), "tools\n");
  sh(join(root, "tools"), "add", "README.md");
  sh(join(root, "tools"), "commit", "--quiet", "-m", "init");
  sh(join(root, "tools"), "push", "--quiet", "origin", "HEAD:refs/heads/main");
  const store = new ChainedStore(createFileBackend({ dir: join(root, "data") }));
  const runs = [];
  const core = {
    store,
    ledger: { async runs() { return runs; } },
    async custody(file, { minGeneration, initialize = false } = {}) {
      const exists = await access(file).then(() => true, () => false);
      const r = await checkAndAdvanceAnchors(store, file, { initialize, ...(minGeneration ? { minGeneration } : {}) });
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
  const c = await custodyCheck(w.core, { dir, dataBranch: "main", date: "2026-12-07" });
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
  assert.equal((await custodyCheck(w.core, { dir: a, dataBranch: "main", date: "2026-12-07" })).ok, true);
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
        const other = await custodyCheck(w.core, { dir: b, dataBranch: "main", date: "2026-12-07" });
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
  const c = await custodyCheck(w.core, { dir, dataBranch: "main", date: "2026-12-07" });
  assert.equal(c.ok, false);
  assert.match(c.error, /NO_ANCHORS_FILE/);
  assert.match(c.error, /Restart tamper-check custody/);
  assert.equal(w.remoteFile("main"), null);
  // A restart by hand starts custody from the current state.
  const r = await custodyCheck(w.core, { dir, dataBranch: "main", date: "2026-12-07", restart: true });
  assert.equal(r.ok, true, r.error);
  assert.match(r.note, /restarted/);
  assert.equal(JSON.parse(w.remoteFile("main")).heads.ledger.seq, 0);
});

test("a restart keeps failing anchors beside the new file on the custody branch", async (t) => {
  const w = await world(t);
  await w.store.append("ledger", note("one"), { requestId: "r1" });
  const dir = await w.custodyDir("c");
  assert.equal((await custodyCheck(w.core, { dir, dataBranch: "main", date: "2026-12-07", restart: true })).ok, true);
  // Someone edits the anchors so they no longer fit.
  const file = anchorsPathFor(dir, "main");
  const v = JSON.parse(await readFile(file, "utf8"));
  v.heads.ledger.fingerprint = `sha256:${"0".repeat(64)}`;
  await writeFile(file, JSON.stringify(v));
  sh(dir, "commit", "--quiet", "-am", "tamper");
  sh(dir, "push", "--quiet", "origin", "HEAD:refs/heads/custody");
  const failed = await custodyCheck(w.core, { dir, dataBranch: "main", date: "2026-12-07" });
  assert.equal(failed.ok, false);
  const r = await custodyCheck(w.core, { dir, dataBranch: "main", date: "2026-12-07", restart: true });
  assert.equal(r.ok, true, r.error);
  assert.match(r.note, /old anchors failed/);
  const names = sh(w.root, "--git-dir", join(w.root, "tools.git"), "ls-tree", "--name-only", "custody", "anchors/").trim().split("\n");
  assert.ok(names.some((n) => /^anchors\/main\.replaced-\d+\.json$/.test(n)), names.join());
  assert.ok(names.includes("anchors/main.json"));
});

test("an older copy of the anchors file is refused (generation and custody period from the run records)", async (t) => {
  const w = await world(t);
  const dir = await w.custodyDir("c");
  const first = await custodyCheck(w.core, { dir, dataBranch: "main", date: "2026-12-07" });
  const old = await readFile(anchorsPathFor(dir, "main"), "utf8");
  const second = await custodyCheck(w.core, { dir, dataBranch: "main", date: "2026-12-07" });
  assert.equal(second.generation, 2);
  w.runs.push({ details_start: custodyDetails(second), details_end: null });
  // The file is committed back to generation 1 (no force push needed).
  await writeFile(anchorsPathFor(dir, "main"), old);
  sh(dir, "commit", "--quiet", "-am", "put an old copy back");
  sh(dir, "push", "--quiet", "origin", "HEAD:refs/heads/custody");
  const r = await custodyCheck(w.core, { dir, dataBranch: "main", date: "2026-12-07" });
  assert.equal(r.ok, false);
  assert.match(r.error, /CUSTODY_ROLLED_BACK/);
  // A file from an earlier custody period than the records show is refused too.
  w.runs.push({ details_end: { custody_generation: 1, custody_started_at: "2099-01-01T00:00:00.000Z" } });
  assert.deepEqual(await recordedCustody(w.core.ledger, { to: "2026-12-07" }), { startedAt: "2099-01-01T00:00:00.000Z", generation: 1 });
  const r2 = await custodyCheck(w.core, { dir, dataBranch: "main", date: "2026-12-07" });
  assert.equal(r2.ok, false);
  assert.match(r2.error, /older copy/);
  assert.equal(first.ok, true);
});

test("test-ledger starts from main's current anchors; a stream they don't name fails and nothing is published", async (t) => {
  const w = await world(t);
  const dir = await w.custodyDir("c");
  await w.store.append("ledger", note("one"), { requestId: "r1" });
  assert.equal((await custodyCheck(w.core, { dir, dataBranch: "main", date: "2026-12-07", restart: true })).ok, true);
  // Same records: main's anchors fit, and test-ledger gets its own file.
  const ok = await custodyCheck(w.core, { dir, dataBranch: "test-ledger", date: "2026-12-07" });
  assert.equal(ok.ok, true, ok.error);
  assert.match(ok.note, /main's current anchors were used/);
  assert.ok(w.remoteFile("test-ledger"));
  assert.deepEqual(await currentAnchorsFile({ dir, dataBranch: "test-ledger" }), { file: anchorsPathFor(dir, "test-ledger"), fallback: false });

  // A third branch with a stream main's anchors don't name.
  await w.store.append("inspector", note("x"), { requestId: "x1" });
  const bad = await custodyCheck(w.core, { dir, dataBranch: "other", date: "2026-12-07" });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Restart tamper-check custody" for test-ledger|main's anchors don't name it/);
  assert.equal(w.remoteFile("other"), null);
  assert.deepEqual(await currentAnchorsFile({ dir, dataBranch: "other" }), { file: anchorsPathFor(dir, "main"), fallback: true });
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
