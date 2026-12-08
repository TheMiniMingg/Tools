// The dashboard snapshot and the dashboard backend, on made-up records.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, closes } from './helpers.js';
import { clustered } from '../../core/ledger/index.js';
import { openDashboardBackend } from '../../core/ledger/backend.js';
import { existsSync } from 'node:fs';

const DAYS = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-07', '2026-12-08'];
const SYMS = ['SYM-A', 'SYM-B', 'SYM-C'];
const ref = (d) => `${d}T15:15:00Z`;
const owner = { kind: 'owner', id: 'tester' };
const price = (s, i) => 100 + SYMS.indexOf(s) * 10 + i;

/** Seven trading days of runs: both arms forecast all three made-up symbols, settled the next day. */
async function world({ late = true } = {}) {
  const t = setup({ now: '2026-11-25T15:00:00Z' });
  const { ledger, set } = t;
  await ledger.savePlan({ start_date: '2026-11-30', pilot_days: 3, main_days: 5, sample_size: 40 }, { requestId: 'plan:1', author: owner });
  const map = {};
  for (const [i, d] of DAYS.entries()) {
    set(`${d}T15:14:00Z`);
    for (const arm of ['A', 'B']) {
      const runId = `r${arm}-${d}`;
      await ledger.startRun({ runId, arm, model: 'model-x', instructions: 'made-up', tools: arm === 'A' ? [{ name: 'mingstreet__get_stock', source: 'mingstreet' }] : [{ name: 'web_search', source: 'anthropic' }], capUsd: 2 });
      for (const [k, s] of SYMS.entries()) {
        if (late && i === 4 && arm === 'B' && k === 0) set(`${d}T15:40:00Z`);
        const p = arm === 'A' ? 0.55 + 0.05 * ((i + k) % 3) : 0.5 - 0.05 * ((i + k) % 2);
        await ledger.forRun(runId).commitForecast({ subject: s, p, reference_time: ref(d), market: { call: p >= 0.5 ? 'CALL' : 'PUT', predicted_move_pct: 0.4, reference_price: price(s, i) } }, { requestId: `f:${runId}:${s}` });
        set(`${d}T15:14:00Z`);
      }
      await ledger.finishRun(runId, { status: 'ok', spendUsd: arm === 'A' ? 1.2 : 0.8 });
    }
    const next = i + 1 < DAYS.length ? DAYS[i + 1] : '2026-12-09';
    for (const [k, s] of SYMS.entries()) map[`${s}@${next}`] = price(s, i) + ((i + k) % 2 ? 1 : -1);
  }
  set('2026-12-09T23:00:00Z');
  await ledger.settleAuto({ outcomeSource: closes(map) });
  return t;
}

