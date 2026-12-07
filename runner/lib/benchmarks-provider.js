// runner/lib/benchmarks-provider.js: benchmark probabilities for a stored
// forecast, from its own reference capture (coin flip, history, options
// market). Captures are loaded once and cached.

import { forForecast } from "../../adapters/mingstreet/benchmarks.js";

export function createBenchmarksProvider({ core, calendar, horizonDays = 1, freshSeconds = 1200 }) {
  const captures = new Map();
  async function capture(id) {
    if (!captures.has(id)) {
      captures.set(
        id,
        (async () => {
          const c = await core.inspector.getCapture(id);
          return c ? core.normalizeCapture?.(c) ?? c : null;
        })(),
      );
    }
    return captures.get(id);
  }
  return async function benchmarksFor(view) {
    const f = view.original?.body || view.original || view;
    const capId = f.market?.reference_capture_id;
    if (!capId) return null;
    const cap = await capture(capId);
    if (!cap) return null;
    const referenceDate = calendar.sessionDate(f.reference_time);
    const h = calendar.horizonEnd(f.reference_time, f.horizon_trading_days || horizonDays);
    return forForecast(
      {
        subject: f.subject,
        reference_time: f.reference_time,
        reference_date: referenceDate,
        reference_price: view.reference_price ?? cap.instruments?.[f.subject]?.price,
        horizon_end: h.end,
        horizon_date: h.date,
      },
      cap,
      { horizonDays: f.horizon_trading_days || horizonDays, freshSeconds },
    );
  };
}
