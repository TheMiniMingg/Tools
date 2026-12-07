// The runner's side of core's write model (docs/INTERFACES.md, "Alarms for
// the runner"): retries resend the first body; foreign, mismatch and a
// created: false the run didn't cause fail the run; the settle check's
// timing; run records carry the custody generation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runForecastArm } from "../../runner/lib/forecast-run.js";
import { SETTLE_MS } from "../../core/shared/index.js";

const ROOT = new URL("../../", import.meta.url);
const read = (p) => readFileSync(new URL(p, ROOT), "utf8");
const config = JSON.parse(read("runner/config/mingstreet.json"));
const pricing = JSON.parse(read("runner/config/pricing.json"));
const usage = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const tu = (id, name, input) => ({ type: "tool_use", id, name, input });
const commitInput = (subject, p = 0.6) => ({ subject, call: "CALL", p, predicted_move_pct: 0.5, option: null, reasoning: "Made-up reasoning for a test forecast.", citations: [] });
const reply = (content, stop = "tool_use") => ({ id: "m", model: "claude-opus-5-5", content, stop_reason: stop, usage });

function opts(ledger, model) {
  return {
    arm: "B",
    config,
    pricing,
    prompts: { shared: "s", arm: "b" },
    ledger,
    anthropic: model,
    capture: { capture_id: "c", instruments: { TSTA: { price: 100 }, TSTB: { price: 50 } } },
    instruments: [
      { subject: "TSTA", reference_price: 100, option_expiry: "2030-01-02" },
      { subject: "TSTB", reference_price: 50, option_expiry: "2030-01-02" },
    ],
    referenceTime: "2030-01-01T15:15:00.000Z",
    referenceTimeEt: "2030-01-01 10:15",
    referenceDate: "2030-01-01",
    horizonDate: "2030-01-02",
    horizonEnd: "2030-01-02T21:00:00.000Z",
    horizonCloseEt: "16:00",
    capUsd: 2,
    deadlineMs: Date.parse("2030-01-01T15:30:00.000Z"),
    deadlineEt: "10:30",
    now: () => Date.parse("2030-01-01T15:16:00Z"),
  };
}
const scripted = (turns) => {
  let n = 0;
  return { async createMessage() { return turns[Math.min(n++, turns.length - 1)]; } };
};

test("a retry after a failed write resends the first body, unchanged, and an honest created: false is not an alarm", async () => {
  const sent = [];
  let fail = true;
  const ledger = {
    async saveBlob() { return "sha256:1"; },
    async commitForecast(f, { requestId }) {
      sent.push({ requestId, p: f.p });
      if (fail && f.subject === "TSTA") {
        fail = false;
        throw Object.assign(new Error("the remote could not be reached"), { code: "REMOTE_UNAVAILABLE" });
      }
      // The first push had landed after all: the retry finds it.
      return { record: { written_at: "2030-01-01T15:17:00Z", body: { forecast_id: `F-${f.subject}`, ...f } }, created: f.subject !== "TSTA", mismatch: false, foreign: false };
    },
  };
  const model = scripted([
    reply([tu("c1", "commit_forecast", commitInput("TSTA", 0.6)), tu("c2", "commit_forecast", commitInput("TSTB"))]),
    // The model "retries" with a different p; the first body is what goes out.
    reply([tu("c3", "commit_forecast", commitInput("TSTA", 0.9))]),
    reply([{ type: "text", text: "done" }], "end_turn"),
  ]);
  const r = await runForecastArm(opts(ledger, model));
  assert.deepEqual(sent.filter((s) => s.requestId.endsWith("TSTA")).map((s) => s.p), [0.6, 0.6]);
  assert.deepEqual(r.write_alarms, []);
  assert.equal(r.status, "completed");
});

for (const [name, answer] of [
  ["foreign", { created: false, foreign: true, mismatch: false }],
  ["mismatch", { created: false, foreign: false, mismatch: true }],
  ["created: false on a first attempt", { created: false, foreign: false, mismatch: false }],
]) {
  test(`${name} fails the run as a write alarm`, async () => {
    const ledger = {
      async saveBlob() { return "sha256:1"; },
      async commitForecast(f) {
        return { record: { written_at: "2030-01-01T15:17:00Z", body: { forecast_id: `F-${f.subject}`, ...f } }, ...(f.subject === "TSTA" ? answer : { created: true, foreign: false, mismatch: false }) };
      },
    };
    const model = scripted([reply([tu("c1", "commit_forecast", commitInput("TSTA")), tu("c2", "commit_forecast", commitInput("TSTB"))]), reply([{ type: "text", text: "done" }], "end_turn")]);
    const r = await runForecastArm(opts(ledger, model));
    assert.equal(r.status, "failed_write_alarm");
    assert.equal(r.write_alarms.length, 1);
    assert.equal(r.write_alarms[0].subject, "TSTA");
    assert.ok(!r.forecasts.some((f) => f.subject === "TSTA"));
    assert.match(r.errors.join(" "), /someone else wrote/);
  });
}

