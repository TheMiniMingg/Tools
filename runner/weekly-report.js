#!/usr/bin/env node
// runner/weekly-report.js: the Monday report (roadmap section 14). Builds the
// report data with the core, renders it as Markdown with the dashboard
// thread's renderReport, adds the pilot section while a pilot is set, and
// writes reports/weekly/<date>.md and reports/latest.md in the data repo.
// The workflow commits and pushes them.
//
//   node runner/weekly-report.js --data-dir <checkout> [--days 7] [--pilot-start YYYY-MM-DD]

import { mkdirSync, writeFileSync, appendFileSync, readFileSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createUsMarketCalendar } from "../adapters/mingstreet/calendar.js";
import { addDays } from "../core/shared/index.js";
import { openCore } from "./lib/core.js";
import { createBenchmarksProvider } from "./lib/benchmarks-provider.js";
import { pilotStatus, renderPilotStatus } from "./lib/pilot.js";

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
const config = JSON.parse(readFileSync(resolve(ROOT, "runner/config/mingstreet.json"), "utf8"));
const instruments = JSON.parse(readFileSync(resolve(ROOT, config.instruments_file), "utf8")).instruments;

const core = await openCore({ dataDir, git: false, calendar, writer: { kind: "system", id: "weekly-report" } });
const benchmarks = createBenchmarksProvider({ core, calendar, horizonDays: config.horizon_trading_days });
const { renderReport } = await import("../core/ledger/report-format.js");

const data = await core.ledger.buildReportData({ from, to: today, now, benchmarks });
let md = renderReport(data);

const pilotStart = args["pilot-start"] && args["pilot-start"] !== true ? args["pilot-start"] : null;
if (pilotStart) {
  const forecasts = await core.ledger.listForecasts({ from: pilotStart, to: today });
  md += "\n" + renderPilotStatus(pilotStatus({ calendar, start: pilotStart, forecasts, instruments, now, commitWindowMinutes: config.commit_window_minutes }));
}
md += `\n_Generated ${now.toISOString()} by the weekly report job. Open the dashboard with \`integrity open\` for details._\n`;

const dir = join(dataDir, "reports", "weekly");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `${today}.md`), md);
writeFileSync(join(dataDir, "reports", "latest.md"), md);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
console.error(`weekly-report: wrote reports/weekly/${today}.md`);
