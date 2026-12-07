import test from 'node:test';
import assert from 'node:assert/strict';
import { buildExplore, EXPLORE_MIN_DAYS } from '../../core/ledger/explore.js';
import { demoBackend } from '../../cli/lib/backend.js';

// The reviewed mockup's interval helper (day-clustered, t quantile), as core will export it.
const r4 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10000) / 10000);
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const TT = [NaN, 12.706205, 4.302653, 3.182446, 2.776445, 2.570582, 2.446912, 2.364624, 2.306004, 2.262157, 2.228139, 2.200985, 2.178813, 2.160369, 2.144787, 2.131450, 2.119905, 2.109816, 2.100922, 2.093024, 2.085963, 2.079614, 2.073873, 2.068658, 2.063899, 2.059539, 2.055529, 2.051831, 2.048407, 2.045230, 2.042272];
const T975 = (df) => { const z = 1.959964; if (df < 1) return NaN; if (df <= 30) return TT[df]; return z + (z ** 3 + z) / (4 * df) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * df * df) + (3 * z ** 7 + 19 * z ** 5 + 17 * z ** 3 - 15 * z) / (384 * df ** 3); };
const clustered = (pairs) => {
  const N = pairs.length;
  if (!N) return { mean: null, ci95: null, pairs: 0, days: 0, se: null, a_mean: null, b_mean: null };
  const m = mean(pairs.map((p) => p.diff));
  const g = {};
  for (const p of pairs) g[p.date] = (g[p.date] || 0) + (p.diff - m);
  const G = Object.keys(g).length;
  if (G < 2) return { mean: r4(m), ci95: null, pairs: N, days: G, se: null, a_mean: r4(mean(pairs.map((p) => p.a))), b_mean: r4(mean(pairs.map((p) => p.b))) };
  const se = Math.sqrt((G / (G - 1)) * Object.values(g).reduce((s, x) => s + x * x, 0)) / N;
  const t = T975(G - 1);
  return { mean: r4(m), ci95: [r4(m - t * se), r4(m + t * se)], pairs: N, days: G, se: r4(se), a_mean: r4(mean(pairs.map((p) => p.a))), b_mean: r4(mean(pairs.map((p) => p.b))) };
};

const OPTIONS = { market: { subject: 'SPY', reference: '10:15 ET' }, funds: ['SPY', 'QQQ', 'IWM'], eventRisk: { tool: 'mingstreet__get_event_risk', levels: ['low', 'moderate', 'elevated'], label: 'Mingstreet’s event-risk reading', note: 'What Arm A read from Mingstreet that morning. The arms differ in more than this one reading, so a gap here describes the pairs; it doesn’t show the reading helped' } };

/** The explore block from a demo snapshot's own forecasts and runs. */
const fromSnapshot = (s, calls) => {
  const x = s.explore;
  const byId = Object.fromEntries(s.forecasts.map((f) => [f.id, f]));
  const pairs = x.grid.cells.map((c) => { const fa = byId[c.fa], fb = byId[c.fb]; const a = (fa.scores || fa.held_score).brier, b = (fb.scores || fb.held_score).brier; return { date: c.date, subject: c.subject, fa, fb, a, b, diff: a - b }; });
  const stageOf = (d) => (d >= s.stage.main_start ? 'main' : 'pilot');
  return buildExplore({
    scope: x.scope, pairs, forecasts: s.forecasts, runs: s.runs.list.filter((r) => stageOf(r.date) === x.scope),
    clustered: (ps, opts) => { if (calls) calls.push(opts); return clustered(ps); }, instruments: x.instruments_planned, gapDays: x.grid.gaps, options: OPTIONS
  });
};

test('matches the reviewed mockup’s numbers in every scenario with pairs', async () => {
  for (const sc of ['normal', 'main', 'complete', 'cap', 'partial', 'contaminated', 'pastdue', 'paused']) {
    const s = await demoBackend(sc).snapshot();
    assert.deepEqual(fromSnapshot(s), s.explore, sc);
  }
});

test('asks for intervals with the 5-day minimum', async () => {
  const calls = [];
  fromSnapshot(await demoBackend('main').snapshot(), calls);
  assert.ok(calls.length > 10);
  assert.ok(calls.every((o) => o && o.minDays === EXPLORE_MIN_DAYS));
});

test('no pairs: an empty block, not zeros', () => {
  assert.deepEqual(buildExplore({ scope: 'pilot', pairs: [], clustered, instruments: ['SPY'] }), { scope: 'pilot', pairs: 0, days: 0, instruments_planned: ['SPY'], empty: true });
});

test('general purpose: groups that need project details are left out without them', async () => {
  const s = await demoBackend('main').snapshot();
  const byId = Object.fromEntries(s.forecasts.map((f) => [f.id, f]));
  const pairs = s.explore.grid.cells.map((c) => ({ date: c.date, subject: c.subject, fa: byId[c.fa], fb: byId[c.fb], a: c.a, b: c.b, diff: c.a - c.b }));
  const x = buildExplore({ scope: 'main', pairs, clustered, instruments: s.explore.instruments_planned });
  assert.deepEqual(x.conditions.map((g) => g.key), ['weekday']);
  assert.equal(x.cost[0].runs, 0);
  assert.equal(x.cost_diff, null);
  assert.throws(() => buildExplore({ scope: 'main', pairs }), /clustered/);
});

test('the decomposition parts add up to the difference shown', async () => {
  for (const sc of ['normal', 'main', 'complete']) {
    const d = (await demoBackend(sc).snapshot()).explore.decomposition;
    assert.equal(Math.round((d.diff.reliability + d.diff.resolution + d.diff.within_band) * 1e4), Math.round(d.diff.total * 1e4), sc);
    assert.equal(d.diff.total, Math.round((d.A.brier - d.B.brier) * 1e4) / 1e4, sc);
  }
});
