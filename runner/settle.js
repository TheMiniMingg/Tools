#!/usr/bin/env node
// runner/settle.js: the after-close job. Settles every due forecast from
// Mingstreet's daily closes; a missing or not-yet-final close leaves the
// forecast waiting for the next run. Settling twice settles once.
//
//   node runner/settle.js --data-dir <data repo checkout> [--git] [--branch main] [--mode live|test|dry]
//
// Env: MCP_OWNER_KEY, MINGSTREET_MCP_URL (optional).

import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { createUsMarketCalendar } from "../adapters/mingstreet/calendar.js";
import { createMcpClient } from "../adapters/mingstreet/mcp-client.js";
import { createOutcomeSource } from "../adapters/mingstreet/outcome.js";
import { openCore } from "./lib/core.js";
import { DRY_INSTRUMENTS } from "./lib/dry.js";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith("--") ? [...acc, [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : true]] : acc), []),
);
if (!args["data-dir"]) {
  console.error("settle: --data-dir is required");
  process.exit(2);
}
const mode = args.mode || "live";
const calendar = createUsMarketCalendar();
const now = new Date();
const core = await openCore({ dataDir: resolve(args["data-dir"]), git: Boolean(args.git), branch: args.branch, calendar, writer: { kind: "system", id: "settle" } });

let outcomeSource;
if (mode === "dry") {
  // Made-up instruments settle from made-up closes: up 1% and down 1%.
  outcomeSource = {
    name: "dry",
    async getClose(subject, d) {
      if (!DRY_INSTRUMENTS.includes(subject)) return { status: "missing", reason: "dry mode settles only made-up instruments" };
      return { status: "ok", value: subject === "TEST-UP" ? 101 : 49.5, as_of: now.toISOString(), evidence: { source: "dry", date: d } };
    },
  };
} else {
  const mcp = createMcpClient({ url: process.env.MINGSTREET_MCP_URL || undefined, ownerKey: process.env.MCP_OWNER_KEY });
  outcomeSource = createOutcomeSource({ client: mcp, calendar });
}

let exitCode = 0;
const lines = [`## Settlement, ${calendar.sessionDate(now)}${mode !== "live" ? ` (${mode} mode)` : ""}`, ""];
try {
  const due = await core.ledger.dueList(now);
  const out = await core.ledger.settleAuto({ outcomeSource, now });
  const settled = out.settled || [];
  const waiting = out.waiting || [];
  const corrected = out.corrected || [];
  lines.push(
    `Due before this run: ${due.length}. Settled now: ${settled.length}. Corrections: ${corrected.length}. Still waiting: ${waiting.length}.`,
    "",
  );
  if (waiting.length) {
    lines.push("| Forecast | Subject | Waiting because |", "|---|---|---|");
    for (const w of waiting) lines.push(`| ${w.forecast_id ?? w.id ?? "?"} | ${w.subject ?? "?"} | ${String(w.reason ?? "").replace(/\|/g, "/")} |`);
    if (waiting.some((w) => /UNAUTHORIZED|refused the owner key/.test(String(w.reason)))) {
      lines.push("", "**Mingstreet refused the owner key.** Check MCP_OWNER_KEY.");
      exitCode = 1;
    }
  }
} catch (err) {
  lines.push(`**Settlement failed:** ${err?.message || err}`);
  console.error(err);
  exitCode = 1;
}
await core.close?.();
const text = lines.join("\n") + "\n";
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
else console.log(text);
process.exit(exitCode);
