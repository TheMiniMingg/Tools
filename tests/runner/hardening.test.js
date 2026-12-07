// Regression tests for the audit findings on the automation build (rounds A,
// B and C, 2026-12-07). Each test names the finding it covers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { checkKey, redact, redactDeep } from "../../runner/lib/secrets.js";
import { createAnthropicClient } from "../../runner/lib/anthropic.js";
import { createMcpClient } from "../../adapters/mingstreet/mcp-client.js";
import { costOfUsage, createSpendMeter, priceFor } from "../../runner/lib/spend.js";
import { runForecastArm, serverAllowance } from "../../runner/lib/forecast-run.js";
import { createOutcomeSource } from "../../adapters/mingstreet/outcome.js";
import { createUsMarketCalendar } from "../../adapters/mingstreet/calendar.js";
import { optionsImpliedProb, expiryForHorizon } from "../../adapters/mingstreet/benchmarks.js";
import { checkMode, coverageWarning } from "../../runner/lib/schedule.js";
import { runSpend } from "../../runner/lib/core.js";
import { md } from "../../runner/lib/summary.js";

const ROOT = new URL("../../", import.meta.url);
const config = JSON.parse(readFileSync(new URL("runner/config/mingstreet.json", ROOT)));
// The fakes here offer only a few tools; the required-tools check has its own test.
config.arms.A.mingstreet_tools.required = [];
const pricing = JSON.parse(readFileSync(new URL("runner/config/pricing.json", ROOT)));
const fixture = (n) => JSON.parse(readFileSync(new URL(`tests/fixtures/mingstreet/${n}`, ROOT)));
const SECRET = "sk-ant-SECRETVALUE1234567890";

// ---- Keys never leak (round C F1) ----

test("C-F1: a key with a line break, space or smart quote is refused with a message that never shows it", () => {
  for (const bad of [`${SECRET}\nextra`, `${SECRET} extra`, `${SECRET}”`, `${SECRET}"`, `${SECRET}\\x`]) {
    const c = checkKey("ANTHROPIC_API_KEY", bad);
    assert.equal(c.ok, false);
    assert.ok(!c.message.includes("SECRETVALUE"));
  }
  assert.equal(checkKey("X", SECRET).ok, true);
  assert.throws(() => createAnthropicClient({ apiKey: `${SECRET}\nx` }), (e) => !e.message.includes("SECRETVALUE"));
});

test("C-F1: redact removes known secrets, their pieces, and bearer or x-api-key values", () => {
  const env = { ANTHROPIC_API_KEY: `${SECRET} tail-piece-123`, MCP_OWNER_KEY: "owner-key-abcdef" };
  const { knownSecrets } = { knownSecrets: () => [env.ANTHROPIC_API_KEY, SECRET, "tail-piece-123", env.MCP_OWNER_KEY] };
  const s = redact(`Headers.append: "Bearer owner-key-abcdef" bad; "${SECRET} tail-piece-123"; x-api-key: other-secret`, knownSecrets());
  assert.ok(!/SECRETVALUE|owner-key-abcdef|tail-piece-123|other-secret/.test(s), s);
  assert.deepEqual(redactDeep({ a: [`k=${SECRET}`] }, [SECRET]), { a: ["k=[redacted]"] });
});

test("C-F1: an MCP client with a malformed key fails as UNAUTHORIZED without sending or echoing it", async () => {
  let sent = 0;
  const mcp = createMcpClient({ ownerKey: "owner key with spaces", fetch: async () => (sent++, null), sleep: async () => {} });
  const r = await mcp.callTool("get_quote", {});
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "UNAUTHORIZED");
  assert.equal(sent, 0);
  assert.ok(!r.error.message.includes("owner key with spaces"));
});

test("C-F1: a header error from fetch is reported redacted and not retried", async () => {
  let calls = 0;
  const client = createAnthropicClient({
    apiKey: SECRET,
    fetch: async () => {
      calls++;
      throw new TypeError(`Headers.append: "${SECRET}" is an invalid header value.`);
    },
    sleep: async () => {},
  });
  await assert.rejects(client.createMessage({}), (e) => !e.message.includes("SECRETVALUE") && e.type === "client_error");
  assert.equal(calls, 1);
});

