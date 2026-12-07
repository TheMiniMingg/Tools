// Tests for the fifth audit round's findings.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runForecastArm, withoutWarnings, mingstreetToolDefs } from "../../runner/lib/forecast-run.js";

const ROOT = new URL("../../", import.meta.url);
const config = JSON.parse(readFileSync(new URL("runner/config/mingstreet.json", ROOT)));
// The fakes here offer only a few tools; the required-tools check has its own test.
config.arms.A.mingstreet_tools.required = [];
const pricing = JSON.parse(readFileSync(new URL("runner/config/pricing.json", ROOT)));
const usage = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const tu = (id, name, input) => ({ type: "tool_use", id, name, input });
const commitInput = (subject) => ({ subject, call: "CALL", p: 0.6, predicted_move_pct: 0.5, option: null, reasoning: "Made-up reasoning for a test forecast.", citations: [] });
const commits = () => [tu("c1", "commit_forecast", commitInput("TSTA")), tu("c2", "commit_forecast", commitInput("TSTB"))];
const reply = (content, stop = "tool_use", u = usage) => ({ id: "m", model: "claude-opus-5-5", content, stop_reason: stop, usage: u });

function ledger() {
  const saved = new Map();
  const blobs = [];
  return {
    saved,
    blobs,
    async saveBlob(text) {
      blobs.push(text);
      return `sha256:${blobs.length}`;
    },
    async commitForecast(f, { requestId }) {
      if (saved.has(requestId)) return { record: saved.get(requestId), created: false };
      const rec = { written_at: "2030-01-01T15:17:00Z", body: { forecast_id: `F${saved.size + 1}`, ...f } };
      saved.set(requestId, rec);
      return { record: rec, created: true };
    },
  };
}
function opts(over = {}) {
  return {
    arm: "B",
    config,
    pricing,
    prompts: { shared: "s", arm: "b" },
    ledger: ledger(),
    capture: { capture_id: "c", instruments: { TSTA: { price: 100 }, TSTB: { price: 50 } } },
    instruments: [
      { subject: "TSTA", reference_price: 100, option_expiry: "2030-01-02" },
      { subject: "TSTB", reference_price: 50, option_expiry: "2030-01-02" },
    ],
    referenceTime: "2030-01-01T15:15:00.000Z",
    referenceTimeEt: "2030-01-01 10:15",
    referenceDate: "2030-01-01",
    horizonDate: "2030-01-02",
    horizonEnd: "2030-01-02T21:00:00.000Z",
    horizonCloseEt: "16:00",
    capUsd: 2,
    deadlineMs: Date.parse("2030-01-01T15:30:00.000Z"),
    deadlineEt: "10:30",
    now: () => Date.parse("2030-01-01T15:16:00Z"),
    ...over,
  };
}
function mcpWith(names, calls = [], result = { as_of: "2030-01-01T15:14:00Z", results: {} }) {
  return {
    calls,
    async listTools() {
      return { ok: true, tools: names.map((name) => ({ name, description: name, inputSchema: { type: "object" } })) };
    },
    async callTool(name, args) {
      calls.push({ name, args });
      return { ok: true, result, text: JSON.stringify(result), sha256: "s", observedAt: "2030-01-01T15:16:10Z" };
    },
  };
}

