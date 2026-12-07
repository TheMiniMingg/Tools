import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { keyDenier, withoutDeniedText, withAllowedValues, runForecastArm } from "../../runner/lib/forecast-run.js";
import { runSpend } from "../../runner/lib/core.js";
import { advanceAfter } from "../../runner/lib/custody.js";
import { runCap } from "../../runner/lib/caps.js";

const ROOT = new URL("../../", import.meta.url);
const config = JSON.parse(readFileSync(new URL("runner/config/mingstreet.json", ROOT), "utf8"));
const tools = config.arms.A.mingstreet_tools;
const deny = keyDenier(tools.deny_keys);

test("C12/A12-F1/B12-B1: advanceAfter succeeds when the anchors move", async () => {
  const r = await advanceAfter({ async custody() { return { ok: true, anchors: { heads: {} }, check: { warnings: [{ kind: "new_stream", detail: "stream ledger" }] } }; } }, "/x");
  assert.deepEqual(r, { ok: true, anchors: { heads: {} } });
  const bad = await advanceAfter({ async custody() { return { ok: false, reason: "UNPUBLISHED" }; } }, "/x");
  assert.equal(bad.ok, false);
});

test("A12-F2/B12-B2: an open Arm B run doesn't cut Arm A's cap; only an Arm B rerun sees its allowance", () => {
  const src = readFileSync(new URL("runner/run-arm.js", ROOT), "utf8");
  assert.match(src, /const openExtraUsd = arm === "B" \? config\.overrun_commit_allowance_usd \?\? 1 : 0;/);
  assert.match(src, /spentToday: await core\.spentOn\(date\)/);
  // Arm A's view: B open at $2 counts $2 (not $3), so A still gets $2.
  const openB = { arm: "B", cap_usd: 2 };
  assert.equal(runCap({ run_usd: 2, day_usd: 4 }, { spentToday: runSpend(openB), spentArm: 0 }), 2);
  // Arm B's rerun: its own open run counts $3, more than its half.
  assert.ok(runCap({ run_usd: 2, day_usd: 4 }, { spentToday: runSpend(openB), spentArm: runSpend(openB, { openExtraUsd: 1 }) }) < 0.05);
});

test("A12-F3: research warnings with ordinary words survive; Owner codes still drop", () => {
  const v = { warnings: ["STALE_QUOTE: last trade 10:02", "MARKET_CLOSED: showing the last trade price", "NO_BID: mid uses last trade", { code: "TOP_PICKS_GATED", message: "x" }, "ORDER_BOOK: thin"] };
  assert.deepEqual(withoutDeniedText(v, deny).warnings, ["STALE_QUOTE: last trade 10:02", "MARKET_CLOSED: showing the last trade price", "NO_BID: mid uses last trade"]);
});

test("A12-4: values removed by allow_values are recorded; list_features loses datasets; files are hidden everywhere", () => {
  const withheld = [];
  withAllowedValues({ results: { features: [{ access: "owner" }, { access: "public" }] } }, tools.allow_values.list_features, withheld);
  assert.deepEqual(withheld, ["results.features (value)"]);
  assert.ok(tools.hide_fields.list_features.includes("datasets"));
  assert.deepEqual(tools.hide_fields["*"], ["files"]);
});

test("A12-4: Arm A refuses to offer list_features without its public-only rule", async () => {
  const cfg = structuredClone(config);
  delete cfg.arms.A.mingstreet_tools.allow_values;
  const r = await runForecastArm({
    arm: "A", config: cfg, pricing: JSON.parse(readFileSync(new URL("runner/config/pricing.json", ROOT), "utf8")),
    prompts: { shared: "s", arm: "a" }, ledger: {}, capture: { capture_id: "c", instruments: {} },
    instruments: [{ subject: "TSTA", reference_price: 1, option_expiry: "2030-01-02" }],
    referenceTime: "2030-01-01T15:15:00.000Z", referenceTimeEt: "x", referenceDate: "2030-01-01", horizonDate: "2030-01-02", horizonEnd: "x", horizonCloseEt: "16:00",
    capUsd: 2, deadlineMs: Date.parse("2030-01-01T15:30:00.000Z"), deadlineEt: "x", now: () => Date.parse("2030-01-01T15:16:00Z"),
    anthropic: { async createMessage() { throw new Error("no"); } }, mcp: { async listTools() { throw new Error("no"); } },
  });
  assert.equal(r.status, "failed_config");
});

test("C12-4: the weekly report fails a fallback check with a stream main's anchors don't name", () => {
  assert.match(readFileSync(new URL("runner/weekly-report.js", ROOT), "utf8"), /newStreams\(\{ check: verified \}\)/);
});

test("C12-3: dry runs never count toward spend or as open runs", () => {
  const src = readFileSync(new URL("runner/lib/core.js", ROOT), "utf8");
  assert.equal((src.match(/r\.trigger\?\.mode !== "dry"/g) || []).length, 2);
});

test("B12-3: a live run without PILOT_START warns", () => {
  const r = spawnSync(process.execPath, [new URL("runner/gate.js", ROOT).pathname, "--event", "workflow_dispatch", "--mode-var", "live", "--live-var", "live", "--tools-ref", "v1.0.0", "--pilot-start", "", "--date", "2030-01-02", "--any-day"], { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: "", GITHUB_STEP_SUMMARY: "" } });
  assert.match(r.stderr + r.stdout, /PILOT_START/);
});
