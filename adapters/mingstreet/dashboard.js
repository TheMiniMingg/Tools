// adapters/mingstreet/dashboard.js: the Mingstreet project's parts for the
// `integrity` command and dashboard (cli/lib/backend.js loads this file when
// integrity.config.json says "project": "mingstreet"; docs/UI-DATA.md).
//
// Returns the US market calendar, the Inspector's live tools and describe(),
// and the snapshot options: project names, the observer's times, benchmark
// probabilities for each forecast, and the explore groups' project details.
// Read-only: nothing here writes to the data repository.

import { readFileSync } from "node:fs";
import { createUsMarketCalendar } from "./calendar.js";
import { LIVE_TOOLS, describeMingstreet } from "./observer-targets.js";
import { createBenchmarksProvider } from "../../runner/lib/benchmarks-provider.js";
import { normalizeCapture } from "../../runner/lib/core.js";

// New York times the observer runs on trading days (.github/workflows/observe.yml).
export const OBSERVER_SLOTS = ["09:40", "12:40", "15:40", "16:40"];
// The funds in the starting list; anything else counts as a single stock.
export const FUNDS = ["SPY", "QQQ", "IWM", "DIA"];
export const MARKET_SUBJECT = "SPY";

function release(env) {
  if (env?.TOOLS_REF) return String(env.TOOLS_REF).slice(0, 80);
  try {
    const v = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
    return v && v !== "0.0.0" ? v : null;
  } catch {
    return null;
  }
}

export async function dashboard({ store, config = {}, env = process.env } = {}) {
  const calendar = createUsMarketCalendar();
  // Its own Inspector instance only to read reference captures back for the
  // benchmarks (the backend's is built after this returns).
  const { createInspector } = await import("../../core/inspector/index.js");
  const inspector = createInspector({ store, config, liveTools: LIVE_TOOLS, describe: describeMingstreet });
  const core = { inspector, normalizeCapture: (c) => normalizeCapture(c, store) };
  const benchmarks = createBenchmarksProvider({
    core,
    calendar,
    horizonDays: config.horizon_trading_days || 1,
    freshSeconds: config.freshness_seconds?.chain ?? 1200,
  });
  const reference = typeof config.reference_time === "string" ? config.reference_time : "10:15";
  const instruments = Array.isArray(config.instruments) ? config.instruments : [];
  const funds = FUNDS.filter((s) => !instruments.length || instruments.includes(s));
  return {
    calendar,
    inspector: { liveTools: LIVE_TOOLS, describe: describeMingstreet },
    snapshotOptions: {
      project: {
        name: "Mingstreet",
        kind: "market",
        tested: "Mingstreet",
        arms: { A: "with Mingstreet", B: "web search only" },
        release: release(env),
      },
      observerSlots: OBSERVER_SLOTS.slice(),
      slotsText: `The observer reads Mingstreet at ${OBSERVER_SLOTS.slice(0, -1).join(", ")} and ${OBSERVER_SLOTS.at(-1)} New York time on trading days, and the forecast job saves a reference capture at ${reference}.`,
      // A failure for one forecast leaves its benchmarks out, not the page.
      benchmarks: async (view) => {
        try {
          return await benchmarks(view);
        } catch {
          return null;
        }
      },
      // Event risk is left out: Arm A's first cited value from get_event_risk
      // isn't a dependable level reading.
      explore: {
        ...(!instruments.length || instruments.includes(MARKET_SUBJECT) ? { market: { subject: MARKET_SUBJECT, reference } } : {}),
        ...(funds.length ? { funds } : {}),
      },
    },
  };
}
