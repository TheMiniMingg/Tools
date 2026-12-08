// Regression tests for the third audit pass on the ledger (made-up data only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChainedStore, createMemoryBackend } from '../../core/shared/index.js';
import { createLedger } from '../../core/ledger/index.js';
import { openDashboardBackend } from '../../core/ledger/backend.js';
import { setup, mk, runs, closes, CAL, CONFIG } from './helpers.js';

const owner = { kind: 'owner', id: 'tester' };

test('editing the config file later never relabels saved forecasts', async () => {
  const backend = createMemoryBackend();
  const { ledger, set } = setup({ backend });
  await runs(ledger, { bTools: [{ name: 'web_search', source: 'anthropic' }, { name: 'mingstreet__get_stock', source: 'mingstreet' }] });
  set('2026-12-07T15:40:00Z');
  const a = (await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'a' })).record.body.forecast_id;
  const b = (await ledger.forRun('rb').commitForecast(mk('SYM-A', 0.4, 'PUT'), { requestId: 'b' })).record.body.forecast_id;
  // The same records read with an edited config file.
  const clock = () => new Date('2026-12-07T16:00:00Z');
  const edited = { ...CONFIG, commit_window_minutes: 120, arms: { A: { label: 'Arm A', forbidden_tools: ['*mingstreet*'] }, B: { label: 'Arm B', forbidden_tools: [] } } };
  const again = createLedger({ store: new ChainedStore(backend, { clock }), calendar: CAL, config: edited, clock });
  assert.deepEqual((await again.getForecast(a)).labels, ['LATE']);
  assert.deepEqual((await again.getForecast(b)).labels, ['LATE', 'ARM_CONTAMINATED']);
});

test('settleAuto reports a different close saved by hand meanwhile, and a hand close that differs', async () => {
  const { ledger, set } = setup();
  await runs(ledger);
  await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'a' });
  await ledger.forRun('ra').commitForecast(mk('SYM-B', 0.6, 'CALL'), { requestId: 'b' });
  set('2026-12-08T22:00:00Z');
  const fa = (await ledger.listForecasts({ subject: 'SYM-A' }))[0].forecast_id;
  const src = { name: 'racy', async getClose(subject, date) {
    if (subject === 'SYM-A') await ledger.settleManual({ forecastId: fa, close: 105, evidence: 'made-up' }, { author: owner });
    return { status: 'ok', value: 101, as_of: `${date}T21:30:00.000Z` };
  } };
  const r = await ledger.settleAuto({ outcomeSource: src });
  assert.deepEqual(r.discrepancies.map((d) => [d.outcome_id, d.code, d.stored, d.now]), [['SYM-A@2026-12-08', 'SETTLED_MEANWHILE', 105, 101]]);
  const r2 = await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 101, 'SYM-B@2026-12-08': 101 }) });
  assert.deepEqual(r2.discrepancies.map((d) => d.code), ['MANUAL_DIFFERS']);
  assert.equal((await ledger.getForecast(fa)).settlement.value, 105);
});

test('settleAuto never settles a closed outcome; junk answers wait', async () => {
  const { ledger, set } = setup();
  await runs(ledger);
  const a = (await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'a' })).record.body.forecast_id;
  await ledger.forRun('ra').commitForecast(mk('SYM-B', 0.6, 'CALL'), { requestId: 'b' });
  set('2026-12-08T22:00:00Z');
  const src = { name: 'closing', async getClose(subject, date) {
    if (subject === 'SYM-A') await ledger.close({ forecastId: a, reason: 'made-up' }, { author: owner });
    if (subject === 'SYM-B') return { status: 'ok', value: 101, as_of: 'yesterday' };
    return { status: 'ok', value: 99, as_of: `${date}T21:30:00.000Z` };
  } };
  const r = await ledger.settleAuto({ outcomeSource: src });
  assert.equal(r.settled.length, 0);
  assert.deepEqual(r.waiting.map((w) => [w.subject, w.code]), [['SYM-B', 'BAD_BAR']]);
  assert.equal((await ledger.getForecast(a)).settlement, null);
  const bad = await ledger.settleAuto({ outcomeSource: { name: 'x', getClose: async () => ({ status: 'missing', code: { a: 1 } }) } });
  assert.equal(bad.waiting[0].code, 'UNKNOWN');
});