// ---- Retries, timeouts and deadlines (round B F4, round C F3) ----

test("B-F4/C-F3: a timed-out request is not retried and is flagged as possibly billed", async () => {
  let calls = 0;
  const client = createAnthropicClient({
    apiKey: SECRET,
    timeoutMs: 20,
    fetch: (url, { signal }) =>
      new Promise((_, reject) => {
        calls++;
        signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      }),
    sleep: async () => {},
  });
  await assert.rejects(client.createMessage({}), (e) => e.type === "timeout" && e.maybeBilled === true);
  assert.equal(calls, 1);
});

test("N8: a 200 reply whose body isn't JSON is not retried and is flagged as possibly billed", async () => {
  let calls = 0;
  const client = createAnthropicClient({
    apiKey: SECRET,
    fetch: async () => (calls++, { status: 200, headers: { get: () => null }, text: async () => "<html>gateway</html>" }),
    sleep: async () => {},
  });
  await assert.rejects(client.createMessage({}), (e) => e.type === "bad_response" && e.maybeBilled === true);
  assert.equal(calls, 1);
});

test("B-F4/C-F3: no request is sent within a second of the run deadline, and an overload retry never waits past it", async () => {
  let calls = 0;
  let t = 1_000_000;
  const client = createAnthropicClient({
    apiKey: SECRET,
    now: () => t,
    fetch: async () => (calls++, { status: 529, headers: { get: () => null }, text: async () => JSON.stringify({ error: { type: "overloaded_error", message: "busy" } }) }),
    sleep: async (ms) => {
      t += ms;
    },
  });
  await assert.rejects(client.createMessage({}, { deadline: t + 500 }), (e) => e.type === "deadline");
  assert.equal(calls, 0);
  await assert.rejects(client.createMessage({}, { deadline: t + 4000 }), (e) => e.status === 529);
  assert.equal(calls, 1);
});

test("C-F3: MCP calls stop at the deadline instead of waiting on the rate limiter", async () => {
  let t = 0;
  const mcp = createMcpClient({
    ownerKey: "k".repeat(40),
    limits: { perMinute: 1, livePerMinute: 1 },
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    fetch: async (u, init) => ({ status: 200, headers: { get: () => "application/json" }, text: async () => JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(init.body).id, result: { structuredContent: { ok: 1 } } }) }),
  });
  assert.equal((await mcp.callTool("get_quote", {}, { deadline: 30_000 })).ok, true);
  const r = await mcp.callTool("get_quote", {}, { deadline: 30_000 });
  assert.equal(r.error.code, "DEADLINE");
  assert.equal(t, 0);
});

test("round C row 8: an SSE stream with a notification before the reply yields the reply", async () => {
  const mcp = createMcpClient({
    ownerKey: "k".repeat(40),
    sleep: async () => {},
    fetch: async (u, init) => {
      const id = JSON.parse(init.body).id;
      const text = `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":${id},"result":{"structuredContent":{"v":7}}}\n\n`;
      return { status: 200, headers: { get: () => "text/event-stream" }, text: async () => text };
    },
  });
  const r = await mcp.callTool("get_quote", {});
  assert.equal(r.ok, true);
  assert.deepEqual(r.result, { v: 7 });
});

// ---- Spend (round A F2, B F1/F3, C F2) ----

test("B-F3: every billed attempt in usage.iterations counts, at its own model's price", () => {
  const usage = {
    input_tokens: 10,
    output_tokens: 10,
    iterations: [
      { type: "message", model: "claude-opus-5-5", input_tokens: 100_000, output_tokens: 2000 },
      { type: "fallback_message", model: "claude-sonnet-5", input_tokens: 100_000, output_tokens: 2000 },
    ],
  };
  const expected = (100_000 * 4 + 2000 * 20 + 100_000 * 2 + 2000 * 10) / 1e6;
  assert.ok(Math.abs(costOfUsage(pricing, "claude-opus-5-5", usage) - expected) < 1e-9);
});

