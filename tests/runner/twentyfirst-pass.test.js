// Round 21 audit findings: a restart lists records published late since the
// last check instead of anchoring them silently; a stream missing from the
// anchors isn't restarted; custody periods are ordered by commit, not by the
// file's own clock; only real duplicates can be accepted; by-hand requests
// are checked on a restart too; unknown options and a lone --reason are
// refused; the arms only take the capture the capture job saved; the weekly
// report and the pilot fail while late records wait; Arm A's checks read
// more lookalike letters.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainedStore, createFileBackend } from "../../core/shared/store/index.js";
import { registerFormat, isRegisteredFormat } from "../../core/shared/envelope.js";
import { checkAndAdvanceAnchors } from "../../core/shared/index.js";
import { custodyCheck, RESTARTABLE } from "../../runner/lib/custody.js";
import { prepareCustodyDir, anchorsPathFor, historyGuard } from "../../runner/lib/custody-branch.js";
import { keyDenier } from "../../runner/lib/forecast-run.js";

if (!isRegisteredFormat?.("test.r21", 1)) {
  try {
    registerFormat("test.r21", 1, () => {});
  } catch {}
}
const W = { kind: "system", id: "test" };
const note = (text) => () => ({ format: "test.r21", version: 1, body: { text }, writer: W });
const sh = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", ...a], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");

async function world(t, { clock } = {}) {
  const root = await mkdtemp(join(tmpdir(), "r21-"));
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
  const remove = (branch) => {
    sh(dir, "rm", "--quiet", `anchors/${branch}.json`);
    sh(dir, "commit", "--quiet", "-m", "delete");
    sh(dir, "push", "--quiet", "origin", "HEAD:refs/heads/custody");
  };
  const remote = (branch) => JSON.parse(sh(root, "--git-dir", join(root, "tools.git"), "show", `custody:anchors/${branch}.json`));
  return { root, store, core, dir, remove, remote };
}

test("round 21: a restart lists records published late since the last check; it doesn't anchor them silently", async (t) => {
  const base = Date.now() - 3 * 3600_000;
  let now = base;
  const w = await world(t, { clock: () => new Date(now) });
  await w.store.append("ledger", note("a"), { requestId: "a" });
  assert.equal((await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true })).ok, true);
  const checkedAt = w.remote("main").checked_at;
  assert.ok(checkedAt);
  // A record dated an hour before that check reaches the data repository later.
  now = Date.parse(checkedAt) - 3600_000;
  await w.store.append("ledger", note("b"), { requestId: "b" });
  // On time: dated after the check.
  now = Date.parse(checkedAt) + 60_000;
  await w.store.append("ledger", note("c"), { requestId: "c" });
  w.remove("main");
  now = Date.parse(checkedAt) + 5 * 60_000;
  const r = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true });
  assert.equal(r.ok, true, r.error);
  assert.match(r.note, /1 of them records published late/);
  const after = w.remote("main");
  assert.deepEqual(after.unreviewed.filter((u) => u.kind === "late_publish").map((u) => `${u.stream}#${u.seq}`), ["ledger#1"]);
  // A by-hand request on a restart is checked too: nothing waits at ledger#2.
  w.remove("main");
  const bad = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true, checkOptions: { acknowledge: [{ stream: "ledger", seq: 2 }] } });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /nothing was recorded/);
});

test("round 21: a stream missing from the anchors is fixed by acknowledging it, not by a restart", () => {
  assert.equal(RESTARTABLE.includes("UNANCHORED_STREAM"), false);
  for (const r of ["NO_ANCHORS_FILE", "BAD_ANCHORS_FILE", "CUSTODY_ROLLED_BACK", "CHECK_FAILED"]) assert.ok(RESTARTABLE.includes(r), r);
});

test("round 21: custody periods are ordered by commit, so a file dated by a clock that ran ahead can't hide a later restart", () => {
  // Newest commit first (git log order). The first period's file was
  // written by a clock a day ahead; the restart after it is dated earlier.
  const h = [
    { commit: "c3", committedAt: "2026-12-08T11:00:00Z", startedAt: "2026-12-08T11:00:00.000Z", generation: 1, heads: {} },
    { commit: "c2", committedAt: "2026-12-08T10:00:00Z", startedAt: "2026-12-09T10:00:00.000Z", generation: 3, heads: {} },
    { commit: "c1", committedAt: "2026-12-08T09:00:00Z", startedAt: "2026-12-09T10:00:00.000Z", generation: 2, heads: {} },
  ];
  const nowMs = Date.parse("2026-12-08T12:00:00Z");
  const g = historyGuard(h, { started: true, startedAt: "2026-12-08T11:00:00.000Z", generation: 1, heads: {} }, { nowMs });
  assert.equal(g.ok, true, g.detail);
  assert.deepEqual(g.periodStarts, ["2026-12-09T10:00:00.000Z", "2026-12-08T11:00:00.000Z"]);
  // Putting the older period back is refused, whatever its own date says.
  const back = historyGuard([{ commit: "c4", committedAt: "2026-12-08T11:30:00Z", startedAt: "2026-12-09T10:00:00.000Z", generation: 3, heads: {} }, ...h], { started: true, startedAt: "2026-12-09T10:00:00.000Z", generation: 3, heads: {} }, { nowMs });
  assert.equal(back.ok, false);
});

