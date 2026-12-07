import { test } from "node:test";
import assert from "node:assert/strict";
import { createOutcomeSource } from "../../adapters/mingstreet/outcome.js";
import { createUsMarketCalendar } from "../../adapters/mingstreet/calendar.js";

const calendar = createUsMarketCalendar();
function client(env, ok = true) {
  return {
    calls: 0,
    async callTool(tool, args) {
      this.calls += 1;
      return ok
        ? { ok: true, tool, args, result: env, text: JSON.stringify(env), sha256: "abc", observedAt: "2026-12-08T22:00:00Z" }
        : { ok: false, tool, args, error: { code: "NETWORK", message: "down" } };
    },
  };
}

test("a final close settles; the same subject is read once", async () => {
  const c = client({ as_of: "2026-12-08T21:30:00Z", results: { bars: [{ t: "2026-12-07", c: 600 }, { t: "2026-12-08", c: 601.5 }] } });
  const src = createOutcomeSource({ client: c, calendar });
  const r = await src.getClose("SPY", "2026-12-08");
  assert.equal(r.status, "ok");
  assert.equal(r.value, 601.5);
  assert.equal(r.evidence.sha256, "abc");
  await src.getClose("SPY", "2026-12-07");
  assert.equal(c.calls, 1);
});

test("a bar saved before the close was final leaves the forecast waiting", async () => {
  const src = createOutcomeSource({ client: client({ as_of: "2026-12-08T19:00:00Z", results: { bars: [{ t: "2026-12-08", c: 599 }] } }), calendar });
  const r = await src.getClose("SPY", "2026-12-08");
  assert.equal(r.status, "missing");
  assert.match(r.reason, /before 2026-12-08's close was final/);
});

test("missing bars, failed calls and non-trading days are missing, never wrong", async () => {
  assert.equal((await createOutcomeSource({ client: client({ as_of: "2026-12-09T00:00:00Z", results: { bars: [] } }), calendar }).getClose("SPY", "2026-12-08")).status, "missing");
  assert.equal((await createOutcomeSource({ client: client(null, false), calendar }).getClose("SPY", "2026-12-08")).status, "missing");
  assert.equal((await createOutcomeSource({ client: client({}), calendar }).getClose("SPY", "2026-12-25")).status, "missing");
});
