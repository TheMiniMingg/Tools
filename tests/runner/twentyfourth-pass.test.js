// Round 24 audit findings: "drop attempts" reaches the tamper check; every
// check fails when a receipted record is missing or different (anchored yet
// or not), until a person restores it or accepts it as lost; a restart turns
// refused-check evidence into warnings instead of dropping it; the pilot
// holds only counted forecasts to settlement and trusts only receipted run
// records; Arm A's filter reads mixed case, run-together Owner words, notes
// about the Owner's trading, status-like keys and short values, relative
// links and masks every middle path segment; Arm B also blocks the
// configured Mingstreet host.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainedStore, createFileBackend } from "../../core/shared/store/index.js";
import { registerFormat, isRegisteredFormat } from "../../core/shared/envelope.js";
import { checkCustody } from "../../runner/lib/core.js";
import { custodyCheck } from "../../runner/lib/custody.js";
import { prepareCustodyDir, anchorsPathFor } from "../../runner/lib/custody-branch.js";
import { addReceipt, receiptProblems } from "../../runner/lib/receipts.js";
import { keyDenier, withoutDeniedText, withoutWarnings, maskPath } from "../../runner/lib/forecast-run.js";
import { createUsMarketCalendar } from "../../adapters/mingstreet/calendar.js";
import { pilotDays, pilotStatus } from "../../runner/lib/pilot.js";

if (!isRegisteredFormat?.("test.r24", 1)) {
  try {
    registerFormat("test.r24", 1, () => {});
  } catch {}
}
const W = { kind: "system", id: "test" };
const note = (text) => () => ({ format: "test.r24", version: 1, body: { text }, writer: W });
const sh = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", ...a], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const config = JSON.parse(read("runner/config/mingstreet.json"));
const deny = keyDenier(config.arms.A.mingstreet_tools.deny_keys);

async function world(t) {
  const root = await mkdtemp(join(tmpdir(), "r24-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  sh(root, "init", "--quiet", "--bare", "-b", "main", "tools.git");
  sh(root, "clone", "--quiet", join(root, "tools.git"), "seed");
  await writeFile(join(root, "seed", "README.md"), "t\n");
  sh(join(root, "seed"), "add", ".");
  sh(join(root, "seed"), "commit", "--quiet", "-m", "init");
  sh(join(root, "seed"), "push", "--quiet", "origin", "HEAD:refs/heads/main");
  sh(root, "clone", "--quiet", "--depth", "1", `file://${join(root, "tools.git")}`, "tools");
  const dataDir = join(root, "data");
  const w = { root, dataDir };
  // The real option handling (runner/lib/core.js), on a real store; a fresh
  // store after a record is removed by hand.
  w.open = () => {
    w.store = new ChainedStore(createFileBackend({ dir: dataDir }));
    w.core = { store: w.store, custody: (file, o = {}) => checkCustody(w.store, file, o) };
  };
  w.open();
  w.dir = await prepareCustodyDir({ repo: join(root, "tools"), dir: join(root, "c") });
  w.removeRecord = async (stream, seq) => {
    const base = join(dataDir, "streams", stream);
    for (const shard of await readdir(base)) {
      const name = `${String(seq).padStart(8, "0")}.json`;
      if ((await readdir(join(base, shard))).includes(name)) {
        await rm(join(base, shard, name));
        w.open();
        return;
      }
    }
    throw new Error(`no ${stream}#${seq}`);
  };
  return w;
}

test("round 24: drop attempts reaches the tamper check through the runner's own option handling", async (t) => {
  const w = await world(t);
  await w.store.append("ledger", note("a"), { requestId: "a" });
  assert.equal((await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true })).ok, true);
  // Evidence that a refused check once saw ledger#3, which is gone.
  const file = anchorsPathFor(w.dir, "main");
  const cur = JSON.parse(await readFile(file, "utf8"));
  cur.attempts = [{ at: new Date(Date.now() - 3600_000).toISOString(), heads: { ledger: { seq: 3, fingerprint: `sha256:${"e".repeat(64)}` } } }];
  cur.generation += 1;
  await writeFile(file, JSON.stringify(cur));
  sh(w.dir, "add", "-A");
  sh(w.dir, "commit", "--quiet", "-m", "attempt");
  sh(w.dir, "push", "--quiet", "origin", "HEAD:refs/heads/custody");
  const refused = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main" });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /attempt_head_lost/);
  const dropped = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", checkOptions: { dropAttempts: true } });
  assert.equal(dropped.ok, true, dropped.error);
  assert.equal((await custodyCheck(w.core, { dir: w.dir, dataBranch: "main" })).ok, true);
  assert.match(read("runner/lib/core.js"), /dropAttempts === true \? \{ dropAttempts: true \}/);
});

