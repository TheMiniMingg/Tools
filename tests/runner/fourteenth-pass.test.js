import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createUsMarketCalendar } from "../../adapters/mingstreet/calendar.js";
import { withAllowedValues, withheldDetails } from "../../runner/lib/forecast-run.js";
import { instrumentListProblem } from "../../runner/lib/settings.js";
import { pilotDays, pilotStatus } from "../../runner/lib/pilot.js";
import { DRY_INSTRUMENTS } from "../../runner/lib/dry.js";

const ROOT = new URL("../../", import.meta.url);
const read = (p) => readFileSync(new URL(p, ROOT), "utf8");
const config = JSON.parse(read("runner/config/mingstreet.json"));

test("B14-F1: the capture job and the observer get the arms' instrument list", () => {
  const forecast = read(".github/workflows/forecast.yml");
  assert.match(forecast, /list="\$\(node runner\/instruments\.js --data-dir data\)"\n\s+days="\$\(node runner\/instruments\.js --data-dir data --horizon-days\)"\n\s+node adapters\/mingstreet\/observe\.js [^\n]*--slot reference[^\n]*--instruments "\$list"/);
  const observe = read(".github/workflows/observe.yml");
  assert.match(observe, /list="\$\(node runner\/instruments\.js --data-dir data\)"/);
  assert.match(observe, /observe\.js [^\n]*--instruments "\$list"/);
  // instruments.js resolves the list exactly as the arms do.
  const src = read("runner/instruments.js");
  assert.match(src, /effectiveSettings\(JSON\.parse\(readFileSync\(resolve\(ROOT, "runner\/config\/mingstreet\.json"\), "utf8"\)\), core\.settings\(\), ROOT\)/);
  assert.match(src, /process\.exit\(1\)/);
});

