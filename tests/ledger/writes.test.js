// Ledger writes beyond DL01-DL11: disputes, manual results, reviews, plan, settings, previews, runs. Made-up data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, mk, runs, closes } from './helpers.js';

const fid = (res) => res.record.body.forecast_id;
const owner = { kind: 'owner', id: 'tester' };

async function settledPair() {
  const t = setup();
  await runs(t.ledger);
  const a = await t.ledger.forRun('ra').commitForecast(mk('SYM-A', 0.7, 'CALL'), { requestId: 'a:1' });
  const b = await t.ledger.forRun('rb').commitForecast(mk('SYM-A', 0.4, 'PUT'), { requestId: 'b:1' });
  t.set('2026-12-08T22:00:00Z');
  await t.ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 99 }) });
  return { ...t, a: fid(a), b: fid(b) };
}

test('a dispute holds both arms\' scores on that close; a manual result settles it and ends the dispute', async () => {
  const { ledger, a, b } = await settledPair();
  const pre = await ledger.prepare.dispute({ forecastId: a, reason: 'the close was 101' }, { requestId: 'd:1' });
  assert.equal(pre.body.outcome_id, 'SYM-A@2026-12-08');
  const d = await ledger.dispute({ forecastId: a, reason: 'the close was 101', proposed_close: 101 }, { requestId: 'd:1', author: owner });
  await assert.rejects(ledger.dispute({ forecastId: b, reason: 'again' }, { requestId: 'd:2' }), { code: 'ALREADY_DISPUTED' });
  for (const id of [a, b]) {
    const v = await ledger.getForecast(id);
    assert.equal(v.status, 'disputed');
    assert.equal(v.counted, false);
    assert.ok(v.held_score);
  }
  await assert.rejects(ledger.settleManual({ forecastId: a, close: 101 }, { requestId: 's:x' }), { code: 'EVIDENCE_REQUIRED' });
  const preview = await ledger.prepare.settleManual({ forecastId: a, close: 101, evidence: 'exchange page' }, { requestId: 's:1' });
  assert.equal(preview.scores.before.counted, false);
  assert.ok(preview.scores.after.brier < 0.1);
  const s = await ledger.settleManual({ forecastId: a, close: 101, evidence: 'exchange page' }, { requestId: 's:1', author: owner });
  assert.equal(s.resolution.record.body.outcome, 'settled');
  assert.equal(s.resolution.record.body.dispute_id, d.record.body.dispute_id);
  const v = await ledger.getForecast(b);
  assert.equal(v.status, 'settled');
  assert.equal(v.scores.y, 1);
  assert.ok(v.labels.includes('REVISED'));
  // A retry of the same manual result changes nothing.
  const again = await ledger.settleManual({ forecastId: a, close: 101, evidence: 'exchange page' }, { requestId: 's:1', author: owner });
  assert.equal(again.created, false);
  assert.equal(again.mismatch, false);
});

test('rejecting a dispute keeps the result and counts the score again; one resolution per dispute', async () => {
  const { ledger, a } = await settledPair();
  const d = await ledger.dispute({ forecastId: a, reason: 'not sure' }, { requestId: 'd:1' });
  await assert.rejects(ledger.rejectDispute({ disputeId: d.record.body.dispute_id, reason: '' }), { code: 'REASON_REQUIRED' });
  await ledger.rejectDispute({ disputeId: d.record.body.dispute_id, reason: 'the source is right' }, { requestId: 'r:1' });
  await assert.rejects(ledger.rejectDispute({ disputeId: d.record.body.dispute_id, reason: 'twice' }, { requestId: 'r:2' }), { code: 'ALREADY_RESOLVED' });
  const v = await ledger.getForecast(a);
  assert.equal(v.status, 'settled');
  assert.equal(v.counted, true);
  assert.ok(!v.labels.includes('REVISED'));
});