test("round 24: a receipted record removed before any check anchored it fails every check, a restart included, until accepted as lost", async (t) => {
  const w = await world(t);
  await w.store.append("ledger", note("a"), { requestId: "a" });
  assert.equal((await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true })).ok, true);
  // An arm writes two forecasts and receipts them; nothing anchors them yet.
  const r1 = await w.store.append("ledger", note("f1"), { requestId: "f1" });
  const r2 = await w.store.append("ledger", note("f2"), { requestId: "f2" });
  const date = "2030-01-02";
  const rc = await addReceipt({ dir: w.dir, dataBranch: "main", date, receipt: { job: "arm-a", arm: "A", run_id: "x", records: [r1, r2].map((r) => ({ stream: "ledger", seq: r.seq ?? r.record.seq, fingerprint: r.fingerprint ?? r.record.fingerprint, kind: "forecast" })) } });
  assert.equal(rc.ok, true, rc.error);
  // The data repository loses the last forecast (a rewind): the anchors never
  // named it, so only the receipt shows it.
  const seq2 = r2.seq ?? r2.record.seq;
  await w.removeRecord("ledger", seq2);
  assert.equal((await receiptProblems(w.store, w.dir, "main")).length, 1);
  const c = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main" });
  assert.equal(c.ok, false);
  assert.equal(c.reason, "RECEIPTED_RECORD_LOST");
  assert.match(c.error, new RegExp(`ledger#${seq2}`));
  const re = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", restart: true });
  assert.equal(re.ok, false);
  assert.equal(re.reason, "RECEIPTED_RECORD_LOST");
  // Accepting a record that isn't lost is refused; the lost one, with a reason, clears it.
  const wrong = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", acceptLost: { entries: [{ stream: "ledger", seq: 1 }], reason: "x" } });
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /nothing to accept/);
  const ok = await custodyCheck(w.core, { dir: w.dir, dataBranch: "main", acceptLost: { entries: [{ stream: "ledger", seq: seq2 }], reason: "rewound by mistake; checked" } });
  assert.equal(ok.ok, true, ok.error);
  // Recorded on the custody branch, with the reason.
  const lost = JSON.parse(sh(w.root, "--git-dir", join(w.root, "tools.git"), "show", "custody:receipts/main/lost.json"));
  assert.equal(lost.lost[0].seq, seq2);
  assert.match(lost.lost[0].reason, /rewound/);
  // The CLI and workflow carry the option.
  assert.match(read("runner/custody.js"), /"accept-lost"/);
  assert.match(read(".github/workflows/custody.yml"), /--accept-lost=\$LOST/);
});

test("round 24: an arm anchors its own writes, stops under a run record someone else wrote, and receipts only records that reached the data repository", () => {
  const src = read("runner/run-arm.js");
  assert.match(src, /checkWithRetryAfter = \(\) => checkWithRetry\(`Arm \$\{arm\}'s writes`\)/);
  assert.match(src, /if \(runRecordAlarm\) throw new Error\(runRecordAlarm\);/);
  // The alarm is in the end record's write_alarms.
  assert.match(src, /result\.write_alarms = \[\.\.\.\(result\.write_alarms \|\| \[\]\), runRecordAlarm\];\n[\s\S]*?end = await core\.ledger\.finishRun\(runId, endArgs\)/);
  assert.match(src, /if \(rec && rec\.fingerprint === e\.fingerprint\) present\.push\(e\);/);
  assert.match(read("runner/settle.js"), /if \(!published && settleReceipts\.length\)/);
});

