// Round 23 audit findings: each job's own writes get a receipt on the
// custody branch, and only receipted forecasts and settlements count; the
// arms read exactly the capture record the capture job saved; the day's
// commit window is recorded before any check, even a refused one, and
// closes only on a check that covers it; refused-check evidence survives a
// restart and is dropped only by hand; Arm A's filter drops Owner text
// silently and checks Mingstreet links and notices; Arm B must block
// Mingstreet.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainedStore, createFileBackend } from "../../core/shared/store/index.js";
import { registerFormat, isRegisteredFormat } from "../../core/shared/envelope.js";
import { checkAndAdvanceAnchors, SETTLE_MS } from "../../core/shared/index.js";
import { custodyCheck, lateSince } from "../../runner/lib/custody.js";
import { prepareCustodyDir, anchorsPathFor } from "../../runner/lib/custody-branch.js";
import { addReceipt, readReceipts, receiptEntry } from "../../runner/lib/receipts.js";
import { keyDenier, withoutDeniedText } from "../../runner/lib/forecast-run.js";
import { refTimeProblem, QUOTE_FRESHNESS_MAX_S } from "../../runner/lib/schedule.js";
import { createUsMarketCalendar } from "../../adapters/mingstreet/calendar.js";
import { pilotDays, pilotStatus } from "../../runner/lib/pilot.js";

if (!isRegisteredFormat?.("test.r23", 1)) {
  try {
    registerFormat("test.r23", 1, () => {});
  } catch {}
}
const W = { kind: "system", id: "test" };
const note = (text) => () => ({ format: "test.r23", version: 1, body: { text }, writer: W });
const sh = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", ...a], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const FP = (c) => `sha256:${c.repeat(64)}`;

