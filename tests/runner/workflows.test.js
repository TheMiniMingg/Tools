import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { cronSlotEt, gate } from "../../runner/lib/schedule.js";

const dir = new URL("../../.github/workflows/", import.meta.url);
const read = (f) => readFileSync(new URL(f, dir), "utf8");

// The text of one job in a workflow: from its key to the next job key.
function jobBlock(text, job) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l === `  ${job}:`);
  assert.ok(start >= 0, `job ${job} not found`);
  const end = lines.findIndex((l, i) => i > start && /^  [a-z0-9_-]+:\s*$/i.test(l));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

test("DL06: the Arm B job has no Mingstreet secret and no access to the mingstreet environment", () => {
  const wf = read("forecast.yml");
  const b = jobBlock(wf, "arm-b");
  assert.doesNotMatch(b, /MCP_OWNER_KEY/);
  assert.doesNotMatch(b, /environment:/);
  assert.doesNotMatch(b, /MINGSTREET_MCP_URL/);
  assert.match(b, /--arm B/);
  // Arm A does get it, through the environment.
  const a = jobBlock(wf, "arm-a");
  assert.match(a, /environment: mingstreet/);
  assert.match(a, /--arm A/);
});

test("only jobs in the mingstreet environment reference MCP_OWNER_KEY", () => {
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".yml"))) {
    const text = read(f);
    const jobsAt = text.indexOf("\njobs:");
    if (jobsAt < 0) continue;
    const names = [...text.slice(jobsAt).matchAll(/^  ([a-z0-9_-]+):\s*$/gim)].map((m) => m[1]);
    for (const n of names) {
      const block = jobBlock(text, n);
      if (/secrets\.MCP_OWNER_KEY/.test(block)) assert.match(block, /environment: mingstreet/, `${f}:${n}`);
    }
  }
});

// Every scheduled slot fires exactly once a day in both summer and winter.
const cases = [
  ["forecast.yml", ["09:50"], 1],
  ["settle.yml", ["17:07"], 1],
  ["observe.yml", ["09:40", "12:40", "15:40", "16:40"], 4],
  ["weekly-report.yml", ["07:03"], 1],
];
for (const [file, targets, perDay] of cases) {
  test(`${file}: cron slots map to ${targets.join(", ")} New York time in summer and winter`, () => {
    const text = read(file);
    const crons = [...text.matchAll(/- cron: "([^"]+)"/g)].map((m) => m[1]);
    for (const t of targets) assert.match(text, new RegExp(`--at-et ${t}`), `${file} gates on ${t}`);
    for (const day of ["2026-07-13T12:00:00Z", "2026-12-07T12:00:00Z", "2027-03-15T12:00:00Z", "2026-11-02T12:00:00Z"]) {
      const now = new Date(day);
      const hits = crons.filter((c) => targets.includes(cronSlotEt(c, now)));
      assert.equal(hits.length, perDay, `${file} on ${day}: ${hits.join(" | ")}`);
      const slots = new Set(hits.map((c) => cronSlotEt(c, now)));
      assert.equal(slots.size, perDay);
    }
  });
}