test('a forecast can\'t be closed before it is due; empty evidence and impossible expiries are refused', async () => {
  const { ledger, set } = setup();
  await runs(ledger);
  const a = (await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'a' })).record.body.forecast_id;
  await assert.rejects(ledger.close({ forecastId: a, reason: 'x' }), { code: 'NOT_DUE' });
  set('2026-12-08T22:00:00Z');
  for (const ev of [[], 0, false, { a: '' }, '   ']) await assert.rejects(ledger.settleManual({ forecastId: a, close: 99, evidence: ev }), { code: 'EVIDENCE_REQUIRED' });
  set('2026-12-07T15:16:00Z');
  const opt = (expiry) => mk('SYM-B', 0.6, 'CALL', { input: { market: { call: 'CALL', predicted_move_pct: 0.5, reference_price: 100, option: { right: 'call', strike: 100, expiry, entry_price: 2 } } } });
  for (const e of ['2026-02-30', '2026-12-12', '2026-12-04']) await assert.rejects(ledger.forRun('ra').commitForecast(opt(e)), /expiry/);
  await ledger.forRun('ra').commitForecast(opt('2026-12-11'));
  await assert.rejects(ledger.finishRun('rb', { status: 'failed', error: '' }).then(() => { throw new Error('ok'); }), /ok/);
});

test('backend: request IDs are bound to their path and target; brier stays hidden until the chain is known', async () => {
  const { ledger, set } = setup();
  await runs(ledger);
  await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'a' });
  await ledger.forRun('ra').commitForecast(mk('SYM-B', 0.6, 'CALL'), { requestId: 'b' });
  set('2026-12-08T22:00:00Z');
  await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 101 }) });
  const be = openDashboardBackend({ ledger, author: owner });
  const prev = await be.post('/api/settlements', { rev: await be.rev(), preview: true, outcome_id: 'SYM-B@2026-12-08', close: 99, evidence: 'made-up' });
  assert.equal(prev.effects[0].after.brier, null);
  let r = await be.post('/api/settlements', { rev: await be.rev(), request_id: 'r1', outcome_id: 'SYM-B@2026-12-08', close: 99, evidence: 'made-up', note: ' fixed ' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.record.body.note, 'fixed');
  r = await be.post('/api/settlements', { rev: await be.rev(), request_id: 'r1', outcome_id: 'SYM-A@2026-12-08', close: 97, evidence: 'made-up' });
  assert.equal(r.code, 'REQUEST_ID_USED');
  r = await be.post('/api/settlements', { rev: await be.rev(), request_id: 'r1', outcome_id: 'SYM-B@2026-12-08', close: 98, evidence: 'made-up' });
  assert.equal(r.code, 'REQUEST_ID_USED');
  r = await be.post('/api/pause', { rev: await be.rev(), request_id: 'p1', reason: 'made-up' });
  assert.equal(r.ok, true, r.error);
  r = await be.post('/api/resume', { rev: await be.rev(), request_id: 'p1' });
  assert.equal(r.code, 'REQUEST_ID_USED');
});

test('Arm B search-result hits are recorded as seen, not read', async () => {
  const { ledger } = setup();
  await runs(ledger);
  const at = '2026-12-07T15:14:00Z';
  const input = mk('SYM-A', 0.4, 'PUT', { input: { data_used: [
    { kind: 'web', via: 'search', query: 'sym-a news', read_at: at },
    { kind: 'web', via: 'search_result', url: 'https://example.com/a', title: 'A made-up page', page_age: '2 days', read_at: at },
  ] } });
  await ledger.forRun('rb').commitForecast(input, { requestId: 'b' });
  await assert.rejects(ledger.forRun('rb').commitForecast(mk('SYM-B', 0.4, 'PUT', { input: { data_used: [{ kind: 'web', via: 'search_result', read_at: at }] } })), /url/);
  const snap = await ledger.buildSnapshot({});
  assert.deepEqual(snap.forecasts[0].pages.map((p) => p.via), ['search_result']);
});