test("C-F2: a model with no listed price is charged at the dearest listed price", () => {
  const p = priceFor(pricing, "claude-unknown-9");
  const all = Object.values(pricing.models);
  assert.equal(p.output, Math.max(...all.map((m) => m.output)));
  const meter = createSpendMeter({ pricing, model: "claude-unknown-9", capUsd: 2 });
  assert.equal(meter.modelPriced, false);
});

test("C-F2: no input is ever assumed to be read from cache: every projection uses the cache-write rate", () => {
  let t = 0;
  const meter = createSpendMeter({ pricing, model: "claude-opus-5-5", capUsd: 100, now: () => t });
  const writeRate = pricing.models["claude-opus-5-5"].cache_write;
  assert.ok(Math.abs(meter.projectUsd(100_000, 0) - (100_000 * writeRate) / 1e6) < 1e-9);
  // A response that did read from cache doesn't lower the next projection.
  meter.book({ id: "1", usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 100_000, output_tokens: 0 } }, 1);
  assert.ok(meter.projectUsd(100_000, 0) >= (100_000 * writeRate) / 1e6 - 1e-9);
});

test("C-F2/N5: usage that can't be read (NaN, negative, missing) is booked at the projected worst case", () => {
  const meter = createSpendMeter({ pricing, model: "claude-opus-5-5", capUsd: 100 });
  meter.book({ id: "1", usage: { input_tokens: Number.NaN, output_tokens: 10 } }, 0.7);
  meter.book({ id: "2", usage: { input_tokens: -5, output_tokens: 10 } }, 0.2);
  meter.book({ id: "3" }, 0.1);
  assert.ok(Math.abs(meter.spentUsd - 1.0) < 1e-9);
  assert.ok(meter.requests.every((r) => r.worst_case));
});

test("B-F1: an Arm B request reserves its server tools' worst case, so a heavy search turn can't pass the cap", async () => {
  let clock = Date.parse("2030-01-01T15:15:30Z");
  const server = serverAllowance(config.arms.B);
  assert.deepEqual(server, { uses: 3, increments: [20000, 6000, 6000], searches: 1 });
  // Each response bills the most its allowance permits: every search and
  // fetch adds its full content, re-read by every later step without cache.
  let n = 0;
  const model = {
    async createMessage(body) {
      n++;
      clock += 20_000;
      const size = Math.ceil(JSON.stringify(body).length / 3);
      const steps = server.uses + 1;
      let input = 0;
      let added = 0;
      for (let k = 0; k < steps; k++) {
        input += size + added;
        added += server.increments[k] || 0;
      }
      const usage = { input_tokens: 0, cache_creation_input_tokens: input, cache_read_input_tokens: 0, output_tokens: body.max_tokens, server_tool_use: { web_search_requests: 1 } };
      return { id: `m${n}`, model: "claude-opus-5-5", content: [{ type: "text", text: "searching" }], stop_reason: "pause_turn", usage };
    },
  };
  const r = await runForecastArm(armB({ anthropic: model, now: () => clock }));
  assert.equal(r.status, "stopped_spend_cap");
  assert.ok(r.spend_usd <= 2, `spent ${r.spend_usd}`);
});

test("C-F3: a request that times out is booked at its projected worst case", async () => {
  let clock = Date.parse("2030-01-01T15:15:30Z");
  const model = {
    async createMessage() {
      throw Object.assign(new Error("timed out"), { type: "timeout", maybeBilled: true });
    },
  };
  const r = await runForecastArm(armB({ anthropic: model, now: () => clock }));
  assert.equal(r.status, "stopped_time");
  assert.ok(r.spend_usd > 0.1);
  assert.equal(r.request_log[0].worst_case, true);
});

test("C-F3: a programming error mid-run keeps the spend already booked", async () => {
  let clock = Date.parse("2030-01-01T15:15:30Z");
  const model = {
    async createMessage() {
      return { id: "m1", model: "claude-opus-5-5", content: null, stop_reason: "tool_use", usage: { input_tokens: 10_000, output_tokens: 1000 }, get container() { throw new Error("boom"); } };
    },
  };
  const r = await runForecastArm(armB({ anthropic: model, now: () => clock }));
  assert.equal(r.status, "failed_runner");
  assert.ok(r.spend_usd > 0);
});

