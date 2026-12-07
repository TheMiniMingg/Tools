// runner/lib/summary.js: the daily run summary shown on each run's GitHub
// Actions page (section 14): forecasts saved, late or contaminated ones, and
// spend against the cap.

const STATUS_TEXT = {
  completed: "Completed: every instrument has a forecast",
  nothing_to_do: "Nothing to do: every instrument already had a forecast today",
  incomplete: "Incomplete: some instruments have no forecast",
  stopped_spend_cap: "Stopped at the spending cap",
  stopped_time: "Stopped at the time limit",
  stopped_request_limit: "Stopped at the request limit",
  refused: "The model declined the task",
  failed_model_api: "Failed: the Anthropic API returned an error",
  failed_mingstreet_auth: "Failed: Mingstreet refused the owner key",
  failed_mingstreet_unavailable: "Failed: Mingstreet was unavailable",
  failed_no_capture: "Failed: no reference capture for today",
  skipped_paused: "Skipped: scheduled runs are paused",
  skipped_daily_cap: "Skipped: today's spending cap is used up",
  skipped_closed: "Skipped: the market is closed today",
  failed_ledger: "Failed: the run could not be recorded in the ledger",
  failed_runner: "Failed: the runner hit an unexpected error",
};

export function statusText(status) {
  return STATUS_TEXT[status] || status;
}

// Statuses after which the job should fail, so GitHub emails the owner.
export function isFailure(status) {
  return !["completed", "nothing_to_do", "skipped_paused", "skipped_closed"].includes(status);
}

export function renderRunSummary({ result, runId, date, mode, referenceTimeEt, commitWindowMinutes = 15, referenceTime }) {
  const late = result.forecasts.filter((f) => referenceTime && Date.parse(f.saved_at) - Date.parse(referenceTime) > commitWindowMinutes * 60_000);
  const contaminated = result.arm === "B" && result.tools.some((t) => t.source === "mingstreet" || t.name.startsWith("mingstreet__"));
  const lines = [
    `## Arm ${result.arm} forecasts, ${date}${mode && mode !== "live" ? ` (${mode} mode)` : ""}`,
    "",
    `**${statusText(result.status)}.**`,
    "",
    "| | |",
    "|---|---|",
    `| Run | \`${runId}\` |`,
    `| Reference time | ${referenceTimeEt} New York |`,
    `| Forecasts saved | ${result.forecasts.length} |`,
    `| Missing | ${result.missing.length ? result.missing.join(", ") : "none"} |`,
    `| Late (saved after ${commitWindowMinutes} min) | ${late.length ? late.map((f) => f.subject).join(", ") : "none"} |`,
    `| Arm contamination | ${contaminated ? "**ARM_CONTAMINATED**: a Mingstreet tool was offered to Arm B" : "none"} |`,
    `| Spend | $${result.spend_usd.toFixed(2)} of $${Number(result.cap_usd).toFixed(2)} cap, ${result.requests} requests |`,
    `| Model | ${result.model}${result.models_served.length && result.models_served.some((m) => m !== result.model) ? ` (served: ${result.models_served.join(", ")})` : ""} |`,
    `| Duration | ${result.duration_s ?? "?"} s |`,
  ];
  if (result.arm === "A") lines.push(`| Mingstreet calls | ${result.mingstreet_calls.length} (${result.mingstreet_calls.filter((c) => !c.ok).length} failed) |`);
  if (result.arm === "B") lines.push(`| Web searches and pages | ${result.web_pages.length} |`);
  if (result.forecasts.length) {
    lines.push("", "| Instrument | Call | p | Saved (UTC) |", "|---|---|---|---|");
    for (const f of result.forecasts) lines.push(`| ${f.subject} | ${f.call} | ${(f.p * 100).toFixed(0)}% | ${f.saved_at} |`);
  }
  if (result.rejected.length) {
    lines.push("", "Rejected commit attempts (fixed or not saved):", ...result.rejected.map((r) => `- ${r.subject ?? "?"}: ${r.errors.join("; ")}`));
  }
  if (result.errors.length) lines.push("", "Errors:", ...result.errors.map((e) => `- ${e}`));
  return lines.join("\n") + "\n";
}
