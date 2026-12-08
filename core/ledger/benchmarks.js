// Benchmark probabilities (roadmap r3 section 06). Pure: projects compute the
// inputs (closes, an option chain) through their adapters.

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

/** Always 0.5. */
export function coinFlip() {
  return 0.5;
}

/**
 * How often the instrument rose over `horizonDays` trading days, across the
 * last `window` starting days of `closes` (oldest first). Null with too few.
 */
export function historyBaseRate(closes, horizonDays = 1, window = 250) {
  const c = (closes || []).filter(isNum);
  const h = Number.isInteger(horizonDays) && horizonDays > 0 ? horizonDays : 1;
  const starts = [];
  for (let i = 0; i + h < c.length; i++) starts.push(i);
  const used = starts.slice(-window);
  if (used.length < 20) return null;
  return used.filter((i) => c[i + h] > c[i]).length / used.length;
}

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 via erf; |error| < 1.5e-7). */
export function normCdf(x) {
  const t = 1 / (1 + 0.3275911 * (Math.abs(x) / Math.SQRT2));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

/**
 * Risk-neutral probability of finishing above `strike` (labeled as such):
 * N(d2), d2 = (ln(S/K) + (r - iv^2/2) T) / (iv sqrt(T)).
 */
export function riskNeutralProbAbove({ spot, strike, iv, years, rate = 0 }) {
  if (![spot, strike, iv, years, rate].every(isNum) || spot <= 0 || strike <= 0 || iv <= 0 || years <= 0) return null;
  const d2 = (Math.log(spot / strike) + (rate - (iv * iv) / 2) * years) / (iv * Math.sqrt(years));
  return normCdf(d2);
}
