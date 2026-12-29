// runner/lib/spend.js
//
// Spend accounting and the hard cap. Prices are US dollars per million tokens
// (runner/config/pricing.json).
//
// Before every request the runner works out the most that request could bill
// and sends it only if that fits under the cap (less a 5% margin), trimming
// the output allowance to what is left. The worst case assumes:
//   - every input token is billed at the cache-write rate (prompt caching is
//     best-effort, so a cache read is never counted on);
//   - token counts are the previous request's exact billed size plus what was
//     added since at 1.5 characters a token, or a whole-body estimate at 2
//     characters a token, whichever is larger;
//   - Arm B's server tools: with dynamic filtering off, a request makes at
//     most (searches + fetches + 1) model calls; each call may use the whole
//     output allowance and re-reads everything before it (earlier calls'
//     output included), and each search or
//     fetch adds its maximum content, largest first (fetch: max_content_tokens;
//     search: the configured assumed_search_result_tokens, the one assumption
//     here, which test runs check);
//   - while research is allowed, every request keeps back the worst case of
//     one commit turn afterwards (with Arm B's web tools removed), so the
//     run can always afford to commit;
//   - with refusal fallback on, a second attempt at the dearest listed price;
//   - an unknown model is priced at the dearest listed price (the runner
//     refuses to run one anyway; see forecast-run.js).
// If a response still costs more than its projection, later projections are
// scaled up by the miss and the run is told to wrap up. Actual cost is booked
// from the response's usage (every attempt in usage.iterations when present);
// unreadable usage is booked at the projection.

const M = 1e6;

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

// US-only inference (usage.inference_geo "us") is billed at 1.1x.
export function geoMultiplier(u = {}) {
  const g = u.inference_geo;
  return g == null || g === "" || g === "global" || g === "not_available" ? 1 : 1.1;
}

