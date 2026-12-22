// Regression tests for the third round of audit findings (2026-12-07).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runForecastArm, tickerList, withoutFields, hasPendingServerCall, TOOL_CHANGES_BETA } from "../../runner/lib/forecast-run.js";
import { runCap, CAP_CEILING } from "../../runner/lib/caps.js";
import { isPinnedRef } from "../../runner/lib/schedule.js";
import { costOfUsage, createSpendMeter } from "../../runner/lib/spend.js";
import { validate } from "../../adapters/mingstreet/market-template.js";
import { createUsMarketCalendar } from "../../adapters/mingstreet/calendar.js";
import { pilotStatus } from "../../runner/lib/pilot.js";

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
const removals = (body) => body.messages.filter((m) => m.role === "system" && Array.isArray(m.content) && m.content.some((b) => b.type === "tool_removal"));

test("B3-F1: web tools aren't removed while a web call the model made is still waiting; they are removed at the next safe point", async () => {
  let clock = Date.parse("2030-01-01T15:16:00Z");
  const bodies = [];
  const model = {
    async createMessage(body) {
      bodies.push(structuredClone(body));
      if (bodies.length === 1) {
        clock = Date.parse("2030-01-01T15:25:30Z"); // past the wrap-up time
        // A web search not yet run, next to a commit.
        return reply([{ type: "server_tool_use", id: "srv1", name: "web_search", input: { query: "x" } }, tu("c1", "commit_forecast", commitInput("TSTA"))]);
      }
      if (bodies.length === 2) return reply([{ type: "web_search_tool_result", tool_use_id: "srv1", content: [] }, { type: "text", text: "ok" }], "end_turn");
      return reply([tu("c2", "commit_forecast", commitInput("TSTB"))]);
    },
  };
  const r = await runForecastArm(opts({ anthropic: model, now: () => clock }));
  assert.equal(r.status, "completed");
  assert.equal(removals(bodies[1]).length, 0, "no removal while srv1 is pending");
  assert.equal(removals(bodies[2]).length, 1, "removed on the next request");
  assert.equal(hasPendingServerCall([{ type: "server_tool_use", id: "a" }]), true);
  assert.equal(hasPendingServerCall([{ type: "server_tool_use", id: "a" }, { type: "web_fetch_tool_result", tool_use_id: "a" }]), false);
});

test("B3-F2: a research request that times out leaves time for one commit turn, and research requests end at the wrap-up time", async () => {
  let clock = Date.parse("2030-01-01T15:16:00Z");
  const deadlines = [];
  let n = 0;
  const model = {
    async createMessage(body, { deadline }) {
      deadlines.push(deadline);
      n++;
      if (n === 1) {
        clock = deadline; // hangs until its own deadline
        throw Object.assign(new Error("timed out"), { type: "timeout", maybeBilled: true });
      }
      return reply(commits());
    },
  };
  const r = await runForecastArm(opts({ anthropic: model, now: () => clock }));
  assert.equal(deadlines[0], Date.parse("2030-01-01T15:25:00Z"));
  // The commit turn leaves 15 s plus 3 s a forecast (2 here) to write them.
  assert.equal(deadlines[1], Date.parse("2030-01-01T15:30:00Z") - 21_000);
  assert.equal(r.status, "completed");
  assert.equal(r.forecasts.length, 2);
  assert.ok(r.spend_usd > 0, "the timed-out request is booked");
});

test("A3-F2: after the wrap-up, Arm A's research calls aren't run, so a model that ignores the note still commits", async () => {
  let clock = Date.parse("2030-01-01T15:16:00Z");
  const calls = [];
  let n = 0;
  const model = {
    async createMessage() {
      n++;
      if (n === 1) clock = Date.parse("2030-01-01T15:24:30Z");
      if (n === 2) clock = Date.parse("2030-01-01T15:25:30Z");
      if (n <= 2) return reply(Array.from({ length: 6 }, (_, i) => tu(`t${n}${i}`, "mingstreet__get_live_quotes", { tickers: ["TSTA"] })));
      return reply(commits());
    },
  };
  const r = await runForecastArm(opts({ arm: "A", anthropic: model, mcp: mcpWith(["get_live_quotes"], calls), now: () => clock }));
  assert.equal(calls.length, 6, "only the calls made before the wrap-up ran");
  assert.equal(r.status, "completed");
});

