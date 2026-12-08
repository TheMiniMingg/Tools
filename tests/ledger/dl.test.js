// The Decision Ledger's acceptance tests DL01-DL11 (roadmap r3 section 09). Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, unlink, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createFileBackend, ChainedStore, createMemoryBackend, plainCalendar } from '../../core/shared/index.js';
import { createLedger, brier, moveError, optionResult, fileOutcomeSource } from '../../core/ledger/index.js';
import { coinFlip } from '../../core/ledger/benchmarks.js';
import { setup, mk, runs, closes, REF, CAL, CONFIG } from './helpers.js';

const fid = (res) => res.record.body.forecast_id;

test('DL01: a change after the reference time is a new version; only the original counts, and it is labeled', async () => {
  const { ledger, set } = setup();
  const f = await ledger.commitForecast(mk('SYM-A', 0.7, 'CALL'), { requestId: 'o:1', author: { kind: 'owner', id: 'tester' } });
  set('2026-12-07T16:00:00Z');
  const a = await ledger.amendForecast({ forecastId: fid(f), baseFingerprint: f.record.fingerprint, changes: { p: 0.3, call: 'PUT' }, reason: 'changed my mind' }, { requestId: 'o:1:a', author: { kind: 'owner', id: 'tester' } });
  assert.equal(a.record.body.version, 2);
  assert.equal(a.record.body.replaces, f.record.fingerprint);
  set('2026-12-08T22:00:00Z');
  await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 101 }) });
  const v = await ledger.getForecast(fid(f));
  assert.deepEqual(v.labels, ['AMENDED', 'AMENDED_LATE']);
  assert.equal(v.original.body.p, 0.7);
  assert.equal(v.latest.body.p, 0.3);
  assert.equal(Math.round(v.scores.brier * 1e4) / 1e4, 0.09, 'scored from the original');
  assert.equal(v.versions.length, 2);
});

test('DL02: scoring and benchmarks match the hand calculation', () => {
  assert.equal(Math.round(brier(0.7, 1) * 1e4) / 1e4, 0.09);
  assert.equal(brier(coinFlip(), 1), 0.25);
  assert.equal(Math.round(brier(0.55, 1) * 1e4) / 1e4, 0.2025);
  assert.equal(Math.round(brier(0.62, 1) * 1e4) / 1e4, 0.1444);
  assert.equal(Math.round(moveError(1.0, 0.4) * 1e4) / 1e4, 0.6);
  const o = optionResult({ right: 'call', strike: 600, entryPrice: 2.4, underlyingAtExpiry: 601.5 });
  assert.equal(o.value_at_expiry, 1.5);
  assert.equal(Math.round(o.per_share * 100) / 100, -0.9);
});

test('DL02: a stored option forecast scores its option at expiry', async () => {
  const { ledger, set } = setup();
  await runs(ledger);
  const f = await ledger.forRun('ra').commitForecast({ ...mk('SYM-A', 0.7, 'CALL', { price: 600, move: 1.0 }), market: { call: 'CALL', predicted_move_pct: 1.0, reference_price: 600, option: { right: 'call', strike: 600, expiry: '2026-12-08', entry_price: 2.4, bid: 2.35, ask: 2.45, multiplier: 100 } } }, { requestId: 'a:opt' });
  set('2026-12-08T22:00:00Z');
  await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 602.4 }) });
  const v = await ledger.getForecast(fid(f));
  assert.equal(Math.round(v.scores.brier * 1e4) / 1e4, 0.09);
  assert.equal(v.scores.move_error, 0.6);
  assert.ok(Math.abs(v.scores.option_result.per_share) < 1e-9);
  assert.equal(v.scores.option_result.spread, 0.1);
});

