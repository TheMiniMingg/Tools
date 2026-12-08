// Regression tests for the first audit pass on the ledger (made-up data only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, mk, runs, closes, REF } from './helpers.js';
import { openDashboardBackend } from '../../core/ledger/backend.js';

const owner = { kind: 'owner', id: 'tester' };

test('a later settings change never relabels saved forecasts', async () => {
  const { ledger, set } = setup();
  await runs(ledger, { bTools: [{ name: 'web_search', source: 'anthropic' }, { name: 'mingstreet__get_stock', source: 'mingstreet' }] });
  set('2026-12-07T15:40:00Z'); // after the 15-minute window
  const a = (await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'a' })).record.body.forecast_id;
  const b = (await ledger.forRun('rb').commitForecast(mk('SYM-A', 0.4, 'PUT'), { requestId: 'b' })).record.body.forecast_id;
  await ledger.changeSettings({ changes: { commit_window_minutes: 60, 'arms.B.forbidden_tools': [] }, reason: 'made-up' }, { author: owner });
  assert.deepEqual((await ledger.getForecast(a)).labels, ['LATE']);
  assert.deepEqual((await ledger.getForecast(b)).labels, ['LATE', 'ARM_CONTAMINATED']);
});

test('pairs need the same question from both arms, and each arm\'s first forecast', async () => {
  const { ledger, set } = setup();
  await runs(ledger);
  await ledger.forRun('ra').commitForecast({ subject: 'SYM-A', p: 0.6, reference_time: REF, settle: { type: 'threshold', op: '>', threshold: 100 }, market: { call: 'CALL', predicted_move_pct: 0.5 } }, { requestId: 'a' });
  await ledger.forRun('rb').commitForecast({ subject: 'sym-a', p: 0.4, reference_time: REF, settle: { type: 'threshold', op: '>', threshold: 110 }, market: { call: 'PUT', predicted_move_pct: 0.5 } }, { requestId: 'b' });
  set('2026-12-08T22:00:00Z');
  const r = await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 105 }) });
  assert.equal(r.settled.length, 1); // one outcome: the subject is upper-cased
  assert.equal((await ledger.pairsFor('all')).length, 0);
});

test('a disputed result can\'t be closed, and a rejection after a new result is refused', async () => {
  const { ledger, set } = setup();
  await runs(ledger);
  const a = (await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'a' })).record.body.forecast_id;
  set('2026-12-08T22:00:00Z');
  await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 99 }) });
  const d = await ledger.dispute({ forecastId: a, reason: 'made-up' }, { requestId: 'd' });
  await assert.rejects(ledger.close({ forecastId: a, reason: 'x' }), { code: 'ALREADY_SETTLED' });
  // A crash between the settlement and its resolution: the retry writes the resolution.
  const orig = ledger.store.append.bind(ledger.store);
  ledger.store.append = async (s, b, o) => {
    if (o?.requestId === 's:resolution') throw Object.assign(new Error('made-up crash'), { code: 'GIT' });
    return orig(s, b, o);
  };
  await assert.rejects(ledger.settleManual({ forecastId: a, close: 101, evidence: 'made-up' }, { requestId: 's' }), (e) => e.partial === true && e.saved?.body.value === 101);
  ledger.store.append = orig;
  // Without the original request ID, a reject (or a new settle) finishes the dispute with the saved result.
  const fin = await ledger.rejectDispute({ disputeId: d.record.body.dispute_id, reason: 'x' });
  assert.equal(fin.finished_dispute, d.record.body.dispute_id);
  assert.equal(fin.record.body.outcome, 'settled');
  await assert.rejects(ledger.rejectDispute({ disputeId: d.record.body.dispute_id, reason: 'x' }), { code: 'ALREADY_RESOLVED' });
  const again = await ledger.settleManual({ forecastId: a, close: 101, evidence: 'made-up' }, { requestId: 's' });
  assert.equal(again.created, false);
  assert.equal(again.resolution, null);
  const v = await ledger.getForecast(a);
  assert.equal(v.status, 'settled');
  assert.equal(v.settlement.value, 101);
});

test('confirming the same close under a dispute is not a revision', async () => {
  const { ledger, set } = setup();
  await runs(ledger);
  const a = (await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'a' })).record.body.forecast_id;
  set('2026-12-08T22:00:00Z');
  await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 99 }) });
  await ledger.dispute({ forecastId: a, reason: 'made-up' });
  await ledger.settleManual({ forecastId: a, close: 99, evidence: 'checked: it was right' });
  assert.deepEqual((await ledger.getForecast(a)).labels, []);
});

test('a close-based horizon must be a session close', async () => {
  const { ledger } = setup();
  await runs(ledger);
  const f = (end, extra = {}) => ledger.forRun('ra').commitForecast({ ...mk('SYM-A', 0.6, 'CALL'), horizon_end: end, ...extra });
  await assert.rejects(f('2026-12-12T21:00:00Z'), /not a trading day/);
  await assert.rejects(f('2026-12-08T19:00:00Z'), /must be the close/);
  await assert.rejects(f('2026-12-08T21:00:00Z', { horizon_trading_days: 3 }), /does not match/);
  const ok = await f('2026-12-08T21:00:00Z', { horizon_trading_days: 1 });
  assert.equal(ok.record.body.horizon_date, '2026-12-08');
});

