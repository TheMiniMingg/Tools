// Scoring and interval helpers for the Decision Ledger. Pure functions: no
// store, no clock. Roadmap r3 section 06 (scores) and section 07 (the main
// measure, with same-day forecasts treated as one cluster).

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const r4 = (x) => (isNum(x) ? Math.round(x * 10000) / 10000 : null);

/** Brier score (p - y)^2. y is 0/1 (true/false accepted). */
export function brier(p, y) {
  if (!isNum(p) || p < 0 || p > 1) throw new RangeError(`brier: p must be a number from 0 to 1, got ${p}`);
  const yy = y === true ? 1 : y === false ? 0 : y;
  if (yy !== 0 && yy !== 1) throw new RangeError(`brier: y must be 0 or 1, got ${y}`);
  return (p - yy) ** 2;
}

/** Predicted move minus actual move, in percentage points (DL02: 1.0 vs 0.4 gives +0.6). */
export function moveError(predictedPct, actualPct) {
  if (!isNum(predictedPct) || !isNum(actualPct)) return null;
  return predictedPct - actualPct;
}

/** The actual move in percent from a reference price to a close. */
export function actualMovePct(referencePrice, close) {
  if (!isNum(referencePrice) || referencePrice <= 0 || !isNum(close)) return null;
  return (close / referencePrice - 1) * 100;
}

/**
 * A named option held to expiry: its value per share at expiry minus the entry price.
 * DL02: a 600 call bought at 2.40 with the underlying at 601.50 is worth 1.50, a result of -0.90.
 */
export function optionResult({ right, strike, entryPrice, underlyingAtExpiry, multiplier = 100 }) {
  if (right !== 'call' && right !== 'put') throw new RangeError(`optionResult: right must be call or put, got ${right}`);
  if (!isNum(strike) || !isNum(entryPrice) || !isNum(underlyingAtExpiry)) return null;
  const value = right === 'call' ? Math.max(0, underlyingAtExpiry - strike) : Math.max(0, strike - underlyingAtExpiry);
  const perShare = value - entryPrice;
  const m = isNum(multiplier) && multiplier > 0 ? multiplier : 100;
  return { value_at_expiry: value, per_share: perShare, per_contract: perShare * m };
}

// ---- Student's t quantile (for day-clustered intervals) -----------------------

function logGamma(x) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x;
  const t = x + 5.5 - (x + 0.5) * Math.log(x + 5.5);
  let s = 1.000000000190015;
  for (const k of c) s += k / ++y;
  return -t + Math.log((2.5066282746310005 * s) / x);
}

function betaCf(a, b, x) {
  let qab = a + b, qap = a + 1, qam = a - 1, c = 1, d = 1 - (qab * x) / qap;
  if (Math.abs(d) < 1e-300) d = 1e-300;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < 1e-300) d = 1e-300;
    c = 1 + aa / c; if (Math.abs(c) < 1e-300) c = 1e-300;
    d = 1 / d; h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < 1e-300) d = 1e-300;
    c = 1 + aa / c; if (Math.abs(c) < 1e-300) c = 1e-300;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 3e-14) break;
  }
  return h;
}

function incompleteBeta(a, b, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (bt * betaCf(a, b, x)) / a : 1 - (bt * betaCf(b, a, 1 - x)) / b;
}

/** P(T <= t) for Student's t with df degrees of freedom. */
export function tCdf(t, df) {
  const x = df / (df + t * t);
  const tail = 0.5 * incompleteBeta(df / 2, 0.5, x);
  return t >= 0 ? 1 - tail : tail;
}

/** The q-quantile of Student's t (q in (0.5, 1)), by bisection. */
export function tQuantile(q, df) {
  if (!(q > 0 && q < 1) || !(df > 0)) throw new RangeError('tQuantile: q in (0,1), df > 0');
  if (q < 0.5) return -tQuantile(1 - q, df);
  let lo = 0, hi = 1;
  while (tCdf(hi, df) < q) hi *= 2;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (tCdf(mid, df) < q) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * The main measure on matched pairs, with same-day pairs as one cluster:
 * clustered(pairs, { minDays }) -> { mean, ci95, pairs, days, se, a_mean, b_mean, min_days }.
 * pairs: [{ date, diff, a, b }] (diff = a - b). Fewer than minDays days: no interval.
 */
export function clustered(pairs, { minDays = 2 } = {}) {
  const ps = (pairs || []).filter((p) => p && isNum(p.diff));
  const n = ps.length;
  const groups = new Map();
  for (const p of ps) groups.set(p.date, [...(groups.get(p.date) || []), p]);
  const G = groups.size;
  const out = { mean: null, ci95: null, pairs: n, days: G, se: null, a_mean: null, b_mean: null, min_days: minDays };
  if (!n) return out;
  const mean = ps.reduce((s, p) => s + p.diff, 0) / n;
  out.mean = r4(mean);
  const as = ps.filter((p) => isNum(p.a)), bs = ps.filter((p) => isNum(p.b));
  out.a_mean = as.length ? r4(as.reduce((s, p) => s + p.a, 0) / as.length) : null;
  out.b_mean = bs.length ? r4(bs.reduce((s, p) => s + p.b, 0) / bs.length) : null;
  if (G < 2) return out;
  let v = 0;
  for (const g of groups.values()) {
    const s = g.reduce((t, p) => t + (p.diff - mean), 0);
    v += s * s;
  }
  const se = Math.sqrt(((G / (G - 1)) * v) / (n * n));
  out.se = r4(se);
  if (G >= minDays) {
    const t = tQuantile(0.975, G - 1);
    out.ci95 = [r4(mean - t * se), r4(mean + t * se)];
  }
  return out;
}

/** Pairs needed to detect `delta` with sd `sd` (two-sided 5%, 80% power): ((1.96 + 0.84) * sd / delta)^2. */
export function pairsNeeded(sd, delta, { z = 2.8 } = {}) {
  if (!isNum(sd) || !isNum(delta) || delta <= 0) return null;
  return Math.ceil(((z * sd) / delta) ** 2);
}
