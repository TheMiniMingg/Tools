// adapters/mingstreet/mcp-client.js
//
// A small, dependency-free client for Mingstreet's read-only MCP endpoint
// (https://mingstreet.app/mcp). Mingstreet speaks stateless Streamable HTTP:
// plain JSON-RPC over POST, JSON replies, no session IDs, and authorizes every
// request from the bearer token (the Owner key, MCP_OWNER_KEY).
//
// Every call returns the response text exactly as received plus its SHA-256,
// so callers can keep the verbatim response as evidence.
//
//   const mcp = createMcpClient({ ownerKey: process.env.MCP_OWNER_KEY });
//   const r = await mcp.callTool("get_price_history", { ticker: "SPY", bars: 5 });
//   // r = { ok, result, error, text, sha256, observedAt, ms, tool, args }
//
// Error codes: UNAUTHORIZED (401/403: missing, wrong or revoked key),
// QUOTA_EXCEEDED, TOOL_ERROR (Mingstreet's own code in error.toolCode),
// RPC_ERROR, BAD_RESPONSE, NETWORK, TIMEOUT, HTTP_<status>.

import { createHash } from "node:crypto";
import { checkKey, redact } from "../../runner/lib/secrets.js";

export const DEFAULT_URL = "https://mingstreet.app/mcp";
export const PROTOCOL_VERSION = "2025-11-25";

// Mingstreet allows 120 calls a minute per principal and 20 a minute for the
// tools that call Yahoo. Stay well under both.
export const LIVE_TOOLS = new Set(["get_live_quotes", "get_top_picks", "get_near_misses", "evaluate_position"]);
const DEFAULT_LIMITS = { perMinute: 90, livePerMinute: 15 };

export function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// Sliding one-minute window. `acquire()` resolves true when a call may
// start, or false if that would be after `deadline` (then it doesn't wait).
export function createRateLimiter({ perMinute, now = () => Date.now(), sleep = defaultSleep }) {
  const starts = [];
  return {
    async acquire({ deadline = Infinity } = {}) {
      for (;;) {
        const t = now();
        while (starts.length && t - starts[0] >= 60_000) starts.shift();
        if (starts.length < perMinute) {
          starts.push(t);
          return true;
        }
        const wait = 60_000 - (t - starts[0]) + 5;
        if (t + wait > deadline) return false;
        await sleep(wait);
      }
    },
  };
}

function defaultSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function createMcpClient({
  url = DEFAULT_URL,
  ownerKey,
  fetch = globalThis.fetch,
  now = () => Date.now(),
  sleep = defaultSleep,
  limits = DEFAULT_LIMITS,
  timeoutMs = 30_000,
  retries = 2,
  clientName = "mingstreet-tools",
} = {}) {
  if (typeof fetch !== "function") throw new Error("createMcpClient: no fetch implementation");
  // The owner key is sent with every request, so only over HTTPS.
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error("createMcpClient: the MCP URL is not a URL");
  }
  if (parsedUrl.protocol !== "https:") throw new Error("createMcpClient: the MCP URL must use https");
  const overall = createRateLimiter({ perMinute: limits.perMinute, now, sleep });
  const live = createRateLimiter({ perMinute: limits.livePerMinute, now, sleep });
  let nextId = 1;

  const keyCheck = ownerKey ? checkKey("MCP_OWNER_KEY", ownerKey) : { ok: false, message: "No Mingstreet owner key configured (MCP_OWNER_KEY is empty)" };
  const clean = (m) => redact(m, ownerKey ? [ownerKey] : []);

  // `deadline` (ms since epoch): nothing waits or runs past it.
  async function rpc(method, params, { tool, deadline = Infinity } = {}) {
    if (!keyCheck.ok) return fail("UNAUTHORIZED", keyCheck.message);
    let attempt = 0;
    for (;;) {
      attempt += 1;
      const late = () => fail("DEADLINE", "Run deadline reached before the call could be made");
      if (!(await overall.acquire({ deadline }))) return late();
      if (tool && LIVE_TOOLS.has(tool) && !(await live.acquire({ deadline }))) return late();
      const left = deadline - now();
      if (left < 1000) return late();
      const id = nextId++;
      const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
      const started = now();
      const observedAt = () => new Date(now()).toISOString();
      let res;
      let text;
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), Math.min(timeoutMs, left));
        try {
          res = await fetch(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${ownerKey}`,
              "mcp-protocol-version": PROTOCOL_VERSION,
              "user-agent": `${clientName}/1`,
            },
            body,
            signal: ctrl.signal,
          });
          text = await res.text();
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        const code = err?.name === "AbortError" ? "TIMEOUT" : "NETWORK";
        const cause = err?.cause?.code || err?.code;
        // A TypeError with no network cause is a bad header or body: a retry can't fix it.
        const fixable = !(err instanceof TypeError && !cause);
        if (fixable && attempt <= retries && deadline - now() > 1000 * attempt + 2000) {
          await sleep(1000 * attempt);
          continue;
        }
        return fail(code, clean(cause || err?.message || err), { observedAt: observedAt(), ms: now() - started });
      }
      const meta = { observedAt: observedAt(), ms: now() - started, httpStatus: res.status };
      if (res.status === 401 || res.status === 403) {
        return fail("UNAUTHORIZED", `Mingstreet refused the owner key (HTTP ${res.status})`, meta, text);
      }
      if (res.status === 429 || res.status >= 500) {
        // Mingstreet sends Retry-After (30 s) with an outage or rate limit.
        const ra = Number(res.headers?.get?.("retry-after"));
        const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 60_000) : 2000 * attempt;
        if (attempt <= retries && deadline - now() > wait + 2000) {
          await sleep(wait);
          continue;
        }
        return fail(res.status === 429 ? "QUOTA_EXCEEDED" : `HTTP_${res.status}`, `HTTP ${res.status}`, meta, text);
      }
      if (res.status !== 200) return fail(`HTTP_${res.status}`, `HTTP ${res.status}`, meta, text);
      const msg = parseBody(text, res.headers?.get?.("content-type"), id);
      if (!msg) return fail("BAD_RESPONSE", "Response was not JSON-RPC", meta, text);
      if (msg.id !== id) return fail("BAD_RESPONSE", "Response answered a different request", meta, text);
      if (msg.error) return fail("RPC_ERROR", clean(String(msg.error.message || "JSON-RPC error")).slice(0, 500), { ...meta, rpcCode: msg.error.code }, text);
      return { ok: true, rpcResult: msg.result, text, sha256: sha256Hex(text), ...meta };
    }
  }

  return {
    url,

    // Every tool, following nextCursor (at most 20 pages). `text` and
    // `sha256` are the first page's; `pages` has every page's fingerprint.
    async listTools({ deadline = Infinity } = {}) {
      const tools = [];
      const pages = [];
      let first = null;
      let cursor;
      for (let page = 0; page < 20; page++) {
        const r = await rpc("tools/list", cursor ? { cursor } : {}, { deadline });
        if (!r.ok) return r;
        const got = Array.isArray(r.rpcResult?.tools) ? r.rpcResult.tools : null;
        if (!got) return fail("BAD_RESPONSE", "tools/list returned no tools", r, r.text);
        first = first || r;
        tools.push(...got);
        pages.push(r.sha256);
        cursor = typeof r.rpcResult?.nextCursor === "string" && r.rpcResult.nextCursor ? r.rpcResult.nextCursor : null;
        if (!cursor) return { ok: true, tools, text: first.text, sha256: first.sha256, pages, observedAt: first.observedAt, ms: first.ms };
      }
      return fail("BAD_RESPONSE", "tools/list returned more than 20 pages");
    },

    // One tool call. `text` is the full HTTP response body as received;
    // `result` is the tool's JSON envelope (structuredContent, or the parsed
    // text content).
    async callTool(name, args = {}, { deadline = Infinity } = {}) {
      let r = await rpc("tools/call", { name, arguments: args }, { tool: name, deadline });
      // Mingstreet answers a per-minute overrun inside a 200 tool result.
      for (let i = 0; r.ok && isQuotaResult(r.rpcResult) && i < retries && deadline - now() > 20_000; i++) {
        await sleep(15_000);
        r = await rpc("tools/call", { name, arguments: args }, { tool: name, deadline });
      }
      const base = { tool: name, args };
      if (!r.ok) return { ...base, ...r };
      const res = r.rpcResult || {};
      const envelope = envelopeOf(res);
      const common = { ...base, text: r.text, sha256: r.sha256, observedAt: r.observedAt, ms: r.ms };
      if (res.isError) {
        const toolCode = envelope?.error?.code || "UNKNOWN";
        const code = toolCode === "QUOTA_EXCEEDED" ? "QUOTA_EXCEEDED" : "TOOL_ERROR";
        return { ok: false, result: envelope, error: { code, toolCode: clean(String(toolCode)).slice(0, 80), message: clean(String(envelope?.error?.message || "Tool error")).slice(0, 500) }, ...common };
      }
      if (envelope === undefined) {
        return { ok: false, result: null, error: { code: "BAD_RESPONSE", message: "Tool result had no JSON content" }, ...common };
      }
      return { ok: true, result: envelope, error: null, ...common };
    },
  };
}

function fail(code, message, meta = {}, text) {
  const out = { ok: false, result: null, error: { code, message }, ...meta };
  if (text !== undefined) {
    out.text = text;
    out.sha256 = sha256Hex(text);
  }
  return out;
}

function isQuotaResult(res) {
  return Boolean(res?.isError) && envelopeOf(res)?.error?.code === "QUOTA_EXCEEDED";
}

function envelopeOf(res) {
  if (res && typeof res.structuredContent === "object" && res.structuredContent !== null) return res.structuredContent;
  const t = Array.isArray(res?.content) ? res.content.find((c) => c?.type === "text") : null;
  if (!t) return undefined;
  try {
    return JSON.parse(t.text);
  } catch {
    return undefined;
  }
}

// JSON, or SSE-framed messages (for servers that answer that way): the
// message answering request `id` is picked out of the stream.
function parseBody(text, contentType, id) {
  const ct = String(contentType || "");
  if (ct.includes("text/event-stream") || /^\s*(event|data|id|:)/.test(text)) {
    const events = text.split(/\r?\n\r?\n/);
    let fallback = null;
    for (const ev of events) {
      const data = ev
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        continue;
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) continue;
      if (msg.id === id && ("result" in msg || "error" in msg)) return msg;
      if (("result" in msg || "error" in msg) && !fallback) fallback = msg;
    }
    return id === undefined ? fallback : null;
  }
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
