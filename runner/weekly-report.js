#!/usr/bin/env node
// runner/weekly-report.js: the Monday report (roadmap section 14). Builds the
// report data with the core, renders it as Markdown with the dashboard
// thread's renderReport, adds the pilot section while a pilot is set, and
// writes reports/weekly/<date>.md and reports/latest.md in the data repo.
// The workflow commits and pushes them.
//
//   node runner/weekly-report.js --data-dir <checkout> [--days 7] [--pilot-start YYYY-MM-DD]

import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createUsMarketCalendar } from "../adapters/mingstreet/calendar.js";
import { addDays } from "../core/shared/index.js";
import { openCore } from "./lib/core.js";
import { createBenchmarksProvider } from "./lib/benchmarks-provider.js";
import { pilotStatus, renderPilotStatus } from "./lib/pilot.js";
import { loadEffectiveSettings } from "./lib/settings.js";
import { coverageWarning } from "./lib/schedule.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith("--") ? [...acc, [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : true]] : acc), []),
);
if (!args["data-dir"]) {
  console.error("weekly-report: --data-dir is required");
  process.exit(2);
}
const dataDir = resolve(args["data-dir"]);
const calendar = createUsMarketCalendar();
const now = new Date();
const today = calendar.sessionDate(now);
const from = addDays(today, -Number(args.days || 7));
const config = await loadEffectiveSettings({ root: ROOT, dataDir });
const instruments = config.instruments;
const pilotStart = args["pilot-start"] && args["pilot-start"] !== true ? String(args["pilot-start"]) : null;
if (pilotStart && (!/^\d{4}-\d{2}-\d{2}$/.test(pilotStart) || !Number.isFinite(Date.parse(`${pilotStart}T00:00:00Z`)))) {
  console.error(`weekly-report: --pilot-start must be a date (YYYY-MM-DD), got ${JSON.stringify(pilotStart)}`);
  process.exit(2);
}

const core = await openCore({ dataDir, git: false, calendar, writer: { kind: "system", id: "weekly-report" } });
const benchmarks = createBenchmarksProvider({ core, calendar, horizonDays: config.horizon_trading_days, freshSeconds: config.freshness_seconds?.chain ?? 1200 });
const { renderReport } = await import("../core/ledger/report-format.js");

const data = await core.ledger.buildReportData({ from, to: today, now, benchmarks });
let md = renderReport(data);

if (pilotStart) {
  const forecasts = await core.ledger.listForecasts({ from: pilotStart, to: today });
  md += "\n" + renderPilotStatus(pilotStatus({ calendar, start: pilotStart, forecasts, instruments, now, commitWindowMinutes: config.commit_window_minutes, referenceTimeEt: config.reference_time }));
}

// Trading days in the report's week where an arm has no run record at all
// (a dropped schedule, not a failed run, which has its own record).
const runs = await core.ledger.runs({ from, to: today });
const missed = [];
for (let d = from; d < today; d = addDays(d, 1)) {
  if (!calendar.isTradingDay(d)) continue;
  for (const arm of ["A", "B"]) if (!runs.some((r) => (r.arm ?? r.start?.arm) === arm && calendar.sessionDate(r.started_at ?? r.written_at ?? r.start?.written_at ?? `${d}T15:00:00Z`) === d)) missed.push(`${d} Arm ${arm}`);
}
if (missed.length) md += `\n**Runs that never started:** ${missed.join(", ")}.\n`;
const warn = coverageWarning(today);
if (warn) md += `\n**Warning:** ${warn}\n`;
md += `\n_Generated ${now.toISOString()} by the weekly report job. Open the dashboard with \`integrity open\` for details._\n`;

const dir = join(dataDir, "reports", "weekly");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `${today}.md`), md);
writeFileSync(join(dataDir, "reports", "latest.md"), md);
// The run page gets a pointer, not the report: forecasts stay in the private data repository.
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Weekly report ${today}\n\nSaved to the data repository as reports/weekly/${today}.md.${missed.length ? ` Runs that never started: ${missed.length}.` : ""}${warn ? `\n\n**Warning:** ${warn}` : ""}\n`);
}
console.error(`weekly-report: wrote reports/weekly/${today}.md`);
