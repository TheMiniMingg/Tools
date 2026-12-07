// runner/lib/anthropic.js
//
// A minimal client for Anthropic's Messages API over fetch. The project keeps
// zero runtime dependencies (roadmap section 02), so this replaces the SDK for
// the one endpoint the runner needs. It retries rate limits, overloads and
// server errors with backoff, honours retry-after, and never retries a 4xx
// that a retry can't fix.

const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2026-10-21";

export class AnthropicError extends Error {
  constructor(message, { status, type, body } = {}) {
    super(message);
    this.name = "AnthropicError";
    this.status = status;
    this.type = type;
    this.body = body;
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
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  if (!apiKey) throw new AnthropicError("ANTHROPIC_API_KEY is not set", { type: "authentication_error" });
  return {
    async createMessage(body) {
      let attempt = 0;
      for (;;) {
        attempt += 1;
        let res;
        let text;
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), timeoutMs);
          try {
            const headers = {
              "content-type": "application/json",
              "x-api-key": apiKey,
              "anthropic-version": version,
            };
            if (betas.length) headers["anthropic-beta"] = betas.join(",");
            res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: ctrl.signal });
            text = await res.text();
          } finally {
            clearTimeout(timer);
          }
        } catch (err) {
          if (attempt <= maxRetries) {
            await sleep(backoff(attempt));
            continue;
          }
          throw new AnthropicError(`Network error calling the Messages API: ${err?.message || err}`, { type: "network_error" });
        }
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* handled below */
        }
        if (res.status === 200 && json) return json;
        const type = json?.error?.type || `http_${res.status}`;
        const message = json?.error?.message || `HTTP ${res.status}`;
        const retryable = res.status === 429 || res.status === 529 || res.status >= 500 || type === "overloaded_error";
        if (retryable && attempt <= maxRetries) {
          const ra = Number(res.headers?.get?.("retry-after"));
          await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 60_000) : backoff(attempt));
          continue;
        }
        throw new AnthropicError(`Messages API ${res.status} ${type}: ${message}`, { status: res.status, type, body: json });
      }
    },
  };
}

function backoff(attempt) {
  return Math.min(30_000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 500);
}