test("A3-F1/B3-F3: a web request that made more model calls than projected stops research for the run", async () => {
  let n = 0;
  const bodies = [];
  const model = {
    async createMessage(body) {
      bodies.push(structuredClone(body));
      n++;
      if (n === 1) {
        const it = { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
        return reply([{ type: "text", text: "searched a lot" }], "end_turn", { ...usage, iterations: Array.from({ length: 7 }, () => it) });
      }
      return reply(commits());
    },
  };
  const r = await runForecastArm(opts({ anthropic: model }));
  assert.equal(r.call_overruns, 1);
  assert.equal(removals(bodies[1]).length, 1);
  assert.equal(r.status, "completed");
});

test("A3-F3: the API's token count is used when available (not for Arm B, whose requests the endpoint refuses); when counting fails the byte length bounds the size", async () => {
  const meter = createSpendMeter({ pricing, model: "claude-opus-5-5", capUsd: 2 });
  assert.equal(meter.requestTokens({ a: "x" }, [], { counted: 1000 }), 1020);
  const cjk = { text: "株価".repeat(1000) };
  assert.ok(meter.requestTokens(cjk, [], { strict: true }) >= 6000);
  let counted = 0;
  const model = {
    async countTokens() {
      counted++;
      throw new Error("count unavailable");
    },
    async createMessage() {
      return reply(commits());
    },
  };
  const r = await runForecastArm(opts({ arm: "A", mcp: mcpWith(["get_live_quotes"]), anthropic: model }));
  assert.equal(counted, 1);
  assert.equal(r.count_failures, 1);
  assert.equal(r.forecasts.length, 2); // (degraded only because this fake made no Mingstreet call)
  // Arm B never calls the counter.
  let armB = 0;
  await runForecastArm(opts({ anthropic: { async countTokens() { armB++; return { input_tokens: 1 }; }, async createMessage() { return reply(commits()); } } }));
  assert.equal(armB, 0);
});

test("A3-F5/B3-F8: required ticker lists must name only today's instruments; get_top_picks hides owner_controls from the model", async () => {
  const subjects = ["TSTA", "TSTB"];
  for (const bad of [[""], " ", ",", false, [], null, ["TSTA", "ZZZ"], [" "]]) assert.equal(tickerList(bad, subjects), false, JSON.stringify(bad));
  assert.equal(tickerList(["tsta"], subjects), true);
  assert.equal(tickerList("TSTA, TSTB", subjects), true);
  assert.deepEqual(withoutFields({ a: 1, owner_controls: { x: 1 }, rows: [{ owner_controls: 2, b: 3 }] }, ["owner_controls"]), { a: 1, rows: [{ b: 3 }] });

  const result = { as_of: "t", results: { picks: [{ ticker: "TSTA" }], owner_controls: { closing: ["TSTB"] } } };
  const sent = [];
  let n = 0;
  const model = {
    async createMessage(body) {
      sent.push(structuredClone(body));
      n++;
      if (n === 1) return reply([tu("t1", "mingstreet__get_top_picks", {})]);
      return reply(commits());
    },
  };
  const l = ledger();
  // get_top_picks is no longer offered by default; the hide_fields mechanism is checked on a config that offers it.
  assert.ok(!config.arms.A.mingstreet_tools.allow.includes("get_top_picks"));
  const cfg = structuredClone(config);
  cfg.arms.A.mingstreet_tools.allow.push("get_top_picks");
  cfg.arms.A.mingstreet_tools.hide_fields = { get_top_picks: ["owner_controls"] };
  await runForecastArm(opts({ arm: "A", config: cfg, anthropic: model, ledger: l, mcp: mcpWith(["get_top_picks"], [], result) }));
  const seen = JSON.stringify(sent[1].messages.at(-1));
  assert.ok(!seen.includes("owner_controls"));
  // What is saved is what the model was shown: the hidden field never reaches the records.
  assert.ok(l.blobs.length > 0 && l.blobs.every((b) => !b.includes("owner_controls")), "the saved response is the filtered one");
});

test("A3-F6: an empty assistant reply isn't added to the conversation", async () => {
  const bodies = [];
  const model = {
    async createMessage(body) {
      bodies.push(structuredClone(body));
      return bodies.length === 1 ? reply([], "end_turn") : reply(commits());
    },
  };
  const r = await runForecastArm(opts({ anthropic: model }));
  assert.equal(r.status, "completed");
  assert.ok(!bodies[1].messages.some((m) => m.role === "assistant" && Array.isArray(m.content) && !m.content.length));
});

test("B3-F7: caps in integrity.config.json can't raise spending past the ceilings in code", () => {
  assert.equal(runCap({ run_usd: 40, day_usd: 400 }, {}), CAP_CEILING.run_usd);
  assert.ok(CAP_CEILING.day_usd / 2 >= CAP_CEILING.run_usd);
});

test("B3-F12: only a full release tag or commit SHA counts as pinned", () => {
  assert.equal(isPinnedRef("v1"), false);
  assert.equal(isPinnedRef("v1.2"), false);
  assert.equal(isPinnedRef("v1.2.3"), true);
  assert.equal(isPinnedRef("v1.2.3-rc.1"), true);
  assert.equal(isPinnedRef("a".repeat(40)), true);
});

test("B3-F9: a later correction doesn't make an on-time first settlement late", () => {
  const calendar = createUsMarketCalendar();
  const v = {
    forecast_id: "F1",
    arm: "A",
    status: "settled",
    labels: [],
    original: { body: { subject: "TSTA", reference_time: "2026-12-07T15:15:00.000Z", horizon_trading_days: 1 } },
    settlements: [{ written_at: "2026-12-08T22:10:00Z" }, { written_at: "2026-12-20T22:10:00Z" }],
    settlement: { written_at: "2026-12-20T22:10:00Z" },
  };
  const s = pilotStatus({ calendar, start: "2026-12-07", forecasts: [v], instruments: ["TSTA"], now: new Date("2027-01-10T00:00:00Z"), n: 1 });
  assert.equal(s.settled_on_time, 1);
});

test("C3-F9: an option expiry must be a real date", () => {
  const f = (expiry) => validate({ ...commitInput("TSTA"), option: { right: "call", strike: 100, expiry } }, { subjects: ["TSTA"] });
  assert.ok(f("2026-02-31").some((e) => /expiry/.test(e)));
  assert.ok(f("2026-13-01").some((e) => /expiry/.test(e)));
  assert.ok(!f("2026-12-18").some((e) => /expiry/.test(e)));
});

test("A3-F4: US-only inference is booked at 1.1x", () => {
  const u = { input_tokens: 1_000_000, output_tokens: 0 };
  const base = costOfUsage(pricing, "claude-opus-5-5", u);
  assert.ok(Math.abs(costOfUsage(pricing, "claude-opus-5-5", { ...u, inference_geo: "us" }) - base * 1.1) < 1e-9);
  assert.equal(costOfUsage(pricing, "claude-opus-5-5", { ...u, inference_geo: "global" }), base);
});

test("C3-F1: Arm B's requests carry the documented tool-changes beta", () => {
  assert.equal(TOOL_CHANGES_BETA, "mid-conversation-tool-changes-2026-07-01");
});

// ---- Fourth audit round ----

test("A4-F1/B4-F3: an overrun that comes back paused isn't resumed; the paused turn and its pages are dropped and the run commits", async () => {
  const bodies = [];
  const model = {
    async createMessage(body) {
      bodies.push(structuredClone(body));
      if (bodies.length === 1) {
        const it = { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
        return reply([{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "q" } }, { type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "web_search_result", url: "https://example.com/a", title: "a" }] }], "pause_turn", { ...usage, iterations: Array.from({ length: 10 }, () => it) });
      }
      return reply(commits());
    },
  };
  const r = await runForecastArm(opts({ anthropic: model }));
  assert.equal(r.status, "completed");
  assert.equal(bodies.length, 2);
  assert.ok(!bodies[1].messages.some((m) => m.role === "assistant"), "the paused turn was dropped");
  assert.equal(removals(bodies[1]).length, 1);
  assert.equal(r.web_pages.length, 0, "pages from the dropped turn aren't evidence");
  assert.equal(r.dropped_paused_turns, 1);
});

