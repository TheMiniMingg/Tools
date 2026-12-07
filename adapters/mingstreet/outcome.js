// adapters/mingstreet/outcome.js
//
// Outcome source for the Ledger: the official daily close of a covered symbol,
// read from Mingstreet's saved daily bars (get_price_history), which come from
// Yahoo. The core calls getClose(subject, d) after the close.
//
// A close is returned only when it is final: the bar for d must exist and the
// payload's as_of must be after that day's close plus a settling margin, so an
// intraday bar labelled with today's date is never used as the close. Anything
// else is { status: 'missing', reason }, which leaves the forecast waiting
// instead of scoring it wrong.

export function createOutcomeSource({ client, calendar, settleMarginMinutes = 20, bars = 10 } = {}) {
  if (!client || typeof client.callTool !== "function") throw new Error("createOutcomeSource: client with callTool is required");
  if (!calendar) throw new Error("createOutcomeSource: calendar is required");
  const cache = new Map(); // subject -> Promise<callTool result>

  function history(subject) {
    if (!cache.has(subject)) cache.set(subject, client.callTool("get_price_history", { ticker: subject, interval: "daily", bars }));
    return cache.get(subject);
  }

  return {
    name: "mingstreet:get_price_history",

    async getClose(subject, d) {
      if (!calendar.isTradingDay(d)) return { status: "missing", reason: `${d} is not a trading day` };
      const r = await history(subject);
      const evidence = r.sha256
        ? { source: "mingstreet", tool: "get_price_history", args: r.args, observed_at: r.observedAt, sha256: r.sha256, text: r.text }
        : null;
      if (!r.ok) return { status: "missing", reason: `get_price_history failed: ${r.error?.code} ${r.error?.message || ""}`.trim(), evidence };
      const env = r.result || {};
      const rows = Array.isArray(env.results?.bars) ? env.results.bars : [];
      const bar = rows.find((b) => b && b.t === d);
      if (!bar) return { status: "missing", reason: `no daily bar for ${subject} on ${d} yet`, evidence };
      if (typeof bar.c !== "number" || !Number.isFinite(bar.c) || bar.c <= 0) {
        return { status: "missing", reason: `daily bar for ${subject} on ${d} has no valid close`, evidence };
      }
      const asOf = Date.parse(env.as_of);
      const finalAfter = calendar.closeTime(d).getTime() + settleMarginMinutes * 60_000;
      if (!Number.isFinite(asOf) || asOf < finalAfter) {
        return { status: "missing", reason: `saved bars for ${subject} are as of ${env.as_of || "unknown"}, before ${d}'s close was final`, evidence };
      }
      return {
        status: "ok",
        value: bar.c,
        as_of: env.as_of,
        evidence: { ...evidence, field: `results.bars[t=${d}].c` },
      };
    },

    // Forget cached responses (for a long-lived process).
    reset() {
      cache.clear();
    },
  };
}
