// Round 22 audit findings: a settle check that runs late (or never) can't
// let a late forecast through unflagged; a restart after an older copy was
// put back keeps the newest warnings, and can't be combined with an
// acknowledgement; the arms use only the capture job's capture and don't
// adopt forecasts another workflow run saved; the pilot holds each day to
// the instruments its own runs recorded; what is saved from Mingstreet is
// what the model saw; the text filter reads run-together and status words.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainedStore, createFileBackend } from "../../core/shared/store/index.js";
import { registerFormat, isRegisteredFormat } from "../../core/shared/envelope.js";
import { checkAndAdvanceAnchors, SETTLE_MS } from "../../core/shared/index.js";
import { custodyCheck, readWindows, SETTLE_MARGIN_MS } from "../../runner/lib/custody.js";
import { prepareCustodyDir, anchorsPathFor } from "../../runner/lib/custody-branch.js";
import { keyDenier, withoutDeniedText, maskPath } from "../../runner/lib/forecast-run.js";
import { captureLateness } from "../../runner/lib/caps.js";
import { createUsMarketCalendar } from "../../adapters/mingstreet/calendar.js";
import { pilotDays, pilotStatus } from "../../runner/lib/pilot.js";

if (!isRegisteredFormat?.("test.r22", 1)) {
  try {
    registerFormat("test.r22", 1, () => {});
  } catch {}
}
const W = { kind: "system", id: "test" };
const note = (text) => () => ({ format: "test.r22", version: 1, body: { text }, writer: W });
const sh = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", ...a], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");

async function world(t, { clock } = {}) {
  const root = await mkdtemp(join(tmpdir(), "r22-"));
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
  const commitFile = async (branch, text, msg) => {
    await writeFile(anchorsPathFor(dir, branch), text);
    sh(dir, "add", "-A");
    sh(dir, "commit", "--quiet", "-m", msg);
    sh(dir, "push", "--quiet", "origin", "HEAD:refs/heads/custody");
  };
  const remote = (path) => JSON.parse(sh(root, "--git-dir", join(root, "tools.git"), "show", `custody:${path}`));
  return { root, store, core, dir, commitFile, remote };
}

async function windowWorld(t) {
  const base = Date.now() - 5 * 3600_000;
  const clock = { now: base };
  const w = await world(t, { clock: () => new Date(clock.now) });
  await w.store.append("ledger", note("a"), { requestId: "a" });
  assert.equal((await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true, nowMs: () => clock.now })).ok, true);
  const close = new Date(base + 30 * 60_000).toISOString();
  clock.now = base + 60_000;
  // The capture job's check opens the window.
  const opened = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", openWindow: close, nowMs: () => clock.now });
  assert.equal(opened.ok, true, opened.error);
  assert.deepEqual(w.remote("anchors/main.windows.json"), { open: [{ close }] });
  // A forecast dated inside the window.
  clock.now = Date.parse(close) - 5 * 60_000;
  await w.store.append("ledger", note("forecast"), { requestId: "f" });
  return { w, clock, close };
}

test("round 22: a check on time after the window settled closes it with no warning", async (t) => {
  const { w, clock, close } = await windowWorld(t);
  clock.now = Date.parse(close) + SETTLE_MS + 60_000;
  const r = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", nowMs: () => clock.now });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(w.remote("anchors/main.windows.json"), { open: [] });
  assert.deepEqual(w.remote("anchors/main.json").unreviewed, []);
});

test("round 22: the first check after a late or failed settle check lists the window's records for review", async (t) => {
  const { w, clock, close } = await windowWorld(t);
  // No check ran on time; an acknowledgement-style check hours later.
  clock.now = Date.parse(close) + SETTLE_MS + SETTLE_MARGIN_MS + 3 * 3600_000;
  const r = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", nowMs: () => clock.now });
  assert.equal(r.ok, true, r.error);
  assert.match(r.note, /No check ran on time after the commit window/);
  const file = w.remote("anchors/main.json");
  assert.deepEqual(file.unreviewed.map((u) => `${u.stream}#${u.seq}:${u.kind}`), ["ledger#1:late_unjudged"]);
  assert.deepEqual(w.remote("anchors/main.windows.json"), { open: [] });
  // The file stays one the core reads, and the warning stays until acknowledged.
  const next = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", nowMs: () => clock.now });
  assert.equal(next.ok, true, next.error);
  assert.equal(w.remote("anchors/main.json").unreviewed.length, 1);
  assert.deepEqual(await readWindows(anchorsPathFor(w.dir, "main")), []);
});