async function world(t, { clock } = {}) {
  const root = await mkdtemp(join(tmpdir(), "r23-"));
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

test("round 23: receipts are pushed to the custody branch and read back; only a job's own records get one", async (t) => {
  const w = await world(t);
  assert.equal(receiptEntry({ created: true, record: { stream: "ledger", seq: 3, fingerprint: FP("a") } }, "forecast").seq, 3);
  assert.equal(receiptEntry({ created: false, record: { stream: "ledger", seq: 3, fingerprint: FP("a") } }, "forecast"), null);
  assert.equal(receiptEntry({ created: false, foreign: false, mismatch: false, record: { stream: "ledger", seq: 3, fingerprint: FP("a") } }, "forecast", { ownRetry: true }).seq, 3);
  assert.equal(receiptEntry({ created: true, foreign: true, record: { stream: "ledger", seq: 3, fingerprint: FP("a") } }, "forecast"), null);
  const r1 = await addReceipt({ dir: w.dir, dataBranch: "main", date: "2026-12-08", receipt: { job: "arm-a", arm: "A", run_id: "r1", records: [{ stream: "ledger", seq: 1, fingerprint: FP("b"), kind: "forecast" }] } });
  assert.equal(r1.ok, true, r1.error);
  await addReceipt({ dir: w.dir, dataBranch: "main", date: "2026-12-08", receipt: { job: "settle", records: [{ stream: "ledger", seq: 9, fingerprint: FP("c"), kind: "settlement" }, { stream: "Bad Name", seq: 1, fingerprint: FP("d") }] } });
  const back = await readReceipts(w.dir, "main");
  assert.deepEqual([...back.keys()].sort(), [FP("b"), FP("c")]);
  assert.equal(back.get(FP("b")).arm, "A");
  assert.equal(w.remote("receipts/main/2026-12-08.json").receipts.length, 2);
  assert.equal((await readReceipts(w.dir, "main", { from: "2026-12-09" })).size, 0);
});

test("round 23: the pilot counts only forecasts and settlements a receipt names", () => {
  const calendar = createUsMarketCalendar();
  const days = pilotDays(calendar, "2026-12-21");
  const now = new Date("2027-02-01T00:00:00Z");
  let n = 0;
  const fp = () => `sha256:${(++n).toString(16).padStart(64, "0")}`;
  const receipts = new Map();
  const runs = [];
  const all = [];
  for (const d of days) {
    for (const arm of ["A", "B"]) {
      runs.push({ run_id: `${arm}-${d}`, arm, date: d, trigger: { mode: "live" }, details_start: { deadline: `${d}T15:30:00.000Z`, instruments: ["TSTA"] }, details_end: { write_alarms: [], mingstreet_calls_total: 3, mingstreet_calls_failed: 0 } });
      const reference_time = `${d}T15:15:00.000Z`;
      const h = calendar.horizonEnd(reference_time, 1);
      const f = { fingerprint: fp(), written_at: `${d}T15:20:00.000Z`, body: { subject: "TSTA", reference_time, horizon_trading_days: 1 } };
      const s = { fingerprint: fp(), written_at: new Date(Date.parse(h.end) + 3600_000).toISOString() };
      receipts.set(f.fingerprint, { kind: "forecast", arm, run_id: `${arm}-${d}`, job: `arm-${arm.toLowerCase()}` });
      receipts.set(fp(), { kind: "run_start", arm, run_id: `${arm}-${d}`, job: `arm-${arm.toLowerCase()}` });
      receipts.set(fp(), { kind: "run_end", arm, run_id: `${arm}-${d}`, job: `arm-${arm.toLowerCase()}` });
      receipts.set(s.fingerprint, { kind: "settlement", job: "settle" });
      all.push({ forecast_id: `${arm}-${d}`, arm, run: `${arm}-${d}`, status: "settled", labels: [], original: f, settlement: s });
    }
  }
  const base = { calendar, start: "2026-12-21", instruments: ["TSTA"], now, runs };
  assert.equal(pilotStatus({ ...base, forecasts: all, receipts }).passed, true);
  // Two days' Arm B forecasts with no receipt (written by someone else): not passed.
  const forged = all.map((v) => (v.arm === "B" && [days[1], days[2]].some((d) => v.run.endsWith(d)) ? { ...v, original: { ...v.original, fingerprint: fp() } } : v));
  assert.equal(pilotStatus({ ...base, forecasts: forged, receipts }).passed, false);
  // A forecast receipted by the other arm doesn't count either.
  const swapped = new Map([...receipts].map(([k, v]) => [k, v.kind === "forecast" && v.arm === "B" && [days[1], days[2]].some((d) => v.run_id.endsWith(d)) ? { ...v, arm: "A" } : v]));
  assert.equal(pilotStatus({ ...base, forecasts: all, receipts: swapped }).passed, false);
  // Settlements nobody receipted aren't on time.
  const unsettled = new Map([...receipts].filter(([, v]) => v.kind !== "settlement"));
  const st = pilotStatus({ ...base, forecasts: all, receipts: unsettled });
  assert.equal(st.settled_on_time, 0);
  assert.equal(st.passed, false);
});

test("round 23: the day's window is recorded even by a refused check, and closes only on a check that covers it", async (t) => {
  const base = Date.now() - 5 * 3600_000;
  const clock = { now: base };
  const w = await world(t, { clock: () => new Date(clock.now) });
  await w.store.append("ledger", note("a"), { requestId: "a" });
  assert.equal((await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true })).ok, true);
  // A stream back-dated before the anchored record: every check refuses it.
  clock.now = base - 3600_000;
  await w.store.append("x", note("old"), { requestId: "x0" });
  clock.now = base + 60_000;
  const close = new Date(base + 30 * 60_000).toISOString();
  const refused = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", openWindow: close });
  assert.equal(refused.ok, false);
  assert.deepEqual(w.remote("anchors/main.windows.json"), { open: [{ close }] });
  // Acknowledged; a passing check soon after the close (not yet covering it) leaves it open.
  clock.now = Date.parse(close) + 60_000;
  const early = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", checkOptions: { acknowledgeStreams: ["x"] } });
  assert.equal(early.ok, true, early.error);
  assert.deepEqual(w.remote("anchors/main.windows.json"), { open: [{ close }] });
  clock.now = Date.parse(close) + SETTLE_MS + 60_000;
  assert.equal((await custodyCheck(w.core, { dir: w.dir, dataBranch: "main" })).ok, true);
  assert.deepEqual(w.remote("anchors/main.windows.json"), { open: [] });
});

