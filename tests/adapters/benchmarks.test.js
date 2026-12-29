import { test } from "node:test";
import assert from "node:assert/strict";
import { historyBaseRate, optionsImpliedProb, normCdf, atmIv, expiryForHorizon, forForecast } from "../../adapters/mingstreet/benchmarks.js";

test("normCdf matches reference values to 1e-12", () => {
  const ref = { "-3": 0.0013498980316300946, "-1": 0.15865525393145707, "0": 0.5, "1": 0.8413447460685429, "1.96": 0.9750021048517795, "2.6": 0.9953388119762813 };
  for (const [x, v] of Object.entries(ref)) assert.ok(Math.abs(normCdf(Number(x)) - v) < 1e-12, `N(${x})`);
});

test("history base rate uses only bars before the reference date", () => {
  const closes = [100, 101, 100, 102, 103, 102, 104];
  const bars = closes.map((c, i) => ({ t: `2026-12-0${i + 1}`, c }));
  // Reference 2026-12-07: bars 01..06 are usable -> 5 one-day windows: up, down, up, up, down = 3/5.
  const r = historyBaseRate({ bars, referenceDate: "2026-12-07", horizonDays: 1 });
  assert.equal(r.n, 5);
  assert.equal(r.p, 0.6);
  // A later bar (the 7th, a rise) never leaks in.
  assert.equal(historyBaseRate({ bars, referenceDate: "2026-12-08" }).p, 4 / 6);
  assert.equal(historyBaseRate({ bars: [], referenceDate: "2026-12-07" }).p, null);
});

test("history base rate looks back at most 250 windows", () => {
  const bars = Array.from({ length: 300 }, (_, i) => ({ t: `2026-${String(Math.floor(i / 28) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`, c: 100 + (i % 2) }));
  const r = historyBaseRate({ bars, referenceDate: "2027-01-01" });
  assert.equal(r.n, 250);
});

test("options benchmark: N(d2) from at-the-money IV at the horizon expiry", () => {
  const chain = {
    expiry: "2026-12-08",
    calls: [{ strike: 600, iv: 0.2 }, { strike: 605, iv: 0.18 }],
    puts: [{ strike: 600, iv: 0.22 }, { strike: 605, iv: 0.19 }],
  };
  const atm = atmIv(chain, 600.1);
  assert.equal(atm.strike, 600);
  assert.ok(Math.abs(atm.iv - 0.21) < 1e-15);
  const referenceTime = "2026-12-07T15:15:00Z";
  const horizonEnd = "2026-12-08T21:00:00Z";
  const r = optionsImpliedProb({ chain, referencePrice: 600.1, referenceTime, horizonEnd });
  const T = (Date.parse(horizonEnd) - Date.parse(referenceTime)) / (365 * 864e5);
  assert.equal(r.label, "risk-neutral");
  assert.ok(Math.abs(r.p - normCdf(-0.5 * 0.21 * Math.sqrt(T))) < 1e-15);
  assert.ok(r.p < 0.5 && r.p > 0.49);
});

test("options benchmark refuses an expiry before the horizon or a missing IV", () => {
  const base = { referencePrice: 600, referenceTime: "2026-12-07T15:15:00Z", horizonEnd: "2026-12-08T21:00:00Z" };
  assert.equal(optionsImpliedProb({ ...base, chain: { expiry: "2026-12-07", calls: [{ strike: 600, iv: 0.2 }] } }).p, null);
  assert.equal(optionsImpliedProb({ ...base, chain: { expiry: "2026-12-08", calls: [{ strike: 600, iv: null }] } }).p, null);
  assert.equal(optionsImpliedProb({ ...base, chain: null }).p, null);
});

test("expiryForHorizon picks the nearest expiry on or after the horizon", () => {
  const ex = [{ date: "2026-12-07" }, { date: "2026-12-09" }, { date: "2026-12-11" }];
  assert.equal(expiryForHorizon(ex, "2026-12-08"), "2026-12-09");
  assert.equal(expiryForHorizon(ex, "2026-12-09"), "2026-12-09");
  assert.equal(expiryForHorizon(ex, "2026-12-12"), null);
});

test("forForecast combines all three from the capture", () => {
  const capture = {
    instruments: {
      SPY: {
        price: 600,
        bars: { results: { bars: [{ t: "2026-12-03", c: 1 }, { t: "2026-12-04", c: 2 }] } },
        chain: { results: { expiry: "2026-12-08", calls: [{ strike: 600, iv: 0.2 }], puts: [] } },
      },
    },
  };
  const f = { subject: "SPY", reference_time: "2026-12-07T15:15:00Z", reference_date: "2026-12-07", reference_price: 600, horizon_end: "2026-12-08T21:00:00Z", horizon_date: "2026-12-08" };
  const b = forForecast(f, capture);
  assert.equal(b.coin_flip.p, 0.5);
  assert.equal(b.history.p, 1);
  assert.ok(b.options.p > 0.49 && b.options.p < 0.5);
});

test("N4/F3: the options benchmark uses only the nearest expiry on or after the horizon", () => {
  const base = { referencePrice: 600, referenceTime: "2026-12-07T15:15:00Z", horizonEnd: "2026-12-08T21:00:00Z", horizonDate: "2026-12-08" };
  const expirations = [{ date: "2026-12-07" }, { date: "2026-12-08" }, { date: "2026-12-18" }];
  const far = optionsImpliedProb({ ...base, chain: { expiry: "2026-12-18", expirations, calls: [{ strike: 600, iv: 0.2 }] } });
  assert.equal(far.p, null);
  assert.match(far.reason, /nearest/);
  const near = optionsImpliedProb({ ...base, chain: { expiry: "2026-12-08", expirations, calls: [{ strike: 600, iv: 0.2 }] } });
  assert.ok(near.p > 0 && near.p < 0.5);
  assert.equal(near.expiry_checked, true);
  assert.equal(optionsImpliedProb({ ...base, chain: { expiry: "2026-12-18", calls: [{ strike: 600, iv: 0.2 }] } }).expiry_checked, false);
});