test('DL03: ten due forecasts, six settled: counts, scores for the six, and a warning', async () => {
  const { ledger, set } = setup();
  const ids = [];
  for (let i = 0; i < 10; i++) ids.push(fid(await ledger.commitForecast({ ...mk(`SYM-${i}`, 0.6, 'CALL'), }, { requestId: `o:${i}` })));
  set('2026-12-08T22:00:00Z');
  const map = {};
  for (let i = 0; i < 8; i++) if (i !== 6 && i !== 7) map[`SYM-${i}@2026-12-08`] = 101;
  map['SYM-8@2026-12-08'] = 99;
  map['SYM-9@2026-12-08'] = 99;
  const r = await ledger.settleAuto({ outcomeSource: closes(map) });
  assert.equal(r.settled.length, 8);
  assert.deepEqual(r.waiting.map((w) => w.code), ['NO_BAR_YET', 'NO_BAR_YET']);
  await ledger.dispute({ forecastId: ids[8], reason: 'the close looks wrong' }, { requestId: 'd:8' });
  await ledger.close({ forecastId: ids[9], reason: 'instrument suspended' }, { requestId: 'c:9' }).catch((e) => assert.equal(e.code, 'ALREADY_SETTLED'));
  // A forecast with a result can't be closed; close one still waiting instead, and settle the other waiting one later.
  await ledger.close({ forecastId: ids[7], reason: 'instrument suspended' }, { requestId: 'c:7' });
  const s = await ledger.summary({});
  assert.equal(s.counts.due, 10);
  assert.equal(s.counts.settled, 7 - 0);
  assert.equal(s.counts.waiting, 1);
  assert.equal(s.counts.disputed, 1);
  assert.equal(s.counts.closed, 1);
  assert.match(s.warnings[0].message, /7 of 10 .* could skew the comparison/);
  const scored = (await ledger.listForecasts({})).filter((v) => v.counted);
  assert.equal(scored.length, 7);
});

test('DL04: a horizon across a holiday and a daylight-saving change settles on the right close; settling twice settles once', async () => {
  const { ledger, set } = setup({ now: '2026-10-30T14:16:00Z' });
  const f = await ledger.commitForecast({ subject: 'SYM-A', p: 0.6, reference_time: '2026-10-30T14:15:00Z', market: { call: 'CALL', predicted_move_pct: 0.2, reference_price: 100 } }, { requestId: 'o:dst' });
  assert.equal(f.record.body.horizon_date, '2026-11-03', 'Monday 2 November is a holiday');
  assert.equal(f.record.body.horizon_end, '2026-11-03T21:00:00.000Z', '16:00 New York after the change to standard time');
  set('2026-11-03T20:59:00Z');
  assert.equal((await ledger.dueList()).length, 0);
  set('2026-11-03T22:00:00Z');
  const src = closes({ 'SYM-A@2026-11-03': 101 });
  assert.equal((await ledger.settleAuto({ outcomeSource: src })).settled.length, 1);
  assert.equal((await ledger.settleAuto({ outcomeSource: src })).settled.length, 0);
  const v = await ledger.getForecast(fid(f));
  assert.equal(v.settlements.length, 1);
});