test("C-F3/F4: a run with a start and no end counts at its full cap toward the day", () => {
  assert.equal(runSpend({ arm: "A", cap_usd: 2, status: "running", spend_usd: null }), 2);
  assert.equal(runSpend({ arm: "A", cap_usd: 2, status: "finished", spend_usd: 0.4 }), 0.4);
  assert.equal(runSpend({ arm: "A", cap_usd: 2, status: "failed", spend_usd: null }), 2);
});

// ---- Timing (round A F1, round B F2/F11) ----

test("A-F1/B-F2: wrap-up and stop are measured from the reference time, not the run start", async () => {
  let clock = Date.parse("2030-01-01T15:23:00Z"); // started 8 minutes late
  const notes = [];
  const model = {
    async createMessage(body) {
      const last = body.messages.at(-1);
      if (last.role === "system") notes.push(new Date(clock).toISOString());
      clock += 60_000;
      // An invalid commit keeps the run going without saving anything.
      return { id: "m", model: "claude-opus-5-5", content: [tu(`t${clock}`, "commit_forecast", commitInput("TSTA", { p: 0.2 }))], stop_reason: "tool_use", usage: { input_tokens: 100, output_tokens: 10 } };
    },
  };
  const r = await runForecastArm(armB({ anthropic: model, now: () => clock }));
  assert.equal(notes[0], "2030-01-01T15:25:00.000Z"); // 10:25, five minutes before the 10:30 deadline
  assert.equal(r.status, "stopped_time");
  assert.ok(clock <= Date.parse("2030-01-01T15:30:00Z"));
});

test("A-F1: the task message names the deadline, a run that starts after it is skipped_late, and late commits are refused", async () => {
  let clock = Date.parse("2030-01-01T15:29:30Z");
  const r = await runForecastArm(armB({ anthropic: { createMessage: async () => assert.fail("no request") }, now: () => clock }));
  assert.equal(r.status, "skipped_late");
  clock = Date.parse("2030-01-01T15:16:00Z");
  const bodies = [];
  const ledger = memLedger();
  const model = {
    async createMessage(body) {
      bodies.push(body);
      clock = Date.parse("2030-01-01T15:30:05Z");
      return { id: "m", model: "claude-opus-5-5", content: [tu("t1", "commit_forecast", commitInput("TSTA"))], stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 10 } };
    },
  };
  const late = await runForecastArm(armB({ anthropic: model, ledger, now: () => clock }));
  assert.match(bodies[0].messages[0].content, /Deadline: commit every forecast before 10:30 New York time/);
  assert.equal(ledger.saved.size, 0);
  assert.match(late.rejected[0].errors[0], /commit window closed/);
});

// ---- The model can't do more than it is offered (round C F5, F6, F13) ----

test("C-F5: two commits for one instrument in one turn save once and report what was saved", async () => {
  let clock = Date.parse("2030-01-01T15:16:00Z");
  const ledger = memLedger({ slow: true });
  let n = 0;
  const model = {
    async createMessage() {
      n++;
      if (n === 1) return { id: "m1", model: "claude-opus-5-5", stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 10 }, content: [tu("a", "commit_forecast", commitInput("TSTA", { p: 0.6 })), tu("b", "commit_forecast", commitInput("TSTA", { call: "PUT", p: 0.1 })), tu("c", "commit_forecast", commitInput("TSTB"))] };
      return { id: "m2", model: "claude-opus-5-5", stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 }, content: [{ type: "text", text: "" }] };
    },
  };
  const r = await runForecastArm(armB({ anthropic: model, ledger, now: () => clock }));
  assert.equal(ledger.calls, 2);
  assert.deepEqual(r.forecasts.map((f) => [f.subject, f.call, f.p]).sort(), [["TSTA", "CALL", 0.6], ["TSTB", "CALL", 0.6]]);
  assert.equal(r.rejected.length, 1);
});