test("B5-F1: get_odds_reactions runs only with an allowed view given explicitly, and alerts never reach the model", async () => {
  const calls = [];
  const bodies = [];
  let n = 0;
  const result = { as_of: "2030-01-01T15:14:00Z", results: { tests: [1], alerts: [{ tradeId: "T1", symbol: "NKE", side: "put" }] }, warnings: ["NEW_TRADES_STOPPED: owner stop", { code: "NEW_TRADES_STOPPED" }, "CHAIN_STALE"] };
  const model = {
    async createMessage(body) {
      bodies.push(structuredClone(body));
      n++;
      if (n === 1)
        return reply([
          tu("t1", "mingstreet__get_odds_reactions", {}),
          tu("t2", "mingstreet__get_odds_reactions", { view: "summary" }),
          tu("t3", "mingstreet__get_odds_reactions", { view: "TESTS" }),
          tu("t4", "mingstreet__get_odds_reactions", { view: "tests" }),
        ]);
      return reply(commits());
    },
  };
  await runForecastArm(opts({ arm: "A", mcp: mcpWith(["get_odds_reactions"], calls, result), anthropic: model }));
  assert.deepEqual(calls.map((c) => c.args.view), ["tests"]);
  const sent = JSON.stringify(bodies[1].messages.at(-1));
  assert.ok(!sent.includes("NKE") && !sent.includes("tradeId"), sent);
  assert.ok(!sent.includes("NEW_TRADES_STOPPED"), sent);
  assert.ok(sent.includes("CHAIN_STALE"));
  const tool = bodies[0].tools.find((t) => t.name === "mingstreet__get_odds_reactions");
  assert.deepEqual(tool.input_schema.properties.view.enum, ["tests", "runup", "moves", "releases"]);
  assert.ok(tool.input_schema.required.includes("view"));
});

test("B5-F1: get_event_risk needs symbols as a real array of today's instruments", async () => {
  const calls = [];
  let n = 0;
  const model = {
    async createMessage() {
      n++;
      if (n === 1)
        return reply([
          tu("t1", "mingstreet__get_event_risk", { symbols: "TSTA" }),
          tu("t2", "mingstreet__get_event_risk", { symbols: [] }),
          tu("t3", "mingstreet__get_event_risk", { symbols: ["TSTA", "ZZZZ"] }),
          tu("t4", "mingstreet__get_event_risk", {}),
          tu("t5", "mingstreet__get_event_risk", { symbols: ["TSTA"] }),
        ]);
      return reply(commits());
    },
  };
  await runForecastArm(opts({ arm: "A", mcp: mcpWith(["get_event_risk"], calls), anthropic: model }));
  assert.deepEqual(calls.map((c) => c.args.symbols), [["TSTA"]]);
});

test("B5-F1: withoutWarnings and the narrowed schema", () => {
  assert.deepEqual(withoutWarnings({ a: { warnings: ["X1 here", "ok"] }, warnings: [{ id: "X1" }, { code: "Y" }] }, ["X1"]), { a: { warnings: ["ok"] }, warnings: [{ code: "Y" }] });
  const [d] = mingstreetToolDefs([{ name: "t", inputSchema: { type: "object", properties: { view: { type: "string", default: "summary", enum: ["summary", "a"] } } } }], { allow: ["t"], allow_args: { t: { view: ["a"] } } });
  assert.deepEqual(d.input_schema.properties.view, { type: "string", enum: ["a"] });
  assert.deepEqual(d.input_schema.required, ["view"]);
});

test("C5-F1: custody restarts only by hand; an empty data repository starts it, a missing file with records fails", async () => {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const { openStore } = await import("../../core/shared/store/index.js");
  const { registerFormat } = await import("../../core/shared/envelope.js");
  const dir = await mkdtemp(path.join(tmpdir(), "custody-"));
  const anchors = path.join(dir, "anchors", "anchors.json");
  const run = (...extra) => spawnSync(process.execPath, ["runner/custody.js", "--data-dir", path.join(dir, "data"), "--anchors", anchors, ...extra], { cwd: new URL("../../", import.meta.url).pathname, env: { PATH: process.env.PATH }, encoding: "utf8" });
  // Empty: starts.
  let r = run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /no records yet/);
  // Records, then the anchors file is lost: fails until --restart.
  try {
    registerFormat("test.custody", 1, () => {});
  } catch {}
  const store = await openStore({ type: "files", dir: path.join(dir, "data") });
  await store.append("notes", () => ({ format: "test.custody", version: 1, body: { text: "x" }, writer: { kind: "system", id: "t" } }), { requestId: "r1" });
  const { rm } = await import("node:fs/promises");
  await rm(anchors);
  r = run();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /NO\\_ANCHORS\\_FILE/);
  r = run("--restart");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Custody restarted/);
  assert.match(r.stdout, /Tamper-check anchors after this job/);
});