test("round 23: a restart lists records a refused check would have judged late, and anchored records now gone; it never drops refused-check evidence", async (t) => {
  const w = await world(t);
  for (const k of ["a", "b"]) await w.store.append("ledger", note(k), { requestId: k });
  assert.equal((await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true })).ok, true);
  const cur = w.remote("anchors/main.json");
  // The anchors claim a record ledger#5 that isn't there.
  await w.commitFile("main", JSON.stringify({ ...cur, generation: cur.generation + 1, heads: { ledger: { seq: 5, fingerprint: FP("e") } } }) + "\n", "anchors past the end");
  const failed = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main" });
  assert.equal(failed.ok, false);
  const r = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true });
  assert.equal(r.ok, true, r.error);
  assert.ok(w.remote("anchors/main.json").unreviewed.some((u) => u.kind === "lost_before_restart" && u.seq === 5));
  // A restart can't be combined with dropping attempts.
  const drop = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true, checkOptions: { dropAttempts: true } });
  assert.match(drop.error, /can't be combined with a restart/);
  // Nothing to drop is refused.
  const none = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", checkOptions: { dropAttempts: true } });
  assert.match(none.error, /no refused-check evidence to drop/);
});

test("round 23: lateSince judges records against refused checks too", async (t) => {
  let now = Date.now() - 3 * 3600_000;
  const store = new ChainedStore(createFileBackend({ dir: (await mkdtemp(join(tmpdir(), "r23l-"))) }), { clock: () => new Date(now) });
  await store.append("ledger", note("a"), { requestId: "a" });
  const checkedAt = new Date(now).toISOString();
  now += 3600_000;
  // Dated after the last check, but more than SETTLE_MS before a refused check that didn't see it.
  await store.append("ledger", note("b"), { requestId: "b" });
  const attempt = { at: new Date(now + SETTLE_MS + 60_000).toISOString(), heads: {} };
  assert.deepEqual((await lateSince(store, { heads: { ledger: 0 }, checkedAt })).map((u) => u.seq), []);
  assert.deepEqual((await lateSince(store, { heads: { ledger: 0 }, checkedAt, attempts: [attempt] })).map((u) => `${u.seq}:${u.kind}`), ["1:late_publish"]);
  // A refused check that saw it doesn't make it late; a partial one sends it to review.
  const rec = await store.get("ledger", 1);
  assert.deepEqual(await lateSince(store, { heads: { ledger: 0 }, checkedAt, attempts: [{ ...attempt, heads: { ledger: { seq: 1, fingerprint: rec.fingerprint } } }] }), []);
  assert.deepEqual((await lateSince(store, { heads: { ledger: 0 }, checkedAt, attempts: [{ ...attempt, partial: "too many" }] })).map((u) => u.kind), ["late_unjudged"]);
});

