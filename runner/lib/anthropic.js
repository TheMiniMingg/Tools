// runner/lib/anthropic.js
//
// A minimal client for Anthropic's Messages API over fetch. The project keeps
// zero runtime dependencies (roadmap section 02), so this replaces the SDK for
// the one endpoint the runner needs.
//
// Retries: only answers that say the request was not processed (429, 529,
// 5xx, overloaded) and connection failures that happen before anything was
// sent. A timeout, or a connection lost after the request went out, is never
// retried: the first attempt may have been billed, and a retry could bill it
// again unmetered. Every request also stops at the run's deadline.
//
// Error messages never contain the key (they are redacted, and a malformed
// key is refused before any request).

import { checkKey, redact } from "./secrets.js";

const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2026-10-21";
// Connection errors raised before a request is sent: safe to retry.
const PRE_SEND = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"]);

export class AnthropicError extends Error {
  constructor(message, { status, type, body, maybeBilled = false } = {}) {
    super(message);
    this.name = "AnthropicError";
    this.status = status;
    this.type = type;
    this.body = body;
    // True when the request may have been processed (and billed) even though
    // no answer came back: the caller books its worst case.
    this.maybeBilled = maybeBilled;
  }
}

export function createAnthropicClient({
  apiKey,
  fetch = globalThis.fetch,
  url = API_URL,
  version = API_VERSION,
  betas = [],
  maxRetries = 4,
  timeoutMs = 10 * 60_000,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const k = checkKey("ANTHROPIC_API_KEY", apiKey);
  if (!k.ok) throw new AnthropicError(k.message, { type: "authentication_error" });
  const secrets = [apiKey];
  const clean = (s) => redact(s, secrets);
  return {
    // Exact input size of a request (free; POST /v1/messages/count_tokens).
    // One attempt, 15 s at most; any failure throws and the caller falls back
    // to a byte-length bound.
    async countTokens(body, { deadline = Infinity } = {}) {
      const left = Math.min(15_000, deadline - now());
      if (left < 1000) throw new AnthropicError("no time to count tokens", { type: "deadline" });
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), left);
      try {
        const headers = { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": version };
        if (betas.length) headers["anthropic-beta"] = betas.join(",");
        const payload = { model: body.model, system: body.system, tools: body.tools, messages: body.messages, ...(body.thinking ? { thinking: body.thinking } : {}) };
        const res = await fetch(url.replace(/\/messages$/, "/messages/count_tokens"), { method: "POST", headers, body: JSON.stringify(payload), signal: ctrl.signal });
        const text = await res.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* below */
        }
        if (res.status !== 200 || !Number.isFinite(json?.input_tokens)) throw new AnthropicError(`count_tokens ${res.status}: ${clean(json?.error?.message || "unreadable reply")}`, { status: res.status, type: "count_failed" });
        return { input_tokens: json.input_tokens };
      } catch (err) {
        if (err instanceof AnthropicError) throw err;
        throw new AnthropicError(`count_tokens failed: ${clean(err?.message || err)}`, { type: "count_failed" });
      } finally {
        clearTimeout(timer);
      }
    },

    // `deadline` (ms since epoch): no attempt runs or waits past it.
    async createMessage(body, { deadline = Infinity } = {}) {
      let attempt = 0;
      for (;;) {
        attempt += 1;
        const left = deadline - now();
        if (left < 1000) throw new AnthropicError("Run deadline reached before the request could be sent", { type: "deadline" });
        let res;
        let text;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), Math.min(timeoutMs, left));
        try {
          const headers = {
            "content-type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": version,
          };
          if (betas.length) headers["anthropic-beta"] = betas.join(",");
          res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: ctrl.signal });
          text = await res.text();
        } catch (err) {
          const code = err?.cause?.code || err?.code;
          if (err?.name === "AbortError" || ctrl.signal.aborted) {
            throw new AnthropicError(`Messages API request timed out after ${Math.round(Math.min(timeoutMs, left) / 1000)} s`, { type: "timeout", maybeBilled: true });
          }
          if (err instanceof TypeError && !code) {
            // A bad header or body: retrying can't fix it.
            throw new AnthropicError(`Could not send the Messages API request: ${clean(err.message)}`, { type: "client_error" });
          }
          if (PRE_SEND.has(code) && attempt <= maxRetries && deadline - now() > backoff(attempt) + 5000) {
            await sleep(backoff(attempt));
            continue;
          }
          throw new AnthropicError(`Network error calling the Messages API: ${clean(code || err?.message || err)}`, { type: "network_error", maybeBilled: !PRE_SEND.has(code) });
        } finally {
          clearTimeout(timer);
        }
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* handled below */
        }
        if (res.status === 200 && json) return json;
        if (res.status === 200) {
          // The request went through but the reply can't be read: it may
          // have been billed, and resending could bill it again.
          throw new AnthropicError("Messages API returned 200 with a body that is not JSON", { status: 200, type: "bad_response", maybeBilled: true });
        }
        const type = json?.error?.type || `http_${res.status}`;
        const message = clean(json?.error?.message || `HTTP ${res.status}`);
        const retryable = res.status === 429 || res.status === 529 || res.status >= 500 || type === "overloaded_error";
        if (retryable && attempt <= maxRetries) {
          const ra = Number(res.headers?.get?.("retry-after"));
          const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 60_000) : backoff(attempt);
          if (deadline - now() > wait + 5000) {
            await sleep(wait);
            continue;
          }
        }
        throw new AnthropicError(`Messages API ${res.status} ${type}: ${message}`, { status: res.status, type });
      }
    },
  };
}

function backoff(attempt) {
  return Math.min(30_000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 500);
}