test("C5-F1: the arm and settle check never initializes, and says how to restart", async () => {
  const { checkBefore } = await import("../../runner/lib/custody.js");
  let seen;
  const fake = { async custody(file, opts) { seen = opts; return { ok: false, reason: "NO_ANCHORS_FILE", detail: "missing" }; } };
  const c = await checkBefore(fake, "/x");
  assert.equal(c.ok, false);
  assert.equal(seen, undefined);
  assert.match(c.error, /Restart tamper-check custody/);
});

const shape = (b) => b.messages.map((m) => m.role + (Array.isArray(m.content) ? `[${m.content.map((c) => c.type).join("+")}]` : ""));

test("A5-F1/C5-F4/B5-F6: after an overrun, every trailing paused turn is dropped, with its pages, and the web tools are removed", async () => {
  const bodies = [];
  const it = { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const model = {
    async createMessage(body) {
      bodies.push(structuredClone(body));
      const n = bodies.length;
      if (n === 1) return reply([{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "q" } }, { type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "web_search_result", url: "https://e.com/a" }] }], "pause_turn", { ...usage, iterations: [it, it] });
      if (n === 2) return reply([{ type: "server_tool_use", id: "s2", name: "web_fetch", input: { url: "u" } }, { type: "web_fetch_tool_result", tool_use_id: "s2", content: { type: "web_fetch_result", url: "https://e.com/b" } }], "pause_turn", { ...usage, iterations: Array(10).fill(it) });
      return reply(commits());
    },
  };
  const r = await runForecastArm(opts({ anthropic: model }));
  assert.equal(r.status, "completed");
  assert.equal(bodies.length, 3);
  assert.deepEqual(shape(bodies[2]), ["user", "system[text+tool_removal+tool_removal]"]);
  assert.equal(r.dropped_paused_turns, 2);
  assert.equal(r.web_pages.length, 0);
});

test("A5-F1: a paused chain that becomes unaffordable is dropped whole, so the commit turn has no pending web call", async () => {
  let clock = Date.parse("2030-01-01T15:15:30Z");
  const small = { input_tokens: 2000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 1 } };
  const big = { input_tokens: 200000, output_tokens: 3000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 0 } };
  const bodies = [];
  const model = {
    async createMessage(body) {
      bodies.push(structuredClone(body));
      clock += 20_000;
      const n = bodies.length;
      if (n === 1) return reply([{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "x" } }, { type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "web_search_result", url: "https://a" }] }, { type: "server_tool_use", id: "s2", name: "web_fetch", input: { url: "https://a" } }], "pause_turn", small);
      if (n === 2) return reply([{ type: "web_fetch_tool_result", tool_use_id: "s2", content: { type: "web_fetch_result", url: "https://a" } }, { type: "server_tool_use", id: "s3", name: "web_fetch", input: { url: "https://b" } }], "pause_turn", big);
      return reply(commits(), "tool_use", { input_tokens: 3000, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    },
  };
  const r = await runForecastArm(opts({ anthropic: model, now: () => clock }));
  assert.equal(r.status, "completed", JSON.stringify(r.errors));
  const last = bodies.at(-1);
  assert.ok(!last.messages.some((m) => m.role === "assistant"), shape(last).join(","));
  assert.ok(r.spend_usd <= 2 + 1, String(r.spend_usd));
});

test("C5-F5: paused research isn't resumed after the wrap-up time; the wrap-up goes out instead", async () => {
  let clock = Date.parse("2030-01-01T15:16:00Z");
  const bodies = [];
  const model = {
    async createMessage(body, o) {
      bodies.push({ body: structuredClone(body), deadline: o?.deadline });
      if (bodies.length === 1) {
        clock = Date.parse("2030-01-01T15:25:10Z");
        return reply([{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "x" } }], "pause_turn");
      }
      return reply(commits());
    },
  };
  const r = await runForecastArm(opts({ anthropic: model, now: () => clock }));
  assert.equal(r.status, "completed");
  assert.deepEqual(shape(bodies[1].body), ["user", "system[text+tool_removal+tool_removal]"]);
  assert.ok(bodies[0].deadline <= Date.parse("2030-01-01T15:30:00Z") - 15_000);
});