test("C4-F1: after an Arm B overrun uses up the reserve, the commit turn may go up to the overrun allowance past the cap", async () => {
  let clock = Date.parse("2030-01-01T15:16:00Z");
  let n = 0;
  const model = {
    async createMessage(body) {
      n++;
      clock += 5_000;
      if (n === 1) return reply([{ type: "text", text: "searched" }], "end_turn", { input_tokens: 0, cache_creation_input_tokens: 100_000, output_tokens: 70_000 }); // $1.90
      return reply(commits(), "tool_use", { input_tokens: 0, cache_creation_input_tokens: 20_000, output_tokens: 2_000 });
    },
  };
  const r = await runForecastArm(opts({ anthropic: model, now: () => clock }));
  assert.equal(r.status, "completed");
  assert.ok(r.spend_usd > 2 && r.spend_usd <= 3, `spent ${r.spend_usd}`);
});

test("C4-F3: a note after the wrap-up's system message is a system message too", async () => {
  let clock = Date.parse("2030-01-01T15:25:30Z");
  const bodies = [];
  const model = {
    async createMessage(body) {
      bodies.push(structuredClone(body));
      return bodies.length === 1 ? reply([], "end_turn") : reply(commits());
    },
  };
  await runForecastArm(opts({ anthropic: model, now: () => clock }));
  const roles = bodies[1].messages.map((m) => m.role);
  for (let i = 1; i < roles.length; i++) assert.ok(!(roles[i - 1] === "system" && roles[i] === "user"), roles.join(","));
});

