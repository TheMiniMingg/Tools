import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { keyDenier, withoutDeniedText, withAllowedValues, safeErrorText, mingstreetToolDefs } from "../../runner/lib/forecast-run.js";
import { runSpend } from "../../runner/lib/core.js";
import { checkBefore } from "../../runner/lib/custody.js";

const ROOT = new URL("../../", import.meta.url);
const tools = JSON.parse(readFileSync(new URL("runner/config/mingstreet.json", ROOT), "utf8")).arms.A.mingstreet_tools;
const deny = keyDenier(tools.deny_keys);

test("A11-M1/B11-m1: a warning in object form with an Owner code or word is dropped whole", () => {
  const withheld = [];
  const out = withoutDeniedText({ warnings: [{ code: "TOP_PICKS_GATED", message: "NVDA and AMD are not offered today" }, { code: "BOOK_SYNC", detail: "3 open: NVDA" }, { code: "HELD_BY_ENGINES", symbols: ["NVDA"] }, { code: "TRIMMED", message: "lists shortened" }], warning: { code: "OPEN_TRADES", n: 2 } }, deny, withheld);
  assert.deepEqual(out, { warnings: [{ code: "TRIMMED", message: "lists shortened" }] });
  assert.deepEqual(withheld, ["warnings (text)", "warning (text)"]);
});

test("A11-M2: error messages withhold on any Owner word again", () => {
  for (const m of ["Book has NVDA, AMD; pass symbols", "symbols missing: open picks are NVDA, AMD", "Your trades: NVDA"]) assert.equal(safeErrorText(m, deny.strictDenied), "(message withheld)", m);
  const ok = "ZZZZZZ is not in Mingstreet's coverage list. Call list_features for the covered universe.";
  assert.equal(safeErrorText(ok, deny.strictDenied), ok);
});

test("real warnings and limitations survive", () => {
  const real = {
    warnings: ["COMPACT_VIEW: larger sections are listed in available_sections; request them with `sections`. Price bars come from get_price_history and option chains from get_option_chain.", "TRIMMED: long lists and long text were shortened.", 'USE_TOOL: read "chains" with get_option_chain.', "SOURCES_DOWN: 1 of 10 lab sources were not read on the last collection (anthropic Claude release notes)"],
    limitations: ["Saved site research from the last scheduled build, not a live feed, unless the tool says it is live.", "Research and education only; not investment advice. No orders can be placed."],
  };
  assert.deepEqual(withoutDeniedText(real, deny), real);
});

test("A11-m1: get_stock's third-party text keeps ordinary words; other tools don't get that exemption", () => {
  const body = { results: { data: { news: { headlines: [{ title: "Founder and owner sells stake", publisher: "The Wall Street Journal" }] }, fundamentals: { longBusinessSummary: "Serves small business owners" }, corporate: { people: [{ title: "10% Owner" }] } } } };
  assert.deepEqual(withoutDeniedText(body, deny, [], "", "get_stock"), body);
  const other = withoutDeniedText(body, deny, [], "", "compare_stocks");
  assert.equal(other.results.data.news.headlines[0].title, "[withheld]");
  assert.equal(other.results.data.news.headlines[0].publisher, "The Wall Street Journal");
});

test("C11-F4: fullwidth letters and zero-width characters don't hide a word", () => {
  assert.ok(deny.denies("Pos​itions"));
  assert.ok(deny.denies("ｐｏｓｉｔｉｏｎｓ"));
  assert.equal(withoutDeniedText({ note: "held​ by engine A" }, deny).note, "[withheld]");
});

test("A11-m4: an empty filter counts as missing", () => {
  assert.equal(keyDenier({}), null);
  assert.equal(keyDenier({ tokens: [], text_phrases: ["x"] }), null);
  assert.equal(keyDenier({ tokens: ["x"], text_phrases: [] }), null);
});

test("C11-F3: list_features keeps only public pages", () => {
  const out = withAllowedValues({ access: "owner", results: { features: [{ id: "auto-picks", access: "owner", datasets: ["picks-run"] }, { id: "options", access: "public" }] } }, tools.allow_values.list_features);
  assert.deepEqual(out.results.features, [{ id: "options", access: "public" }]);
});

test("A11-m5: arg_values show in the tool schema", () => {
  const [def] = mingstreetToolDefs([{ name: "get_stock", inputSchema: { type: "object", properties: { ticker: { type: "string" }, sections: { type: "array", items: { type: "string" } } } } }], tools);
  assert.deepEqual(def.input_schema.properties.sections.items.enum, tools.arg_values.get_stock.sections);
});

test("B11-m4: an open Arm B run counts its overrun allowance", () => {
  assert.equal(runSpend({ arm: "B", cap_usd: 2 }, { openExtraUsd: 1 }), 3);
  assert.equal(runSpend({ arm: "B", cap_usd: 4.5 }, { openExtraUsd: 1 }), 5);
  assert.equal(runSpend({ arm: "A", cap_usd: 2 }, { openExtraUsd: 1 }), 2);
  assert.equal(runSpend({ arm: "B", cap_usd: 2, end: { spend_usd: 1.2 } }, { openExtraUsd: 1 }), 1.2);
});

test("B11-m2: with main's anchors standing in, a stream they don't name fails the check", async () => {
  const core = { async custody() { return { ok: true, anchors: {}, check: { warnings: [{ kind: "new_stream", detail: "stream ledger is not in the anchors" }] } }; } };
  const r = await checkBefore(core, "/x", { fallback: true });
  assert.equal(r.ok, false);
  assert.match(r.error, /ledger/);
  assert.equal((await checkBefore(core, "/x", { fallback: false })).ok, true);
});

test("B11-M1: the dry Mingstreet client offers every allow-listed tool", () => {
  assert.match(readFileSync(new URL("runner/run-arm.js", ROOT), "utf8"), /runnerConfig\.arms\?\.A\?\.mingstreet_tools\?\.allow/);
});

test("B11-M3: outside dry mode, settle skips the made-up instruments dry runs leave on test-ledger", () => {
  assert.match(readFileSync(new URL("runner/settle.js", ROOT), "utf8"), /waiting\.filter\(\(w\) => !DRY_INSTRUMENTS\.includes\(w\.subject\)\)/);
});