test("round 24: the pilot holds only counted forecasts to settlement and trusts only receipted run records", () => {
  const calendar = createUsMarketCalendar();
  const days = pilotDays(calendar, "2026-12-21");
  const now = new Date("2027-02-01T00:00:00Z");
  let n = 0;
  const fp = () => `sha256:${(++n).toString(16).padStart(64, "0")}`;
  const receipts = new Map();
  const runs = [];
  const all = [];
  for (const [i, d] of days.entries()) {
    for (const arm of ["A", "B"]) {
      const job = `arm-${arm.toLowerCase()}`;
      runs.push({ run_id: `${arm}-${d}`, arm, date: d, trigger: { mode: "live" }, details_start: { deadline: `${d}T15:30:00.000Z`, instruments: ["TSTA"] }, details_end: { write_alarms: [], mingstreet_calls_total: 3, mingstreet_calls_failed: 0 } });
      receipts.set(fp(), { kind: "run_start", arm, run_id: `${arm}-${d}`, job });
      receipts.set(fp(), { kind: "run_end", arm, run_id: `${arm}-${d}`, job });
      const reference_time = `${d}T15:15:00.000Z`;
      const h = calendar.horizonEnd(reference_time, 1);
      const f = { fingerprint: fp(), written_at: `${d}T15:20:00.000Z`, body: { subject: "TSTA", reference_time, horizon_trading_days: 1 } };
      // Two of 40 settled late: 95% exactly.
      const late = arm === "A" && i < 2;
      const s = { fingerprint: fp(), written_at: new Date(Date.parse(h.end) + (late ? 96 : 1) * 3600_000).toISOString() };
      receipts.set(f.fingerprint, { kind: "forecast", arm, run_id: `${arm}-${d}`, job });
      receipts.set(s.fingerprint, { kind: "settlement", job: "settle" });
      all.push({ forecast_id: `${arm}-${d}`, arm, run: `${arm}-${d}`, status: "settled", labels: [], original: f, settlement: s });
    }
  }
  const base = { calendar, start: "2026-12-21", instruments: ["TSTA"], now, runs, receipts };
  const one = pilotStatus({ ...base, forecasts: all });
  assert.equal(one.share_settled_on_time, 0.95);
  // A third late one fails it...
  const worse = all.map((v, i) => (i === 10 ? { ...v, settlement: { ...v.settlement, written_at: "2027-01-30T00:00:00.000Z" } } : v));
  assert.equal(pilotStatus({ ...base, forecasts: worse }).checks.settled_on_time_95, false);
  // ...and forged forecasts settled on time (their settlements receipted by
  // the settle job, which settles whatever it finds) can't pad the share.
  const forged = Array.from({ length: 40 }, (_, i) => {
    const d = days[i % 20];
    const reference_time = `${d}T15:15:00.000Z`;
    const h = calendar.horizonEnd(reference_time, 1);
    const s = { fingerprint: fp(), written_at: new Date(Date.parse(h.end) + 3600_000).toISOString() };
    receipts.set(s.fingerprint, { kind: "settlement", job: "settle" });
    return { forecast_id: `F${i}`, arm: "B", run: `B-${d}`, status: "settled", labels: ["LATE"], original: { fingerprint: fp(), written_at: `${d}T15:21:00.000Z`, body: { subject: "TSTA", reference_time, horizon_trading_days: 1 } }, settlement: s };
  });
  const padded = pilotStatus({ ...base, forecasts: [...worse, ...forged] });
  assert.equal(padded.checks.settled_on_time_95, false);
  assert.equal(padded.due, 40);
  // A forged forecast with a far horizon, or one never settled, can't hold
  // the verdict open or fail the "explained" check.
  const far = { ...forged[0], forecast_id: "FAR", labels: [], status: "open", settlement: null, original: { ...forged[0].original, fingerprint: fp(), body: { ...forged[0].original.body, horizon_trading_days: 500 } } };
  const s2 = pilotStatus({ ...base, forecasts: [...all, far] });
  assert.equal(s2.finished, true);
  assert.equal(s2.checks.every_unsettled_explained, true);
  // A run record nobody receipted can't add an instrument to a day.
  const fake = { run_id: "B-forged", arm: "B", date: days[3], trigger: { mode: "live" }, details_start: { deadline: `${days[3]}T15:30:00.000Z`, instruments: ["TSTA", "XTRA"] }, details_end: { write_alarms: [] } };
  assert.deepEqual(pilotStatus({ ...base, runs: [...runs, fake], forecasts: all }).days_missed, []);
  // A run whose end record isn't receipted (someone else's) doesn't count.
  const noEnd = new Map([...receipts].filter(([, v]) => !(v.kind === "run_end" && v.run_id === `B-${days[4]}`)));
  assert.deepEqual(pilotStatus({ ...base, receipts: noEnd, forecasts: all }).days_missed, [days[4]]);
});

