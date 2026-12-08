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

test('the decomposition matches a hand-worked example', () => {
  // Arm A: chances 0.25, 0.25, 0.75, 0.75; Arm B: 0.5 each time; outcomes no, yes, yes, yes.
  // Worked by hand: ended higher 0.75, uncertainty 0.1875; A reliability 0.0625, resolution 0.0625,
  // Brier 0.1875; B reliability 0.0625, resolution 0, Brier 0.25.
  const ys = [0, 1, 1, 1], pa = [0.25, 0.25, 0.75, 0.75];
  const f = (arm, p, y, i) => ({ id: `F-${arm}-${i}`, arm, p, call: 'NO_ACTION', subject: 'X' + i, settlement: { y }, scores: { brier: (p - y) ** 2 } });
  const pairs = ys.map((y, i) => { const fa = f('A', pa[i], y, i), fb = f('B', 0.5, y, i); return { date: `2027-01-0${4 + i}`, subject: 'X' + i, fa, fb, a: fa.scores.brier, b: fb.scores.brier, diff: fa.scores.brier - fb.scores.brier }; });
  const d = buildExplore({ scope: 'main', pairs, clustered, instruments: ['X0', 'X1', 'X2', 'X3'] }).decomposition;
  assert.deepEqual([d.A.uncertainty, d.A.reliability, d.A.resolution, d.A.brier, d.A.within_band], [0.1875, 0.0625, 0.0625, 0.1875, 0]);
  assert.deepEqual([d.B.reliability, d.B.resolution, d.B.brier, d.B.within_band], [0.0625, 0, 0.25, 0]);
  assert.deepEqual(d.diff, { total: -0.0625, reliability: 0, resolution: -0.0625, within_band: 0 });
});

test('a pair with a bad chance, outcome or score is refused, naming it', async () => {
  const s = await demoBackend('main').snapshot();
  const byId = Object.fromEntries(s.forecasts.map((f) => [f.id, structuredClone(f)]));
  const pairs = s.explore.grid.cells.map((c) => ({ date: c.date, subject: c.subject, fa: byId[c.fa], fb: byId[c.fb], a: c.a, b: c.b, diff: c.a - c.b }));
  for (const [k, v, re] of [['p', NaN, /chance/], ['p', 1.2, /chance/], ['p', '0.5', /chance/], ['settlement', { y: null }, /settled outcome/], ['scores', null, /Brier/]]) {
    const old = pairs[0].fa[k];
    pairs[0].fa[k] = v;
    assert.throws(() => buildExplore({ scope: 'main', pairs, clustered, instruments: s.explore.instruments_planned }), (e) => e instanceof RangeError && re.test(e.message) && e.message.includes(pairs[0].subject), `${k}=${v}`);
    pairs[0].fa[k] = old;
  }
});

test('the decomposition parts match the per-arm numbers shown', async () => {
  for (const sc of ['normal', 'main', 'complete']) {
    const d = (await demoBackend(sc).snapshot()).explore.decomposition;
    assert.equal(d.diff.reliability, Math.round((d.A.reliability - d.B.reliability) * 1e4) / 1e4, sc);
    assert.equal(d.diff.resolution, Math.round(-(d.A.resolution - d.B.resolution) * 1e4) / 1e4, sc);
    assert.equal(d.diff.total, Math.round((d.A.brier - d.B.brier) * 1e4) / 1e4, sc);
  }
});

test('pairs that disagree with themselves are refused; few opposite calls get no shares', async () => {
  const s = await demoBackend('main').snapshot();
  const byId = Object.fromEntries(s.forecasts.map((f) => [f.id, structuredClone(f)]));
  const mk = () => s.explore.grid.cells.map((c) => ({ date: c.date, subject: c.subject, fa: structuredClone(byId[c.fa]), fb: structuredClone(byId[c.fb]), a: c.a, b: c.b, diff: c.a - c.b }));
  const go = (pairs) => buildExplore({ scope: 'main', pairs, clustered, instruments: s.explore.instruments_planned });
  let p = mk(); p[0].fa.scores.brier += 0.1; assert.throws(() => go(p), /doesn’t match/);
  p = mk(); p[0].fb.settlement = { y: p[0].fa.settlement.y ? 0 : 1 }; p[0].fb.scores.brier = (p[0].fb.p - p[0].fb.settlement.y) ** 2; p[0].b = p[0].fb.scores.brier; p[0].diff = p[0].a - p[0].b; assert.throws(() => go(p), /different outcomes|don’t agree/);
  p = mk(); p.push(p[0]); assert.throws(() => go(p), /appears twice/);
  p = mk().map((x) => Object.assign({}, x, { fa: x.fb, fb: x.fa, a: x.b, b: x.a, diff: -x.diff })); assert.throws(() => go(p), /Arm A's forecast as fa/);
  p = mk(); p[0].a += 0.01; p[0].diff = p[0].a - p[0].b; assert.throws(() => go(p), /isn't its forecast's Brier/);
  assert.throws(() => go('nope'), /must be an array/);
  p = mk(); p[0].date = '2026-13-45x'; assert.throws(() => go(p), /valid date/);
  const op = go(mk().slice(0, 30)).agreement.opposite;
  if (op.n < 20) { assert.equal(op.few, true); assert.equal(op.a_pct, null); }
  const full = go(mk()).agreement.opposite;
  if (!full.few && full.a_right + full.b_right === full.n) assert.equal(full.a_pct + full.b_pct, 100);
});
