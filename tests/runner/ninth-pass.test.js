import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyTokens, keyDenier, withoutDeniedKeys, withoutWarnings, safeErrorText, cleanTickers } from "../../runner/lib/forecast-run.js";
import { custodyError } from "../../runner/lib/custody.js";

const ROOT = new URL("../../", import.meta.url);
const config = JSON.parse(readFileSync(new URL("runner/config/mingstreet.json", ROOT), "utf8"));
const tools = config.arms.A.mingstreet_tools;
const deny = keyDenier(tools.deny_keys);

test("N1: keys are split into words", () => {
  assert.deepEqual(keyTokens("topPicks_v2"), ["top", "picks", "v", "2"]);
  assert.deepEqual(keyTokens("owner-controls"), ["owner", "controls"]);
  assert.deepEqual(keyTokens("HTTPServer"), ["http", "server"]);
});

test("N1: Owner-looking keys in any spelling are denied", () => {
  const owner = ["open_positions", "owner_positions", "ownerPositions", "your_position", "holdings", "in_book", "inBook", "paper_book", "open_pick", "open_picks", "picks", "active_picks", "near_misses", "nearMisses", "names_held_back", "owner_trades", "openTrades", "orders", "new_trades_stopped", "top_picks_v2", "top-picks", "toppicks", "TopPicks", "owner-controls", "owner_flags", "held_by", "heldBy", "alerts", "owner_alerts", "position_alerts", "journal", "gated_names", "gated", "tradeId", "trade_ids", "openposition", "openbook", "book_exposure", "engines", "portfolio", "watchlist", "owner_controls", "controls", "control", "controlState"];
  assert.deepEqual(owner.filter((k) => !deny.denies(k)), []);
  const research = ["ownership", "priceToBook", "bookValue", "heldPercentInsiders", "tradeDate", "positioning", "symbol", "spot", "iv_pct", "shareholderYield", "composition", "hold", "own", "ownPePct", "pillars", "rows", "warnings", "as_of"];
  assert.deepEqual(research.filter((k) => deny.denies(k)), []);
});

test("N1: the real value_stock response loses nothing but exempt-free Owner words", () => {
  const skel = JSON.parse(readFileSync(new URL("tests/fixtures/mingstreet/value_stock.keys.json", ROOT), "utf8"));
  const withheld = [];
  const out = withoutDeniedKeys(skel, deny.denies, deny.exemptFor("value_stock"), withheld);
  // Round 19: the valuation story's "yours" view may be one an Owner saved,
  // so it is withheld; Mingstreet's own ("ours") stays.
  assert.deepEqual(withheld, ["results.story.views.yours"]);
  assert.ok("book" in out.results.methods && "position" in out.results.umbrella.where_we_sit);
  // Without the exemptions those research fields would go, and be listed.
  const w2 = [];
  withoutDeniedKeys(skel, deny.denies, new Set(), w2);
  assert.ok(w2.includes("results.methods.book"), w2.join());
});

test("N1: exemptions are by exact path and per tool; withheld paths are reported", () => {
  const body = { results: { data: { corporate: { people: [{ name: "A", holdings: { total: 1 } }], open_positions: [1] } }, company_credit: { trades_like: "BBB" } } };
  const withheld = [];
  const out = withoutDeniedKeys(body, deny.denies, deny.exemptFor("get_stock"), withheld);
  assert.deepEqual(out, { results: { data: { corporate: { people: [{ name: "A", holdings: { total: 1 } }] } }, company_credit: { trades_like: "BBB" } } });
  assert.deepEqual(withheld, ["results.data.corporate.open_positions"]);
  const w2 = [];
  withoutDeniedKeys(body, deny.denies, deny.exemptFor("compare_stocks"), w2);
  assert.equal(w2.length, 3);
});

test("B9-1 / real response: get_event_risk hides held_by and the second-check switch", () => {
  assert.deepEqual(tools.hide_fields.get_event_risk, ["held_by", "big_news_second_check"]);
  assert.ok(deny.denies("held_by"));
});

