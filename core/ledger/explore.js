// Exploratory views of the matched pairs: the dashboard's Explore page,
// `integrity explore` and the weekly report's pointer all read this block
// (snapshot.explore; shapes in docs/UI-DATA.md).
//
// None of it is in the pre-registered plan, so none of it changes the answer.
// It is a pure function: give it the pairs and forecasts the ledger already
// worked out, plus the interval helper, and it returns plain data.
//
// Written by the dashboard thread for core's review; core's buildSnapshot calls it.

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const r4 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10000) / 10000 + 0); // + 0: no negative zero
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const pctOf = (k, n) => (n ? Math.round(Number(((k / n) * 100).toPrecision(12))) : null);
const plural2 = (n, w) => `${n} ${n === 1 ? w : w + 's'}`;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Rows with fewer days than this get no interval: too few clusters to trust. */
export const EXPLORE_MIN_DAYS = 5;
/** Below this many pairs, the opposite-calls count is shown without shares (too few to compare). */
export const OPPOSITE_MIN_PAIRS = 20;

/**
 * buildExplore(input) -> the explore block.
 *
 * input:
 *   scope        'pilot' | 'main': which pairs these are
 *   pairs        [{ date, subject, fa, fb, a, b, diff }] from pairsFor(rule, scope): fa and fb are the two
 *                arms' forecasts, a and b their Brier scores, diff = a - b
 *   forecasts    every forecast view in this scope (for the excluded list and cost); each needs
 *                { id, arm, subject, date, stage, status, labels, run_id }
 *   runs         run rows in this scope: [{ id, arm, date, spend }] (failed runs included)
 *   clustered    (pairs, { minDays }) -> { mean, ci95, pairs, days, se, a_mean, b_mean, min_days }
 *   instruments  the plan's instruments, in order
 *   gapDays      trading days in scope with no pairs at all (kept in the grid as gaps)
 *   options      project specifics; leave one out and its group is left out:
 *     market     { subject: 'INDEX', reference: '10:15' }: splits by whether that instrument rose,
 *                and by how much it moved
 *     funds      ['FUND1', 'FUND2']: splits funds from single instruments
 *     eventRisk  { tool: 'source__risk_reading', levels: ['low', 'moderate', 'elevated'], label?, note? }:
 *                splits by the reading Arm A saved from that tool; label and note name it for readers
 *
 * Forecast fields used: p, call ('CALL' | 'PUT' | 'NO_ACTION'), move (predicted %), ref_price,
 * settlement { y, close, actual_move }, scores { brier }, data_used [{ tool, served }].
 */