function costOfOne(pricing, model, u = {}) {
  const p = priceFor(pricing, model);
  return geoMultiplier(u) * (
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
  const tokens = its ? its.reduce((s, it) => s + costOfOne(pricing, it.model || model, { inference_geo: usage.inference_geo, ...it }), 0) : costOfOne(pricing, model, usage);
  const searches = usage.server_tool_use?.web_search_requests || 0;
  return tokens + (searches * (pricing.web_search_per_1k || 0)) / 1000;
}

// Rough token count: about 3 characters per token for JSON-heavy text.
export function estimateTokens(value, charsPerToken = 3) {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  return Math.ceil(s.length / charsPerToken);
}

// server: { uses, increments, searches } for a request that offers server
// tools: at most `uses` searches and fetches, the k-th adding up to
// increments[k] tokens (perUseTokens for each, in the older form).
export function createSpendMeter({ pricing, model, capUsd, marginFraction = 0.05, fallback = false, now = () => Date.now() }) {
  if (!(capUsd > 0)) throw new Error("Spend cap must be a positive number of dollars");
  const p = priceFor(pricing, model);
  const dear = dearestPrice(pricing);
  const modelKnown = Boolean(pricing.models?.[model]);
  let spent = 0;
  let lastBilledInput = 0; // exact size of the last request's input
  let lastOutput = 0;
  // A miss on a request with server tools (more model calls than priced)
  // scales only later server-tool projections; a miss on a plain request
  // scales plain ones.
  const missFactor = { server: 1, plain: 1 };
  const mf = (server) => (server?.uses > 0 ? missFactor.server : missFactor.plain);
  // US-only inference bills 1.1x. The setup keeps the workspace global, so
  // the first request assumes that; from then on each response's reported
  // location sets it.
  let geoFactor = 1;
  const requests = [];
  const misses = [];

  // Model calls a request can make, and the input they read, worst case.
  function calls(server) {
    return server?.uses > 0 ? server.uses + 1 : 1;
  }
  // What each search or fetch can add, largest first (the worst order).
  function increments(server) {
    if (!server?.uses) return [];
    const inc = Array.isArray(server.increments) ? server.increments.slice(0, server.uses) : [];
    while (inc.length < server.uses) inc.push(server.perUseTokens || 0);
    return inc.sort((a, b) => b - a);
  }
  function inputSide(tokens, server) {
    const n = calls(server);
    const inc = increments(server);
    // Call k reads the prompt plus the content of the k tool uses before it.
    let inTokens = 0;
    let added = 0;
    for (let k = 0; k < n; k++) {
      inTokens += tokens + added;
      added += inc[k] || 0;
    }
    let usd = (inTokens * p.cache_write) / M;
    usd += ((server?.searches || 0) * (pricing.web_search_per_1k || 0)) / 1000;
    if (fallback) usd += (inTokens * dear.cache_write) / M;
    return usd * mf(server) * geoFactor;
  }
  // Each output token costs its output price in every call that can produce
  // it, and is re-read as input by every later call in the same request
  // (call k re-reads the output of calls 0..k-1).
  const perOutputToken = (server) => {
    const n = calls(server);
    const reread = (n * (n - 1)) / 2;
    return ((n * (p.output + (fallback ? dear.output : 0)) + reread * (p.cache_write + (fallback ? dear.cache_write : 0))) / M) * mf(server) * geoFactor;
  };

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

    // Model calls one request may make (server tools: one per allowed use, plus one).
    calls(server) {
      return calls(server);
    },

    // Tokens of the next request: the larger of a whole-body estimate (2
    // characters a token) and the last request's exact size plus its output
    // plus what was added since (1.5 characters a token).
    // With `counted` (the API's exact count), that count plus 2% is used;
    // with `strict`, the body's UTF-8 byte length, which no tokenizer can
    // exceed.
    // With `incremental` (Arm B, whose bodies carry byte-heavy search
    // results), the last billed input is the base once there is one.
    // With `strict`, sizes not taken from a bill are byte lengths.
    requestTokens(body, addedSinceLast, { counted, strict = false, incremental = false } = {}) {
      if (Number.isFinite(counted) && counted > 0) return Math.ceil(counted * 1.02);
      const bytes = (v) => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v ?? ""), "utf8");
      if (strict) return lastBilledInput ? lastBilledInput + lastOutput + bytes(addedSinceLast) : bytes(body);
      if (incremental && lastBilledInput) return lastBilledInput + lastOutput + estimateTokens(addedSinceLast ?? "", 1.5);
      const whole = estimateTokens(body, 2);
      if (!lastBilledInput) return whole;
      return Math.max(whole, lastBilledInput + lastOutput + estimateTokens(addedSinceLast ?? "", 1.5));
    },

    projectUsd(tokens, maxTokens, server) {
      return inputSide(tokens, server) + maxTokens * perOutputToken(server);
    },

    // The most a request can add to the conversation: every search and
    // fetch result, plus every model call's output.
    growthTokens(server, maxTokens) {
      return increments(server).reduce((a, b) => a + b, 0) + calls(server) * maxTokens;
    },

    // The largest output allowance that keeps the worst case under the cap
    // with `reserveUsd` still left over (for the commit turn), at most
    // `wanted`. 0 means the request can't be afforded. `extraUsd` lets a
    // request go that far past the cap (the commit turn after an overrun).
    affordableMaxTokens(tokens, wanted, server, reserveUsd = 0, extraUsd = 0) {
      const left = capUsd * (1 - marginFraction) + extraUsd - spent - reserveUsd - inputSide(tokens, server);
      if (left <= 0) return 0;
      return Math.max(0, Math.min(wanted, Math.floor(left / perOutputToken(server))));
    },

    book(response, projectedUsd, tokens, { server = false } = {}) {
      const u = response.usage || {};
      const its = Array.isArray(u.iterations) && u.iterations.length ? u.iterations : null;
      const fields = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
      const parts = its ? its : [u];
      const readable = parts.every((x) => x && fields.every((k) => x[k] == null || (Number.isFinite(x[k]) && x[k] >= 0)));
      if (!readable || (!its && fields.every((k) => u[k] == null))) {
        // No usable usage figures: book the worst case we projected.
        return this.bookWorstCase(projectedUsd, "unreadable usage", tokens);
      }
      const usd = costOfUsage(pricing, response.model || model, u);
      spent += usd;
      geoFactor = geoMultiplier(u);
      const last = parts[parts.length - 1];
      lastBilledInput = (last.input_tokens || 0) + (last.cache_read_input_tokens || 0) + (last.cache_creation_input_tokens || 0);
      // Earlier calls' output is already inside the last call's input.
      lastOutput = last.output_tokens || 0;
      const entry = { id: response.id, model: response.model || model, usage: u, usd, projected_usd: projectedUsd ?? null };
      if (Number.isFinite(projectedUsd) && usd > projectedUsd) {
        const kind = server ? "server" : "plain";
        // The projection already carried the earlier factor, so a second
        // miss scales it further.
        missFactor[kind] *= usd / Math.max(projectedUsd, 1e-6);
        misses.push({ id: response.id, usd, projected_usd: projectedUsd, server: Boolean(server) });
        entry.projection_missed = true;
      }
      requests.push(entry);
      return usd;
    },

    // The sizing base (last billed input and output), to go back to when the
    // turns it was taken from are dropped from the conversation. Money spent
    // and miss factors are never rolled back.
    snapshot() {
      return { lastBilledInput, lastOutput };
    },
    rebase(snap) {
      if (!snap) return;
      lastBilledInput = snap.lastBilledInput;
      lastOutput = snap.lastOutput;
    },

    // A request that may have been billed but gave no usage (timeout, lost
    // connection): book its projected worst case.
    // `tokens`, when known, is the request's projected input size, so the
    // next request's estimate doesn't build on an older request's size.
    bookWorstCase(projectedUsd, reason, tokens) {
      const usd = Number.isFinite(projectedUsd) ? projectedUsd : 0;
      spent += usd;
      if (Number.isFinite(tokens) && tokens > lastBilledInput) {
        lastBilledInput = tokens;
        lastOutput = 0;
      }
      requests.push({ id: null, model, usage: null, usd, worst_case: true, reason: reason || null });
      return usd;
    },
  };
}