test("landed_late is not an alarm", async () => {
  const ledger = {
    async saveBlob() { return "sha256:1"; },
    async commitForecast(f) {
      return { record: { written_at: "2030-01-01T15:17:00Z", body: { forecast_id: `F-${f.subject}`, ...f } }, created: true, landed_late: true, foreign: false, mismatch: false };
    },
  };
  const model = scripted([reply([tu("c1", "commit_forecast", commitInput("TSTA")), tu("c2", "commit_forecast", commitInput("TSTB"))]), reply([{ type: "text", text: "done" }], "end_turn")]);
  const r = await runForecastArm(opts(ledger, model));
  assert.equal(r.status, "completed");
});

test("run records carry the custody generation and period; write alarms are on the end record", () => {
  const src = read("runner/run-arm.js");
  assert.match(src, /\.\.\.custodyDetails\(custodyResult\),\n\s+write_alarms: r\.write_alarms \|\| \[\],/);
  assert.match(src, /capture_id: capture\.capture_id, \.\.\.custodyDetails\(custodyResult\) \} \}\);/);
  assert.match(src, /trigger: trigger\(\), details: custodyDetails\(custodyResult\) \}\);/);
  assert.match(read("runner/lib/summary.js"), /failed_write_alarm:/);
});

test("the settle check starts at window close + SETTLE_MS and must cover the close", () => {
  const dir = mkdtempSync(join(tmpdir(), "settle-time-"));
  try {
    writeFileSync(join(dir, "integrity.config.json"), JSON.stringify({ commit_window_minutes: 15 }));
    let out;
    try {
      out = execFileSync("node", [new URL("runner/settle-time.js", ROOT).pathname, "--data-dir", dir, "--date", "2030-01-02", "--ref", "2030-01-02T15:15:00.000Z"], { env: { ...process.env, GITHUB_OUTPUT: "" } }).toString();
    } catch (err) {
      // Without the core ledger in this checkout the script can't open the
      // data repository; the workflow wiring is still checked below.
      if (!/core\/ledger/.test(String(err.stderr || err.message))) throw err;
    }
    if (out) assert.equal(out, `close=2030-01-02T15:30:00.000Z\nat=${new Date(Date.parse("2030-01-02T15:30:00.000Z") + SETTLE_MS).toISOString()}\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const wf = read(".github/workflows/forecast.yml");
  assert.match(wf, /settle-check:\n\s+name: Settle check \(tamper check after the window\)\n\s+needs: \[gate, capture, arm-a, arm-b\]/);
  assert.match(wf, /node runner\/settle-time\.js --data-dir data --date "\$\{\{ needs\.gate\.outputs\.date \}\}" \$\{REF:\+--ref "\$REF"\}/);
  assert.match(wf, /wait-until\.js --at "\$\{\{ steps\.when\.outputs\.at \}\}"/);
  assert.match(wf, /--custody-dir custody --covered-through "\$\{\{ steps\.when\.outputs\.close \}\}" && grep -q '\^custody_ok=true' "\$GITHUB_OUTPUT"/);
  // No job-level queue on the arms (they write at the same time).
  for (const job of ["arm-a:", "arm-b:"]) {
    const i = wf.indexOf(`\n  ${job}`);
    const block = wf.slice(i, wf.indexOf("\n  ", i + 3 + job.length) > 0 ? wf.indexOf("\n  #", i + 5) : undefined);
    assert.doesNotMatch(block, /\n    concurrency:/);
  }
  assert.match(read("runner/custody.js"), /covered_through && Date\.parse\(c\.covered_through\) >= Date\.parse\(coveredThrough\)/);
});

test("jobs that move the anchors may push to this repository; the weekly report may not", () => {
  for (const f of ["settle.yml", "observe.yml", "custody.yml"]) assert.match(read(`.github/workflows/${f}`), /\npermissions:\n  contents: write\n/, f);
  const fc = read(".github/workflows/forecast.yml");
  assert.match(fc, /\npermissions:\n  contents: read\n/);
  assert.equal((fc.match(/\n    permissions:\n      contents: write\n/g) || []).length, 4);
  assert.match(read(".github/workflows/weekly-report.yml"), /\npermissions:\n  contents: read\n/);
});