test('manual results: not before the horizon, a result changes only through a dispute; closing needs a reason and no result', async () => {
  const { ledger, set } = setup();
  const f = await ledger.commitForecast(mk('SYM-A', 0.6, 'CALL'), { requestId: 'o:1', author: owner });
  await assert.rejects(ledger.settleManual({ forecastId: fid(f), close: 101, evidence: 'x' }, { requestId: 's:0' }), { code: 'NOT_DUE' });
  set('2026-12-08T22:00:00Z');
  await ledger.settleManual({ forecastId: fid(f), close: 101, evidence: 'x' }, { requestId: 's:1' });
  await assert.rejects(ledger.settleManual({ forecastId: fid(f), close: 101, evidence: 'x' }, { requestId: 's:2' }), { code: 'ALREADY_SETTLED' });
  await assert.rejects(ledger.close({ forecastId: fid(f), reason: 'x' }, { requestId: 'c:1' }), { code: 'ALREADY_SETTLED' });
  const g = await ledger.commitForecast(mk('SYM-B', 0.6, 'CALL'), { requestId: 'o:2' });
  await assert.rejects(ledger.close({ forecastId: fid(g), reason: ' ' }), { code: 'REASON_REQUIRED' });
  await ledger.close({ forecastId: fid(g), reason: 'no data' }, { requestId: 'c:2' });
  assert.equal((await ledger.getForecast(fid(g))).status, 'closed');
  await assert.rejects(ledger.amendForecast({ forecastId: fid(g), baseFingerprint: (await ledger.getForecast(fid(g))).latest.fingerprint, changes: { p: 0.7 }, reason: 'r' }), { code: 'CLOSED' });
});

test('reviews: once per target and kind, with a note; attention items carry the review', async () => {
  const { ledger } = setup();
  await ledger.startRun({ runId: 'rx', arm: 'A', tools: [], capUsd: 2 });
  await ledger.finishRun('rx', { status: 'failed', error: 'model refused', spendUsd: 0.1 });
  let s = await ledger.summary({});
  const item = s.attention.find((x) => x.kind === 'run_failed');
  assert.equal(item.reviewed, null);
  await assert.rejects(ledger.markReviewed({ target: 'rx', kind: 'nope', note: 'x' }), { code: 'BAD_KIND' });
  await assert.rejects(ledger.markReviewed({ target: 'rx', kind: 'run_failed', note: '' }), { code: 'NOTE_REQUIRED' });
  await ledger.markReviewed({ target: 'rx', kind: 'run_failed', note: 'API outage' }, { requestId: 'v:1', author: owner });
  await assert.rejects(ledger.markReviewed({ target: 'rx', kind: 'run_failed', note: 'again' }, { requestId: 'v:2' }), { code: 'ALREADY_REVIEWED' });
  s = await ledger.summary({});
  assert.equal(s.attention.find((x) => x.kind === 'run_failed').reviewed.note, 'API outage');
  const r = (await ledger.runs({}))[0];
  assert.equal(r.status, 'failed');
  assert.equal(r.spend_usd, 0.1);
  await assert.rejects(ledger.finishRun('rx', { status: 'ok' }, { requestId: 'other' }), { code: 'ALREADY_FINISHED' });
  const retry = await ledger.finishRun('rx', { status: 'failed', error: 'model refused', spendUsd: 0.1 });
  assert.equal(retry.created, false);
});

test('settings: records override the file, drift is reported, unknown keys and no-ops are refused', async () => {
  const { ledger } = setup();
  assert.equal((await ledger.effectiveSettings()).source, 'file');
  await assert.rejects(ledger.changeSettings({ changes: { nope: 1 } }), { code: 'UNKNOWN_SETTING' });
  await assert.rejects(ledger.changeSettings({ changes: { 'caps.run_usd': 2 } }), { code: 'NO_CHANGE' });
  await assert.rejects(ledger.changeSettings({ changes: { 'caps.run_usd': 9 } }), { code: 'VALIDATION' });
  await ledger.changeSettings({ changes: { 'caps.run_usd': 1.5, paused: { by: 'tester', reason: 'holiday', at: '2026-12-07T15:00:00.000Z' } }, reason: 'saving money' }, { requestId: 'st:1', author: owner });
  const e = await ledger.effectiveSettings();
  assert.equal(e.source, 'records');
  assert.equal(e.settings.caps.run_usd, 1.5);
  assert.equal(e.settings.paused.reason, 'holiday');
  assert.deepEqual(e.drift.map((d) => d.key).sort(), ['caps.run_usd', 'paused']);
});

