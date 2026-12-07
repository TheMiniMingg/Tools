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
  ["forecast.yml", ["09:58"], 1],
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

test("the reference capture waits for 10:15 and the arms run after it", () => {
  const wf = read("forecast.yml");
  assert.match(jobBlock(wf, "capture"), /--et 10:15/);
  assert.match(jobBlock(wf, "arm-a"), /needs: \[gate, capture\]/);
  assert.match(jobBlock(wf, "arm-b"), /needs: \[gate, capture\]/);
});

test("gate: wrong daylight-saving slot, weekends and holidays are skipped", () => {
  const winterMorning = new Date("2026-12-07T15:00:00Z");
  assert.equal(gate({ event: "schedule", schedule: "58 14 * * 1-5", targetsEt: ["09:58"], now: winterMorning }).run, true);
  assert.equal(gate({ event: "schedule", schedule: "58 13 * * 1-5", targetsEt: ["09:58"], now: winterMorning }).run, false);
  const summer = new Date("2026-07-13T15:00:00Z");
  assert.equal(gate({ event: "schedule", schedule: "58 13 * * 1-5", targetsEt: ["09:58"], now: summer }).run, true);
  // A delayed start still maps by the cron that fired.
  assert.equal(gate({ event: "schedule", schedule: "58 14 * * 1-5", targetsEt: ["09:58"], now: new Date("2026-12-07T15:40:00Z") }).run, true);
  assert.equal(gate({ event: "schedule", schedule: "58 14 * * 1-5", targetsEt: ["09:58"], now: new Date("2026-12-25T15:00:00Z") }).run, false);
  assert.equal(gate({ event: "workflow_dispatch", targetsEt: [], now: new Date("2026-12-26T15:00:00Z") }).run, false);
  assert.equal(gate({ event: "workflow_dispatch", targetsEt: [], now: new Date("2026-12-26T15:00:00Z"), tradingDayOnly: false }).run, true);
});
