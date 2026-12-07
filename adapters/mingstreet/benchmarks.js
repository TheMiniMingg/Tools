// adapters/mingstreet/benchmarks.js
//
// Benchmark probabilities for a market forecast ("price higher at the horizon
// end than the reference price"), computed only from the reference capture,
// so nothing is fetched at scoring time and the runs never see them.
//
//  - coin flip: 0.5
//  - history: how often the instrument rose over the same number of trading
//    days across the previous 250 trading days (bars dated before the
//    reference session only)
//  - options market: the risk-neutral chance of finishing above the
//    reference price, N(d2) with at-the-money implied volatility at the
//    nearest expiry on or after the horizon date, r = q = 0

export const COIN_FLIP = 0.5;

export function historyBaseRate({ bars, referenceDate, horizonDays = 1, lookback = 250 }) {
  if (!Array.isArray(bars)) return { p: null, n: 0, reason: "no bars" };
  if (!Number.isInteger(horizonDays) || horizonDays < 1) throw new RangeError("horizonDays must be a positive integer");
  const closes = bars
    .filter((b) => b && typeof b.t === "string" && b.t < referenceDate && Number.isFinite(b.c) && b.c > 0)
    .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0))
    .map((b) => b.c);
  // Windows of `horizonDays` trading days ending at each of the last
  // `lookback` closes before the reference session.
  const windows = [];
  for (let end = closes.length - 1; end - horizonDays >= 0 && windows.length < lookback; end--) {
    windows.push(closes[end] > closes[end - horizonDays] ? 1 : 0);
  }
  if (!windows.length) return { p: null, n: 0, reason: "not enough bars before the reference date" };
  const ups = windows.reduce((a, b) => a + b, 0);
  return { p: ups / windows.length, n: windows.length, ups, lookback };
}

// Standard normal CDF to about 1e-14: a Taylor series for erf near zero and
// a continued fraction for erfc in the tails.
export function normCdf(x) {
  const z = x / Math.SQRT2;
  return z >= 0 ? 1 - 0.5 * erfc(z) : 0.5 * erfc(-z);
}

export function erfc(z) {
  if (z < 0) return 2 - erfc(-z);
  if (z < 2.5) {
    // erf(z) = 2/sqrt(pi) * sum (-1)^n z^(2n+1) / (n! (2n+1))
    let sum = 0;
    let term = z; // (-1)^n z^(2n+1) / n!
    for (let n = 0; n < 200; n++) {
      const add = term / (2 * n + 1);
      sum += add;
      if (Math.abs(add) < 1e-17 * Math.abs(sum)) break;
      term *= (-z * z) / (n + 1);
    }
    return 1 - (2 / Math.sqrt(Math.PI)) * sum;
  }
  // erfc(z) = exp(-z^2)/sqrt(pi) * 1/(z + 1/2/(z + 1/(z + 3/2/(z + ...)))) (Lentz)
  const tiny = 1e-300;
  let f = z;
  let C = z;
  let D = 0;
  for (let n = 1; n < 500; n++) {
    const a = n / 2;
    D = z + a * D;
    D = D === 0 ? tiny : 1 / D;
    C = z + a / C;
    if (C === 0) C = tiny;
    const delta = C * D;
    f *= delta;
    if (Math.abs(delta - 1) < 1e-16) break;
  }
  return Math.exp(-z * z) / Math.sqrt(Math.PI) / f;
}

const YEAR_MS = 365 * 24 * 3600 * 1000;

