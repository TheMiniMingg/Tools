// runner/lib/spend.js
//
// Spend accounting and the hard cap. Prices are US dollars per million tokens
// (runner/config/pricing.json).
//
// Before every request the runner projects the most that request can bill
// and sends it only if that fits under the cap (less a small margin), trimming
// the output allowance to what is left. The projection is a worst case:
//   - input: only the prefix the previous response confirmed is in the cache
//     (cache_read + cache_creation, and only within 4 minutes) is priced at
//     the cache-read rate; everything else at the cache-write rate. After any
//     sign of a cache miss, nothing is assumed cached for the rest of the run.
//   - token counts: the larger of a character estimate of the whole body and
//     the previous request's exact billed size plus a generous estimate of
//     what was added since.
//   - server tools (Arm B): every allowed search or fetch adds its maximum
//     content at the write rate, again for each later step of the server's
//     loop; each step re-reads the prompt at the cache-read rate. (This is
//     the one assumption the worst case rests on; the miss rule below
//     catches it, and test runs record every projection next to the bill.)
//   - output: the whole max_tokens.
//   - with refusal fallback on, a second attempt at the dearest listed price.
//   - an unknown model is priced at the dearest listed price.
// If a response still costs more than its projection, later projections are
// scaled up by the miss and the run is told to wrap up.
// Actual cost is booked from the response's own usage (every attempt in
// usage.iterations when present).

const M = 1e6;
const CACHE_TTL_MS = 4 * 60_000; // Anthropic keeps a prefix 5 minutes; stay inside it.

function withDefaults(p) {
  return { input: p.input, output: p.output, cache_write: p.cache_write ?? p.input * 1.25, cache_read: p.cache_read ?? p.input * 0.1 };
}

export function dearestPrice(pricing) {
  const all = Object.values(pricing.models || {}).map(withDefaults);
  if (!all.length) throw new Error("runner/config/pricing.json lists no models");
  const max = (k) => Math.max(...all.map((p) => p[k]));
  return { input: max("input"), output: max("output"), cache_write: max("cache_write"), cache_read: max("cache_read") };
}

// The model's price, or the dearest listed price if the model isn't listed.
export function priceFor(pricing, model) {
  const p = pricing.models?.[model];
  return p ? withDefaults(p) : dearestPrice(pricing);
}

function costOfOne(pricing, model, u = {}) {
  const p = priceFor(pricing, model);
  return (
    ((u.input_tokens || 0) * p.input) / M +
    ((u.cache_creation_input_tokens || 0) * p.cache_write) / M +
    ((u.cache_read_input_tokens || 0) * p.cache_read) / M +
    ((u.output_tokens || 0) * p.output) / M
  );
}

// Dollar cost of one response: every attempt in usage.iterations (each at its
// own model's price) when present, else the top-level usage; plus searches.
export function costOfUsage(pricing, model, usage = {}) {
  const its = Array.isArray(usage.iterations) && usage.iterations.length ? usage.iterations : null;
  const tokens = its ? its.reduce((s, it) => s + costOfOne(pricing, it.model || model, it), 0) : costOfOne(pricing, model, usage);
  const searches = usage.server_tool_use?.web_search_requests || 0;
  return tokens + (searches * (pricing.web_search_per_1k || 0)) / 1000;
}

// Rough token count: about 3 characters per token for JSON-heavy text.
export function estimateTokens(value, charsPerToken = 3) {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  return Math.ceil(s.length / charsPerToken);
}

