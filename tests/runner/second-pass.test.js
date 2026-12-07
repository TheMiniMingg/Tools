// Regression tests for the second round of audit findings (2026-12-07):
// strict spend cap, tool allow-list and separation, per-arm budget, capture
// timing, late saves, evidence failures and the live run page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runForecastArm, webToolDefs } from "../../runner/lib/forecast-run.js";
import { runCap, checkForbiddenTools, captureLateness } from "../../runner/lib/caps.js";
import { renderRunSummary, isFailure } from "../../runner/lib/summary.js";
import { effectiveSettings } from "../../runner/lib/settings.js";
import { defaultConfig } from "../../core/shared/index.js";

const ROOT = new URL("../../", import.meta.url);
const config = JSON.parse(readFileSync(new URL("runner/config/mingstreet.json", ROOT)));
// The fakes here offer only a few tools; the required-tools check has its own test.
config.arms.A.mingstreet_tools.required = [];
const pricing = JSON.parse(readFileSync(new URL("runner/config/pricing.json", ROOT)));
const usage = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

const tu = (id, name, input) => ({ type: "tool_use", id, name, input });
const commitInput = (subject, over = {}) => ({ subject, call: "CALL", p: 0.6, predicted_move_pct: 0.5, option: null, reasoning: "Made-up reasoning for a test forecast.", citations: [], ...over });

