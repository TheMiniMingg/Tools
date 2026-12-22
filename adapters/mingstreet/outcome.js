// adapters/mingstreet/outcome.js
//
// Outcome source for the Ledger: the official daily close of a covered symbol,
// read from Mingstreet's saved daily bars (get_price_history), which come from
// Yahoo. The core calls getClose(subject, d) after the close.
//
// A close is returned only when it is final: the bar for d must exist and the
// payload's as_of must be after that day's close plus a settling margin, so an
// intraday bar labelled with today's date is never used as the close.
// Anything else is { status: 'missing', reason, code }, which leaves the
// forecast waiting instead of scoring it wrong. `code` says whether waiting is
// normal (NOT_FINAL, NO_BAR_YET, CLOSED_DAY) or a problem the settle job
// reports as a failure (SOURCE_ERROR, ASOF_NO_TIME, TOO_OLD, BAD_BAR).
//
// The margin: Mingstreet's post-close build has landed around 16:11 New York
// time (seen 2026-12-04: as_of 21:11:33Z), so the default margin is 10
// minutes. A close that changes later is corrected by the ledger (new record,
// old one kept and marked revised). 60 bars cover about three months of
// catch-up after an outage.

export const NORMAL_WAIT = new Set(["NOT_FINAL", "NO_BAR_YET", "CLOSED_DAY"]);

export function createOutcomeSource({ client, calendar, settleMarginMinutes = 10, bars = 60 } = {}) {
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
      if (!calendar.isTradingDay(d)) return { status: "missing", code: "CLOSED_DAY", reason: `${d} is not a trading day` };
      const r = await history(subject);
      const evidence = r.sha256
        ? { source: "mingstreet", tool: "get_price_history", args: r.args, observed_at: r.observedAt, sha256: r.sha256, text: r.text }
        : null;
      if (!r.ok) return { status: "missing", code: "SOURCE_ERROR", reason: `get_price_history failed: ${r.error?.code} ${r.error?.message || ""}`.trim(), evidence };
      const env = r.result || {};
      const rows = Array.isArray(env.results?.bars) ? env.results.bars : [];
      if (typeof env.as_of !== "string" || !/T\d\d:\d\d/.test(env.as_of) || !Number.isFinite(Date.parse(env.as_of))) {
        return { status: "missing", code: "ASOF_NO_TIME", reason: `saved bars for ${subject} carry as_of ${JSON.stringify(env.as_of ?? null)}, with no time of day, so a final close can't be told from an intraday one`, evidence };
      }
      const bar = rows.find((b) => b && b.t === d);
      if (!bar) {
        const oldest = rows.map((b) => b?.t).filter(Boolean).sort()[0];
        if (oldest && d < oldest) return { status: "missing", code: "TOO_OLD", reason: `${d} is older than the ${rows.length} saved bars for ${subject} (oldest ${oldest})`, evidence };
        return { status: "missing", code: "NO_BAR_YET", reason: `no daily bar for ${subject} on ${d} yet`, evidence };
      }
      if (typeof bar.c !== "number" || !Number.isFinite(bar.c) || bar.c <= 0) {
        return { status: "missing", code: "BAD_BAR", reason: `daily bar for ${subject} on ${d} has no valid close`, evidence };
      }
      const asOf = Date.parse(env.as_of);
      const finalAfter = calendar.closeTime(d).getTime() + settleMarginMinutes * 60_000;
      if (asOf < finalAfter) {
        return { status: "missing", code: "NOT_FINAL", reason: `saved bars for ${subject} are as of ${env.as_of}, before ${d}'s close was final`, evidence };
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