test("round 21: only a record the check reports as a reused request ID can be accepted as one", async (t) => {
  const w = await world(t);
  await w.store.append("ledger", note("a"), { requestId: "a" });
  assert.equal((await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true })).ok, true);
  const r = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", accept: { duplicates: [{ stream: "ledger", seq: 0 }], reason: "x" } });
  assert.equal(r.ok, false);
  assert.match(r.error, /doesn't reuse a request ID/);
  assert.deepEqual(w.remote("main").accepted_duplicates, []);
});

test("round 21: the custody CLI refuses unknown options and a --reason with nothing to accept, on the run page", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "r21cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = new URL("../../runner/custody.js", import.meta.url).pathname;
  const summary = join(root, "summary.md");
  const base = ["--data-dir", root, "--git", "--branch", "main", "--custody-dir", join(root, "c")];
  const run = (...extra) => spawnSync(process.execPath, [cli, ...base, ...extra], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: summary } });
  const unknown = run("--restat");
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown option\(s\): --restat/);
  assert.match(readFileSync(summary, "utf8"), /Nothing was done:.*--restat/);
  const lone = run("--reason=looked at it");
  assert.equal(lone.status, 2);
  assert.match(lone.stderr, /--reason goes with --accept-commits, --accept-duplicates or --accept-lost/);
  // The workflow checks that the pinned release knows the by-hand options.
  const wf = read(".github/workflows/custody.yml");
  assert.match(wf, /reset-check-time/);
  assert.match(wf, /unknown option/);
});

test("round 21: the arms take only the capture the capture job saved, at the capture job's time", () => {
  const wf = read(".github/workflows/forecast.yml");
  assert.match(wf, /capture_id: \$\{\{ steps\.capid\.outputs\.capture_id \}\}/);
  assert.match(wf, /node runner\/capture-id\.js --data-dir data --at "\$AT"/);
  // The capture ID is read before the anchors move past the capture.
  assert.ok(wf.indexOf("runner/capture-id.js") < wf.indexOf("Move the anchors past the capture"));
  assert.equal((wf.match(/--capture-id "\$CAPTURE_ID" --capture-ref "\$CAPTURE_REF"/g) || []).length, 2);
  assert.equal((wf.match(/CAPTURE_ID: \$\{\{ needs\.capture\.outputs\.capture_id \}\}/g) || []).length, 2);
  const arm = read("runner/run-arm.js");
  assert.match(arm, /capture\.capture_id !== wantId/);
  assert.match(arm, /referenceTime = override \? .* : captureRef \? /);
  // A check that couldn't run cleanly is tried again before the day is lost.
  assert.match(arm, /\["SYNC_FAILED", "UNPUBLISHED", "LOCK_LOST"\]\.includes\(c\.reason\)/);
  const cli = new URL("../../runner/capture-id.js", import.meta.url).pathname;
  assert.equal(spawnSync(process.execPath, [cli, "--data-dir", "x"], { encoding: "utf8" }).status, 2);
});

test("round 21: late-published records waiting for review fail the weekly report and the pilot", () => {
  const src = read("runner/weekly-report.js");
  assert.match(src, /u\.kind === "late_publish" \|\| u\.kind === "late_unjudged"/);
  assert.match(src, /lateWaiting: lateWaiting\.length/);
  assert.match(src, /checkedAtAhead/);
  // (pilot.test.js: a clean pilot doesn't pass while late records wait.)
});

test("round 21: Arm A's checks read braille blanks, dotted keys, Armenian and Lisu lookalikes, and more Owner phrases", () => {
  const config = JSON.parse(read("runner/config/mingstreet.json"));
  const d = keyDenier(config.arms.A.mingstreet_tools.deny_keys);
  for (const k of ["ow⠀ner", "ow.ner", "օwner", "ꓳwner"]) assert.equal(d.denies(k), true, k);
  for (const k of ["bookValuePerShare", "tangible_book_value", "sharesHeldByInstitutions"]) assert.equal(d.denies(k), false, k);
  for (const s of ["New buys paused until Friday", "You are long NVDA", "your stop is 120", "we hold AMD"]) assert.equal(d.textDenied(s), true, s);
  assert.equal(d.textDenied("Analysts expect new products next year"), false);
});