test("round 23: the custody CLI and workflow offer drop attempts, never with restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "r23cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = new URL("../../runner/custody.js", import.meta.url).pathname;
  const out = spawnSync(process.execPath, [cli, "--data-dir", root, "--git", "--branch", "main", "--custody-dir", join(root, "c"), "--restart", "--drop-attempts"], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
  assert.equal(out.status, 2);
  assert.match(out.stderr, /can't be combined with --restart/);
  const wf = read(".github/workflows/custody.yml");
  assert.match(wf, /drop_attempts:/);
  assert.match(wf, /\[ -n "\$DROP" \] && ARGS\+=\(--drop-attempts\)/);
  assert.match(read("runner/custody.js"), /attempt_head_lost\|attempt_partial/);
});

test("round 23: the workflow records the window before the first check, counts records before the capture, and passes the capture record", () => {
  const wf = read(".github/workflows/forecast.yml");
  const i = (s) => wf.indexOf(s);
  assert.ok(i("id: window") < i("name: Check the anchors") && i("name: Check the anchors") < i("name: Count the records before the capture") && i("name: Count the records before the capture") < i("name: Reference capture"));
  assert.match(wf, /--custody-dir custody \$\{CLOSE:\+--window-close "\$CLOSE"\} && grep -q '\^custody_ok=true'/);
  assert.match(wf, /capture-id\.js --data-dir data --at "\$AT" --since "\$LEN" --line capture-line\.json --custody-dir custody/);
  assert.equal((wf.match(/--capture-seq "\$CAPTURE_SEQ" --capture-fp "\$CAPTURE_FP"/g) || []).length, 2);
  const settle = wf.slice(i("  settle-check:"));
  assert.match(settle, /timeout-minutes: 80/);
  const arm = read("runner/run-arm.js");
  assert.match(arm, /core\.captureRecord\(\{ seq: capSeq, fingerprint: capFp/);
  assert.match(arm, /the capture job passed no capture record/);
  assert.match(read("runner/lib/core.js"), /if \(rec\.fingerprint !== fingerprint\)/);
  assert.match(read("runner/capture-id.js"), /if \(caps\.length !== 1\)/);
  // Arms and settle save receipts; a run record someone else wrote is an alarm.
  assert.match(arm, /saveReceipt\(\{ dir: custodyDirReady/);
  assert.match(arm, /runRecordAlarm = `the \$\{kind/);
  assert.match(read("runner/settle.js"), /job: "settle"/);
  assert.match(read("runner/weekly-report.js"), /Pilot: \$\{pilot\.passed === true/);
});

test("round 23: reference time and quote freshness are held to the schedule", () => {
  assert.equal(refTimeProblem("10:15"), null);
  for (const bad of ["10:35", "09:30", "10:21", "1015", null]) assert.ok(refTimeProblem(bad), String(bad));
  assert.equal(QUOTE_FRESHNESS_MAX_S, 120);
  assert.match(read("runner/run-arm.js"), /Math\.min\(Number\(config\.freshness_seconds\?\.quote \?\? 60\) \|\| 60, QUOTE_FRESHNESS_MAX_S\)/);
});

test("round 23: Arm A's filter drops Owner text without a marker, reads Mingstreet links and notices, and keeps broker warnings", () => {
  const config = JSON.parse(read("runner/config/mingstreet.json"));
  const d = keyDenier(config.arms.A.mingstreet_tools.deny_keys);
  const withheld = [];
  const out = withoutDeniedText(
    {
      by_symbol: [
        { symbol: "NVDA", company_events: ["Owner position opened 12/03", "earnings 12/10"], why: "Already owned", link: "https://mingstreet.app/?tab=picks&symbol=NVDA" },
        { symbol: "AMD", company_events: ["Dividend 12/12"], why: "Cheap vs peers", link: "https://www.sec.gov/cgi-bin/browse-edgar?owner=include" },
      ],
      notice: "CONTROLS_ACTIVE: paper book stale",
      limitations: ["Yahoo bids and asks can be stale or zero; check your broker before trading"],
    },
    d,
    withheld,
    "",
    "get_event_risk",
  );
  assert.deepEqual(out.by_symbol[0], { symbol: "NVDA", company_events: ["earnings 12/10"] });
  assert.deepEqual(out.by_symbol[1], { symbol: "AMD", company_events: ["Dividend 12/12"], why: "Cheap vs peers", link: "https://www.sec.gov/cgi-bin/browse-edgar?owner=include" });
  assert.equal("notice" in out, false);
  assert.equal(out.limitations.length, 1);
  assert.ok(!JSON.stringify(out).includes("[withheld]"));
  // value_stock's book-value label stays.
  assert.deepEqual(withoutDeniedText({ results: { methods: { book: { label: "Book value" } } } }, d, [], "", "value_stock"), { results: { methods: { book: { label: "Book value" } } } });
  // Only a count of withheld text goes in the run record.
  assert.match(read("runner/lib/forecast-run.js"), /call\.withheld_text = withheld\.length - keyPaths\.length/);
});

test("round 23: Arm B refuses to run unless its web tools block Mingstreet", () => {
  const src = read("runner/lib/forecast-run.js");
  assert.match(src, /Arm B's \$\{open\.map\(\(t\) => t\.name\)\.join\(", "\)\} don't block Mingstreet/);
  const config = JSON.parse(read("runner/config/mingstreet.json"));
  assert.ok(config.arms.B.blocked_domains.includes("mingstreet.app"));
});
