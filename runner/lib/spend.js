// runner/lib/spend.js
//
// Spend accounting and the hard cap. Prices are US dollars per million tokens
// (runner/config/pricing.json). The cap is enforced before every request:
// the runner never sends a request whose projected cost would take the run
// past its cap, and it trims the request's output allowance to what is left.
// Actual cost is then booked from the response's own usage figures.

export function priceFor(pricing, model) {
  const p = pricing.models?.[model];
  if (!p) throw new Error(`No price for model ${model} in runner/config/pricing.json`);
  return p;
}

// Dollar cost of one response from its usage block.
export function costOfUsage(pricing, model, usage = {}) {
  const p = priceFor(pricing, model);
  const M = 1e6;
  const search = usage.server_tool_use?.web_search_requests || 0;
  return (
    ((usage.input_tokens || 0) * p.input) / M +
    ((usage.cache_creation_input_tokens || 0) * (p.cache_write ?? p.input * 1.25)) / M +
    ((usage.cache_read_input_tokens || 0) * (p.cache_read ?? p.input * 0.1)) / M +
    ((usage.output_tokens || 0) * p.output) / M +
    (search * (pricing.web_search_per_1k || 0)) / 1000
  );
}

// Rough token count for a request body: about 3 characters per token for
// JSON-heavy text (on the high side, so projections err toward stopping
// early), rounded up. Used only for projections, never for billing.
export function estimateTokens(value) {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  return Math.ceil(s.length / 3);
}

// `marginFraction` of the cap is held back from projections to absorb the
// difference between projected and billed usage (for example a cache miss).
export function createSpendMeter({ pricing, model, capUsd, marginFraction = 0.05 }) {
  if (!(capUsd > 0)) throw new Error("Spend cap must be a positive number of dollars");
  const p = priceFor(pricing, model);
  const M = 1e6;
  let spent = 0;
  let cachedPrefixTokens = 0; // tokens of the request already sent (cacheable)
  const requests = [];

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

    // Projected cost of the input side of the next request, assuming the part
    // already sent is read from cache and the new part is written to it.
    projectInputUsd(requestTokens, { maxSearches = 0 } = {}) {
      const fresh = Math.max(0, requestTokens - cachedPrefixTokens);
      const cached = Math.min(cachedPrefixTokens, requestTokens);
      return (
        (fresh * (p.cache_write ?? p.input * 1.25)) / M +
        (cached * (p.cache_read ?? p.input * 0.1)) / M +
        (maxSearches * (pricing.web_search_per_1k || 0)) / 1000
      );
    },

    // The largest output allowance that keeps the projected request under the
    // cap, at most `wanted`. 0 means the request can't be afforded.
    affordableMaxTokens(requestTokens, wanted, opts) {
      const left = capUsd * (1 - marginFraction) - spent - this.projectInputUsd(requestTokens, opts);
      if (left <= 0) return 0;
      return Math.max(0, Math.min(wanted, Math.floor((left * M) / p.output)));
    },

    book(response, requestTokens) {
      const m = response.model || model;
      const usd = costOfUsage(pricing, pricing.models?.[m] ? m : model, response.usage);
      spent += usd;
      cachedPrefixTokens = requestTokens;
      requests.push({ id: response.id, model: m, usage: response.usage, usd });
      return usd;
    },
  };
}