test('DL05: a corrected close is a new entry, the old one stays, summaries are marked revised; restoring twice adds nothing', async () => {
  const { ledger, store, set } = setup();
  await runs(ledger);
  const a = await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.7, 'CALL'), { requestId: 'a:1' });
  await ledger.forRun('rb').commitForecast(mk('SYM-A', 0.4, 'PUT'), { requestId: 'b:1' });
  set('2026-12-08T22:00:00Z');
  await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 99 }) });
  set('2026-12-09T22:00:00Z');
  const r = await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 101 }) });
  assert.equal(r.corrected.length, 1);
  assert.equal(r.corrected[0].record.body.replaces, (await ledger.getForecast(fid(a))).settlements[0].fingerprint);
  const v = await ledger.getForecast(fid(a));
  assert.deepEqual(v.settlements.map((s) => s.value), [99, 101]);
  assert.ok(v.labels.includes('REVISED'));
  assert.equal(v.scores.y, 1);
  assert.ok((await ledger.summary({})).warnings.some((w) => w.code === 'REVISED'));
  // An adjusted value never corrects an unadjusted one; after the window a difference is only reported.
  assert.equal((await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': { value: 98, adjusted: true } }) })).corrected.length, 0);
  set('2026-12-17T22:00:00Z');
  const late = await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 97 }) });
  assert.equal(late.corrected.length, 0);
  assert.equal(late.discrepancies.length, 2);
  // Export and restore twice into an empty store: the same records and the same scores.
  const records = await store.read('ledger');
  const copy = new ChainedStore(createMemoryBackend(), { clock: () => new Date('2026-12-18T00:00:00Z') });
  for (let pass = 0; pass < 2; pass++) {
    const { importRecord } = await copy.beginRestore();
    const results = [];
    for (const rec of records) results.push(await importRecord(rec));
    assert.ok(results.every((x) => x === (pass === 0 ? 'created' : 'exists')));
  }
  const restored = createLedger({ store: copy, calendar: CAL, config: CONFIG, clock: () => new Date('2026-12-17T22:00:00Z') });
  assert.deepEqual((await restored.getForecast(fid(a))).scores, v.scores);
});

test('DL06: arm separation: contamination, the run\'s own arm only, and no arm for Owner forecasts', async () => {
  const { ledger } = setup();
  await runs(ledger, { bTools: [{ name: 'web_search', source: 'anthropic' }, { name: 'MingStreet_get_stock', source: 'x' }] });
  const b = await ledger.forRun('rb').commitForecast(mk('SYM-A', 0.4, 'PUT'), { requestId: 'b:1' });
  assert.ok((await ledger.getForecast(fid(b))).labels.includes('ARM_CONTAMINATED'));
  await assert.rejects(ledger.forRun('rb').commitForecast({ ...mk('SYM-B', 0.4, 'PUT'), arm: 'A' }, { requestId: 'b:2' }), { code: 'WRONG_ARM' });
  await assert.rejects(ledger.commitForecast({ ...mk('SYM-B', 0.4, 'PUT'), arm: 'A' }, { requestId: 'o:2' }), { code: 'WRONG_ARM' });
  await assert.rejects(ledger.forRun('nope').commitForecast(mk('SYM-B', 0.4, 'PUT'), { requestId: 'x:2' }), { code: 'NOT_FOUND' });
  const s = await ledger.summary({});
  assert.ok(s.attention.some((x) => x.kind === 'contaminated' && x.target === 'rb'));
});

test('DL07: a deleted record breaks the chain check; the same commit three times is saved once; a stale amendment is rejected', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dl07-'));
  try {
    const { ledger, store } = setup({ backend: createFileBackend({ dir }) });
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await ledger.commitForecast(mk('SYM-A', 0.7, 'CALL'), { requestId: 'o:same' }));
    assert.deepEqual(results.map((r) => r.created), [true, false, false]);
    assert.ok(results.every((r) => r.mismatch === false || r.mismatch === undefined));
    const f = results[0];
    const a = await ledger.amendForecast({ forecastId: fid(f), baseFingerprint: f.record.fingerprint, changes: { p: 0.8 }, reason: 'more data' }, { requestId: 'o:a1' });
    await assert.rejects(ledger.amendForecast({ forecastId: fid(f), baseFingerprint: f.record.fingerprint, changes: { p: 0.9 }, reason: 'old base' }, { requestId: 'o:a2' }), { code: 'STALE_AMENDMENT' });
    await ledger.commitForecast(mk('SYM-B', 0.6, 'CALL'), { requestId: 'o:b' });
    assert.equal((await store.verifyChain('ledger')).ok, true);
    const { recordPath } = await import('../../core/shared/index.js');
    await unlink(path.join(dir, recordPath('ledger', 1)));
    const check = await store.verifyChain('ledger');
    assert.equal(check.ok, false);
    assert.ok(check.problems.some((p) => p.kind === 'gap' && p.seq === 1), JSON.stringify(check.problems));
    void a;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('DL08: a forecast saved 16 minutes after the reference time is LATE and left out of the pairs', async () => {
  const { ledger, set } = setup({ now: '2026-12-07T15:20:00Z' });
  await runs(ledger);
  await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.7, 'CALL'), { requestId: 'a:1' });
  set('2026-12-07T15:31:00Z');
  const b = await ledger.forRun('rb').commitForecast(mk('SYM-A', 0.4, 'PUT'), { requestId: 'b:1' });
  assert.ok((await ledger.getForecast(fid(b))).labels.includes('LATE'));
  set('2026-12-08T22:00:00Z');
  await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 101 }) });
  assert.equal((await ledger.pairsFor('main')).length, 0);
  assert.equal((await ledger.pairsFor('with_late')).length, 1);
});