test('snapshot: shape, stage and the main result match the ledger', async () => {
  const { ledger } = await world();
  const snap = await ledger.buildSnapshot({ observerSlots: ['09:45', '10:15'] });
  assert.equal(snap.format, 'dashboard.snapshot');
  assert.equal(snap.version, 1);
  for (const k of ['rev', 'generated_at', 'now', 'project', 'projects', 'chain', 'stage', 'summary', 'attention', 'forecasts', 'today', 'runs', 'schedule', 'paused', 'experiment', 'explore', 'data', 'settings', 'settings_log', 'reviews']) assert.ok(k in snap, k);
  assert.equal(snap.chain.ok, true);
  assert.equal(snap.stage.name, 'main');
  assert.equal(snap.stage.main_start, '2026-12-03');
  assert.equal(snap.stage.end_date, '2026-12-09');
  assert.equal(snap.forecasts.length, 42);
  assert.equal(snap.summary.counts.settled, 42);
  assert.equal(snap.summary.counts.late, 1);
  const pairs = await ledger.pairsFor('main', 'main');
  assert.equal(snap.summary.diff.pairs, pairs.length);
  assert.deepEqual(snap.summary.diff.mean, clustered(pairs, { minDays: 2 }).mean);
  assert.equal(snap.summary.pilot.pairs, 9);
  assert.equal(pairs.length, 11); // 12 main pairs less the one with a late forecast
  for (const f of snap.forecasts) {
    assert.ok(Math.abs(f.scores.brier - (f.p - f.settlement.y) ** 2) < 1e-12, f.id);
    assert.ok(!('_seq' in f));
  }
  assert.equal(snap.experiment.sensitivity.length, 5);
  assert.equal(snap.experiment.sensitivity[0].pairs, pairs.length);
  assert.equal(snap.experiment.by_instrument.length, 3);
  assert.equal(snap.runs.list.length, 14);
  assert.ok(snap.runs.list.every((r) => r.status === 'ok' && r.saved === 3));
  assert.equal(snap.runs.month.ym, '2026-12');
  assert.equal(snap.settings.caps.run, ledger.config.caps.run_usd);
  // The late forecast is an attention item; marking it reviewed takes it off the list.
  const late = snap.attention.find((a) => a.kind === 'late');
  assert.ok(late && late.reviewable && late.review_kind === 'late');
  await ledger.markReviewed({ target: late.target, kind: 'late', note: 'clock check: the run was slow' }, { author: owner });
  const snap2 = await ledger.buildSnapshot({});
  assert.ok(!snap2.attention.some((a) => a.key === late.key));
  assert.notEqual(snap2.rev, snap.rev);
  assert.equal(snap2.reviews.length, 1);
  if (existsSync(new URL('../../core/ledger/explore.js', import.meta.url))) {
    assert.ok(!snap.explore.unavailable, snap.explore.error);
    assert.equal(snap.explore.pairs, pairs.length);
  } else assert.equal(snap.explore.unavailable, true);
});

test('snapshot: a failed chain check puts every result on hold', async () => {
  const { ledger } = await world();
  const snap = await ledger.buildSnapshot({ chain: { ok: false, problems: [{ stream: 'ledger', seq: 3, kind: 'modified', detail: 'made-up problem' }] } });
  assert.equal(snap.summary.on_hold, true);
  assert.equal(snap.summary.diff, null);
  assert.equal(snap.summary.pilot, null);
  assert.equal(snap.summary.byArm, null);
  assert.equal(snap.experiment.on_hold, true);
  assert.deepEqual(snap.experiment.sensitivity, []);
  assert.equal(snap.experiment.calibration, null);
  assert.equal(snap.experiment.move, null);
  for (const f of snap.forecasts) { assert.equal(f.on_hold, true); assert.equal(f.scores, null); assert.equal(f.held_score, null); }
  assert.equal(snap.explore.on_hold, true);
  assert.equal(snap.attention[0].kind, 'chain_break');
  assert.equal(snap.attention[0].level, 'bad');
});

test('snapshot: a project with no plan is a simple one', async () => {
  const { ledger, set } = setup({ now: '2026-12-07T15:00:00Z' });
  await ledger.commitForecast({ subject: 'RELEASE', p: 0.7, question: 'Version 2 is released by 8 Dec', reference_time: '2026-12-07T15:00:00Z', horizon_end: '2026-12-08T21:00:00Z', settle: { type: 'manual' } }, { requestId: 'q1', author: owner });
  set('2026-12-09T15:00:00Z');
  const v = (await ledger.listForecasts())[0];
  await ledger.settleManual({ forecastId: v.forecast_id, y: 1, evidence: 'release notes' }, { author: owner });
  const snap = await ledger.buildSnapshot({});
  assert.equal(snap.stage, null);
  assert.equal(snap.explore, null);
  assert.equal(snap.experiment, null);
  assert.deepEqual(snap.summary.simple, { n: 1, settled: 1, brier: 0.09 });
});