test('a fresh process on a damaged record gets a broken, on-hold snapshot instead of an error', async () => {
  const backend = createMemoryBackend();
  const { ledger, set } = setup({ backend });
  await runs(ledger);
  await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'a' });
  set('2026-12-08T22:00:00Z');
  await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 101 }) });
  const p = 'streams/ledger/00000/00000002.json';
  backend._overwrite(p, backend.files.get(p).toString().replace('"p":0.6', '"p":0.9'));
  const clock = () => new Date('2026-12-08T22:00:00Z');
  const fresh = createLedger({ store: new ChainedStore(backend, { clock }), calendar: CAL, config: CONFIG, clock });
  const s = await fresh.buildSnapshot();
  assert.equal(s.broken, true);
  assert.equal(s.chain.ok, false);
  assert.equal(s.summary.on_hold, true);
  assert.deepEqual(s.forecasts, []);
  assert.equal(s.attention[0].kind, 'chain_break');
});

test('pre-close or future source times are not final; a manual forecast still gets its option close', async () => {
  const { ledger, set } = setup();
  await runs(ledger);
  await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'a' });
  set('2026-12-08T22:00:00Z');
  let r = await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': { value: 101, as_of: '2026-12-08T15:00:00Z' } }) });
  assert.deepEqual(r.waiting.map((w) => w.code), ['NOT_FINAL']);
  r = await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': { value: 101, as_of: '2030-01-01T00:00:00Z' } }) });
  assert.deepEqual(r.waiting.map((w) => w.code), ['BAD_BAR']);
  r = await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 101 }) });
  assert.equal(r.settled.length, 1);
  // A manual question with an option is scored at the expiry close from the source.
  set('2026-12-07T15:16:00Z');
  const m = (await ledger.commitForecast({ subject: 'SYM-B', p: 0.7, reference_time: '2026-12-07T15:15:00Z', horizon_trading_days: 1, question: 'Made-up event happens', settle: { type: 'manual' }, market: { call: 'CALL', predicted_move_pct: 0.5, reference_price: 100, option: { right: 'call', strike: 100, expiry: '2026-12-08', entry_price: 2 } }, data_used: [] }, { author: owner })).record.body.forecast_id;
  set('2026-12-08T22:00:00Z');
  await ledger.settleAuto({ outcomeSource: closes({ 'SYM-B@2026-12-08': 104 }) });
  await ledger.settleManual({ forecastId: m, y: 1, evidence: 'made-up' }, { author: owner });
  assert.equal((await ledger.getForecast(m)).scores.option_result.per_share, 2);
});

test('backend: an interrupted dispute settle is finished honestly, and retries must match their values', async () => {
  const { ledger, set } = setup();
  await runs(ledger);
  await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'a' });
  set('2026-12-08T22:00:00Z');
  await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 101 }) });
  const be = openDashboardBackend({ ledger, author: owner });
  const oid = 'SYM-A@2026-12-08';
  let r = await be.post('/api/disputes', { rev: await be.rev(), request_id: 'd1', outcome_id: oid, reason: 'wrong close' });
  assert.equal(r.ok, true, r.error);
  assert.equal((await be.post('/api/disputes', { rev: await be.rev(), request_id: 'd1', outcome_id: oid, reason: 'other words' })).code, 'REQUEST_ID_USED');
  const orig = ledger.store.append.bind(ledger.store);
  ledger.store.append = async (s, b, o) => {
    if (String(o?.requestId).endsWith(':resolution')) throw Object.assign(new Error('made-up outage'), { code: 'REMOTE_UNAVAILABLE' });
    return orig(s, b, o);
  };
  r = await be.post('/api/settlements', { rev: await be.rev(), request_id: 's1', outcome_id: oid, close: 99, evidence: 'made-up' });
  assert.equal(r.partial, true);
  assert.doesNotMatch(r.error, /Nothing was saved/);
  ledger.store.append = orig;
  const pv = await be.post('/api/settlements', { rev: await be.rev(), preview: true, outcome_id: oid, close: 97, evidence: 'made-up' });
  assert.equal(pv.code, 'FINISHES_EARLIER_RESULT');
  r = await be.post('/api/settlements', { rev: await be.rev(), request_id: 's2', outcome_id: oid, close: 97, evidence: 'made-up' });
  assert.equal(r.code, 'FINISHED_EARLIER_RESULT');
  assert.equal(r.kept, 99);
  assert.equal((await ledger.getForecast((await ledger.listForecasts({}))[0].forecast_id)).status, 'settled');
  assert.equal((await be.post('/api/pause', { rev: await be.rev(), request_id: 'a:b', reason: 'x' })).code, 'BAD_REQUEST');
});

