import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dryCaptureItems, DRY_INSTRUMENTS } from "../../runner/lib/dry.js";
import { normalizeCapture } from "../../runner/lib/core.js";

const ROOT = new URL("../../", import.meta.url);
const read = (p) => readFileSync(new URL(p, ROOT), "utf8");

test("B13-M1: the dry capture is saved like a real one and reads back through normalizeCapture", async () => {
  const ref = "2030-01-02T19:42:00.000Z";
  const items = dryCaptureItems({ referenceTime: ref, horizonDate: "2030-01-03" });
  assert.deepEqual(items.map((i) => i.subject), DRY_INSTRUMENTS);
  for (const i of items) assert.ok(i.price > 0 && i.quote_as_of === ref && i.chain.expiry === "2030-01-03");
  const cap = await normalizeCapture({ capture_id: `dry-${ref}`, reference_time: ref, written_at: ref, items: Object.fromEntries(items.map((i) => [i.subject, i])) }, { async getBlob() { return null; } });
  assert.equal(cap.instruments["TEST-UP"].price, 100);
  assert.equal(cap.instruments["TEST-UP"].price_as_of, ref);
  assert.equal(cap.instruments["TEST-UP"].chain.expiry, "2030-01-03");
  // Saved as a list of items (saveCapture's shape), it reads back the same.
  const asList = await normalizeCapture({ capture_id: "c", reference_time: ref, written_at: ref, instruments: items }, { async getBlob() { return null; } });
  assert.deepEqual(Object.keys(asList.instruments), DRY_INSTRUMENTS);
  assert.equal(asList.instruments["TEST-DOWN"].price, 50);
});

test("B13-M1/m2: the workflow saves the dry capture at a shared time, and the dry arms use it (and wait for it)", () => {
  const wf = read(".github/workflows/forecast.yml");
  assert.match(wf, /name: Dry reference capture \(made-up prices\)\n\s+if: \(needs\.gate\.outputs\.mode == 'dry'\) && steps\.pause\.outputs\.paused != 'true'\n\s+run: node runner\/dry-capture\.js --data-dir data --git --branch "\$\{\{ needs\.gate\.outputs\.branch \}\}" --at "\$\{\{ steps\.ref\.outputs\.at \}\}"/);
  assert.match(wf, /outputs:\n\s+ref_time: \$\{\{ steps\.ref\.outputs\.at \}\}/);
  assert.equal((wf.match(/GATE_REF: \$\{\{ needs\.gate\.outputs\.mode == 'dry' && needs\.capture\.outputs\.ref_time \|\| needs\.gate\.outputs\.ref_time \}\}/g) || []).length, 2);
  // The reference time and its wait run in every mode (only a pause, which
  // dry runs ignore, skips them).
  assert.match(wf, /name: Wait for the reference time\n\s+if: steps\.pause\.outputs\.paused != 'true'\n/);
  assert.match(wf, /name: Paused\?\n\s+id: pause\n\s+if: needs\.gate\.outputs\.mode != 'dry'/);
  const src = read("runner/run-arm.js");
  assert.match(src, /dry runs need --reference-time/);
  assert.doesNotMatch(src, /dryCapture\(/);
  assert.doesNotMatch(src, /if \(mode === "dry"\) return false;/);
});

test("B13-M1: dry-capture.js never writes made-up data to main", () => {
  assert.match(read("runner/dry-capture.js"), /if \(args\.git && args\.branch !== "test-ledger"\)/);
});

test("B13-m1: withheld key paths are kept on the run's end record", () => {
  assert.match(read("runner/run-arm.js"), /\.\.\.withheldDetails\(r\.mingstreet_calls \|\| \[\]\)/);
});
