import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { keyDenier, withoutDeniedKeys, withoutDeniedText, withoutFields, withoutWarnings, safeErrorText } from "../../runner/lib/forecast-run.js";

const ROOT = new URL("../../", import.meta.url);
const tools = JSON.parse(readFileSync(new URL("runner/config/mingstreet.json", ROOT), "utf8")).arms.A.mingstreet_tools;
const deny = keyDenier(tools.deny_keys);
const FIX = new URL("tests/fixtures/mingstreet/", ROOT);

test("real Owner-key responses of every allowed research tool: nothing withheld after hide_fields (key skeletons)", () => {
  const files = readdirSync(FIX).filter((f) => f.endsWith(".keys.json"));
  const toolOf = (f) => f.replace(/(_all\d|_compact|_etf|_spread|_\d|_tests|_runup|_moves|_releases)?\.keys\.json$/, "").replace(/-.*$/, "");
  // Every allow-listed tool has a real response on file (skeleton, or a full
  // fixture named <tool>-...json).
  const covered = new Set([...files.map(toolOf), ...readdirSync(FIX).filter((f) => !f.endsWith(".keys.json")).map((f) => f.replace(/-.*$/, ""))]);
  assert.deepEqual(tools.allow.filter((t) => !covered.has(t)), []);
  for (const f of files) {
    const tool = toolOf(f);
    assert.ok(tools.allow.includes(tool), `${f}: ${tool} is not allow-listed`);
    const body = withoutFields(JSON.parse(readFileSync(new URL(f, FIX), "utf8")), tools.hide_fields[tool] || []);
    const withheld = [];
    withoutDeniedKeys(body, deny.denies, deny.exemptFor(tool), withheld);
    assert.deepEqual(withheld, [], f);
  }
  // The skeletons do carry the Owner fields that hide_fields removes.
  const er = JSON.parse(readFileSync(new URL("get_event_risk.keys.json", FIX), "utf8"));
  assert.ok("held_by" in er.results.by_symbol[0]);
  const lf = JSON.parse(readFileSync(new URL("list_features.keys.json", FIX), "utf8"));
  assert.ok("dataset_notes" in lf.results.features[0]);
});

test("C10-M1: free text is screened; Owner notes are dropped, research text is kept", () => {
  const codes = ["NEW_TRADES_STOPPED"];
  const v = {
    access: "owner",
    warnings: ["TOP_PICKS_GATED: NVDA held back", "BOOK_STALE: last synced", "HELD_BY_ENGINES: 3", "TRIMMED: long lists and long text were shortened.", "USE_TOOL: read \"chains\" with get_option_chain."],
    limitations: ["Saved site research from the last scheduled build, not a live feed, unless the tool says it is live.", "Research and education only; not investment advice. No orders can be placed.", "Top Picks paused for owner", "NEW_TRADES_STOPPED today"],
    results: {
      by_symbol: [{ symbol: "NVDA", note: "held by engine alpha", headline: "Trade war hits chip stocks; order books thin" }],
      source: { edgar: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=1&owner=include" },
      news: "The company's largest owner sold shares",
    },
  };
  const withheld = [];
  const out = withoutDeniedText(withoutWarnings(v, codes), deny, withheld);
  assert.deepEqual(out.warnings, ["TRIMMED: long lists and long text were shortened.", "USE_TOOL: read \"chains\" with get_option_chain."]);
  assert.deepEqual(out.limitations, ["Saved site research from the last scheduled build, not a live feed, unless the tool says it is live.", "Research and education only; not investment advice. No orders can be placed."]);
  assert.equal(out.access, "owner");
  assert.equal(out.results.by_symbol[0].note, "[withheld]");
  assert.equal(out.results.by_symbol[0].headline, "Trade war hits chip stocks; order books thin");
  assert.match(out.results.source.edgar, /owner=include/);
  // A news line naming a company's owner is withheld too (and recorded): the
  // phrase check can't tell, so it errs toward hiding.
  assert.equal(out.results.news, "[withheld]");
  assert.ok(withheld.includes("results.by_symbol.note (text)") && withheld.includes("warnings (text)"), withheld.join());
});

test("C10-M1: error messages use the same note check", () => {
  assert.equal(safeErrorText("NVDA is not in the AI disruption company map.", deny.noteDenied), "NVDA is not in the AI disruption company map.");
  assert.equal(safeErrorText("Owner key required for this view", deny.noteDenied), "(message withheld)");
  assert.equal(safeErrorText("OPEN_BOOK", deny.noteDenied), "(message withheld)");
  assert.equal(safeErrorText("NOT_COVERED", deny.noteDenied), "NOT_COVERED");
});