test('backend: a settings retry with another key or value is refused', async () => {
  const { ledger } = setup();
  const be = openDashboardBackend({ ledger, author: owner });
  let r = await be.post('/api/settings', { rev: await be.rev(), request_id: 'k1', key: 'caps.run', value: 1.5 });
  assert.equal(r.ok, true, r.error);
  assert.equal((await be.post('/api/settings', { rev: await be.rev(), request_id: 'k1', key: 'caps.run', value: 0.5 })).code, 'REQUEST_ID_USED');
  assert.equal((await be.post('/api/settings', { rev: await be.rev(), request_id: 'k1', key: 'commit_window_minutes', value: 30 })).code, 'REQUEST_ID_USED');
  r = await be.post('/api/settings', { rev: 'old', request_id: 'k1', key: 'caps.run', value: 1.5 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.created, false);
});

test('pass 5: a lost plan version can be recorded later; a failed push may have saved', async () => {
  const { ledger } = setup();
  await runs(ledger);
  await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'a' });
  await ledger.savePlan({ start_date: '2026-12-07', pilot_days: 1, main_days: 5 }, { requestId: 'plan:1', author: owner });
  const be = openDashboardBackend({ ledger, author: owner });
  const orig = ledger.store.append.bind(ledger.store);
  ledger.store.append = async (s, b, o) => {
    if (String(o?.requestId).endsWith(':plan')) throw Object.assign(new Error('made-up outage'), { code: 'REMOTE_UNAVAILABLE' });
    return orig(s, b, o);
  };
  let r = await be.post('/api/settings', { rev: await be.rev(), request_id: 'w1', key: 'commit_window_minutes', value: 30, reason: 'slow' });
  assert.equal(r.partial, true);
  ledger.store.append = orig;
  r = await be.post('/api/settings', { rev: await be.rev(), request_id: 'c1', key: 'caps.run', value: 1.5 });
  assert.equal(r.ok, true, r.error);
  // Saving the same value again records the missing plan version.
  r = await be.post('/api/settings', { rev: await be.rev(), request_id: 'w2', key: 'commit_window_minutes', value: 30, reason: 'record it' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.plan_change, true);
  const plan = await ledger.currentPlan();
  assert.equal(plan.version, 2);
  assert.equal(plan.settings.commit_window_minutes, 30);
  assert.equal((await be.post('/api/settings', { rev: await be.rev(), request_id: 'w3', key: 'commit_window_minutes', value: 30, reason: 'again' })).code, 'NO_CHANGE');
  ledger.store.append = async () => { throw Object.assign(new Error('push timed out'), { code: 'REMOTE_UNAVAILABLE' }); };
  r = await be.post('/api/pause', { rev: await be.rev(), request_id: 'p9', reason: 'x' });
  ledger.store.append = orig;
  assert.equal(r.maybe_saved, true);
  assert.doesNotMatch(r.error, /Nothing was saved/);
});

test('pass 5: settleAuto ignores an undated correction and one after a dispute decided meanwhile', async () => {
  const { ledger, set } = setup();
  await runs(ledger);
  const a = (await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'a' })).record.body.forecast_id;
  set('2026-12-08T22:00:00Z');
  await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 101 }) });
  set('2026-12-09T22:00:00Z');
  let r = await ledger.settleAuto({ outcomeSource: { name: 'x', getClose: async () => ({ status: 'ok', value: 99 }) } });
  assert.equal(r.corrected.length, 0);
  const src = { name: 'racy', async getClose(subject, date) {
    const d = await ledger.dispute({ forecastId: a, reason: 'made-up' }, { author: owner });
    await ledger.rejectDispute({ disputeId: d.record.body.dispute_id, reason: 'fine' }, { author: owner });
    return { status: 'ok', value: 99, as_of: `${date}T21:30:00.000Z` };
  } };
  r = await ledger.settleAuto({ outcomeSource: src });
  assert.equal(r.corrected.length, 0);
  assert.deepEqual(r.discrepancies.map((x) => x.code), ['AFTER_DISPUTE']);
  assert.equal((await ledger.getForecast(a)).settlement.value, 101);
});
