// adapters/mingstreet/dashboard.js: the project's parts for the dashboard.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../../core/shared/index.js";
import { dashboard, OBSERVER_SLOTS } from "../../adapters/mingstreet/dashboard.js";

test("the Mingstreet dashboard adapter returns its calendar, Inspector parts and snapshot options", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dash-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await openStore({ type: "files", dir });
  const out = await dashboard({ dir, store, config: { instruments: ["SPY", "QQQ", "NVDA"], reference_time: "10:15" }, env: { TOOLS_REF: "v1.2.3" } });
  assert.equal(out.calendar.isTradingDay("2026-12-25"), false);
  assert.equal(out.calendar.isTradingDay("2026-12-08"), true);
  assert.ok(out.inspector.liveTools.includes("get_live_quotes"));
  assert.equal(typeof out.inspector.describe, "function");
  const so = out.snapshotOptions;
  assert.deepEqual(so.project, { name: "Mingstreet", kind: "market", tested: "Mingstreet", arms: { A: "with Mingstreet", B: "web search only" }, release: "v1.2.3" });
  assert.deepEqual(so.observerSlots, OBSERVER_SLOTS);
  assert.match(so.slotsText, /09:40, 12:40, 15:40 and 16:40 New York time.*10:15/);
  assert.deepEqual(so.explore, { market: { subject: "SPY", reference: "10:15" }, funds: ["SPY", "QQQ"] });
  // A forecast with no reference capture has no benchmarks; nothing throws.
  assert.equal(await so.benchmarks({ original: { body: { subject: "SPY", market: {} } } }), null);
  assert.equal(await so.benchmarks({ original: { body: { subject: "SPY", reference_time: "2026-12-08T15:15:00Z", market: { reference_capture_id: "nope" } } } }), null);
  // Without SPY in the list, the market group is left out.
  const noSpy = await dashboard({ dir, store, config: { instruments: ["NVDA"] }, env: {} });
  assert.deepEqual(noSpy.snapshotOptions.explore, {});
});

test("the example config's forbidden tools are text patterns (the ledger stores them on each run)", async () => {
  const { readFileSync } = await import("node:fs");
  const c = JSON.parse(readFileSync(new URL("../../runner/config/integrity.config.example.json", import.meta.url), "utf8"));
  for (const arm of Object.values(c.arms)) for (const p of arm.forbidden_tools) assert.equal(typeof p, "string", JSON.stringify(p));
});