test("C-F6: Arm A is offered only allow-listed Mingstreet tools, and runs only those", async () => {
  let clock = Date.parse("2030-01-01T15:16:00Z");
  const called = [];
  const mcp = {
    async listTools() {
      return { ok: true, tools: [{ name: "get_live_quotes" }, { name: "get_journal" }, { name: "get_feature" }, { name: "new_tool_added_later" }, { name: "sports_get_board" }, { name: "get_book_exposure" }] };
    },
    async callTool(name) {
      called.push(name);
      return { ok: true, result: { as_of: "x", results: {} }, text: "{}", sha256: "s", observedAt: "t" };
    },
  };
  let n = 0;
  const model = {
    async createMessage(body) {
      n++;
      if (n === 1) {
        assert.deepEqual(body.tools.map((t) => t.name), ["mingstreet__get_live_quotes", "commit_forecast"]);
        return { id: "m1", model: "claude-opus-5-5", stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 10 }, content: ["get_live_quotes", "get_journal", "sports_get_board", "get_book_exposure", "get_feature", "new_tool_added_later"].map((x, i) => tu(`t${i}`, `mingstreet__${x}`, {})) };
      }
      return { id: "m2", model: "claude-opus-5-5", stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 10 }, content: [tu("c1", "commit_forecast", commitInput("TSTA")), tu("c2", "commit_forecast", commitInput("TSTB"))] };
    },
  };
  const r = await runForecastArm({ ...armB({ anthropic: model, now: () => clock }), arm: "A", mcp });
  assert.deepEqual(called, ["get_live_quotes"]);
  assert.equal(r.errors.filter((e) => /called a tool it was not offered/.test(e)).length, 5);
  assert.equal(r.status, "completed");
});

test("C-F13: big tool results are cut with a marker, and extra parallel calls are refused", async () => {
  let clock = Date.parse("2030-01-01T15:16:00Z");
  const mcp = {
    async listTools() {
      return { ok: true, tools: [{ name: "get_live_quotes" }] };
    },
    async callTool() {
      const result = { as_of: "x", results: { big: "y".repeat(500_000) } };
      return { ok: true, result, text: JSON.stringify(result), sha256: "s", observedAt: "t" };
    },
  };
  const sent = [];
  let n = 0;
  const model = {
    async createMessage(body) {
      sent.push(structuredClone(body));
      n++;
      if (n === 1) return { id: "m1", model: "claude-opus-5-5", stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 10 }, content: Array.from({ length: 8 }, (_, i) => tu(`t${i}`, "mingstreet__get_live_quotes", {})) };
      return { id: "m2", model: "claude-opus-5-5", stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 10 }, content: [tu("c1", "commit_forecast", commitInput("TSTA")), tu("c2", "commit_forecast", commitInput("TSTB"))] };
    },
  };
  await runForecastArm({ ...armB({ anthropic: model, now: () => clock }), arm: "A", mcp });
  const results = sent[1].messages.findLast((m) => m.role === "user" && Array.isArray(m.content)).content;
  assert.equal(results.filter((x) => x.is_error).length, 2);
  const text = results[0].content[1].text;
  assert.ok(text.length < 31_000);
  assert.match(text, /\[truncated: 30000 of \d+ characters shown/);
});

test("C-F7: Arm A that forecast without any working Mingstreet call is degraded, a failure", async () => {
  let clock = Date.parse("2030-01-01T15:16:00Z");
  const mcp = {
    async listTools() {
      return { ok: true, tools: [{ name: "get_quote" }] };
    },
    async callTool() {
      return { ok: false, error: { code: "HTTP_503", message: "down" }, observedAt: "t" };
    },
  };
  let n = 0;
  const model = {
    async createMessage() {
      n++;
      if (n === 1) return { id: "m1", model: "claude-opus-5-5", stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 10 }, content: [tu("t1", "mingstreet__get_quote", {})] };
      return { id: "m2", model: "claude-opus-5-5", stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 10 }, content: [tu("c1", "commit_forecast", commitInput("TSTA")), tu("c2", "commit_forecast", commitInput("TSTB"))] };
    },
  };
  const r = await runForecastArm({ ...armB({ anthropic: model, now: () => clock }), arm: "A", mcp });
  assert.equal(r.status, "degraded_mingstreet");
});