function ledger({ writtenAt = "2030-01-01T15:17:00Z", blobFails = false } = {}) {
  const saved = new Map();
  return {
    saved,
    async saveBlob() {
      if (blobFails) throw new Error("disk full");
      return "sha256:x";
    },
    async commitForecast(f, { requestId }) {
      if (saved.has(requestId)) return { record: saved.get(requestId), created: false };
      const rec = { request_id: requestId, written_at: writtenAt, body: { forecast_id: `F${saved.size + 1}`, ...f } };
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

function mcpWith(names, calls = []) {
  return {
    calls,
    async listTools() {
      return { ok: true, tools: names.map((name) => ({ name, description: name, inputSchema: { type: "object" } })) };
    },
    async callTool(name, args) {
      calls.push({ name, args });
      const result = { as_of: "2030-01-01T15:14:00Z", results: {} };
      return { ok: true, result, text: JSON.stringify(result), sha256: "s", observedAt: "2030-01-01T15:16:10Z" };
    },
  };
}

// ---- Spend ----

test("per-arm budget: a run gets at most half the day's cap, less what its arm already spent", () => {
  const caps = { run_usd: 2, day_usd: 4 };
  assert.equal(runCap(caps, {}), 2);
  assert.equal(runCap(caps, { spentArm: 1.5, spentToday: 1.5 }), 0.5);
  // Arm A was rerun and used its whole half: Arm B still has its own $2.
  assert.equal(runCap(caps, { spentArm: 0, spentToday: 2 }), 2);
  assert.equal(runCap(caps, { spentArm: 2, spentToday: 2 }), 0);
  assert.equal(runCap({ run_usd: 2, day_usd: 3 }, {}), 1.5);
});

test("Arm B's web tools run with dynamic filtering off, and one search per request", () => {
  const defs = webToolDefs(config.arms.B);
  for (const d of defs) assert.deepEqual(d.allowed_callers, ["direct"]);
  assert.equal(defs.find((d) => d.name === "web_search").max_uses, 1);
  assert.deepEqual(defs.find((d) => d.name === "web_search").blocked_domains, ["mingstreet.app"]);
});

test("the strict per-request worst case holds Arm B under its cap even when every response bills the maximum", async () => {
  let clock = Date.parse("2030-01-01T15:16:00Z");
  let n = 0;
  const model = {
    async createMessage(body) {
      n++;
      clock += 10_000;
      // Bill exactly what the runner projected for the full allowance. Once
      // the web tools are removed, a request makes one model call.
      const tokens = Math.ceil(JSON.stringify(body).length / 2);
      const removed = body.messages.some((m) => m.role === "system" && Array.isArray(m.content) && m.content.some((b) => b.type === "tool_removal"));
      const calls = removed ? 1 : 4;
      let input = 0;
      for (let k = 0; k < calls; k++) input += tokens + k * 20_000;
      const u = { input_tokens: 0, cache_creation_input_tokens: input, cache_read_input_tokens: 0, output_tokens: body.max_tokens * calls, server_tool_use: { web_search_requests: removed ? 0 : 1 } };
      if (removed) return { id: `m${n}`, model: "claude-opus-5-5", content: [{ type: "text", text: "no commits" }], stop_reason: "end_turn", usage: u };
      return { id: `m${n}`, model: "claude-opus-5-5", content: [{ type: "text", text: "searching" }], stop_reason: "pause_turn", usage: u };
    },
  };
  const r = await runForecastArm(opts({ anthropic: model, now: () => clock }));
  assert.ok(r.spend_usd <= 2, `spent ${r.spend_usd}`);
  assert.ok(["stopped_spend_cap", "incomplete"].includes(r.status), r.status);
});

test("Arm B keeps back enough for a commit turn: after a research request that bills its full worst case, it still commits under the cap", async () => {
  let clock = Date.parse("2030-01-01T15:16:00Z");
  const bodies = [];
  const model = {
    async createMessage(body) {
      bodies.push(structuredClone(body));
      clock += 5_000;
      const removed = body.messages.some((m) => m.role === "system" && Array.isArray(m.content) && m.content.some((b) => b.type === "tool_removal"));
      if (!removed) {
        // A research request billing the most its allowance permits.
        const tokens = Math.ceil(JSON.stringify(body).length / 2);
        // One billed iteration per model call, each re-reading what came before.
        const inc = [20_000, 6_000, 6_000];
        const iterations = [];
        let added = 0;
        for (let k = 0; k < 4; k++) {
          iterations.push({ type: "message", input_tokens: 0, cache_creation_input_tokens: tokens + added, cache_read_input_tokens: 0, output_tokens: body.max_tokens });
          added += (inc[k] || 0) + body.max_tokens;
        }
        const sum = (key) => iterations.reduce((a, it) => a + it[key], 0);
        return { id: `m${bodies.length}`, model: "claude-opus-5-5", content: [{ type: "text", text: "x".repeat(2000) }], stop_reason: "end_turn", usage: { input_tokens: 0, cache_creation_input_tokens: sum("cache_creation_input_tokens"), output_tokens: sum("output_tokens"), iterations, server_tool_use: { web_search_requests: 1 } } };
      }
      const tokens = Math.ceil(JSON.stringify(body).length / 2);
      return { id: "mc", model: "claude-opus-5-5", content: [tu("c1", "commit_forecast", commitInput("TSTA")), tu("c2", "commit_forecast", commitInput("TSTB"))], stop_reason: "tool_use", usage: { input_tokens: 0, cache_creation_input_tokens: tokens, output_tokens: 3000 } };
    },
  };
  const r = await runForecastArm(opts({ anthropic: model, now: () => clock }));
  assert.equal(r.status, "completed");
  assert.ok(r.spend_usd <= 2, `spent ${r.spend_usd}`);
  assert.ok(r.web_tools_removed_at);
  const notes = bodies.at(-1).messages.filter((m) => m.role === "system");
  assert.equal(notes.length, 1);
});

// ---- Tools ----

test("Arm A's allow-list leaves out the Owner's book, journal, house view and open-ended reads", () => {
  const allow = config.arms.A.mingstreet_tools.allow;
  for (const t of ["get_book_exposure", "evaluate_position", "stress_book", "whats_changed_for_me", "get_journal", "get_trade_instructions", "get_track_record", "get_house_view", "get_event_desk", "get_feature", "fetch", "get_running_costs", "get_site_settings"]) {
    assert.ok(!allow.includes(t), `${t} must not be offered`);
  }
  assert.ok(!allow.some((t) => t.startsWith("sports_")));
  assert.ok(allow.includes("get_option_chain") && allow.includes("get_live_quotes"));
});

test("a tool with required arguments isn't run without them", async () => {
  const calls = [];
  let n = 0;
  const model = {
    async createMessage() {
      n++;
      if (n === 1) return { id: "m1", model: "claude-opus-5-5", stop_reason: "tool_use", usage, content: [tu("t1", "mingstreet__get_event_risk", {}), tu("t2", "mingstreet__get_event_risk", { symbols: ["TSTA"] })] };
      return { id: "m2", model: "claude-opus-5-5", stop_reason: "tool_use", usage, content: [tu("c1", "commit_forecast", commitInput("TSTA")), tu("c2", "commit_forecast", commitInput("TSTB"))] };
    },
  };
  const r = await runForecastArm(opts({ arm: "A", anthropic: model, mcp: mcpWith(["get_event_risk"], calls) }));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, { symbols: ["TSTA"] });
  assert.equal(r.status, "completed");
});

test("commits never count toward the per-turn limit on research calls", async () => {
  const calls = [];
  let n = 0;
  const model = {
    async createMessage() {
      n++;
      if (n > 1) return { id: "m9", model: "claude-opus-5-5", stop_reason: "end_turn", usage, content: [{ type: "text", text: "" }] };
      const research = Array.from({ length: 6 }, (_, i) => tu(`t${i}`, "mingstreet__get_live_quotes", { tickers: ["TSTA"] }));
      return { id: "m1", model: "claude-opus-5-5", stop_reason: "tool_use", usage, content: [...research, tu("c1", "commit_forecast", commitInput("TSTA")), tu("c2", "commit_forecast", commitInput("TSTB"))] };
    },
  };
  const r = await runForecastArm(opts({ arm: "A", anthropic: model, mcp: mcpWith(["get_live_quotes"], calls) }));
  assert.equal(calls.length, 6);
  assert.equal(r.forecasts.length, 2);
  assert.equal(r.status, "completed");
});

test("an arm offered a tool it must never have doesn't run (Arm B and Mingstreet, Arm A and web search)", async () => {
  assert.deepEqual(checkForbiddenTools("B", [{ name: "web_search", source: "anthropic" }, { name: "commit_forecast", source: "runner" }]), []);
  assert.deepEqual(checkForbiddenTools("B", [{ name: "mingstreet__get_stock", source: "mingstreet" }]), ["mingstreet__get_stock"]);
  assert.deepEqual(checkForbiddenTools("B", [{ name: "quotes", source: "MingStreet" }]), ["quotes"]);
  assert.deepEqual(checkForbiddenTools("A", [{ name: "web_search", source: "anthropic" }]), ["web_search"]);
  assert.deepEqual(checkForbiddenTools("A", [{ name: "x_tool", source: "other" }], ["x_*"]), ["x_tool"]);
  // In a run: a configured pattern that matches an offered tool stops it before any request.
  let sent = 0;
  const model = { async createMessage() { sent++; throw new Error("must not be called"); } };
  const r = await runForecastArm(opts({ arm: "A", anthropic: model, mcp: mcpWith(["get_stock"]), config: { ...config, forbidden_tools: { A: ["mingstreet__get_stock"] } } }));
  assert.equal(r.status, "failed_config");
  assert.equal(sent, 0);
  assert.ok(isFailure(r.status));
});

test("effective settings carry the data repository's forbidden_tools for each arm", () => {
  const store = defaultConfig();
  store.arms.B.forbidden_tools = ["mingstreet__*", { source: "mingstreet" }];
  const s = effectiveSettings(config, store, new URL(".", ROOT).pathname);
  assert.deepEqual(s.forbidden_tools.B, ["mingstreet__*", { source: "mingstreet" }]);
  assert.deepEqual(s.forbidden_tools.A, []);
});

// ---- Timing and outcomes ----

test("a reference capture saved more than 5 minutes after the reference time, or with no saved time, isn't used", () => {
  const ref = Date.parse("2030-01-01T15:15:00Z");
  assert.equal(captureLateness({ saved_at: "2030-01-01T15:16:30Z" }, ref), null);
  assert.equal(captureLateness({ saved_at: "2030-01-01T15:20:00Z" }, ref), null);
  assert.match(captureLateness({ saved_at: "2030-01-01T15:20:01Z" }, ref), /more than 5 minutes/);
  assert.match(captureLateness({ capture_id: "c" }, ref), /no saved time/);
});

test("a forecast that reached the ledger after the deadline makes the run late_saves, a failure", async () => {
  const model = { async createMessage() { return { id: "m", model: "claude-opus-5-5", stop_reason: "tool_use", usage, content: [tu("c1", "commit_forecast", commitInput("TSTA")), tu("c2", "commit_forecast", commitInput("TSTB"))] }; } };
  const r = await runForecastArm(opts({ anthropic: model, ledger: ledger({ writtenAt: "2030-01-01T15:30:05Z" }) }));
  assert.equal(r.status, "late_saves");
  assert.ok(isFailure(r.status));
});

test("Mingstreet evidence that couldn't be saved makes the run failed_evidence", async () => {
  let n = 0;
  const model = {
    async createMessage() {
      n++;
      if (n === 1) return { id: "m1", model: "claude-opus-5-5", stop_reason: "tool_use", usage, content: [tu("t1", "mingstreet__get_live_quotes", { tickers: ["TSTA"] })] };
      return { id: "m2", model: "claude-opus-5-5", stop_reason: "tool_use", usage, content: [tu("c1", "commit_forecast", commitInput("TSTA")), tu("c2", "commit_forecast", commitInput("TSTB"))] };
    },
  };
  const r = await runForecastArm(opts({ arm: "A", anthropic: model, mcp: mcpWith(["get_live_quotes"]), ledger: ledger({ blobFails: true }) }));
  assert.equal(r.status, "failed_evidence");
});

// ---- Run page ----

test("live and test run pages show counts only; real forecasts stay in the private data repository", () => {
  const result = {
    arm: "B",
    status: "completed",
    model: "claude-opus-5-5",
    models_served: [],
    forecasts: [{ subject: "TSTA", call: "CALL", p: 0.61, saved_at: "2030-01-01T15:17:00Z" }],
    rejected: [{ subject: "TSTB", errors: ["p must be between 0 and 1"] }],
    missing: [],
    errors: [],
    mingstreet_calls: [],
    web_pages: [],
    tools: [],
    requests: 2,
    spend_usd: 0.4,
    cap_usd: 2,
  };
  const live = renderRunSummary({ result, runId: "r", date: "2030-01-01", mode: "live", referenceTimeEt: "10:15", referenceTime: "2030-01-01T15:15:00Z" });
  assert.ok(!live.includes("61%"));
  assert.ok(!live.includes("must be between"));
  assert.match(live, /1 saved/);
  const testRun = renderRunSummary({ result, runId: "r", date: "2030-01-01", mode: "test", referenceTimeEt: "10:15", referenceTime: "2030-01-01T15:15:00Z" });
  assert.ok(!testRun.includes("61%"));
  const dry = renderRunSummary({ result, runId: "r", date: "2030-01-01", mode: "dry", referenceTimeEt: "10:15", referenceTime: "2030-01-01T15:15:00Z" });
  assert.match(dry, /61%/);
});
