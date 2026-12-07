// runner/lib/caps.js: the per-run spend cap and the arms' tool separation.

import { toolMatches } from "../../core/shared/index.js";

// This run's cap: the per-run cap, this arm's half of the day's cap (so a
// rerun of one arm can never use the other arm's budget), and what is left of
// the day's cap.
// Ceilings in code: integrity.config.json can lower the caps, never raise
// them past these (a typo like "day_usd": 40 can't spend $40).
export const CAP_CEILING = { run_usd: 5, day_usd: 10 };

export function runCap(caps, { spentToday = 0, spentArm = 0 } = {}) {
  const run = Math.min(caps.run_usd, CAP_CEILING.run_usd);
  const day = Math.min(caps.day_usd, CAP_CEILING.day_usd);
  const cap = Math.min(run, day / 2 - spentArm, day - spentToday);
  return Math.max(0, Math.round(cap * 1e6) / 1e6);
}

// Tools each arm may never have, whatever integrity.config.json says. The
// config's arms.<X>.forbidden_tools adds to these (the ledger also reads that
// list to flag contaminated runs, so docs/automation.md asks for the same
// entries there).
export const BUILT_IN_FORBIDDEN = {
  A: ["web_search", "web_fetch", "web_*"],
  B: ["*mingstreet*", { source: "mingstreet" }],
};

// Returns the offered tools that match a forbidden pattern ([] when clean).
// `tools` is the manifest [{ name, source }].
export function checkForbiddenTools(arm, tools, configured = []) {
  const patterns = [...(BUILT_IN_FORBIDDEN[arm] || []), ...(Array.isArray(configured) ? configured : [])];
  return tools.filter((t) => toolMatches(t, patterns)).map((t) => t.name);
}

// The latest a reference capture may be saved: reference time + 5 minutes.
export const CAPTURE_GRACE_MS = 5 * 60_000;
export const EARLY_CAPTURE_MS = 2 * 60_000;

// null if the capture is usable, else why not.
export function captureLateness(capture, refMs, graceMs = CAPTURE_GRACE_MS) {
  const saved = Date.parse(capture?.saved_at ?? "");
  if (!Number.isFinite(saved)) return `the reference capture ${capture?.capture_id ?? ""} has no saved time, so the run can't tell whether it shows the market at the reference time`;
  // Saved before the reference time (beyond the clock tolerance): not taken
  // at the reference time, whoever wrote it.
  if (saved < refMs - EARLY_CAPTURE_MS) return `the reference capture was saved at ${new Date(saved).toISOString()}, before the reference time ${new Date(refMs).toISOString()}, so it can't show the market then`;
  if (saved > refMs + graceMs) return `the reference capture was saved at ${new Date(saved).toISOString()}, more than ${graceMs / 60_000} minutes after the reference time ${new Date(refMs).toISOString()}`;
  return null;
}
