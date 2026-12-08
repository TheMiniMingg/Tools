// adapters/mingstreet/observer-targets.js: what the Inspector observes on
// Mingstreet, and Mingstreet as an observed source (docs/INTERFACES.md section 3).
//
// Routine slots: live quotes (10 symbols a call), the default option chain,
// daily bars and the stock page, per ledger instrument. The reference
// capture (observe.js --slot reference) adds the chain at the horizon's expiry.

export const QUOTE_BATCH = 10;
// Mingstreet tools whose values are live (fetched at call time, not from a saved build):
// the checker answers LIVE for them (pass as createInspector's liveTools).
export const LIVE_TOOLS = ['get_live_quotes', 'get_top_picks', 'get_near_misses', 'evaluate_position'];
export const HISTORY_BARS = 260; // a year of sessions and a little more: the history benchmark looks back 250

const chunk = (list, n) => {
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
};

export function quoteTargets(instruments) {
  return chunk(instruments, QUOTE_BATCH).map((c) => ({ tool: 'get_live_quotes', args: { tickers: c }, subject: c.length === 1 ? c[0] : null, kind: 'quote' }));
}

export function routineTargets(instruments) {
  return [
    ...quoteTargets(instruments),
    ...instruments.flatMap((ticker) => [
      { tool: 'get_option_chain', args: { ticker }, subject: ticker, kind: 'chain' },
      { tool: 'get_price_history', args: { ticker, bars: HISTORY_BARS }, subject: ticker, kind: 'daily_bar' },
      { tool: 'get_stock', args: { ticker }, subject: ticker, kind: null },
    ]),
  ];
}

export function referenceTargets(instruments) {
  return [
    ...quoteTargets(instruments),
    ...instruments.flatMap((ticker) => [
      { tool: 'get_option_chain', args: { ticker }, subject: ticker, kind: 'chain' },
      { tool: 'get_price_history', args: { ticker, bars: HISTORY_BARS }, subject: ticker, kind: 'daily_bar' },
    ]),
  ];
}

// Only times with a zone count; anything else is treated as missing.
const iso = (v) => (typeof v === 'string' && /T.*(Z|[+-]\d\d:\d\d)$/.test(v) && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);
const quotesOf = (json) => (Array.isArray(json?.results?.quotes) ? json.results.quotes : []);

/** The quote for one symbol in a get_live_quotes envelope, or null. */
export function quoteFor(json, symbol) {
  return quotesOf(json).find((q) => q && String(q.symbol).toUpperCase() === String(symbol).toUpperCase()) || null;
}

/** First listed expiration on or after the horizon date (the option the forecast would hold). */
export function expiryFor(expirations, horizonDate) {
  const dates = (expirations || []).map((e) => (typeof e === 'string' ? e : e?.date)).filter((d) => typeof d === 'string').sort();
  return dates.find((d) => d >= horizonDate) || null;
}

/** What each response says about itself, a slim copy of the fields forecasts use, and what is missing. */
export function describeMingstreet(target, json) {
  const r = json?.results;
  const warnings = Array.isArray(json?.warnings) ? json.warnings.map((w) => (typeof w === 'string' ? w : JSON.stringify(w))) : [];
  const base = { as_of: iso(json?.as_of), generated_at: iso(json?.generated_at), source_time: null, warnings, slim: null, missing: [] };
  if (!r || typeof r !== 'object') return { ...base, missing: ['results'] };
  switch (target.tool) {
    case 'get_live_quotes': {
      const want = Array.isArray(target.args?.tickers) ? target.args.tickers : [];
      const quotes = want.map((s) => ({ s, q: quoteFor(json, s) }));
      const missing = [];
      for (const { s, q } of quotes) {
        if (!q) missing.push(`quotes[${s}]`);
        else {
          if (typeof q.spot !== 'number') missing.push(`quotes[${s}].spot`);
          if (!iso(q.quoteAsOf)) missing.push(`quotes[${s}].quoteAsOf`);
        }
      }
      const slim = { quotes: quotes.filter((x) => x.q).map(({ q }) => ({ symbol: q.symbol, spot: q.spot ?? null, bid: q.bid ?? null, ask: q.ask ?? null, prevClose: q.prevClose ?? null, quoteAsOf: q.quoteAsOf ?? null, marketState: q.marketState ?? null })) };
      // Each symbol's own quote time; the batch's time is the oldest, and none if any quote lacks one.
      const subject_times = Object.fromEntries(want.filter((x) => typeof x === 'string').map((x) => [x, iso(quoteFor(json, x)?.quoteAsOf)]));
      const stamps = Object.values(subject_times);
      const sorted = stamps.filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b));
      return { ...base, source_time: sorted.length && sorted.length === stamps.length ? sorted[0] : null, subject_times, slim, missing };
    }
    case 'get_option_chain': {
      const calls = Array.isArray(r.calls) ? r.calls : null;
      const puts = Array.isArray(r.puts) ? r.puts : null;
      const missing = [];
      if (!calls) missing.push('calls');
      if (!puts) missing.push('puts');
      if (typeof r.spot !== 'number') missing.push('spot');
      if (!r.expiry) missing.push('expiry');
      return { ...base, source_time: iso(r.spot_as_of), slim: { ticker: r.ticker ?? null, spot: r.spot ?? null, spot_as_of: r.spot_as_of ?? null, expiry: r.expiry ?? null, calls_count: calls?.length ?? null, puts_count: puts?.length ?? null }, missing };
    }
    case 'get_price_history': {
      const bars = Array.isArray(r.bars) ? r.bars : null;
      const last = bars?.length ? bars[bars.length - 1] : null;
      return { ...base, slim: { ticker: r.ticker ?? null, interval: r.interval ?? null, bars_count: bars?.length ?? null, last }, missing: bars?.length ? [] : ['bars'] };
    }
    default:
      return base;
  }
}

/**
 * Mingstreet's MCP as an observed source. `client` is adapters/mingstreet/mcp-client.js's
 * createMcpClient(); every call keeps the response text exactly as received.
 */
export function mingstreetSource(client, { deadline = Infinity } = {}) {
  return {
    name: 'mingstreet',
    async call(target) {
      const r = await client.callTool(target.tool, target.args || {}, { deadline });
      return {
        status: r.ok ? 'ok' : 'failed',
        text: typeof r.text === 'string' ? r.text : undefined,
        json: r.ok ? r.result : undefined,
        error: r.ok ? null : r.error || { code: 'UNKNOWN', message: 'the call failed' },
        ms: r.ms,
        observed_at: r.observedAt,
      };
    },
    describe: describeMingstreet,
  };
}