test("round 24: Arm A's filter reads mixed case, run-together Owner words, trading notices, status-like keys and short values", () => {
  for (const s of ["oWner", "tOp PiCkS", "HeLd By", "pApEr bOoK", "ownerpicks", "ownerbook: NVDA", "Engine A currently holds NVDA", "Your NVDA calls are up 40%", "You are up 12% on NVDA", "NVDA position: long 5 calls", "book net long", "engines currently hold NVDA"]) assert.equal(deny.textDenied(s), true, s);
  for (const s of ["Institutional ownership rose", "Search engine share grew", "Shares rose 3% after the report"]) assert.equal(deny.textDenied(s), false, s);
  const owner = ["Order filled: NVDA 5 calls at 3.20", "Trade opened on NVDA, 5 contracts", "NVDA trades: 2 open, +14%", "Stop hit on NVDA", "Exit planned for NVDA", "Entries paused", "TRADING_PAUSED: auto-trading is off", "Auto-trading is off", "NVDA is ours"];
  const ok = ["STALE_QUOTE: last trade 10:02", "13F holdings stale", "Yahoo bids and asks can be stale; check your broker before trading", "Order flow data unavailable", "Research and education only; not investment advice. No orders can be placed."];
  const out = withoutDeniedText({ warnings: [...owner, ...ok], caveat: "Stop hit on NVDA" }, deny, [], "", "get_stock");
  assert.deepEqual(out, { warnings: ok });
  // Any spelling of a dropped warning code.
  assert.deepEqual(withoutWarnings({ warnings: ["new_trades_stopped today", "New Trades Stopped", "TRIMMED"] }, ["NEW_TRADES_STOPPED"]), { warnings: ["TRIMMED"] });
  // Status-like keys by their words, short values anywhere.
  const v = { results: { status_label: "held", statusText: "In BoOk", type: "position", source: "book", mode: "paper", origin: "paper", by_symbol: { NVDA: "held", AMD: "bullish" }, chips: ["held", "bullish"], spaced: "H E L D", sector: "Technology" } };
  assert.deepEqual(withoutDeniedText(v, deny, [], "", "compare_stocks"), { results: { by_symbol: { AMD: "bullish" }, chips: ["bullish"], sector: "Technology" } });
  // Links: a relative one is Mingstreet's own; a trailing dot doesn't make
  // Mingstreet another site; other sites get the phrase check only.
  const links = { a: "/positions/NVDA?paper=1", b: "https://mingstreet.app./top-picks", c: "https://example.com/toppicks", d: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=1&owner=include", e: "/stocks/NVDA" };
  assert.deepEqual(withoutDeniedText({ results: links }, deny, [], "", "compare_stocks"), { results: { d: links.d, e: links.e } });
  // Withheld key paths keep only the top key and the withheld key.
  for (const k of ["NVDA", "nvda", "^VIX", "BTC-USD", "NVIDIA Corp"]) assert.equal(maskPath(`results.${k}.picks`, deny), "results.*.picks");
  // No ordinary research field in the real responses is withheld.
  for (const f of readFileSync(new URL("../fixtures/mingstreet/value_stock.keys.json", import.meta.url), "utf8") ? ["value_stock", "price_strategy", "price_strategy_spread"] : []) {
    const body = JSON.parse(read(`tests/fixtures/mingstreet/${f}.keys.json`));
    const tool = f.replace(/_spread$/, "");
    const withheld = [];
    withoutDeniedText(body, deny, withheld, "", tool);
    assert.deepEqual(withheld, [], f);
  }
});

test("round 24: Arm B's web tools must block the Mingstreet host this environment uses", () => {
  const wf = read(".github/workflows/forecast.yml");
  assert.match(wf, /mcp_host: \$\{\{ steps\.mcphost\.outputs\.host \}\}/);
  assert.match(wf, /ARM_B_BLOCK_HOST: \$\{\{ needs\.capture\.outputs\.mcp_host \}\}/);
  assert.match(read("runner/lib/forecast-run.js"), /process\.env\.ARM_B_BLOCK_HOST \? `https:\/\/\$\{process\.env\.ARM_B_BLOCK_HOST\}\/` : null/);
});
