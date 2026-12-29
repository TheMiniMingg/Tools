// The data_used a run attaches must always pass the ledger's own checks
// (core/ledger/formats.js): a forecast the ledger refuses for a reason the
// model can't fix would be lost. Made-up instruments and pages only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { runForecastArm, fitDataUsed, DATA_USED_MAX } from "../../runner/lib/forecast-run.js";

const config = JSON.parse(readFileSync(new URL("../../runner/config/mingstreet.json", import.meta.url)));
config.arms.A.mingstreet_tools.required = [];
const pricing = JSON.parse(readFileSync(new URL("../../runner/config/pricing.json", import.meta.url)));
const instruments = [{ subject: "TSTA", reference_price: 100, option_expiry: "2030-01-02" }];
const capture = { capture_id: "cap-test-1", instruments: { TSTA: { price: 100 } } };
const base = {
  config, pricing, prompts: { shared: "s", arm: "a" }, capture, instruments,
  referenceTime: "2030-01-01T15:15:00.000Z", referenceTimeEt: "2030-01-01 10:15", referenceDate: "2030-01-01",
  horizonDate: "2030-01-02", horizonEnd: "2030-01-02T21:00:00.000Z", horizonCloseEt: "16:00",
  capUsd: 2, deadlineMs: Date.parse("2030-01-01T15:30:00.000Z"), deadlineEt: "10:30",
};
const usage = { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const model = (steps) => {
  let i = 0;
  return { async createMessage() {
    const content = steps[Math.min(i++, steps.length - 1)];
    return { id: `m${i}`, model: "claude-opus-5-5", content, stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn", usage };
  } };
};
const tu = (id, name, input) => ({ type: "tool_use", id, name, input });
const commit = (over = {}) => ({ subject: "TSTA", call: "CALL", p: 0.6, predicted_move_pct: 0.5, option: null, reasoning: "Made-up reasoning.", citations: [], ...over });
function fakeLedger({ failBlob = () => false } = {}) {
  const saved = new Map();
  let n = 0;
  return {
    saved,
    async saveBlob() {
      n += 1;
      if (failBlob(n)) throw new Error("disk full (made up)");
      return `sha256:${String(n).padStart(64, "0")}`;
    },
    async commitForecast(f, { requestId }) {
      const rec = { request_id: requestId, body: { forecast_id: `F${saved.size + 1}`, ...f } };
      saved.set(requestId, rec);
      return { record: rec, created: true };
    },
  };
}
const now = () => Date.parse("2030-01-01T15:15:30Z");

async function armB() {
  const results = Array.from({ length: 260 }, (_, i) => ({ type: "web_search_result", url: `https://example.com/p${i}`, title: "T", page_age: null }));
  const ledger = fakeLedger();
  const r = await runForecastArm({ ...base, arm: "B", anthropic: model([
    [
      { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "TSTA news" } },
      { type: "web_search_tool_result", tool_use_id: "s1", content: results },
      { type: "server_tool_use", id: "s2", name: "web_search", input: {} },
      { type: "server_tool_use", id: "s3", name: "web_fetch", input: { url: "https://example.org/read" } },
      { type: "web_fetch_tool_result", tool_use_id: "s3", content: { type: "web_fetch_result", url: "https://example.org/read", retrieved_at: "2030-01-01T15:15:20Z", content: { type: "document", source: { type: "text", data: "x" } } } },
      { type: "web_fetch_tool_result", tool_use_id: "s4", content: { type: "web_fetch_result", url: `https://example.org/${"x".repeat(2100)}`, content: { type: "document", source: { type: "text", data: "x" } } } },
      tu("t1", "commit_forecast", commit({ citations: [
        { ref: "https://example.org/read", field: "", value: "€".repeat(400) },
        ...Array.from({ length: 29 }, (_, i) => ({ ref: "https://example.com/p259", field: `f${i}`, value: String(i) })),
      ] })),
    ],
    [{ type: "text", text: "" }],
  ]), ledger, now });
  if (!ledger.saved.size) throw new Error(JSON.stringify({ status: r.status, errors: r.errors, rejected: r.rejected }).slice(0, 1500));
  return { r, f: ledger.saved.get("arm-b:2030-01-01:TSTA").body };
}

async function armA() {
  const mcp = {
    async listTools() { return { ok: true, tools: [{ name: "get_live_quotes", description: "q", inputSchema: { type: "object", properties: { tickers: { type: "array" } } } }] }; },
    async callTool(name, args) {
      const result = { tool: name, as_of: "2030-01-01T15:14:00Z", results: { quotes: [{ symbol: "TSTA", spot: 100.2 }] } };
      return { ok: true, tool: name, args, result, text: JSON.stringify(result), sha256: "0".repeat(64), observedAt: "2030-01-01T15:16:00.000Z" };
    },
  };
  const ledger = fakeLedger({ failBlob: (n) => n === 1 });
  const r = await runForecastArm({ ...base, arm: "A", anthropic: model([
    [tu("t1", "mingstreet__get_live_quotes", { tickers: ["TSTA"] })],
    [tu("t2", "mingstreet__get_live_quotes", { tickers: ["TSTA"] })],
    [tu("t3", "commit_forecast", commit({ citations: [{ ref: "M1", field: "results.quotes[0].spot", value: "100.2" }, { ref: "M2", field: "results.quotes[0].spot", value: "100.2" }] }))],
    [{ type: "text", text: "" }],
  ]), mcp, ledger, now });
  return { r, f: ledger.saved.get("arm-a:2030-01-01:TSTA").body };
}

test("Arm B: data_used fits the ledger (200 entries, cited first, no query-less search, long URL skipped, cited sized)", async () => {
  const { r, f } = await armB();
  assert.equal(f.data_used.length, DATA_USED_MAX);
  assert.ok(f.data_used.every((d) => d.via !== "search" || d.query));
  assert.ok(f.data_used.some((d) => d.via === "fetch" && d.url === "https://example.org/read"));
  assert.ok(f.data_used.every((d) => !d.url || d.url.length <= 2000));
  const read = f.data_used.find((d) => d.url === "https://example.org/read");
  assert.equal(read.cited[0].path, "(no field named)");
  assert.equal(read.cited[0].cited_text.length, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(read.cited[0].value)) <= 1024);
  const p259 = f.data_used.find((d) => d.url === "https://example.com/p259");
  assert.equal(p259.cited.length, 29); // cited, so kept despite being past the 200th
  assert.ok(r.data_used_trimmed > 0);
  assert.equal(r.data_used_skipped, 1);
});