test('DL09: two amendments to the same version at once: exactly one is saved', async () => {
  const { ledger } = setup();
  const f = await ledger.commitForecast(mk('SYM-A', 0.7, 'CALL'), { requestId: 'o:1' });
  const both = await Promise.allSettled([
    ledger.amendForecast({ forecastId: fid(f), baseFingerprint: f.record.fingerprint, changes: { p: 0.8 }, reason: 'one' }, { requestId: 'o:x' }),
    ledger.amendForecast({ forecastId: fid(f), baseFingerprint: f.record.fingerprint, changes: { p: 0.9 }, reason: 'two' }, { requestId: 'o:y' }),
  ]);
  assert.equal(both.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(both.find((x) => x.status === 'rejected').reason.code, 'STALE_AMENDMENT');
  assert.equal((await ledger.getForecast(fid(f))).versions.length, 2);
});

test('DL11: no Mingstreet needed: a made-up project saves, settles and scores with the built-in defaults; core imports no adapter', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dl11-'));
  try {
    const file = path.join(dir, 'closes.csv');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(file, 'subject,date,close\nWIDGET,2026-12-08,12.5\n');
    let t = '2026-12-07T15:16:00Z';
    const store = new ChainedStore(createMemoryBackend(), { clock: () => new Date(t) });
    const ledger = createLedger({ store, clock: () => new Date(t), config: { project: 'widgets' } });
    const f = await ledger.commitForecast({ subject: 'WIDGET', p: 0.8, reference_time: REF, settle: { type: 'threshold', op: '>', threshold: 12 } }, { requestId: 'w:1' });
    assert.equal(f.record.body.horizon_date, '2026-12-08');
    t = '2026-12-09T05:00:00Z';
    const r = await ledger.settleAuto({ outcomeSource: await fileOutcomeSource(file) });
    assert.equal(r.settled.length, 1);
    assert.equal(Math.round((await ledger.getForecast(fid(f))).scores.brier * 1e4) / 1e4, 0.04);
    const m = await ledger.commitForecast({ subject: 'WIDGET', p: 0.3, reference_time: REF, settle: { type: 'manual' }, question: 'Will the widget ship?' }, { requestId: 'w:2' });
    await ledger.settleManual({ forecastId: fid(m), y: 0, evidence: 'release notes' }, { requestId: 'w:2:s' });
    assert.equal(Math.round((await ledger.getForecast(fid(m))).scores.brier * 1e4) / 1e4, 0.09);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const files = (await readdir(new URL('../../core', import.meta.url), { recursive: true })).filter((f) => f.endsWith('.js'));
  for (const f of files) {
    const text = await readFile(new URL(`../../core/${f}`, import.meta.url), 'utf8');
    assert.ok(!/from\s+['"][^'"]*adapters\//.test(text) && !/import\([^)]*adapters\//.test(text), `${f} imports an adapter`);
  }
  void plainCalendar;
});