test("the capture waits for the reference time; the arms start after it, so they bill no idle minutes", () => {
  const wf = read("forecast.yml");
  assert.match(jobBlock(wf, "capture"), /wait-until\.js --at/);
  for (const arm of ["arm-a", "arm-b"]) {
    assert.match(jobBlock(wf, arm), /needs: \[gate, capture\]\n/);
    assert.match(jobBlock(wf, arm), /if: \$\{\{ !cancelled\(\) && needs\.gate\.outputs\.run == 'true'/);
    assert.match(jobBlock(wf, arm), /needs\.capture\.result == 'success' && '--wait-for-capture'/);
  }
});

test("C5-F1: no job starts tamper-check custody by itself; only the manual custody workflow can, with restart ticked", () => {
  for (const f of ["forecast.yml", "settle.yml", "observe.yml", "weekly-report.yml"]) assert.doesNotMatch(read(f), /init|--restart/, f);
  const wf = read("custody.yml");
  assert.match(wf, /workflow_dispatch/);
  assert.doesNotMatch(wf, /schedule:/);
  assert.match(wf, /RESTART: \$\{\{ inputs\.restart && 'true' \|\| '' \}\}/);
  assert.match(wf, /\[ -n "\$RESTART" \] && ARGS\+=\(--restart\)/);
});

test("B5-F2/B10-4: manual and scheduled runs share one queue per data branch (dry and test share test-ledger's)", () => {
  assert.match(read("forecast.yml"), /group: daily-forecasts-\$\{\{ \(github\.event_name == 'schedule' && vars\.FORECAST_MODE \|\| inputs\.mode\) == 'live' && 'main' \|\| 'test-ledger' \}\}/);
});

test("B10-1: every writer to the data repository names its branch", () => {
  for (const f of ["forecast.yml", "settle.yml", "observe.yml", "custody.yml"]) {
    const wf = read(f).replace(/\n\s+(?=--)/g, " ");
    for (const m of wf.matchAll(/node [^\n]*--git[^\n]*/g)) assert.match(m[0], /--branch /, `${f}: ${m[0]}`);
  }
});

test("C10-m1: the arm jobs refuse a pinned release without the tamper check", () => {
  const wf = read("forecast.yml");
  assert.equal((wf.match(/name: Check the release has the tamper check/g) || []).length >= 2, true);
});

test("event values reach shell commands through env, never spliced into the script", () => {
  for (const f of ["forecast.yml", "settle.yml", "observe.yml", "weekly-report.yml", "custody.yml"]) {
    const wf = read(f);
    for (const line of wf.split("\n").filter((l) => /node |bash /.test(l))) {
      assert.doesNotMatch(line, /\$\{\{\s*(github\.event\.|vars\.|inputs\.)/, `${f}: ${line.trim()}`);
    }
  }
});

test("settle runs at 17:07 and 18:37 New York in summer and winter, with the missed-run check on live days", () => {
  const wf = read("settle.yml");
  const crons = [...wf.matchAll(/cron: "([^"]+)"/g)].map((m) => m[1]);
  for (const day of [new Date("2026-07-14T12:00:00Z"), new Date("2026-12-08T12:00:00Z")]) {
    const runs = crons.filter((c) => gate({ event: "schedule", schedule: c, targetsEt: ["17:07", "18:37"], now: day }).run);
    assert.equal(runs.length, 2, `${day.toISOString()}: ${runs}`);
  }
  assert.match(wf, /--watchdog/);
});

test("gate: wrong daylight-saving slot, weekends and holidays are skipped", () => {
  const winterMorning = new Date("2026-12-07T15:00:00Z");
  assert.equal(gate({ event: "schedule", schedule: "50 14 * * 1-5", targetsEt: ["09:50"], now: winterMorning }).run, true);
  assert.equal(gate({ event: "schedule", schedule: "50 13 * * 1-5", targetsEt: ["09:50"], now: winterMorning }).run, false);
  const summer = new Date("2026-07-13T15:00:00Z");
  assert.equal(gate({ event: "schedule", schedule: "50 13 * * 1-5", targetsEt: ["09:50"], now: summer }).run, true);
  // A delayed start still maps by the cron that fired.
  assert.equal(gate({ event: "schedule", schedule: "50 14 * * 1-5", targetsEt: ["09:50"], now: new Date("2026-12-07T15:40:00Z") }).run, true);
  assert.equal(gate({ event: "schedule", schedule: "50 14 * * 1-5", targetsEt: ["09:50"], now: new Date("2026-12-25T15:00:00Z") }).run, false);
  assert.equal(gate({ event: "workflow_dispatch", targetsEt: [], now: new Date("2026-12-26T15:00:00Z") }).run, false);
  assert.equal(gate({ event: "workflow_dispatch", targetsEt: [], now: new Date("2026-12-26T15:00:00Z"), tradingDayOnly: false }).run, true);
});