test('plan: versioned, a change needs a note; the stage follows the plan\'s trading days', async () => {
  const { ledger } = setup();
  await ledger.savePlan({ start_date: '2026-12-01', pilot_days: 3, main_days: 5, sample_size: 196 }, { requestId: 'p:1', author: owner });
  await assert.rejects(ledger.savePlan({ start_date: '2026-12-01', pilot_days: 3, main_days: 5, sample_size: 300 }, { requestId: 'p:2' }), { code: 'REASON_REQUIRED' });
  await ledger.savePlan({ start_date: '2026-12-01', pilot_days: 3, main_days: 5, sample_size: 300 }, { requestId: 'p:2', change: 'set from the pilot' });
  const plan = await ledger.currentPlan();
  assert.equal(plan.version, 2);
  assert.equal(plan.versions.length, 2);
  assert.equal(await ledger.stageOf('2026-12-03'), 'pilot');
  assert.equal(await ledger.stageOf('2026-12-04'), 'main');
  assert.equal(await ledger.stageOf('2026-12-10'), 'main');
  assert.equal(await ledger.stageOf('2026-12-11'), 'after');
  assert.equal(await ledger.stageOf('2026-11-30'), 'before');
});

test('forecast input: the reference capture sets the price and threshold; mismatches and bad calls are refused', async () => {
  const caps = { async getCapture(id) { return id === 'cap-1' ? { capture_id: 'cap-1', reference_time: '2026-12-07T15:15:00.000Z', seq: 4, fingerprint: 'sha256:' + 'a'.repeat(64), items: [{ subject: 'SYM-A', price: 250.5 }] } : null; } };
  const { ledger } = setup({ captures: caps });
  await runs(ledger);
  const f = await ledger.forRun('ra').commitForecast({ subject: 'SYM-A', p: 0.6, reference_time: '2026-12-07T15:15:00Z', market: { call: 'CALL', predicted_move_pct: 0.3, reference_capture_id: 'cap-1', option: null } }, { requestId: 'a:1' });
  assert.deepEqual(f.record.body.market.reference_capture, { id: 'cap-1', seq: 4, fingerprint: 'sha256:' + 'a'.repeat(64) });
  assert.equal(f.record.body.settle.threshold, 250.5);
  await assert.rejects(ledger.forRun('ra').commitForecast({ subject: 'SYM-A', p: 0.6, reference_time: '2026-12-07T15:15:00Z', settle: { type: 'threshold', op: '>', threshold: 251 }, market: { call: 'CALL', reference_capture_id: 'cap-1' } }, { requestId: 'a:2' }), { code: 'VALIDATION' });
  await assert.rejects(ledger.forRun('ra').commitForecast({ subject: 'SYM-A', p: 0.6, reference_time: '2026-12-07T15:15:00Z', market: { call: 'CALL', reference_capture_id: 'cap-9' } }, { requestId: 'a:3' }), { code: 'CAPTURE_NOT_FOUND' });
  await assert.rejects(ledger.forRun('ra').commitForecast({ subject: 'SYM-B', p: 0.6, reference_time: '2026-12-07T15:15:00Z', market: { call: 'CALL', reference_capture_id: 'cap-1' } }, { requestId: 'a:4' }), { code: 'VALIDATION' });
  await assert.rejects(ledger.forRun('ra').commitForecast({ ...mk('SYM-C', 0.4, 'CALL') }, { requestId: 'a:5' }), /CALL needs p/);
  await assert.rejects(ledger.forRun('ra').commitForecast({ ...mk('SYM-C', 0.6, 'CALL'), data_used: [{ kind: 'tool', tool: 'x', response_fingerprint: null, cited: [{ path: 'a', value: 1 }] }] }, { requestId: 'a:6' }), { code: 'VALIDATION' });
  const failedCall = await ledger.forRun('ra').commitForecast({ ...mk('SYM-C', 0.6, 'CALL'), data_used: [{ kind: 'tool', tool: 'x', response_fingerprint: null, ok: false }, { kind: 'web', via: 'search', query: 'made-up', read_at: '2026-12-07T15:16:00.000Z' }] }, { requestId: 'a:7' });
  assert.equal(failedCall.created, true);
});