test('backend: writes need the current rev, and previews save nothing', async () => {
  const { ledger } = await world();
  const be = openDashboardBackend({ ledger, author: owner });
  const snap = await be.snapshot();
  const oid = snap.forecasts.find((f) => f.arm === 'A').outcome_id;
  let r = await be.post('/api/disputes', { outcome_id: oid, reason: 'the close looks wrong' });
  assert.equal(r.code, 'STALE_PAGE');
  assert.equal(r.status, 409);
  assert.match(r.error, /Nothing was saved\.$/);
  r = await be.post('/api/disputes', { rev: snap.rev, outcome_id: oid, reason: 'the close looks wrong', preview: true });
  assert.equal(r.ok, true);
  assert.equal(r.preview, true);
  assert.equal(r.record.body.outcome_id, oid);
  assert.equal((await be.snapshot()).rev, snap.rev);
  r = await be.post('/api/disputes', { rev: snap.rev, outcome_id: oid, reason: 'the close looks wrong', request_id: 'd1' });
  assert.equal(r.ok, true, r.error);
  const s2 = await be.snapshot();
  assert.notEqual(s2.rev, snap.rev);
  assert.equal(s2.forecasts.filter((f) => f.outcome_id === oid).every((f) => f.status === 'disputed'), true);
  assert.ok(s2.attention.some((a) => a.kind === 'dispute' && a.target === oid));
  // A stale page can't retry onto newer records; the same request with the new rev is a safe retry.
  assert.equal((await be.post('/api/disputes', { rev: s2.rev, outcome_id: oid, reason: 'again', request_id: 'd2' })).code, 'ALREADY_DISPUTED');
  // Settling with a corrected close ends the dispute and reports the effect on both arms.
  const old = s2.forecasts.find((f) => f.outcome_id === oid).settlement.close;
  r = await be.post('/api/settlements', { rev: s2.rev, outcome_id: oid, close: old + 50, evidence: 'exchange notice', preview: true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.effects.length, 2);
  assert.ok(r.effects.every((e) => e.after.y === 1 && e.before.close === old));
  r = await be.post('/api/settlements', { rev: s2.rev, outcome_id: oid, close: old + 50, evidence: 'exchange notice' });
  assert.equal(r.ok, true, r.error);
  const s3 = await be.snapshot();
  assert.ok(s3.forecasts.filter((f) => f.outcome_id === oid).every((f) => f.status === 'settled' && f.labels.includes('REVISED')));
  assert.equal((await be.post('/api/disputes/reject', { rev: s3.rev, outcome_id: oid, reason: 'x' })).code, 'NO_OPEN_DISPUTE');
  assert.equal((await be.post('/api/closures', { rev: s3.rev, outcome_id: oid, reason: 'x' })).code, 'ALREADY_SETTLED');
  assert.equal((await be.post('/api/disputes', { rev: s3.rev, outcome_id: 'NOPE@2026-12-01', reason: 'x' })).code, 'NOT_FOUND');
  assert.equal((await be.post('/api/reviews', { rev: s3.rev, target: 'nothing-here', kind: 'late', note: 'x' })).code, 'BAD_TARGET');
  assert.equal((await be.post('/api/nope', { rev: s3.rev })).code, 'NOT_FOUND');
  assert.equal((await be.post('/api/keys/new', { id: 'anthropic' })).code, 'NOT_SUPPORTED');
  assert.equal((await be.get('/api/responses/sha256:00000000')).code, 'NOT_FOUND');
  assert.equal((await be.get('/api/captures/C-1')).code, 'NOT_FOUND');
});

test('backend: settings, caps, plan changes, pause and resume', async () => {
  const t = await world({ late: false });
  const { ledger } = t;
  const be = openDashboardBackend({ ledger, author: owner, snapshotOptions: { observerSlots: ['09:45', '16:15'] } });
  let snap = await be.snapshot();
  assert.equal((await be.post('/api/settings', { rev: snap.rev, key: 'nope', value: 1 })).code, 'UNKNOWN_SETTING');
  assert.equal((await be.post('/api/settings', { rev: snap.rev, key: 'commit_window_minutes', value: 90 })).code, 'BAD_VALUE');
  assert.equal((await be.post('/api/settings', { rev: snap.rev, key: 'caps.run', value: 0.123 })).code, 'BAD_VALUE');
  assert.equal((await be.post('/api/settings', { rev: snap.rev, key: 'caps.run', value: snap.settings.caps.run })).code, 'NO_CHANGE');
  // A lower run cap that would have stopped Arm A's recent runs needs a reason and warns.
  let r = await be.post('/api/settings', { rev: snap.rev, key: 'caps.run', value: 1 });
  assert.equal(r.code, 'REASON_REQUIRED');
  assert.match(r.error, /Arm A/);
  r = await be.post('/api/settings', { rev: snap.rev, key: 'caps.run', value: 1, reason: 'testing a lower cap' });
  assert.equal(r.ok, true, r.error);
  assert.ok(r.warnings.length);
  snap = await be.snapshot();
  assert.equal(snap.settings.caps.run, 1);
  assert.ok(snap.settings_log.some((x) => x.key === 'caps.run' && x.core_key === 'caps.run_usd' && x.to === 1));
  // A plan setting after forecasts exist is a plan change: a reason, and a new plan version.
  assert.equal((await be.post('/api/settings', { rev: snap.rev, key: 'commit_window_minutes', value: 20 })).code, 'REASON_REQUIRED');
  assert.equal((await be.post('/api/settings', { rev: snap.rev, key: 'commit_window_minutes', value: 20, reason: 'runs are slow' })).code, 'BAD_REQUEST');
  r = await be.post('/api/settings', { rev: snap.rev, key: 'commit_window_minutes', value: 20, reason: 'runs are slow', request_id: 'plan-change-1' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.plan_change, true);
  assert.equal((await ledger.currentPlan()).version, 2);
  snap = await be.snapshot();
  // Reset puts a section back to the project's file settings.
  r = await be.post('/api/settings/reset', { rev: snap.rev, section: 'caps', reason: 'back to normal' });
  assert.equal(r.ok, true, r.error);
  snap = await be.snapshot();
  assert.equal(snap.settings.caps.run, ledger.config.caps.run_usd);
  assert.equal((await be.post('/api/settings/reset', { rev: snap.rev, section: 'nope' })).code, 'UNKNOWN_SECTION');
  // The experiment's last day is 2026-12-09 (day 8): after it, pausing is refused.
  t.set('2026-12-10T15:00:00Z');
  snap = await be.snapshot();
  assert.equal((await be.post('/api/pause', { rev: snap.rev, reason: 'x' })).code, 'FINISHED');
});

test('backend: pause with an end time estimates what is missed', async () => {
  const { ledger, set } = setup({ now: '2026-11-25T15:00:00Z' });
  await ledger.savePlan({ start_date: '2026-11-30', pilot_days: 3, main_days: 5 }, { requestId: 'plan:1', author: owner });
  const be = openDashboardBackend({ ledger, author: owner, snapshotOptions: { observerSlots: ['09:45', '16:15'] } });
  set('2026-12-01T14:00:00Z');
  let snap = await be.snapshot();
  assert.equal((await be.post('/api/pause', { rev: snap.rev, reason: '' })).code, 'REASON_REQUIRED');
  assert.equal((await be.post('/api/pause', { rev: snap.rev, reason: 'x', until: '2026-11-01T00:00:00Z' })).code, 'BAD_UNTIL');
  const r = await be.post('/api/pause', { rev: snap.rev, reason: 'travel', scope: 'arms', until: '2026-12-04T00:00:00Z' });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.estimate.arm_days, ['2026-12-01', '2026-12-02', '2026-12-03']);
  assert.equal(r.estimate.forecasts, 18);
  assert.equal(r.estimate.observer_runs, 0);
  assert.equal(r.estimate.crosses_main_start, true);
  snap = await be.snapshot();
  assert.equal(snap.paused.scope, 'arms');
  assert.ok(snap.attention.some((a) => a.kind === 'paused'));
  assert.equal(snap.schedule.arms, '2026-12-04T15:15:00.000Z'); // the first run after the pause ends
  assert.equal((await be.post('/api/pause', { rev: snap.rev, reason: 'x' })).code, 'ALREADY_PAUSED');
  // Once its end time has passed, the pause is over.
  set('2026-12-04T14:00:00Z');
  const later = await be.snapshot();
  assert.equal(later.paused, null);
  assert.ok(later.schedule.arms);
  set('2026-12-01T14:00:00Z');
  assert.equal((await be.post('/api/resume', { rev: snap.rev })).ok, true);
  snap = await be.snapshot();
  assert.equal(snap.paused, null);
  assert.equal((await be.post('/api/resume', { rev: snap.rev })).code, 'NOT_PAUSED');
});