test("A5-F6/B5-F5: a note after the wrap-up goes into the same system message, never a second one", async () => {
  const bodies = [];
  const model = { async createMessage(body) { bodies.push(structuredClone(body)); return bodies.length === 1 ? reply([], "end_turn") : reply(commits()); } };
  await runForecastArm(opts({ anthropic: model, now: () => Date.parse("2030-01-01T15:25:30Z") }));
  for (const b of bodies) {
    const roles = b.messages.map((m) => m.role);
    for (let i = 1; i < roles.length; i++) assert.ok(!(roles[i - 1] === "system" && roles[i] === "system"), roles.join(","));
  }
  const sys = bodies[1].messages.at(-1);
  assert.equal(sys.role, "system");
  assert.deepEqual(sys.content.map((c) => c.type), ["text", "text", "tool_removal", "tool_removal"]);
});

test("A5-F2/C5-F3: sizing counts only the last call's output, and a second miss scales the factor further", async () => {
  const { createSpendMeter } = await import("../../runner/lib/spend.js");
  const m = createSpendMeter({ pricing, model: "claude-opus-5-5", capUsd: 10 });
  const it = (inp, out) => ({ input_tokens: inp, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  m.book({ model: "claude-opus-5-5", usage: { ...it(0, 0), iterations: [it(1000, 500), it(1500, 700)] } }, 100, 1000, { server: true });
  assert.equal(m.requestTokens({}, "", { incremental: true }), 1500 + 700);
  const snap = m.snapshot();
  m.book({ model: "claude-opus-5-5", usage: it(90000, 100) }, 100, 1000);
  m.rebase(snap);
  assert.equal(m.requestTokens({}, "", { incremental: true }), 2200);
  // Misses: 2x, then 1.5x of the already doubled projection.
  const server = { uses: 1, increments: [0] };
  const base = m.projectUsd(1000, 0, server);
  m.book({ model: "claude-opus-5-5", usage: it(1, 0) }, costOf(it(1, 0)) / 2, 1, { server: true });
  m.book({ model: "claude-opus-5-5", usage: it(1, 0) }, costOf(it(1, 0)) / 1.5, 1, { server: true });
  assert.ok(Math.abs(m.projectUsd(1000, 0, server) / base - 3) < 1e-6, String(m.projectUsd(1000, 0, server) / base));
  function costOf(u) {
    return (u.input_tokens * pricing.models["claude-opus-5-5"].input) / 1e6;
  }
});

test("B5-F7: the quote's own time is read from quoteAsOf, never from the fetch time", async () => {
  const { normalizeCapture } = await import("../../runner/lib/core.js");
  const store = { async getBlob() { return null; } };
  const c = await normalizeCapture({ capture_id: "c", instruments: { A: { price: 1, quoteAsOf: "2030-01-01T15:14:50Z" }, B: { price: 2, as_of: "2030-01-01T15:15:01Z" } } }, store);
  assert.equal(c.instruments.A.price_as_of, "2030-01-01T15:14:50Z");
  assert.equal(c.instruments.B.price_as_of, null);
  const src = readFileSync(new URL("runner/run-arm.js", ROOT), "utf8");
  assert.match(src, /return !Number\.isFinite\(t\) \|\| t < refMs - quoteMaxAgeMs \|\| t > refMs \+ CAPTURE_GRACE_MS;/);
});

test("B5-F2: an arm stands down when another run of it is still open, and works out its cap again after the wait", () => {
  const src = readFileSync(new URL("runner/run-arm.js", ROOT), "utf8");
  const wait = src.indexOf("waitForCapture(");
  const recheck = src.indexOf("core.openRunOf(");
  const start = src.indexOf("onStart:");
  assert.ok(wait > 0 && recheck > wait && start > recheck);
  assert.match(src, /capUsd = Math\.min\(capUsd, runCap\(/);
});

test("B5-F2: openRunOf finds only another open run of the same arm started recently", async () => {
  const { findOpenRun } = await import("../../runner/lib/core.js");
  const since = Date.parse("2030-01-01T14:50:00Z");
  const runs = [
    { run_id: "old", arm: "A", status: "running", started_at: "2030-01-01T14:00:00Z" },
    { run_id: "doneA", arm: "A", status: "finished", started_at: "2030-01-01T15:16:00Z" },
    { run_id: "me", arm: "A", status: "running", started_at: "2030-01-01T15:16:00Z" },
    { run_id: "b", arm: "B", status: "running", started_at: "2030-01-01T15:16:00Z" },
  ];
  assert.equal(findOpenRun(runs, "A", since, "me"), null);
  assert.equal(findOpenRun([...runs, { run_id: "other", arm: "A", status: "running", started_at: "2030-01-01T15:15:40Z" }], "A", since, "me").run_id, "other");
});

test("C6-F1/B6-F2: one anchors job after both arms; the observer keeps main's anchors; test-ledger falls back to main's", () => {
  const read = (f) => readFileSync(new URL(`.github/workflows/${f}`, ROOT), "utf8");
  const fc = read("forecast.yml");
  // Saves only in the capture job (before the arms start) and the anchors job (after both); the arms never save.
  assert.equal((fc.match(/actions\/cache\/save@/g) || []).length, 2);
  assert.ok(!fc.slice(fc.indexOf("  arm-a:"), fc.indexOf("  arm-b:")).includes("cache/save"));
  assert.ok(!fc.slice(fc.indexOf("  arm-b:"), fc.indexOf("  anchors:")).includes("cache/save"));
  assert.match(fc, /anchors:\n    name: Move the tamper-check anchors\n    needs: \[gate, arm-a, arm-b\]/);
  assert.match(fc, /restore-keys: \|\n\s+anchors-\$\{\{ needs\.gate\.outputs\.branch \}\}-\n\s+anchors-main-/);
  const ob = read("observe.yml");
  assert.ok(ob.indexOf("Check the anchors") < ob.indexOf("observe.js") && ob.indexOf("observe.js") < ob.indexOf("Move the anchors past"));
  assert.match(read("custody.yml"), /if: github\.ref_name == github\.event\.repository\.default_branch/);
  assert.doesNotMatch(read("custody.yml"), /anchors-main-/);
});

test("B6-F3/B7-F1: the Owner-only Top Picks tools, data health and search aren't offered; allow_values filters by value", async () => {
  const { withAllowedValues } = await import("../../runner/lib/forecast-run.js");
  for (const t of ["get_top_picks", "get_near_misses", "get_trade_instructions", "get_data_health", "search"]) assert.ok(!config.arms.A.mingstreet_tools.allow.includes(t), t);
  const rules = { gate: ["below-strong", "timing-checks"] };
  const r = withAllowedValues({ near_misses: [{ symbol: "A", gate: "timing-checks" }, { symbol: "B", gate: "owner-avoid" }], stopped_by_rule: [{ gate: "owner-stop", n: 3 }, { gate: "below-strong", n: 2 }] }, rules);
  assert.deepEqual(r, { near_misses: [{ symbol: "A", gate: "timing-checks" }], stopped_by_rule: [{ gate: "below-strong", n: 2 }] });
});

test("B6-F1: a research reply that arrives after the wrap-up time runs no Mingstreet calls", async () => {
  let clock = Date.parse("2030-01-01T15:16:00Z");
  const calls = [];
  let n = 0;
  const model = {
    async createMessage() {
      n++;
      if (n === 1) {
        clock = Date.parse("2030-01-01T15:25:05Z");
        return reply([tu("t1", "mingstreet__get_live_quotes", { tickers: ["TSTA"] })]);
      }
      return reply(commits());
    },
  };
  const r = await runForecastArm(opts({ arm: "A", anthropic: model, mcp: mcpWith(["get_live_quotes"], calls), now: () => clock }));
  assert.equal(calls.length, 0);
  // Both forecasts still saved; with no working Mingstreet call the run is flagged as degraded.
  assert.equal(r.forecasts.length, 2);
  assert.equal(r.status, "degraded_mingstreet");
});

test("C6-F7: both arms send the same betas", () => {
  const src = readFileSync(new URL("runner/run-arm.js", ROOT), "utf8");
  assert.match(src, /const betas = \[\.\.\.\(config\.refusal_fallback \? \[FALLBACK_BETA\] : \[\]\), TOOL_CHANGES_BETA\];/);
});

test("N7: --restart also replaces anchors that fail the check, keeping the old file", async () => {
  const { mkdtemp, writeFile, readdir, mkdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const { openStore } = await import("../../core/shared/store/index.js");
  const { registerFormat } = await import("../../core/shared/envelope.js");
  try {
    registerFormat("test.custody", 1, () => {});
  } catch {}
  const dir = await mkdtemp(path.join(tmpdir(), "custody2-"));
  const store = await openStore({ type: "files", dir: path.join(dir, "data") });
  await store.append("notes", () => ({ format: "test.custody", version: 1, body: { text: "x" }, writer: { kind: "system", id: "t" } }), { requestId: "r1" });
  await mkdir(path.join(dir, "a"));
  const anchors = path.join(dir, "a", "anchors.json");
  await writeFile(anchors, JSON.stringify({ notes: { seq: 0, fingerprint: `sha256:${"0".repeat(64)}` } }));
  const run = (...extra) => spawnSync(process.execPath, ["runner/custody.js", "--data-dir", path.join(dir, "data"), "--anchors", anchors, ...extra], { cwd: new URL("../../", import.meta.url).pathname, env: { PATH: process.env.PATH }, encoding: "utf8" });
  let r = run();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  r = run("--restart");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /were replaced/);
  assert.ok((await readdir(path.join(dir, "a"))).some((f) => f.startsWith("anchors.json.replaced-")));
  assert.equal(run().status, 0);
});

test("C7-F1/A7-N1: a failed check through main's fallback anchors says to restart test-ledger, and nothing is saved after a failed check", async () => {
  const { checkBefore, anchorsMarkdown } = await import("../../runner/lib/custody.js");
  const fake = { async custody() { return { ok: false, reason: "CHECK_FAILED", check: { problems: [{ message: "anchored record #2 is missing" }] } }; } };
  const c = await checkBefore(fake, "/x", { fallback: true });
  assert.match(c.error, /not a sign of tampering/);
  assert.match(c.error, /Restart tamper-check custody/);
  const read = (f) => readFileSync(new URL(`.github/workflows/${f}`, ROOT), "utf8");
  for (const f of ["forecast.yml", "settle.yml", "observe.yml", "custody.yml"]) {
    for (const m of read(f).matchAll(/name: Save the tamper-check anchors\n\s+if: ([^\n]+)/g)) assert.match(m[1], /custody_ok == 'true'/, `${f}: ${m[1]}`);
  }
  assert.match(read("forecast.yml"), /startsWith\(steps\.anchors\.outputs\.cache-matched-key, 'anchors-main-'\) && '--anchors-fallback'/);
  // The capture checks before it writes.
  const fc = read("forecast.yml");
  const cap = fc.slice(fc.indexOf("  capture:"), fc.indexOf("  arm-a:"));
  assert.ok(cap.indexOf("custody.js") > 0 && cap.indexOf("custody.js") < cap.indexOf("observe.js"));
  // The run page copy reads the core's wrapped shape too.
  assert.match(anchorsMarkdown({ custody: 1, started_at: "t", heads: { ledger: { seq: 3, fingerprint: "sha256:ab" } } }), /\| ledger \| 3 \|/);
});

test("A7-N3: --restart replaces a malformed anchors file; a passing check reports custody_ok", async () => {
  const { mkdtemp, writeFile, mkdir, readFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const { openStore } = await import("../../core/shared/store/index.js");
  const { registerFormat } = await import("../../core/shared/envelope.js");
  try {
    registerFormat("test.custody", 1, () => {});
  } catch {}
  const dir = await mkdtemp(path.join(tmpdir(), "custody3-"));
  const store = await openStore({ type: "files", dir: path.join(dir, "data") });
  await store.append("notes", () => ({ format: "test.custody", version: 1, body: { text: "x" }, writer: { kind: "system", id: "t" } }), { requestId: "r1" });
  await mkdir(path.join(dir, "a"));
  const anchors = path.join(dir, "a", "anchors.json");
  await writeFile(anchors, '{"notes":{"seq":1}}');
  const out = path.join(dir, "gh-out");
  const run = (...extra) => spawnSync(process.execPath, ["runner/custody.js", "--data-dir", path.join(dir, "data"), "--anchors", anchors, ...extra], { cwd: new URL("../../", import.meta.url).pathname, env: { PATH: process.env.PATH, GITHUB_OUTPUT: out }, encoding: "utf8" });
  let r = run();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  r = run("--restart");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(await readFile(out, "utf8"), /custody_ok=true/);
});

test("B8-F1: get_earnings_setup's Top Picks plan and any Owner-looking key never reach Arm A; research keys stay", async () => {
  const { withoutDeniedKeys, keyDenier } = await import("../../runner/lib/forecast-run.js");
  const d = keyDenier(config.arms.A.mingstreet_tools.deny_keys);
  const r = withoutDeniedKeys({ results: { symbol: "X", top_picks_event_plan: { action: "exit" }, earnings_forecast: { eps: 1 }, ownerControls: 1, ownership: { inst: 0.7 }, rows: [{ tradeId: "T", topPicks: [1], gated_names: [], positioning: "long", alerts: [1] }] } }, d.denies);
  assert.deepEqual(r, { results: { symbol: "X", earnings_forecast: { eps: 1 }, ownership: { inst: 0.7 }, rows: [{ positioning: "long" }] } });
  assert.deepEqual(config.arms.A.mingstreet_tools.hide_fields.get_earnings_setup, ["top_picks_event_plan"]);
  const calls = [];
  let n = 0;
  const bodies = [];
  const result = { as_of: "t", results: { symbol: "TSTA", next_report: { date: "2030-01-05" }, top_picks_event_plan: { open_pick: { right: "call" }, action: "exit_before_report" } } };
  const model = { async createMessage(body) { bodies.push(structuredClone(body)); n++; return n === 1 ? reply([tu("t1", "mingstreet__get_earnings_setup", { symbol: "TSTA" })]) : reply(commits()); } };
  await runForecastArm(opts({ arm: "A", anthropic: model, mcp: mcpWith(["get_earnings_setup"], calls, result) }));
  const seen = JSON.stringify(bodies[1].messages.at(-1));
  assert.ok(seen.includes("next_report") && !seen.includes("open_pick") && !seen.includes("exit_before_report"), seen);
});

test("C8-F1/A8-N1: the observer moves and saves the anchors after a failed observation; custody.js refuses unpushed records", () => {
  const ob = readFileSync(new URL(".github/workflows/observe.yml", ROOT), "utf8");
  assert.match(ob, /name: Move the anchors past the observations\n\s+id: custody\n\s+if: always\(\) && steps\.check\.outputs\.custody_ok == 'true'/);
  assert.match(ob, /name: Save the tamper-check anchors\n\s+if: always\(\) && steps\.check\.outputs\.custody_ok == 'true'/);
  // Every custody.js step ends in the custody_ok grep (so an old pinned
  // release fails loudly), except the capture job's move step, which runs
  // only after a passing check.
  for (const f of ["observe.yml", "forecast.yml", "custody.yml"]) {
    const steps = readFileSync(new URL(`.github/workflows/${f}`, ROOT), "utf8").split(/\n\s+- (?=name:|id:|uses:|run:|env:|if:)/);
    const custody = steps.filter((st) => st.includes("runner/custody.js"));
    assert.ok(custody.length >= 1, f);
    for (const st of custody) {
      if (f === "forecast.yml" && /^name: Move the anchors past the capture\n/.test(st)) continue;
      assert.match(st, /runner\/custody\.js [^\n]*&& grep -q '\^custody_ok=true' "\$GITHUB_OUTPUT"/, `${f}: ${st.slice(0, 80)}`);
    }
    if (f === "forecast.yml") assert.equal(custody.filter((st) => /grep -q '\^custody_ok=true'/.test(st)).length, 2);
  }
  const src = readFileSync(new URL("runner/custody.js", ROOT), "utf8");
  assert.match(src, /never reached the data repository/);
  assert.match(src, /err instanceof ValidationError \|\| err instanceof SyntaxError/);
});

test("C8-F5: the weekly report never creates test-ledger", () => {
  const wr = readFileSync(new URL(".github/workflows/weekly-report.yml", ROOT), "utf8");
  assert.match(wr, /data-branch\.sh data "[^"]+" --existing-only/);
  assert.match(readFileSync(new URL("runner/scripts/data-branch.sh", ROOT), "utf8"), /missing=true/);
});

test("B9-1/N1 end to end: get_event_risk gets the cleaned list; held_by and Owner keys never reach Arm A and are recorded", async () => {
  const calls = [];
  let n = 0;
  const bodies = [];
  const result = { as_of: "t", warnings: ["NEW_TRADES_STOPPED: Owner stopped new trades", "TRIMMED: x"], results: { by_symbol: [{ symbol: "TSTA", held_by: ["engine-x"], earnings: null, open_positions: [1] }] } };
  const model = { async createMessage(body) { bodies.push(structuredClone(body)); n++; return n === 1 ? reply([tu("t1", "mingstreet__get_event_risk", { symbols: [" tsta"] })]) : reply(commits()); } };
  const r = await runForecastArm(opts({ arm: "A", anthropic: model, mcp: mcpWith(["get_event_risk"], calls, result) }));
  assert.deepEqual(calls[0].args, { symbols: ["TSTA"] });
  const seen = JSON.stringify(bodies[1].messages.at(-1));
  assert.ok(seen.includes("by_symbol") && seen.includes("TRIMMED") && !seen.includes("held_by") && !seen.includes("engine-x") && !seen.includes("open_positions") && !seen.includes("NEW_TRADES_STOPPED"), seen);
  assert.deepEqual(r.mingstreet_calls[0].args, { symbols: ["TSTA"] });
  assert.deepEqual(r.mingstreet_calls[0].withheld_keys, ["results.by_symbol.open_positions"]);
});

test("C10-m3/A10-N5: only a tool's own arguments are sent; get_stock sections are limited to research sections", async () => {
  const calls = [];
  let n = 0;
  const mcp = {
    calls,
    async listTools() {
      return { ok: true, tools: [{ name: "get_stock", description: "s", inputSchema: { type: "object", properties: { symbol: { type: "string" }, sections: { type: "array" } } } }] };
    },
    async callTool(name, args) {
      calls.push({ name, args });
      return { ok: true, result: { as_of: "t", results: {} }, text: "{}", sha256: "s", observedAt: "2030-01-01T15:16:10Z" };
    },
  };
  const bodies = [];
  const model = { async createMessage(body) { bodies.push(structuredClone(body)); n++; return n === 1 ? reply([tu("t1", "mingstreet__get_stock", { symbol: "TSTA", sections: ["engines"] }), tu("t2", "mingstreet__get_stock", { symbol: "TSTA", sections: ["fundamentals"], include_book: true })]) : reply(commits()); } };
  await runForecastArm(opts({ arm: "A", anthropic: model, mcp }));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, { symbol: "TSTA", sections: ["fundamentals"] });
  assert.match(JSON.stringify(bodies[1].messages.at(-1)), /sections takes only/);
});

test("A10-N7: Arm A doesn't run without its Owner-data filter", async () => {
  const cfg = structuredClone(config);
  delete cfg.arms.A.mingstreet_tools.deny_keys;
  const r = await runForecastArm(opts({ arm: "A", config: cfg, anthropic: { async createMessage() { throw new Error("no"); } }, mcp: mcpWith(["get_stock"]) }));
  assert.equal(r.status, "failed_config");
});

test("A10-N4: a late Arm A whose tool listing hits the deadline is skipped_late, not Mingstreet down", async () => {
  const mcp = { async listTools() { return { ok: false, error: { code: "DEADLINE", message: "late" } }; } };
  const r = await runForecastArm(opts({ arm: "A", anthropic: { async createMessage() { throw new Error("no"); } }, mcp, now: () => Date.parse("2030-01-01T15:28:30Z") }));
  assert.equal(r.status, "skipped_late");
});