// server: { uses, perUseTokens, searches } for a request that offers server
// tools: at most `uses` searches and fetches, each adding up to perUseTokens.
export function createSpendMeter({ pricing, model, capUsd, marginFraction = 0.05, fallback = false, now = () => Date.now() }) {
  if (!(capUsd > 0)) throw new Error("Spend cap must be a positive number of dollars");
  const p = priceFor(pricing, model);
  const dear = dearestPrice(pricing);
  const modelKnown = Boolean(pricing.models?.[model]);
  let spent = 0;
  let cached = 0; // tokens the last response confirmed are in the cache
  let lastAt = -Infinity;
  let lastBilledInput = 0; // exact size of the last request's input
  let lastOutput = 0;
  let distrustCache = false;
  let missFactor = 1;
  const requests = [];
  const misses = [];

  function inputSide(tokens, server) {
    const c = !distrustCache && now() - lastAt < CACHE_TTL_MS ? Math.min(cached, tokens) : 0;
    let usd = ((tokens - c) * p.cache_write + c * p.cache_read) / M;
    if (server?.uses > 0) {
      const U = server.uses;
      // Content added by step k is re-read by every later step.
      usd += ((U * (U + 1)) / 2) * server.perUseTokens * p.cache_write / M;
      usd += (U * tokens * p.cache_read) / M; // each later step re-reads the prompt from cache
      usd += ((server.searches || 0) * (pricing.web_search_per_1k || 0)) / 1000;
    }
    if (fallback) usd += (tokens * dear.cache_write) / M + (server?.uses > 0 ? usd : 0);
    return usd * missFactor;
  }
  const perOutputToken = () => ((p.output + (fallback ? dear.output : 0)) / M) * missFactor;

  return {
    get spentUsd() {
      return spent;
    },
    get capUsd() {
      return capUsd;
    },
    get remainingUsd() {
      return Math.max(0, capUsd - spent);
    },
    get requests() {
      return requests.slice();
    },
    get misses() {
      return misses.slice();
    },
    get modelPriced() {
      return modelKnown;
    },

    // Tokens of the next request: the larger of a whole-body estimate and the
    // last request's exact size plus what was added since (at 2 chars/token).
    requestTokens(body, addedSinceLast) {
      const whole = estimateTokens(body, 3);
      if (!lastBilledInput) return whole;
      return Math.max(whole, lastBilledInput + lastOutput + estimateTokens(addedSinceLast ?? "", 2));
    },

    projectUsd(tokens, maxTokens, server) {
      return inputSide(tokens, server) + maxTokens * perOutputToken();
    },

    // The largest output allowance that keeps the worst case under the cap,
    // at most `wanted`. 0 means the request can't be afforded.
    affordableMaxTokens(tokens, wanted, server) {
      const left = capUsd * (1 - marginFraction) - spent - inputSide(tokens, server);
      if (left <= 0) return 0;
      return Math.max(0, Math.min(wanted, Math.floor(left / perOutputToken())));
    },

    book(response, projectedUsd) {
      const u = response.usage || {};
      const usd = costOfUsage(pricing, response.model || model, u);
      spent += usd;
      const its = Array.isArray(u.iterations) && u.iterations.length ? u.iterations : null;
      const last = its ? its[its.length - 1] : u;
      const read = last.cache_read_input_tokens || 0;
      const write = last.cache_creation_input_tokens || 0;
      if (cached > 0 && read < cached * 0.5) distrustCache = true; // the expected prefix wasn't read from cache
      if (its && its.some((it) => it.model && it.model !== model)) distrustCache = true;
      cached = read + write;
      lastBilledInput = (last.input_tokens || 0) + read + write;
      lastOutput = last.output_tokens || 0;
      lastAt = now();
      const entry = { id: response.id, model: response.model || model, usage: u, usd, projected_usd: projectedUsd ?? null };
      if (Number.isFinite(projectedUsd) && usd > projectedUsd) {
        missFactor = Math.max(missFactor, usd / Math.max(projectedUsd, 1e-6));
        misses.push({ id: response.id, usd, projected_usd: projectedUsd });
        entry.projection_missed = true;
      }
      requests.push(entry);
      return usd;
    },

    // A request that may have been billed but gave no usage (timeout, lost
    // connection): book its projected worst case.
    bookWorstCase(projectedUsd, reason) {
      const usd = Number.isFinite(projectedUsd) ? projectedUsd : 0;
      spent += usd;
      distrustCache = true;
      requests.push({ id: null, model, usage: null, usd, worst_case: true, reason: reason || null });
      return usd;
    },
  };
}