// `chain` is a get_option_chain `results` object (or its envelope) for the
// chosen expiry: { expiry, spot, calls: [{strike, iv, ...}], puts: [...] }.
// `horizonEnd` is the instant the horizon ends (the close of its last day).
// The IV comes from Mingstreet's last site build, which may be older than the
// reference time; `chain_as_of` and `stale` (older than freshSeconds) say so.
export function optionsImpliedProb({ chain, referencePrice, referenceTime, horizonEnd, horizonDate, freshSeconds = 1200 }) {
  const c = chain?.results && !chain.calls ? chain.results : chain;
  if (!c) return { p: null, reason: "no option chain in the capture" };
  const S = Number(referencePrice);
  if (!(S > 0)) return { p: null, reason: "no reference price" };
  const hDate = horizonDate || isoDate(horizonEnd);
  if (typeof c.expiry !== "string") return { p: null, reason: "chain has no expiry" };
  if (c.expiry < hDate) return { p: null, reason: `chain expiry ${c.expiry} is before the horizon ${hDate}` };
  // The benchmark uses the nearest expiry on or after the horizon date. When
  // the chain lists its expirations, a nearer one means the wrong chain was
  // captured; without the list the choice can't be checked, and the result
  // says so.
  const listed = Array.isArray(c.expirations) ? c.expirations.map((e) => (typeof e === "string" ? e : e?.date)).filter((d) => typeof d === "string") : null;
  if (listed) {
    const nearest = listed.filter((d) => d >= hDate).sort()[0];
    if (nearest && nearest !== c.expiry) return { p: null, reason: `chain expiry ${c.expiry} is not the nearest expiry on or after the horizon (${nearest})` };
  }
  const iv = atmIv(c, S);
  if (!iv) return { p: null, reason: "no usable at-the-money implied volatility" };
  const T = (new Date(horizonEnd).getTime() - new Date(referenceTime).getTime()) / YEAR_MS;
  if (!(T > 0)) return { p: null, reason: "horizon ends before the reference time" };
  const sigmaRootT = iv.iv * Math.sqrt(T);
  const d2 = -0.5 * sigmaRootT; // ln(S/K) = 0 with K = S, r = q = 0
  const asOf = typeof c.as_of === "string" ? c.as_of : null;
  const ageS = asOf ? (new Date(referenceTime).getTime() - Date.parse(asOf)) / 1000 : null;
  return {
    p: normCdf(d2),
    iv: iv.iv,
    strike: iv.strike,
    expiry: c.expiry,
    years: T,
    label: "risk-neutral",
    chain_as_of: asOf,
    stale: ageS === null || !Number.isFinite(ageS) || ageS > freshSeconds,
    expiry_checked: Boolean(listed),
  };
}

// IV at the strike nearest the reference price: the mean of the call and put
// IVs there when both are usable, else whichever is. Strikes with no IV, or
// an IV outside (0, 5], are skipped.
export function atmIv(chain, S) {
  const usable = (o) => o && Number.isFinite(o.strike) && Number.isFinite(o.iv) && o.iv > 0 && o.iv <= 5;
  const calls = (chain.calls || []).filter(usable);
  const puts = (chain.puts || []).filter(usable);
  const strikes = [...new Set([...calls, ...puts].map((o) => o.strike))];
  if (!strikes.length) return null;
  strikes.sort((a, b) => Math.abs(a - S) - Math.abs(b - S) || a - b);
  const k = strikes[0];
  const vals = [calls.find((o) => o.strike === k)?.iv, puts.find((o) => o.strike === k)?.iv].filter((v) => v !== undefined);
  return { strike: k, iv: vals.reduce((a, b) => a + b, 0) / vals.length };
}

function isoDate(t) {
  return new Date(t).toISOString().slice(0, 10);
}

// The expiry to request for the options benchmark: the nearest listed expiry
// on or after the horizon date.
export function expiryForHorizon(expirations, horizonDate) {
  const dates = (expirations || []).map((e) => (typeof e === "string" ? e : e?.date)).filter(Boolean).sort();
  return dates.find((d) => d >= horizonDate) || null;
}

// All three benchmarks for one forecast from its reference capture.
// capture.instruments[subject] = { price, bars: <get_price_history results>, chain: <get_option_chain results> }
// (the shape the observer stores; blobs already resolved).
export function forForecast(forecast, capture, { horizonDays = 1, freshSeconds = 1200 } = {}) {
  const inst = capture?.instruments?.[forecast.subject] || capture?.[forecast.subject] || {};
  const bars = inst.bars?.results?.bars || inst.bars?.bars || inst.bars || [];
  const referenceDate = (forecast.reference_date || isoDate(forecast.reference_time));
  return {
    coin_flip: { p: COIN_FLIP },
    history: historyBaseRate({ bars, referenceDate, horizonDays }),
    options: optionsImpliedProb({
      chain: inst.chain,
      referencePrice: forecast.reference_price ?? inst.price,
      referenceTime: forecast.reference_time,
      horizonEnd: forecast.horizon_end,
      horizonDate: forecast.horizon_date,
      freshSeconds,
    }),
  };
}