test('settleAuto: one bad answer leaves that outcome waiting and settles the rest', async () => {
  const { ledger, set } = setup();
  await runs(ledger);
  await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'a' });
  await ledger.forRun('ra').commitForecast(mk('SYM-B', 0.6, 'CALL'), { requestId: 'b' });
  set('2026-12-08T22:00:00Z');
  const r = await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': { value: 99, evidence: { fetched: new Date() } }, 'SYM-B@2026-12-08': 101 }) });
  assert.equal(r.settled.length, 1);
  assert.equal(r.waiting[0].outcome_id, 'SYM-A@2026-12-08');
  assert.equal(r.waiting[0].code, 'SOURCE_ERROR');
});

test('backend: two pages with the same rev can\'t both save, and a retry returns the saved record', async () => {
  const { ledger } = setup({ now: '2026-12-01T14:00:00Z' });
  const be = openDashboardBackend({ ledger, author: owner });
  const s = await be.snapshot();
  // Both pages pass the backend's check; the write itself checks the rev too.
  const one = ledger.changeSettings({ changes: { 'caps.day_usd': 6 } }, { expectRev: s.rev, requestId: 'one' });
  const two = ledger.changeSettings({ changes: { 'caps.day_usd': 5 } }, { expectRev: s.rev, requestId: 'two' });
  const res = await Promise.allSettled([one, two]);
  assert.equal(res.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(res.find((x) => x.status === 'rejected').reason.code, 'STALE_PAGE');
  // A retry of a saved request answers with the saved record, whatever the page's rev is now.
  const s2 = await be.snapshot();
  const first = await be.post('/api/pause', { rev: s2.rev, reason: 'made-up', request_id: 'p1' });
  assert.equal(first.status, 201);
  const retry = await be.post('/api/pause', { rev: s2.rev, reason: 'made-up', request_id: 'p1' });
  assert.equal(retry.status, 200);
  assert.equal(retry.created, false);
  assert.equal(retry.record.seq, first.record.seq);
  // Odd bodies come back as refusals, never exceptions.
  const s3 = await be.snapshot();
  for (const body of [{ until: { toString: 1 } }, { label: 5, key: 'caps.run', value: 1 }, { section: '__proto__' }]) {
    for (const path of ['/api/pause', '/api/settings', '/api/settings/reset']) {
      const r = await be.post(path, { rev: s3.rev, reason: 'x', ...body });
      assert.equal(r.ok, false);
      assert.equal(typeof r.code, 'string');
    }
  }
  assert.equal((await be.post('/api/settings/reset', { rev: s3.rev, section: '__proto__' })).code, 'UNKNOWN_SECTION');
  assert.equal((await be.post('/api/resume', { rev: s3.rev, request_id: 'r1' })).ok, true);
  const s4 = await be.snapshot();
  assert.equal((await be.post('/api/pause', { rev: s4.rev, reason: 'x', until: '2026-12-10T10:00' })).code, 'BAD_UNTIL');
});

test('backend: a settled result changes only through a dispute', async () => {
  const { ledger, set } = setup();
  await runs(ledger);
  await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'a' });
  set('2026-12-08T22:00:00Z');
  await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 99 }) });
  const be = openDashboardBackend({ ledger, author: owner });
  const s = await be.snapshot();
  const r = await be.post('/api/settlements', { rev: s.rev, outcome_id: 'SYM-A@2026-12-08', close: 101, evidence: 'made-up' });
  assert.equal(r.code, 'ALREADY_SETTLED');
  const pv = await be.post('/api/disputes', { rev: s.rev, outcome_id: 'SYM-A@2026-12-08', reason: 'made-up', preview: true });
  assert.deepEqual(pv.record.forecasts.length, 1);
  assert.equal(pv.record.outcome_id, 'SYM-A@2026-12-08');
});

test('snapshot: nothing is scored while the chain check fails', async () => {
  const { ledger, set } = setup();
  await runs(ledger);
  await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'a' });
  set('2026-12-08T22:00:00Z');
  await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 99 }) });
  const snap = await ledger.buildSnapshot({ chain: { ok: false, problems: [] } });
  assert.ok(snap.forecasts.every((f) => f.scores === null && f.held_score === null));
});

test('a settle that lost its resolution can be finished by a new settle', async () => {
  const { ledger, set } = setup();
  await runs(ledger);
  const a = (await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'a' })).record.body.forecast_id;
  set('2026-12-08T22:00:00Z');
  await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 99 }) });
  await ledger.dispute({ forecastId: a, reason: 'made-up' }, { requestId: 'd' });
  const orig = ledger.store.append.bind(ledger.store);
  ledger.store.append = async (s, b, o) => {
    if (String(o?.requestId).endsWith(':resolution')) throw Object.assign(new Error('made-up crash'), { code: 'REMOTE_UNAVAILABLE' });
    return orig(s, b, o);
  };
  await assert.rejects(ledger.settleManual({ forecastId: a, close: 101, evidence: 'made-up' }), { code: 'REMOTE_UNAVAILABLE' });
  ledger.store.append = orig;
  const fin = await ledger.settleManual({ forecastId: a, close: 102, evidence: 'made-up', note: '  print fixed  ' });
  assert.ok(fin.finished_dispute);
  assert.equal(fin.record.body.reason, 'print fixed');
  const v = await ledger.getForecast(a);
  assert.equal(v.status, 'settled');
  assert.equal(v.settlement.value, 101);
});
