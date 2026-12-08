// Wiring the runner to core's Inspector (docs/INTERFACES.md, 3): the
// capture job reads the capture from the line the observer printed (seq and
// fingerprint), checked against its checkout; the runner's Inspector knows
// Mingstreet's live tools and partial responses; cited values keep the
// model's own text.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../../core/shared/index.js";
import { createInspector } from "../../core/inspector/index.js";

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const CLI = new URL("../../runner/capture-id.js", import.meta.url).pathname;
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", ...a], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
const REF = "2030-01-02T15:15:00.000Z";

async function dataRepo(t) {
  const root = await mkdtemp(join(tmpdir(), "insp-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  git(root, "init", "-q", "--bare", "-b", "main", "remote.git");
  git(root, "clone", "-q", join(root, "remote.git"), "seed");
  git(join(root, "seed"), "commit", "-q", "--allow-empty", "-m", "init");
  git(join(root, "seed"), "push", "-q", "origin", "HEAD:main");
  git(root, "clone", "-q", join(root, "remote.git"), "data");
  return { root, data: join(root, "data") };
}
const run = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: "", GITHUB_RUN_ID: "", ...env } });
const item = (subject) => ({ subject, price: 100, quote_as_of: REF, source_as_of: REF, missing: [] });

test("capture-id reads the observer's line and checks it against the checkout", async (t) => {
  const { root, data } = await dataRepo(t);
  const store = await openStore({ type: "git", dir: data, author: { name: "t", email: "t@t.invalid" } });
  const insp = createInspector({ store });
  const saved = await insp.saveCapture({ captureId: `cap-${REF}`, referenceTime: REF, items: [item("TSTA")] });
  await store.flush?.();
  const rec = saved.record;
  const line = join(root, "line.json");
  await writeFile(line, `${JSON.stringify({ capture_id: rec.body.capture_id, seq: rec.seq, fingerprint: rec.fingerprint, created: true })}\n`);
  let r = run(["--data-dir", data, "--at", REF, "--since", "0", "--line", line]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`capture_seq=${rec.seq}\\ncapture_fp=${rec.fingerprint}`));
  // A line naming another fingerprint, or a capture that was there before
  // the count, gives the arms nothing.
  await writeFile(line, `${JSON.stringify({ capture_id: rec.body.capture_id, seq: rec.seq, fingerprint: `sha256:${"0".repeat(64)}`, created: true })}\n`);
  assert.equal(run(["--data-dir", data, "--at", REF, "--since", "0", "--line", line]).status, 1);
  await writeFile(line, `${JSON.stringify({ capture_id: rec.body.capture_id, seq: rec.seq, fingerprint: rec.fingerprint, created: true })}\n`);
  assert.equal(run(["--data-dir", data, "--at", REF, "--since", String(rec.seq + 1), "--line", line]).status, 1);
  // A capture already saved (created: false) counts only with this run's
  // capture receipt; without custody it never does.
  await writeFile(line, `${JSON.stringify({ capture_id: rec.body.capture_id, seq: rec.seq, fingerprint: rec.fingerprint, created: false })}\n`);
  r = run(["--data-dir", data, "--at", REF, "--since", "0", "--line", line]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /already there before this step/);
  // Another reference time, or no line at all.
  await writeFile(line, `${JSON.stringify({ capture_id: rec.body.capture_id, seq: rec.seq, fingerprint: rec.fingerprint, created: true })}\n`);
  assert.equal(run(["--data-dir", data, "--at", "2030-01-02T15:16:00.000Z", "--since", "0", "--line", line]).status, 1);
  assert.equal(run(["--data-dir", data, "--at", REF, "--since", "0", "--line", join(root, "none.json")]).status, 1);
});

test("the workflow passes the observer's line; the runner's Inspector knows live tools and partial responses; cited text is kept", () => {
  const wf = read(".github/workflows/forecast.yml");
  assert.match(wf, /observe\.js [^\n]*--slot reference[^\n]*--horizon-days "\$days" --out capture-line\.json/);
  assert.match(wf, /dry-capture\.js [^\n]*--out capture-line\.json/);
  assert.match(wf, /capture-id\.js [^\n]*--line capture-line\.json/);
  assert.match(read("runner/lib/core.js"), /createInspector\(\{ store, clock, config: fileConfig, liveTools: LIVE_TOOLS, describe: describeMingstreet \}\)/);
  assert.match(read("runner/lib/forecast-run.js"), /cited_text: x\.value\.slice\(0, 500\)/);
  assert.match(read("runner/instruments.js"), /--horizon-days/);
});

test("a pause covers the arms or the observer by its scope, and ends at its until time", async () => {
  const { activePause } = await import("../../runner/lib/settings.js");
  const now = Date.parse("2030-01-02T15:00:00Z");
  const p = (x) => ({ by: "owner", reason: "r", ...x });
  assert.ok(activePause(p({}), "arms", now));
  assert.ok(activePause(p({}), "observer", now));
  assert.ok(activePause(p({ scope: "all" }), "observer", now));
  assert.ok(activePause(p({ scope: "arms" }), "arms", now));
  assert.equal(activePause(p({ scope: "arms" }), "observer", now), null);
  assert.equal(activePause(p({ scope: "observer" }), "arms", now), null);
  assert.equal(activePause(p({ until: "2030-01-02T14:59:00Z" }), "arms", now), null);
  assert.ok(activePause(p({ until: "2030-01-02T15:01:00Z" }), "arms", now));
  assert.equal(activePause(null, "arms", now), null);
  assert.match(read("runner/run-arm.js"), /const pause = activePause\(config\.paused, "arms"\);/);
  assert.match(read("runner/settle.js"), /!activePause\(core\.settings\(\)\.paused, "arms", now\)/);
  const obs = read(".github/workflows/observe.yml");
  assert.match(obs, /paused\.js --data-dir data --for observer/);
  assert.match(obs, /name: Observe\n\s+if: steps\.gate\.outputs\.run == 'true' && steps\.pause\.outputs\.paused == 'false'/);
  assert.match(read(".github/workflows/forecast.yml"), /paused\.js --data-dir data --for arms/);
});