test("A-F9: a citation of a source the run never saw is kept with its instrument", async () => {
  let clock = Date.parse("2030-01-01T15:16:00Z");
  const model = {
    async createMessage() {
      return { id: "m1", model: "claude-opus-5-5", stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 10 }, content: [tu("c1", "commit_forecast", commitInput("TSTA", { citations: [{ ref: "https://nowhere.example", field: "price", value: "1" }] })), tu("c2", "commit_forecast", commitInput("TSTB"))] };
    },
  };
  const r = await runForecastArm(armB({ anthropic: model, now: () => clock }));
  assert.deepEqual(r.unmatched_citations, [{ subject: "TSTA", ref: "https://nowhere.example", field: "price", value: "1", ref_known: false }]);
});

test("A-F5/B-F7: an option entry from a chain older than the freshness limit is marked stale, with the chain time", async () => {
  let clock = Date.parse("2030-01-01T15:16:00Z");
  const ledger = memLedger();
  const model = {
    async createMessage() {
      return { id: "m1", model: "claude-opus-5-5", stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 10 }, content: [tu("c1", "commit_forecast", commitInput("TSTA", { option: { right: "call", strike: 100, expiry: "2030-01-02" } })), tu("c2", "commit_forecast", commitInput("TSTB"))] };
    },
  };
  const capture = { capture_id: "c", instruments: { TSTA: { price: 100, chain: { as_of: "2029-12-31T21:11:00Z", expiry: "2030-01-02", calls: [{ strike: 100, bid: 1.9, ask: 2.1 }], puts: [] } }, TSTB: { price: 50 } } };
  await runForecastArm({ ...armB({ anthropic: model, ledger, now: () => clock }), capture });
  const opt = [...ledger.saved.values()].find((r) => r.body.subject === "TSTA").body.market.option;
  assert.equal(opt.entry_stale, true);
  assert.equal(opt.chain_as_of, "2029-12-31T21:11:00Z");
});

// ---- Real Mingstreet responses (round A C02.07, round B F8) ----

test("B-F8: the outcome source reads a real get_price_history response; the 16:11 post-close build settles", async () => {
  const env = fixture("get_price_history-SPY-2026-12-07.json");
  const calendar = createUsMarketCalendar();
  const client = { callTool: async (n, args) => ({ ok: true, result: env, text: JSON.stringify(env), sha256: "s", args, observedAt: "t" }) };
  const src = createOutcomeSource({ client, calendar });
  const r = await src.getClose("SPY", "2026-12-04");
  assert.equal(r.status, "ok");
  assert.equal(r.value, 728.08);
  assert.equal((await src.getClose("SPY", "2026-11-02")).code, "TOO_OLD");
  const dateOnly = createOutcomeSource({ client: { callTool: async () => ({ ok: true, result: { ...env, as_of: "2026-12-04" }, text: "x", sha256: "s" }) }, calendar });
  assert.equal((await dateOnly.getClose("SPY", "2026-12-04")).code, "ASOF_NO_TIME");
});

test("A-C07.02: the options benchmark reads a real chain, with decimal IV, and marks it stale when old", () => {
  const env = fixture("get_option_chain-SPY-2026-12-07.json");
  const chain = { ...env.results, as_of: env.as_of };
  assert.equal(expiryForHorizon(chain.expirations, "2026-12-08"), "2026-12-08");
  const r = optionsImpliedProb({ chain, referencePrice: 728.08, referenceTime: "2026-12-07T15:15:00Z", horizonEnd: "2026-12-18T21:00:00Z", horizonDate: "2026-12-18" });
  assert.ok(r.p > 0.48 && r.p < 0.5, `${r.p}`);
  assert.ok(Math.abs(r.iv - (0.1909 + 0.1821) / 2) < 1e-12);
  assert.equal(r.stale, true);
  assert.equal(r.chain_as_of, "2026-12-04T21:11:33.666Z");
});

// ---- Gate, schedules and helpers (rounds A F12, B F10/F12, C F4/F10/F12/F14) ----