test("B14-F1: a missing, empty or malformed instrument list stops the capture", () => {
  assert.equal(instrumentListProblem(["SPY", "BRK.B", "^VIX"]), null);
  assert.match(instrumentListProblem([]), /no instruments/);
  assert.match(instrumentListProblem(undefined), /no instruments/);
  assert.match(instrumentListProblem(["SPY", "spy; rm -rf"]), /aren't tickers/);
  assert.match(instrumentListProblem(["SPY", 42]), /aren't tickers/);
});

test("B14: a list_features page with an id but no access value is removed", () => {
  const rules = config.arms.A.mingstreet_tools.allow_values.list_features;
  assert.deepEqual(rules._require_with, ["id"]);
  const withheld = [];
  const out = withAllowedValues(
    { access: "owner", results: { features: [{ id: "stocks", access: "public" }, { id: "owner-desk", label: "Owner desk" }, { id: "picks", access: "owner" }, { note: "no id, no access" }] } },
    rules,
    withheld,
  );
  assert.deepEqual(out.results.features.map((f) => f.id ?? f.note), ["stocks", "no id, no access"]);
  // The response's own top-level access is left alone.
  assert.equal(out.access, "owner");
  assert.deepEqual(withheld, ["results.features (value)"]);
  // Without _require_with a missing key is still let through (other rules keep their old meaning).
  assert.equal(withAllowedValues([{ id: "x" }], { access: ["public"] }).length, 1);
});

test("B14: the withheld list on a run record is capped and says when it was cut", () => {
  const small = withheldDetails([{ ref: "r1", tool: "get_stock", withheld_keys: ["a.b", "c"] }, { ref: "r2", tool: "x", withheld_keys: [] }]);
  assert.deepEqual(small, { withheld: [{ ref: "r1", tool: "get_stock", keys: ["a.b", "c"] }], withheld_total: 2, withheld_truncated: false });
  const many = Array.from({ length: 200 }, (_, i) => ({ ref: `r${i}`, tool: "get_stock", withheld_keys: Array.from({ length: 40 }, (_, j) => `results.data.${"x".repeat(150)}.${j}`) }));
  const big = withheldDetails(many);
  assert.ok(JSON.stringify(big.withheld).length <= 16_500);
  assert.equal(big.withheld_total, 8000);
  assert.equal(big.withheld_truncated, true);
  assert.ok(big.withheld.every((e) => e.keys.length <= 30 && e.keys.every((k) => k.length <= 200)));
});

test("B14: the dry instruments never count toward the pilot, and dry runs don't stand in for a missed run", () => {
  const calendar = createUsMarketCalendar();
  const days = pilotDays(calendar, "2026-12-21", 1);
  const ref = `${days[0]}T15:15:00.000Z`;
  const v = (arm, subject) => ({ forecast_id: `${arm}-${subject}`, arm, status: "waiting", labels: [], original: { body: { subject, reference_time: ref, horizon_trading_days: 1 } }, settlement: null });
  const s = pilotStatus({ calendar, start: "2026-12-21", forecasts: DRY_INSTRUMENTS.flatMap((d) => [v("A", d), v("B", d)]), instruments: ["SPY"], now: new Date("2027-02-01T00:00:00Z"), n: 1 });
  assert.equal(s.forecasts, 0);
  assert.equal(s.per_day[0].A.saved, 0);
  assert.equal(s.per_day[0].B.saved, 0);
  assert.deepEqual(s.days_missed, days);
  const report = read("runner/weekly-report.js");
  assert.match(report, /const notDry = \(r\) => r\.trigger\?\.mode !== "dry";/);
  assert.match(report, /const runs = \(await core\.ledger\.runs\(\{ from, to: today \}\)\)\.filter\(notDry\);/);
  assert.match(report, /\.filter\(notDry\)\.map\(\(r\) => r\.date\)\.sort\(\)\[0\]/);
});

test("B14: dry runs skip the overlap and cap re-check, and need the capture job's time", () => {
  const src = read("runner/run-arm.js");
  assert.match(src, /\/\/ \(Dry runs neither wait on nor count against test runs\.\)\n\s+if \(mode !== "dry"\) \{/);
  assert.match(src, /if \(!override && mode === "dry"\) return emptyResult\("failed_no_capture"/);
  assert.doesNotMatch(src, /mode === "dry" \? new Date\(\)\.toISOString\(\)/);
});

test("B14: live writes only to main, dry and test only elsewhere (arms and settle)", () => {
  assert.match(read("runner/run-arm.js"), /if \(args\.git && args\.branch !== \(mode === "live" \? "main" : "test-ledger"\)\) die\(/);
  assert.match(read("runner/settle.js"), /if \(args\.git && args\.branch !== \(mode === "live" \? "main" : "test-ledger"\)\) throw new Error\(/);
});

test("B14: settle knows its slot: only the scheduled 18:37 run is final; by hand it goes by the clock", () => {
  const wf = read(".github/workflows/settle.yml");
  assert.match(wf, /FINAL: \$\{\{ github\.event_name == 'schedule' && \(startsWith\(github\.event\.schedule, '37 '\) && '--final-run' \|\| '--not-final'\) \|\| '' \}\}/);
  assert.match(wf, /\$WATCHDOG \$FINAL/);
  // Every 18:37 cron starts with "37 " and no 17:07 one does.
  const crons = [...wf.matchAll(/cron: "([^"]+)" # (\d\d:\d\d)/g)].map((m) => [m[1], m[2]]);
  assert.ok(crons.length >= 4);
  for (const [c, t] of crons) assert.equal(c.startsWith("37 "), t === "18:37");
  assert.match(read("runner/settle.js"), /const finalRun = args\["final-run"\] === true \? true : args\["not-final"\] === true \? false : etHour >= 18;/);
});

test("B14: custody.yml stops on a branch the data repository doesn't have", () => {
  const wf = read(".github/workflows/custody.yml");
  assert.match(wf, /- id: branch\n\s+env:\n\s+BRANCH: \$\{\{ inputs\.branch \}\}\n\s+run: bash runner\/scripts\/data-branch\.sh data "\$BRANCH" --existing-only/);
  assert.match(wf, /name: Stop if the branch doesn't exist\n\s+if: steps\.branch\.outputs\.missing == 'true'/);
  assert.match(read("runner/scripts/data-branch.sh"), /--existing-only/);
});
