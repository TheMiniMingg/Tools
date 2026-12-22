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
  failed_receipt: "Failed: the run's receipt couldn't be saved on the custody branch, so its records don't count",
  failed_runner: "Failed: the runner hit an unexpected error",
  failed_config: "Failed: a setting or key is missing or malformed",
  skipped_late: "Failed: the run started too late to commit inside the window",
  degraded_mingstreet: "Failed: Arm A forecast with little or no Mingstreet data",
  late_saves: "Failed: a forecast reached the ledger after the commit deadline",
  failed_custody: "Failed: the tamper check didn't pass (see the errors: missing anchors, or a data repository that doesn't match them)",
  failed_evidence: "Failed: some research evidence could not be saved",
  failed_write_alarm: "Failed: someone else wrote under this run's request IDs (see the errors)",
  skipped_overlap: "Failed: another run of this arm started minutes ago and is still open (check that one; if it died, the day is lost for this arm, because a dead run counts at its full cap and the window is short)",
};

// Text from the model or a server goes into Markdown as plain text: no
// links, images, HTML or table breaks.
export function md(value, max = 300) {
  return String(value ?? "")
    .slice(0, max)
    .replace(/[\r\n]+/g, " ")
    .replace(/[\\`*_{}\[\]()<>#!|~:]/g, (c) => `\\${c}`); // ':' too, so a bare URL can't autolink
}

export function statusText(status) {
  return STATUS_TEXT[status] || status;
}

// Statuses after which the job should fail, so GitHub emails the owner.
export function isFailure(status) {
  return !["completed", "nothing_to_do", "skipped_paused", "skipped_closed"].includes(status);
}

export function renderRunSummary({ result, runId, date, mode, referenceTimeEt, commitWindowMinutes = 15, referenceTime, notes = [] }) {
  const late = result.forecasts.filter((f) => referenceTime && Date.parse(f.saved_at) - Date.parse(referenceTime) > commitWindowMinutes * 60_000);
  const contaminated = result.arm === "B" && result.tools.some((t) => t.source === "mingstreet" || t.name.startsWith("mingstreet__"));
  const lines = [
    `## Arm ${result.arm} forecasts, ${date}${mode && mode !== "live" ? ` (${mode} mode)` : ""}`,
    "",
    `**${statusText(result.status)}.**`,
    "",
    ...notes.flatMap((n) => [md(n, 600), ""]),
    "| | |",
    "|---|---|",
    `| Run | \`${runId}\` |`,
    `| Reference time | ${referenceTimeEt} New York |`,
    `| Forecasts saved | ${result.forecasts.length} |`,
    `| Missing | ${result.missing.length ? md(result.missing.join(", ")) : "none"} |`,
    `| Late (saved after ${commitWindowMinutes} min) | ${late.length ? late.map((f) => f.subject).join(", ") : "none"} |`,
    `| Arm contamination | ${contaminated ? "**ARM_CONTAMINATED**: a Mingstreet tool was offered to Arm B" : "none"} |`,
    `| Spend | $${result.spend_usd.toFixed(2)} of $${Number(result.cap_usd).toFixed(2)} cap, ${result.requests} requests |`,
    `| Model | ${result.model}${result.models_served.length && result.models_served.some((m) => m !== result.model) ? ` (served: ${md(result.models_served.join(", "))})` : ""} |`,
    `| Model started | ${result.first_request_at ? md(result.first_request_at, 40) : "never"} |`,
    `| Duration | ${result.duration_s ?? "?"} s |`,
  ];
  if (result.arm === "A") lines.push(`| Mingstreet calls | ${result.mingstreet_calls.length} (${result.mingstreet_calls.filter((c) => !c.ok).length} failed) |`);
  if (result.arm === "B") lines.push(`| Web searches and pages | ${result.web_pages.length} |`);
  // Real forecasts (live and test) stay in the private data repository: the
  // run page (seen by anyone who can read the tools repository) shows counts
  // only. Dry runs, with made-up instruments, list everything.
  const live = mode !== "dry";
  if (result.forecasts.length && live) {
    lines.push("", `Forecast details are in the data repository (${result.forecasts.length} saved).`);
  } else if (result.forecasts.length) {
    lines.push("", "| Instrument | Call | p | Saved (UTC) |", "|---|---|---|---|");
    for (const f of result.forecasts) lines.push(`| ${md(f.subject, 20)} | ${md(f.call, 12)} | ${(Number(f.p) * 100).toFixed(0)}% | ${md(f.saved_at, 40)}${f.created === false ? " (saved earlier)" : ""} |`);
  }
  if (result.rejected.length && live) {
    lines.push("", `Rejected commit attempts (fixed or not saved): ${result.rejected.length}.`);
  } else if (result.rejected.length) {
    lines.push("", "Rejected commit attempts (fixed or not saved):", ...result.rejected.map((r) => `- ${md(r.subject ?? "?", 20)}: ${md(r.errors.join("; "))}`));
  }
  if (result.excluded?.length) lines.push("", "Not forecast:", ...result.excluded.map((x) => `- ${md(x.subject, 20)}: ${md(x.reason)}`));
  if (result.unmatched_citations?.length) lines.push("", `Citations naming a source the run never saw: ${result.unmatched_citations.length} (listed in the run's end record).`);
  if (result.projection_misses?.length) lines.push("", `Requests that cost more than projected: ${result.projection_misses.length}.`);
  if (result.errors.length) lines.push("", "Errors:", ...result.errors.map((e) => `- ${md(e, 500)}`));
  return lines.join("\n") + "\n";
}