export const buildExplore = ({ scope, pairs, forecasts = [], runs = [], clustered, instruments = [], gapDays = [], options = {} }) => {
  if (typeof clustered !== 'function') throw new TypeError('buildExplore needs the clustered() interval helper');
  if (pairs != null && !Array.isArray(pairs)) throw new TypeError('buildExplore: pairs must be an array');
  const P0 = pairs || [], N = P0.length;
  const days = Array.from(new Set(P0.map((p) => p.date))).sort();
  const out = { scope, pairs: N, days: days.length, instruments_planned: instruments.slice() };
  if (!N) return Object.assign(out, { empty: true });
  // Every pair must be settled and scored; a bad one is a bug upstream, so say which instead of showing wrong numbers.
  const fin = (x) => typeof x === 'number' && Number.isFinite(x);
  const seen = new Set(), ids = new Set();
  for (const p of P0) {
    const where = `the pair for ${p && p.subject} on ${p && p.date}`;
    if (!p || !/^\d{4}-\d{2}-\d{2}$/.test(String(p.date))) throw new RangeError(`buildExplore: ${where} has no valid date`);
    const key = `${p.subject}@${p.date}`;
    if (seen.has(key)) throw new RangeError(`buildExplore: ${where} appears twice`);
    seen.add(key);
    for (const f of [p.fa, p.fb]) {
      const bad = !f ? 'is missing' : !(fin(f.p) && f.p >= 0 && f.p <= 1) ? `has chance ${JSON.stringify(f.p)}`
        : !f.settlement || ![0, 1, true, false].includes(f.settlement.y) ? 'has no settled outcome (y)'
          : !f.scores || !fin(f.scores.brier) ? 'has no Brier score'
            : Math.abs(f.scores.brier - (f.p - +f.settlement.y) ** 2) > 1e-9 ? 'has a Brier score that doesn’t match its chance and outcome'
              : f.call != null && !['CALL', 'PUT', 'NO_ACTION'].includes(f.call) ? `has an unknown call ${JSON.stringify(f.call)}` : null;
      if (bad) throw new RangeError(`buildExplore: a forecast in ${where} ${bad}`);
    }
    if (p.fa.arm !== 'A' || p.fb.arm !== 'B') throw new RangeError(`buildExplore: ${where} needs Arm A's forecast as fa and Arm B's as fb`);
    for (const f of [p.fa, p.fb]) {
      if ((f.subject != null && f.subject !== p.subject) || (f.date != null && f.date !== p.date)) throw new RangeError(`buildExplore: a forecast in ${where} is for ${f.subject} on ${f.date}`);
      if (f.id != null) { if (ids.has(f.id)) throw new RangeError(`buildExplore: forecast ${f.id} is in more than one pair`); ids.add(f.id); }
    }
    if (Math.abs(p.a - p.fa.scores.brier) > 1e-9 || Math.abs(p.b - p.fb.scores.brier) > 1e-9) throw new RangeError(`buildExplore: ${where} has a or b that isn't its forecast's Brier score`);
    if (+p.fa.settlement.y !== +p.fb.settlement.y) throw new RangeError(`buildExplore: the two forecasts in ${where} have different outcomes`);
    if (!fin(p.a) || !fin(p.b) || !fin(p.diff) || Math.abs(p.diff - (p.a - p.b)) > 1e-9) throw new RangeError(`buildExplore: ${where} has a, b and diff that don’t agree`);
  }
  const MIN = EXPLORE_MIN_DAYS;
  const cl = (ps) => clustered(ps, { minDays: MIN });
  const up = (f) => !!f.settlement.y; // from the settled result (1 or true), not a rounded move

  // Brier decomposition (Murphy), in bands of 0.1 on the forecast chance.
  const ybar = mean(P0.map((p) => p.fa.settlement.y));
  const unc = ybar * (1 - ybar);
  const raw = {};
  out.decomposition = {};
  for (const arm of ['A', 'B']) {
    const fs = P0.map((p) => (arm === 'A' ? p.fa : p.fb));
    const bands = {};
    for (const f of fs) { const k = Math.min(9, Math.floor(f.p * 10 + 1e-9)); (bands[k] = bands[k] || []).push(f); }
    let rel = 0, res = 0;
    for (const g of Object.values(bands)) { const pk = mean(g.map((f) => f.p)), ok = mean(g.map((f) => f.settlement.y)); rel += g.length * (pk - ok) ** 2; res += g.length * (ok - ybar) ** 2; }
    rel /= N; res /= N;
    const br = mean(fs.map((f) => f.scores.brier));
    raw[arm] = { br, rel, res, band: br - (rel - res + unc), used: Object.keys(bands).length };
    out.decomposition[arm] = { n: N, brier: r4(br), reliability: r4(rel), resolution: r4(res), uncertainty: r4(unc), within_band: r4(raw[arm].band), bands_used: raw[arm].used, sharpness: r4(mean(fs.map((f) => Math.abs(f.p - 0.5)))), ended_higher: r4(ybar) };
  }
  // The parts of A minus B, from the rounded per-arm values the table shows, so they match it; banding takes the remainder.
  const total = r4(r4(raw.A.br) - r4(raw.B.br)), cRel = r4(r4(raw.A.rel) - r4(raw.B.rel)), cRes = r4(-(r4(raw.A.res) - r4(raw.B.res)));
  out.decomposition.diff = { total, reliability: cRel, resolution: cRes, within_band: r4(total - cRel - cRes) };
  // Sampling noise in the banded parts: about (bands − 1) × uncertainty ÷ pairs.
  out.decomposition.noise = r4(((Math.max(raw.A.used, raw.B.used) - 1) * unc) / N);

  // Agreement: Arm A's call against Arm B's on the same pair.
  const CALLS = ['CALL', 'PUT', 'NO_ACTION'];
  out.agreement = { cells: [], calls: CALLS };
  for (const ca of CALLS) for (const cb of CALLS) {
    const ps = P0.filter((p) => p.fa.call === ca && p.fb.call === cb);
    out.agreement.cells.push({ a: ca, b: cb, n: ps.length, mean: ps.length ? r4(mean(ps.map((p) => p.diff))) : null });
  }
  const rightCall = (f) => (f.call === 'CALL' ? up(f) : !up(f));
  const opposite = P0.filter((p) => (p.fa.call === 'CALL' && p.fb.call === 'PUT') || (p.fa.call === 'PUT' && p.fb.call === 'CALL'));
  const oA = opposite.filter((p) => rightCall(p.fa)).length, oB = opposite.filter((p) => rightCall(p.fb)).length;
  // Shares only with enough pairs; when exactly one arm is right each time they add up to 100.
  const few = opposite.length < OPPOSITE_MIN_PAIRS;
  const aPct = few ? null : pctOf(oA, opposite.length);
  out.agreement.opposite = { n: opposite.length, a_right: oA, b_right: oB, a_pct: aPct, b_pct: few ? null : oA + oB === opposite.length ? 100 - aPct : pctOf(oB, opposite.length), few, min_pairs: OPPOSITE_MIN_PAIRS };
  const same = P0.filter((p) => p.fa.call === p.fb.call && (p.fa.call === 'CALL' || p.fa.call === 'PUT'));
  out.agreement.same = { n: same.length, right: same.filter((p) => rightCall(p.fa)).length };

  // Conditions, each drawn against the overall line.
  out.overall = cl(P0);
  out.min_days = MIN;
  const groups = [];
  const mk = options.market;
  if (mk && mk.subject) {
    const mUp = {}, mMove = {};
    // Days with no counted pair for the market instrument (late, contaminated, missing) fall in neither row; the note says so.
    for (const p of P0) { const mv = Math.abs(p.fa.settlement.close / p.fa.ref_price - 1) * 100; if (p.subject === mk.subject && Number.isFinite(mv)) { mUp[p.date] = up(p.fa); mMove[p.date] = mv; } }
    if (Object.keys(mUp).length) {
      const moves = Object.values(mMove).sort((x, y) => x - y);
      const med = moves.length % 2 ? moves[(moves.length - 1) / 2] : (moves[moves.length / 2 - 1] + moves[moves.length / 2]) / 2;
      const s = mk.subject;
      const missing = days.filter((d) => !(d in mUp)).length;
      const gapNote = missing ? `. ${plural2(missing, 'day')} with no counted ${s} pair ${missing === 1 ? 'is' : 'are'} in neither row` : '';
      groups.push(['market', 'Whether the market rose', `By ${s} from the ${mk.reference || 'reference'} reference to the next close. This is known only after the close, so it describes what happened, not something either arm could see. ${s}’s own pairs are included${gapNote}`,
        [[`${s} ended higher`, (p) => mUp[p.date] === true], [`${s} ended lower or flat`, (p) => mUp[p.date] === false]]]);
      groups.push(['volatility', 'How much the market moved', `${s}’s move either way, split at its median of ${med.toFixed(2)}%. Also known only after the close${gapNote}`,
        [[`Quiet day (smaller ${s} move)`, (p) => p.date in mMove && mMove[p.date] <= med], [`Busy day (bigger ${s} move)`, (p) => p.date in mMove && mMove[p.date] > med]]]);
    }
  }
  if (Array.isArray(options.funds) && options.funds.length) {
    const funds = options.funds;
    const names = funds.length === 1 ? funds[0] : `${funds.slice(0, -1).join(', ')} and ${funds[funds.length - 1]}`;
    groups.push(['kind', 'Kind of instrument', `Funds are ${names}`, [['Funds (ETFs)', (p) => funds.includes(p.subject)], ['Single stocks', (p) => !funds.includes(p.subject)]]]);
  }
  const wd = (d) => new Date(d + 'T12:00:00Z').getUTCDay();
  groups.push(['weekday', 'Day of the week', 'The day the forecast was made', [1, 2, 3, 4, 5].map((n) => [WEEKDAYS[n], (p) => wd(p.date) === n])]);
  const er = options.eventRisk;
  if (er && er.tool && Array.isArray(er.levels) && er.levels.length) {
    const riskOf = (p) => { const u = (p.fa.data_used || []).find((x) => x.tool === er.tool); return u ? u.served : null; };
    const rows = er.levels.map((r) => [`Event risk ${r}`, (p) => riskOf(p) === r]);
    if (P0.some((p) => !er.levels.includes(riskOf(p)))) rows.push(['No event-risk reading saved', (p) => !er.levels.includes(riskOf(p))]);
    groups.push(['event-risk', er.label || 'The event-risk reading', er.note || 'What Arm A read that morning. The arms differ in more than this one reading, so a gap here describes the pairs; it doesn’t show the reading helped', rows]);
  }
  out.conditions = groups.map(([key, label, note, rows]) => ({ key, label, note, rows: rows.map(([l, fn]) => { const r = Object.assign({ label: l }, cl(P0.filter(fn))); r.few_days = r.days < MIN; return r; }) }));
  out.cuts = out.conditions.flatMap((g) => g.rows).filter((r) => r.ci95 && !r.few_days).length;
  out.chance_any = r2(1 - 0.95 ** out.cuts); // a rough guide: rows share pairs, so this isn't exact

  // Instrument × day, for the heat map; days with no pairs at all are kept as gaps.
  out.grid = { subjects: instruments.slice(), days: Array.from(new Set(days.concat(gapDays))).sort(), gaps: gapDays.slice().sort(), cells: P0.map((p) => ({ date: p.date, subject: p.subject, a: r4(p.a), b: r4(p.b), diff: r4(p.diff), fa: p.fa.id, fb: p.fb.id })) };
  out.instruments = instruments.map((sym) => { const ps = P0.filter((p) => p.subject === sym); return Object.assign({ subject: sym, a_better: ps.filter((p) => p.diff < 0).length, b_better: ps.filter((p) => p.diff > 0).length, tied: ps.filter((p) => p.diff === 0).length }, cl(ps)); });

  // Forecasts in scope left out of the pairs, with the reason.
  const inPairs = new Set(P0.flatMap((p) => [p.fa.id, p.fb.id]));
  const reasonOf = (f) => (f.labels.includes('LATE') ? 'late' : f.labels.includes('ARM_CONTAMINATED') ? 'contaminated' : f.status === 'settled' ? 'the other arm has no counted forecast for this day' : { open: 'open', waiting: 'waiting for its result', disputed: 'disputed', closed: 'closed without a result' }[f.status] || f.status);
  out.excluded = forecasts.filter((f) => f.stage === scope && (f.arm === 'A' || f.arm === 'B') && !inPairs.has(f.id) && instruments.includes(f.subject)).map((f) => ({ id: f.id, subject: f.subject, date: f.date, arm: f.arm, reason: reasonOf(f) }));

  // Rolling: the last 10 days that have pairs, ending on each such day.
  out.rolling = days.map((d, i) => { const win = days.slice(Math.max(0, i - 9), i + 1); return Object.assign({ date: d, from: win[0], window_days: win.length }, cl(P0.filter((p) => win.includes(p.date)))); });

  // How sure each arm was: open-ended bands at both ends, 5 points wide in between.
  const EDGES = [0].concat(Array.from({ length: 13 }, (_, k) => r2(0.2 + k * 0.05))).concat([1.0001]);
  out.confidence = {};
  for (const arm of ['A', 'B']) {
    const fs = P0.map((p) => (arm === 'A' ? p.fa : p.fb));
    out.confidence[arm] = EDGES.slice(0, -1).map((lo, k) => { const hi = EDGES[k + 1]; return { lo, hi: Math.min(1, hi), n: fs.filter((f) => f.p >= lo - 1e-9 && f.p < hi - 1e-9).length }; });
    if (out.confidence[arm].reduce((t, b) => t + b.n, 0) !== N) throw new Error('confidence bands lost forecasts');
  }

  // Size of move: forecast against actual, per arm.
  // Bands are symmetric around zero: exactly ±0.5 falls in the "0.5% or less" band on its side.
  const MB = [['Down more than 0.5%', (x) => x < -0.5], ['Down 0.5% or less', (x) => x >= -0.5 && x < 0], ['No move', (x) => x === 0], ['Up 0.5% or less', (x) => x > 0 && x <= 0.5], ['Up more than 0.5%', (x) => x > 0.5]];
  out.moves = {};
  for (const arm of ['A', 'B']) {
    const pts = P0.map((p) => { const f = arm === 'A' ? p.fa : p.fb; return { id: f.id, subject: f.subject, date: f.date, forecast: f.move, actual: f.settlement.actual_move, up: up(f) }; }).filter((q) => Number.isFinite(q.forecast) && Number.isFinite(q.actual));
    const mx = mean(pts.map((q) => q.forecast)), my = mean(pts.map((q) => q.actual));
    const sxy = pts.reduce((t, q) => t + (q.forecast - mx) * (q.actual - my), 0), sxx = pts.reduce((t, q) => t + (q.forecast - mx) ** 2, 0), syy = pts.reduce((t, q) => t + (q.actual - my) ** 2, 0);
    const withDir = pts.filter((q) => q.forecast !== 0);
    const right = withDir.filter((q) => (q.forecast > 0) === q.up).length;
    out.moves[arm] = {
      n: pts.length, corr: sxx && syy ? r4(sxy / Math.sqrt(sxx * syy)) : null, direction_right: right, direction_of: withDir.length, direction_pct: pctOf(right, withDir.length), points: pts,
      bands: MB.map(([label, inBand]) => { const q = pts.filter((x) => inBand(x.forecast)); return { label, n: q.length, avg_actual: q.length ? r2(mean(q.map((x) => x.actual))) : null, ended_higher: q.length ? pctOf(q.filter((x) => x.up).length, q.length) : null }; }).filter((b) => b.n)
    };
  }

  // Cost per forecast saved, from each arm's runs in scope (failed runs included).
  const rawCost = {};
  out.cost = ['A', 'B'].map((arm) => {
    const rs = runs.filter((r) => r.arm === arm);
    const ids = new Set(rs.map((r) => r.id));
    const saved = forecasts.filter((f) => f.arm === arm && ids.has(f.run_id)).length;
    const spend = rs.reduce((t, r) => t + (Number.isFinite(r.spend) ? r.spend : 0), 0);
    rawCost[arm] = saved ? spend / saved : null;
    return { arm, runs: rs.length, spend: r2(spend), saved, per_forecast: saved ? Math.round((spend / saved) * 1000) / 1000 : null };
  });
  out.cost_diff = rawCost.A != null && rawCost.B != null ? Math.round((rawCost.A - rawCost.B) * 1000) / 1000 : null;
  return out;
};
