// runner/lib/settings.js
//
// One source of truth: the schedule and money settings (instruments,
// reference time, horizon, commit window, caps, freshness, pause) come from
// the data repository's integrity.config.json, which the tools edit and the
// ledger records. The runner's own file (runner/config/mingstreet.json) holds
// only how the runner talks to the model (model, effort, tool limits, arms'
// tool lists). runner/config/instruments.json is used only when the data
// repository's config names no instruments, and the run says so.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig } from "../../core/shared/index.js";

export function effectiveSettings(runnerConfig, storeConfig, root) {
  let instruments = storeConfig.instruments || [];
  let instrumentsSource = "integrity.config.json";
  if (!instruments.length && runnerConfig.default_instruments_file) {
    instruments = JSON.parse(readFileSync(resolve(root, runnerConfig.default_instruments_file), "utf8")).instruments;
    instrumentsSource = runnerConfig.default_instruments_file;
  }
  return {
    ...runnerConfig,
    instruments,
    instruments_source: instrumentsSource,
    timezone: storeConfig.timezone,
    reference_time: storeConfig.reference_time,
    horizon_trading_days: storeConfig.horizon_trading_days,
    commit_window_minutes: storeConfig.commit_window_minutes,
    caps: { run_usd: storeConfig.caps.run_usd, day_usd: storeConfig.caps.day_usd },
    freshness_seconds: storeConfig.freshness_seconds,
    paused: storeConfig.paused,
    forbidden_tools: Object.fromEntries(Object.entries(storeConfig.arms || {}).map(([k, a]) => [k, a.forbidden_tools || []])),
  };
}

export async function loadEffectiveSettings({ root, runnerConfigPath = "runner/config/mingstreet.json", dataDir }) {
  const runnerConfig = JSON.parse(readFileSync(resolve(root, runnerConfigPath), "utf8"));
  const storeConfig = await loadConfig(dataDir);
  return effectiveSettings(runnerConfig, storeConfig, root);
}

// What's wrong with an instrument list the observer would be given (null when
// it is fine): runner/instruments.js prints the list only when it passes.
export function instrumentListProblem(list) {
  if (!Array.isArray(list) || !list.length) return "no instruments: integrity.config.json names none and runner/config/instruments.json is empty";
  const bad = list.filter((s) => typeof s !== "string" || !/^[A-Z0-9.^-]{1,15}$/.test(s));
  if (bad.length) return `instruments that aren't tickers: ${bad.slice(0, 10).map((s) => JSON.stringify(s)).join(", ")}`;
  return null;
}

// The pause in force for `what` ("arms" or "observer"), or null. A pause may
// name a scope ("all", "arms" or "observer"; none means all) and an `until`
// time; once `until` has passed it is no longer in force.
export function activePause(paused, what, now = Date.now()) {
  if (!paused || typeof paused !== "object") return null;
  const until = paused.until == null ? null : Date.parse(paused.until);
  if (until !== null && Number.isFinite(until) && until <= (now instanceof Date ? now.getTime() : now)) return null;
  const scope = paused.scope == null ? "all" : String(paused.scope);
  return scope === "all" || scope === what ? paused : null;
}

export function describePause(p) {
  if (!p) return "";
  const scope = p.scope && p.scope !== "all" ? (p.scope === "arms" ? "the forecast runs" : "the observer") : "scheduled runs";
  return `${scope} paused${p.reason ? `: ${p.reason}` : ""}${p.until ? ` (until ${p.until})` : ""}`;
}