test("C-F4/B-F12: test runs are blocked on live days, and live needs a pinned release", () => {
  assert.equal(checkMode({ event: "workflow_dispatch", requested: "test", liveVar: "live" }).ok, false);
  assert.equal(checkMode({ event: "workflow_dispatch", requested: "dry", liveVar: "live" }).ok, true);
  assert.equal(checkMode({ event: "schedule", requested: "live", liveVar: "live", toolsRef: "" }).ok, false);
  assert.equal(checkMode({ event: "schedule", requested: "live", liveVar: "live", toolsRef: "main" }).ok, false);
  assert.equal(checkMode({ event: "schedule", requested: "live", liveVar: "live", toolsRef: "v1.0.0" }).ok, true);
  assert.equal(checkMode({ event: "schedule", requested: "live", liveVar: "live", toolsRef: "a".repeat(40) }).ok, true);
  // A manual live run before the pilot has started (FORECAST_MODE not live) is refused.
  assert.equal(checkMode({ event: "workflow_dispatch", requested: "live", liveVar: "test", toolsRef: "v1.0.0" }).ok, false);
});

test("C-F10: the gate fails on errors and warns before the holiday table runs out", () => {
  const r = spawnSync(process.execPath, ["runner/gate.js", "--event", "schedule", "--schedule", "bogus", "--at-et", "09:58"], { cwd: ROOT, env: { PATH: process.env.PATH } });
  assert.equal(r.status, 1);
  assert.match(coverageWarning("2028-11-15"), /ends on 2028-12-31/);
  assert.equal(coverageWarning("2027-01-05"), null);
});

test("C-F12: wait-until refuses a bad limit instead of returning at once", () => {
  const r = spawnSync(process.execPath, ["runner/wait-until.js", "--date", "2099-01-01", "--et", "10:15", "--max-minutes", "abc"], { cwd: ROOT });
  assert.equal(r.status, 2);
});

test("C-F14: model text in the summary can't form links, images or table breaks", () => {
  const s = md("![x](https://evil.example/p.png) | <img>");
  assert.ok(!/(^|[^\\])[!\[\]()|<>]/.test(s), s);
});

// ---- helpers ----

function tu(id, name, input) {
  return { type: "tool_use", id, name, input };
}
function commitInput(subject, over = {}) {
  return { subject, call: "CALL", p: 0.6, predicted_move_pct: 0.5, option: null, reasoning: "Made-up reasoning for a test forecast.", citations: [], ...over };
}
function memLedger({ slow = false } = {}) {
  const saved = new Map();
  return {
    saved,
    calls: 0,
    async saveBlob() {
      return "sha256:x";
    },
    async commitForecast(f, { requestId }) {
      this.calls++;
      if (slow) await new Promise((r) => setTimeout(r, 5));
      if (saved.has(requestId)) return { record: saved.get(requestId), created: false };
      const rec = { request_id: requestId, written_at: "2030-01-01T15:17:00Z", body: { forecast_id: `F${saved.size + 1}`, ...f } };
      saved.set(requestId, rec);
      return { record: rec, created: true };
    },
  };
}
function armB(over) {
  return {
    arm: "B",
    config,
    pricing,
    prompts: { shared: "s", arm: "b" },
    ledger: memLedger(),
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
    ...over,
  };
}

test("N10: overlong reasoning or too many citations are refused, so a forecast can't bloat the ledger", async () => {
  const { validate } = await import("../../adapters/mingstreet/market-template.js");
  const ok = commitInput("TSTA");
  assert.deepEqual(validate(ok, { subjects: ["TSTA"] }), []);
  assert.ok(validate({ ...ok, reasoning: "x".repeat(4001) }, { subjects: ["TSTA"] }).some((e) => /reasoning/.test(e)));
  assert.ok(validate({ ...ok, citations: Array.from({ length: 31 }, () => ({ ref: "r", field: "f", value: "1" })) }, { subjects: ["TSTA"] }).some((e) => /citations/.test(e)));
  assert.ok(validate({ ...ok, citations: [{ ref: "r".repeat(501), field: "f", value: "1" }] }, { subjects: ["TSTA"] }).length);
});