test("Arm A: a call whose response wasn't saved is a failed entry with nothing cited", async () => {
  const { r, f } = await armA();
  const [m1, m2] = f.data_used;
  assert.equal(m1.response_fingerprint, null);
  assert.equal(m1.error, "response not saved");
  assert.deepEqual(m1.cited, []);
  assert.equal(m2.cited.length, 1);
  assert.ok(r.unmatched_citations.some((c) => c.ref === "M1" && c.response_saved === false));
});

test("fitDataUsed keeps order and prefers cited, then reads and searches, then result listings", () => {
  const e = [
    ...Array.from({ length: 150 }, (_, i) => ({ kind: "web", via: "search_result", url: `u${i}` })),
    ...Array.from({ length: 100 }, (_, i) => ({ kind: "web", via: "fetch", url: `f${i}`, ...(i === 99 ? { cited: [{ path: "p", value: 1 }] } : {}) })),
  ];
  const res = {};
  const out = fitDataUsed(e, res);
  assert.equal(out.length, 200);
  assert.equal(out.filter((d) => d.via === "fetch").length, 100);
  assert.equal(out[0].url, "u0");
  assert.equal(res.data_used_trimmed, 50);
});

// With core's ledger present (after its PR merges), the real validator takes both.
const ledgerHere = existsSync(new URL("../../core/ledger/formats.js", import.meta.url)) && existsSync(new URL("../ledger/helpers.js", import.meta.url));
test("the real ledger accepts both arms' data_used", { skip: !ledgerHere && "core/ledger not merged here yet" }, async () => {
  const { setup, runs, mk } = await import("../ledger/helpers.js");
  const { ledger } = setup();
  await runs(ledger);
  const b = (await armB()).f.data_used;
  const a = (await armA()).f.data_used;
  await ledger.forRun("rb").commitForecast(mk("SYM-A", 0.6, "CALL", { input: { data_used: b } }), { requestId: "b1" });
  await ledger.forRun("ra").commitForecast(mk("SYM-A", 0.6, "CALL", { input: { data_used: a } }), { requestId: "a1" });
});
