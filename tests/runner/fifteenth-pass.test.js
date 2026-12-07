import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkMode } from "../../runner/lib/schedule.js";
import { keyDenier, plainText, withoutDeniedKeys, withoutDeniedText, withoutFields } from "../../runner/lib/forecast-run.js";

const ROOT = new URL("../../", import.meta.url);
const read = (p) => readFileSync(new URL(p, ROOT), "utf8");
const cfg = JSON.parse(read("runner/config/mingstreet.json")).arms.A.mingstreet_tools;
const deny = keyDenier(cfg.deny_keys);

test("B15-M1: a rerun that can't add the excluded instruments ends incomplete, not nothing_to_do", () => {
  const src = read("runner/run-arm.js");
  assert.match(src, /if \(instruments\.every\(\(i\) => alreadyCommitted\.includes\(i\.subject\)\)\) \{\n[^]*?if \(excluded\.length\) return \{ \.\.\.emptyResult\("incomplete"/);
  // incomplete is recorded (only nothing_to_do and skipped_closed aren't).
  assert.match(src, /!\["nothing_to_do", "skipped_closed"\]\.includes\(result\.status\)/);
});

test("B15-m1: --git needs the exact branch for the mode (a missing --branch no longer passes)", () => {
  for (const f of ["runner/run-arm.js", "runner/settle.js"]) assert.match(read(f), /args\.git && args\.branch !== \(mode === "live" \? "main" : "test-ledger"\)/);
  assert.match(read("runner/dry-capture.js"), /args\.git && args\.branch !== "test-ledger"/);
});

test("B15-m2: mode values with spaces are refused; A15-1: settle and the report may read test-ledger while live", () => {
  const base = { event: "workflow_dispatch", toolsRef: "v1.0.0" };
  assert.equal(checkMode({ ...base, requested: "live ", liveVar: "live" }).ok, false);
  assert.equal(checkMode({ ...base, event: "schedule", requested: "live ", liveVar: "live " }).ok, false);
  assert.equal(checkMode({ ...base, requested: "test", liveVar: " live" }).ok, false);
  assert.equal(checkMode({ ...base, requested: "live", liveVar: "live" }).ok, true);
  assert.equal(checkMode({ ...base, requested: "test", liveVar: "live" }).ok, false);
  assert.equal(checkMode({ ...base, requested: "test", liveVar: "live", spends: false }).ok, true);
  // Live still needs FORECAST_MODE=live and a pinned release, spending or not.
  assert.equal(checkMode({ ...base, requested: "live", liveVar: "test", spends: false }).ok, false);
  for (const wf of ["settle.yml", "weekly-report.yml"]) assert.match(read(`.github/workflows/${wf}`), /--tools-ref "\$PINNED_REF" --no-spend/);
  assert.doesNotMatch(read(".github/workflows/forecast.yml"), /--no-spend/);
  assert.match(read("runner/gate.js"), /spends: !args\["no-spend"\]/);
});

test("C15-1: a tool schema without properties gets no arguments", () => {
  assert.match(read("runner/lib/forecast-run.js"), /const sent = Object\.fromEntries\(Object\.entries\(input\)\.filter\(\(\[k\]\) => \(props \|\| \[\]\)\.includes\(k\)\)\);/);
});

test("C15-3/4: run-together keys, singular control, invisible characters and more phrases are caught", () => {
  for (const k of ["autopicks", "ownerpicks", "paperpositions", "enginepositions", "bookexposure", "journalentries", "webullorders", "controlState", "control_state", "control"]) assert.ok(deny.denies(k), k);
  // get_stock's own control fields stay.
  const withheld = [];
  const out = withoutDeniedKeys({ results: { leadership: { control: { ceo: 1 } }, data: { corporate: { control: { controlledCompany: false } } } } }, deny.denies, deny.exemptFor("get_stock"), withheld);
  assert.deepEqual(withheld, []);
  assert.equal(out.results.data.corporate.control.controlledCompany, false);
  assert.equal(plainText("top‍picks"), "toppicks");
  for (const ch of ["͏", "ᅟ", "ㅤ", "️", "⁦", "ﾠ"]) assert.equal(plainText(`a${ch}b`), "ab");
  const texts = ["toppicks: SPY long", "top‍picks: SPY", "book exposure net long SPY", "Mingstreet's paper trades include SPY puts", "an engine is long SPY into the print", "new entries paused", "Kill switch engaged"];
  const r = withoutDeniedText({ results: { notes: texts } }, deny, [], "", "get_event_risk");
  assert.deepEqual(r.results.notes, texts.map(() => "[withheld]"));
});

test("C15-5: list_features loses its tips", () => {
  assert.ok(cfg.hide_fields.list_features.includes("tips"));
  const out = withoutFields({ results: { features: [], tips: ["Try the Journal and Controls pages"] } }, cfg.hide_fields.list_features);
  assert.equal("tips" in out.results, false);
});

test("B15-m4: the starting list's note says when it applies", () => {
  assert.match(JSON.parse(read("runner/config/instruments.json"))._note, /only while the data repository's integrity\.config\.json names no instruments/);
});
