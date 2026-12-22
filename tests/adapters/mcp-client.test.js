import { test } from "node:test";
import assert from "node:assert/strict";
import { createMcpClient, createRateLimiter, sha256Hex } from "../../adapters/mingstreet/mcp-client.js";

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    const { status = 200, json, text, contentType = "application/json" } = await handler(body, init);
    const t = text ?? JSON.stringify(json);
    return { status, headers: { get: (k) => (k.toLowerCase() === "content-type" ? contentType : null) }, text: async () => t };
  };
  fn.calls = calls;
  return fn;
}

const envelope = { schema_version: "1.0", tool: "get_price_history", as_of: "2026-12-04T21:11:33.666Z", results: { ticker: "SPY", bars: [{ t: "2026-12-04", c: 728.08 }] } };
const okResult = (id) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(envelope) }], structuredContent: envelope, isError: false } });

test("callTool sends a bearer key and returns the envelope with a fingerprint of the verbatim body", async () => {
  let raw;
  const fetch = fakeFetch((body) => {
    raw = JSON.stringify(okResult(body.id));
    return { text: raw };
  });
  const mcp = createMcpClient({ ownerKey: "k".repeat(40), fetch, sleep: async () => {} });
  const r = await mcp.callTool("get_price_history", { ticker: "SPY", bars: 1 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.result, envelope);
  assert.equal(r.text, raw);
  assert.equal(r.sha256, sha256Hex(raw));
  assert.equal(fetch.calls[0].headers.authorization, `Bearer ${"k".repeat(40)}`);
  assert.equal(fetch.calls[0].body.method, "tools/call");
  assert.deepEqual(fetch.calls[0].body.params, { name: "get_price_history", arguments: { ticker: "SPY", bars: 1 } });
});

test("DL10: a revoked key fails clearly as UNAUTHORIZED and is not retried", async () => {
  const fetch = fakeFetch(() => ({ status: 401, json: { error: "invalid_token" } }));
  const mcp = createMcpClient({ ownerKey: "revoked-key-revoked-key-revoked-key", fetch, sleep: async () => {} });
  const r = await mcp.callTool("get_live_quotes", { tickers: ["SPY"] });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "UNAUTHORIZED");
  assert.equal(fetch.calls.length, 1);
  const none = createMcpClient({ ownerKey: "", fetch, sleep: async () => {} });
  assert.equal((await none.listTools()).error.code, "UNAUTHORIZED");
});

test("tool errors carry Mingstreet's code; quota overruns are retried", async () => {
  let n = 0;
  const fetch = fakeFetch((body) => {
    n += 1;
    if (n === 1) {
      const p = { error: { code: "QUOTA_EXCEEDED", message: "wait" } };
      return { json: { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(p) }], structuredContent: p, isError: true } } };
    }
    if (n === 2) return { json: okResult(body.id) };
    const p = { error: { code: "INVALID_INPUT", message: "bad ticker" } };
    return { json: { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(p) }], isError: true } } };
  });
  const slept = [];
  const mcp = createMcpClient({ ownerKey: "x".repeat(40), fetch, sleep: async (ms) => slept.push(ms) });
  assert.equal((await mcp.callTool("get_price_history", { ticker: "SPY" })).ok, true);
  assert.ok(slept.length >= 1);
  const bad = await mcp.callTool("get_price_history", { ticker: "ZZZZ" });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, "TOOL_ERROR");
  assert.equal(bad.error.toolCode, "INVALID_INPUT");
});

test("server errors are retried, then reported", async () => {
  const fetch = fakeFetch(() => ({ status: 503, text: "down" }));
  const mcp = createMcpClient({ ownerKey: "x".repeat(40), fetch, sleep: async () => {}, retries: 2 });
  const r = await mcp.callTool("get_stock", { ticker: "SPY" });
  assert.equal(r.error.code, "HTTP_503");
  assert.equal(fetch.calls.length, 3);
});

test("SSE-framed replies are understood", async () => {
  const fetch = fakeFetch((body) => ({ contentType: "text/event-stream", text: `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "get_stock" }] } })}\n\n` }));
  const mcp = createMcpClient({ ownerKey: "x".repeat(40), fetch, sleep: async () => {} });
  const r = await mcp.listTools();
  assert.equal(r.ok, true);
  assert.equal(r.tools[0].name, "get_stock");
});

test("rate limiter holds calls past the per-minute limit", async () => {
  let t = 0;
  const waits = [];
  const rl = createRateLimiter({ perMinute: 2, now: () => t, sleep: async (ms) => { waits.push(ms); t += ms; } });
  await rl.acquire();
  await rl.acquire();
  await rl.acquire();
  assert.equal(waits.length, 1);
  assert.ok(t >= 60_000);
});

test("N9: the owner key is only ever sent over https", () => {
  assert.throws(() => createMcpClient({ url: "http://mingstreet.app/mcp", ownerKey: "x".repeat(40), fetch: async () => {} }), /https/);
  assert.throws(() => createMcpClient({ url: "not a url", ownerKey: "x".repeat(40), fetch: async () => {} }), /not a URL/);
});

test("N9: a JSON reply that answers a different request id is refused", async () => {
  const fetch = fakeFetch((body) => ({ json: okResult(body.id + 1) }));
  const mcp = createMcpClient({ ownerKey: "x".repeat(40), fetch, sleep: async () => {} });
  const r = await mcp.callTool("get_price_history", {});
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "BAD_RESPONSE");
});

test("N9: tools/list follows nextCursor to collect every page", async () => {
  const fetch = fakeFetch((body) => {
    const page = body.params?.cursor === "p2" ? { tools: [{ name: "b" }] } : { tools: [{ name: "a" }], nextCursor: "p2" };
    return { json: { jsonrpc: "2.0", id: body.id, result: page } };
  });
  const mcp = createMcpClient({ ownerKey: "x".repeat(40), fetch, sleep: async () => {} });
  const r = await mcp.listTools();
  assert.equal(r.ok, true);
  assert.deepEqual(r.tools.map((t) => t.name), ["a", "b"]);
  assert.equal(r.pages.length, 2);
});

test("N9: a tool error's message is redacted and shortened before it is kept", async () => {
  const key = "secretownerkey".repeat(3);
  const err = { error: { code: "BAD_ARGS", message: `echo Bearer ${key} ${"z".repeat(2000)}` } };
  const fetch = fakeFetch((body) => ({ json: { jsonrpc: "2.0", id: body.id, result: { isError: true, structuredContent: err, content: [] } } }));
  const mcp = createMcpClient({ ownerKey: key, fetch, sleep: async () => {} });
  const r = await mcp.callTool("get_stock", {});
  assert.equal(r.error.code, "TOOL_ERROR");
  assert.ok(!r.error.message.includes(key));
  assert.ok(r.error.message.length <= 500);
});