test("C4-F8: a model with no listed price doesn't run", async () => {
  let sent = 0;
  const r = await runForecastArm(opts({ config: { ...config, model: "claude-unpriced-9" }, anthropic: { async createMessage() { sent++; return reply(commits()); } } }));
  assert.equal(r.status, "failed_config");
  assert.equal(sent, 0);
});

test("C4-F6/B4-F5: Arm A fails when a required Mingstreet tool is gone, and forbidden argument values aren't run", async () => {
  const strictCfg = structuredClone(config);
  strictCfg.arms.A.mingstreet_tools.required = ["get_live_quotes"];
  const gone = await runForecastArm(opts({ arm: "A", config: strictCfg, mcp: mcpWith(["get_stock"]), anthropic: { async createMessage() { return reply(commits()); } } }));
  assert.equal(gone.status, "failed_mingstreet_unavailable");
  const calls = [];
  let n = 0;
  const model = {
    async createMessage() {
      n++;
      if (n === 1) return reply([tu("t1", "mingstreet__get_odds_reactions", { view: "alerts" }), tu("t2", "mingstreet__get_odds_reactions", { view: "tests" })]);
      return reply(commits());
    },
  };
  await runForecastArm(opts({ arm: "A", mcp: mcpWith(["get_odds_reactions"], calls), anthropic: model }));
  assert.deepEqual(calls.map((c) => c.args.view), ["tests"]);
});