test("N3 (C9-3): warnings of any shape under any warning-like key lose dropped codes", () => {
  const codes = ["NEW_TRADES_STOPPED"];
  const v = {
    warnings: ["NEW_TRADES_STOPPED: no new trades", "TRIMMED: shortened", { message: "NEW_TRADES_STOPPED by Owner" }, { warning_code: "NEW_TRADES_STOPPED" }, { codes: ["NEW_TRADES_STOPPED"] }],
    warning: "NEW_TRADES_STOPPED: x",
    data_warnings: [{ code: "OK" }, "NEW_TRADES_STOPPED"],
    Warnings: "fine",
    nested: { warnings: "NEW_TRADES_STOPPED" },
  };
  assert.deepEqual(withoutWarnings(v, codes), { warnings: ["TRIMMED: shortened"], data_warnings: [{ code: "OK" }], Warnings: "fine", nested: {} });
});

test("C9-5: Mingstreet error text passes the word check", () => {
  assert.equal(safeErrorText("ZZZZZZ is not in Mingstreet's coverage list.", deny.noteDenied), "ZZZZZZ is not in Mingstreet's coverage list.");
  assert.equal(safeErrorText("open_positions: NVDA held by the Owner", deny.noteDenied), "(message withheld)");
  assert.equal(safeErrorText("NEW_TRADES_STOPPED", deny.noteDenied, ["NEW_TRADES_STOPPED"]), "(message withheld)");
});

test("B9-1: required ticker lists are sent trimmed and upper-cased", () => {
  assert.deepEqual(cleanTickers([" spy", "nvda "]), ["SPY", "NVDA"]);
  assert.equal(cleanTickers(" spy, nvda"), "SPY,NVDA");
});

test("C9-1: the fallback message is used only when main's anchors don't fit", () => {
  assert.match(custodyError({ reason: "CHECK_FAILED", check: { problems: [] } }, { fallback: true }), /expected once test runs and main have diverged/);
  // A deleted test-ledger file is a missing file, reported as itself.
  assert.match(custodyError({ reason: "NO_ANCHORS_FILE", detail: "anchors/test-ledger.json was deleted from the custody branch" }, { fallback: true }), /NO_ANCHORS_FILE.*deleted/);
  const u = custodyError({ reason: "UNPUBLISHED", detail: "records not pushed" }, { fallback: true });
  assert.doesNotMatch(u, /expected once test runs and main have diverged/);
  assert.match(u, /UNPUBLISHED/);
});

test("C9-8: the weekly report fails unless the chain check explicitly passed", () => {
  const wf = readFileSync(new URL(".github/workflows/weekly-report.yml", ROOT), "utf8");
  assert.match(wf, /steps\.build\.outputs\.chain_ok != 'true'/);
  assert.doesNotMatch(wf, /chain_ok == 'false'/);
});

test("A9-N2: data-branch.sh fails on an ls-remote error rather than calling the branch missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "db-"));
  spawnSync("git", ["init", "-q", dir]);
  spawnSync("git", ["-C", dir, "commit", "-q", "--allow-empty", "-m", "x"], { env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } });
  spawnSync("git", ["-C", dir, "remote", "add", "origin", join(dir, "no-such-remote")]);
  const out = join(dir, "out");
  writeFileSync(out, "");
  const r = spawnSync("bash", [new URL("runner/scripts/data-branch.sh", ROOT).pathname, dir, "test-ledger", "--existing-only"], { env: { ...process.env, GITHUB_OUTPUT: out }, encoding: "utf8" });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /could not reach the data repository/);
  assert.equal(readFileSync(out, "utf8"), "");
  // A reachable remote without the branch is "missing".
  const remote = mkdtempSync(join(tmpdir(), "dbr-"));
  spawnSync("git", ["init", "-q", "--bare", remote]);
  spawnSync("git", ["-C", dir, "remote", "set-url", "origin", remote]);
  const r2 = spawnSync("bash", [new URL("runner/scripts/data-branch.sh", ROOT).pathname, dir, "test-ledger", "--existing-only"], { env: { ...process.env, GITHUB_OUTPUT: out }, encoding: "utf8" });
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(readFileSync(out, "utf8"), /missing=true/);
});