test("round 22: a restart after an older copy was put back keeps the newest version's warnings; it can't be combined with an acknowledgement", async (t) => {
  const w = await world(t);
  await w.store.append("ledger", note("a"), { requestId: "a" });
  assert.equal((await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true })).ok, true);
  const old = await readFile(anchorsPathFor(w.dir, "main"), "utf8");
  assert.equal((await custodyCheck(w.core, { dir: w.dir, dataBranch: "main" })).ok, true);
  const cur = w.remote("anchors/main.json");
  await w.commitFile("main", JSON.stringify({ ...cur, generation: cur.generation + 1, unreviewed: [{ stream: "ledger", seq: 0, kind: "late_publish", detail: "test" }] }) + "\n", "a warning");
  await w.commitFile("main", old, "put an older copy back");
  const failed = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main" });
  assert.equal(failed.reason, "CUSTODY_ROLLED_BACK");
  const both = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true, checkOptions: { acknowledge: [{ stream: "ledger", seq: 0 }] } });
  assert.equal(both.ok, false);
  assert.match(both.error, /can't be combined with a restart/);
  const r = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(w.remote("anchors/main.json").unreviewed.map((u) => `${u.stream}#${u.seq}`), ["ledger#0"]);
});

test("round 22: the arms use only the capture job's capture and adopt only their own workflow run's forecasts", () => {
  const arm = read("runner/run-arm.js");
  assert.match(arm, /if \(mode !== "dry" && \(!wantCaptureId \|\| !captureRef\)\) return emptyResult\("failed_no_capture"/);
  assert.match(arm, /forecastsByOrigin\(\{ date, arm, workflowRun: process\.env\.GITHUB_RUN_ID \|\| null \}\)/);
  assert.equal((arm.match(/foreignAlarm\(foreignHere/g) || []).length, 2);
  assert.match(read("runner/lib/core.js"), /String\(wr \?\? ""\) === String\(workflowRun \?\? ""\)/);
  // A capture saved well before the reference time is refused.
  const ref = Date.parse("2030-01-01T15:15:00Z");
  assert.match(captureLateness({ capture_id: "x", saved_at: "2030-01-01T14:15:00Z" }, ref), /before the reference time/);
  assert.equal(captureLateness({ capture_id: "x", saved_at: "2030-01-01T15:14:00Z" }, ref), null);
  // The capture job passes no ID when its checkout holds more than one capture for its time.
  assert.match(read("runner/capture-id.js"), /if \(caps\.length !== 1\)/);
  // The capture job's second check opens the window; the arms' checks do too.
  const wf = read(".github/workflows/forecast.yml");
  assert.match(wf, /--custody-dir custody \$\{CLOSE:\+--window-close "\$CLOSE"\}/);
  assert.match(arm, /openWindow: typeof args\["window-close"\] === "string"/);
});

test("round 22: the weekly report fails on late records since the last check and on windows never settled", () => {
  const src = read("runner/weekly-report.js");
  assert.match(src, /await lateSince\(core\.store, \{ heads: headSeqs\(ownCurrent\.heads\), checkedAt: ownCurrent\.checkedAt, attempts: ownCurrent\.attempts \|\| \[\] \}/);
  assert.match(src, /Date\.parse\(w\.close\) \+ SETTLE_MS \+ SETTLE_MARGIN_MS < now\.getTime\(\)/);
  assert.match(src, /lateWaiting: lateWaiting\.length \+ lateSinceCheck\.length \+ overdueWindows\.length \+ attemptProblems\.length, runs, receipts/);
});

test("round 22: the pilot holds each day to the instruments its own runs recorded, and counts only forecasts its runs vouch for", () => {
  const calendar = createUsMarketCalendar();
  const days = pilotDays(calendar, "2026-12-21");
  const now = new Date("2027-02-01T00:00:00Z");
  const view = (arm, subject, date, run, extra = {}) => {
    const reference_time = new Date(Date.parse(`${date}T15:15:00Z`)).toISOString();
    const h = calendar.horizonEnd(reference_time, 1);
    return { forecast_id: `${arm}-${subject}-${date}`, arm, run, status: "settled", labels: [], original: { written_at: `${date}T15:20:00.000Z`, body: { subject, reference_time, horizon_trading_days: 1 } }, settlement: { written_at: new Date(Date.parse(h.end) + 3600_000).toISOString() }, ...extra };
  };
  const runs = days.flatMap((d) => ["A", "B"].map((arm) => ({ run_id: `${arm}-${d}`, arm, date: d, trigger: { mode: "live" }, details_start: { deadline: `${d}T15:30:00.000Z`, instruments: ["TSTA", "TSTB"] }, details_end: { instruments: ["TSTA", "TSTB"], write_alarms: [], mingstreet_calls_total: 3, mingstreet_calls_failed: 0 } })));
  const all = days.flatMap((d) => ["A", "B"].flatMap((arm) => ["TSTA", "TSTB"].map((s) => view(arm, s, d, `${arm}-${d}`))));
  assert.equal(pilotStatus({ calendar, start: "2026-12-21", forecasts: all, instruments: ["TSTA", "TSTB"], now, runs }).passed, true);
  // TSTB missing on two days still fails after the list is cut to TSTA.
  const missing = all.filter((v) => !(v.arm === "B" && v.original.body.subject === "TSTB" && [days[2], days[3]].includes(v.original.body.reference_time.slice(0, 10))));
  assert.equal(pilotStatus({ calendar, start: "2026-12-21", forecasts: missing, instruments: ["TSTA"], now, runs }).passed, false);
  // Forecasts without a run record, saved after the run's deadline, from a run with a write alarm, or contaminated, don't count.
  for (const bad of [
    (v) => ({ ...v, run: "nobody" }),
    (v) => ({ ...v, original: { ...v.original, written_at: v.original.written_at.replace("15:20", "15:31") } }),
    (v) => ({ ...v, labels: ["ARM_CONTAMINATED"] }),
  ]) {
    const forged = all.map((v) => ([days[2], days[3]].includes(v.original.body.reference_time.slice(0, 10)) && v.arm === "B" ? bad(v) : v));
    assert.equal(pilotStatus({ calendar, start: "2026-12-21", forecasts: forged, instruments: ["TSTA", "TSTB"], now, runs }).passed, false);
  }
  const alarmed = runs.map((r) => (r.arm === "B" && [days[2], days[3]].includes(r.date) ? { ...r, details_end: { ...r.details_end, write_alarms: ["x"] } } : r));
  assert.equal(pilotStatus({ calendar, start: "2026-12-21", forecasts: all, instruments: ["TSTA", "TSTB"], now, runs: alarmed }).passed, false);
});

test("round 22: the text filter reads run-together phrases, invisible joiners, contractions and status words; withheld paths hide stock names", () => {
  const config = JSON.parse(read("runner/config/mingstreet.json"));
  const d = keyDenier(config.arms.A.mingstreet_tools.deny_keys);
  for (const s of ["top‍pick: NVDA", "open​book holds NVDA", "nearmiss", "yourbook", "We're long NVDA", "Open pick: NVDA call spread", "in portfolio"]) assert.equal(d.textDenied(s), true, s);
  for (const s of ["Analysts expect new products next year", "The stock trades near book value", "desktop picker"]) assert.equal(d.textDenied(s), false, s);
  const withheld = [];
  const out = withoutDeniedText({ rows: [{ symbol: "NVDA", status: "held" }, { symbol: "AMD", status: "active", flags: ["IN_PORTFOLIO", "earnings"] }] }, d, withheld, "", "get_stock");
  assert.deepEqual(out, { rows: [{ symbol: "NVDA" }, { symbol: "AMD", status: "active", flags: ["earnings"] }] });
  for (const k of ["commercialPaper", "tradePayables", "ownerEarnings"]) assert.equal(d.denies(k), false, k);
  assert.equal(maskPath("results.by_symbol.NVDA.held_by", d), "results.*.*.held_by");
  for (const k of ["nvda", "^VIX", "BTC-USD", "NVIDIA Corp"]) assert.equal(maskPath(`results.${k}.picks`, d), "results.*.picks");
  assert.equal(maskPath("results.data.price", d), "results.*.price");
  assert.equal(maskPath("results.price", d), "results.price");
});

test("round 22: Mingstreet responses are saved as the model saw them, with the raw body's hash only", () => {
  const src = read("runner/lib/forecast-run.js");
  assert.match(src, /raw_sha256:/);
  assert.match(src, /await save\(text\);/);
  assert.doesNotMatch(src, /saveBlob\(r\.text\)/);
});
