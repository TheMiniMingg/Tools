import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChainedStore, createMemoryBackend } from '../../core/shared/store/index.js';
import { fixedClock } from '../../core/shared/time.js';
import { createInspector, OBSERVATION } from '../../core/inspector/index.js';
import { validateObservation } from '../../core/inspector/formats.js';

// Made-up data only: SYM-A and SYM-B are not real instruments.

function setup(start = '2026-12-07T15:00:00Z') {
  const clock = fixedClock(start);
  const store = new ChainedStore(createMemoryBackend(), { clock });
  const inspector = createInspector({ store, clock });
  return { clock, store, inspector };
}

/** A source that answers from a table: key `${tool}` or `${tool}:${subject}`. */
function tableSource(table, { calls = [] } = {}) {
  return {
    name: 'test',
    calls,
    async call(t) {
      calls.push(t);
      const r = table[`${t.tool}:${t.subject}`] ?? table[t.tool];
      if (typeof r === 'function') return r(t);
      return r;
    },
    describe(t, json) {
      return { as_of: json?.as_of ?? null, source_time: json?.source_time ?? null, warnings: [], slim: null, missing: json?.missing ?? [] };
    },
  };
}
const ok = (json, observed_at) => ({ status: 'ok', text: JSON.stringify(json), json, ms: 5, observed_at });

test('observe saves one record per target, failures included, and a rerun calls and writes nothing new (PI06)', async () => {
  const { store, inspector } = setup();
  const calls = [];
  const src = tableSource(
    {
      'quote:SYM-A': ok({ as_of: '2026-12-07T15:00:00Z', spot: 101.5 }, '2026-12-07T15:00:02Z'),
      'quote:SYM-B': { status: 'failed', error: { code: 'NETWORK', message: 'connection reset' }, ms: 30 },
    },
    { calls },
  );
  const targets = [
    { tool: 'quote', args: { s: 'SYM-A' }, subject: 'SYM-A', kind: 'quote' },
    { tool: 'quote', args: { s: 'SYM-B' }, subject: 'SYM-B', kind: 'quote' },
  ];
  // Interrupted: the response arrived but the record could not be saved.
  const append = store.append.bind(store);
  let fail = true;
  store.append = async (...a) => {
    if (fail) {
      fail = false;
      throw new Error('killed');
    }
    return append(...a);
  };
  await assert.rejects(inspector.observe({ source: src, targets, runId: 'run-1' }), /killed/);
  assert.equal((await store.read('inspector')).length, 0);
  const r = await inspector.observe({ source: src, targets, runId: 'run-1' });
  assert.deepEqual([r.ok, r.partial, r.failed], [1, 0, 1]);
  const recs = await store.read('inspector');
  assert.equal(recs.length, 2);
  assert.equal(recs[1].body.status, 'failed');
  assert.match(recs[1].body.error, /NETWORK: connection reset/);
  assert.ok(recs[0].body.response_blob.startsWith('sha256:'));
  assert.equal(await store.getBlobText(recs[0].body.response_blob), JSON.stringify({ as_of: '2026-12-07T15:00:00Z', spot: 101.5 }));
  const before = calls.length;
  const again = await inspector.observe({ source: src, targets, runId: 'run-1' });
  assert.equal(calls.length, before, 'a rerun calls nothing');
  assert.equal((await store.read('inspector')).length, 2);
  assert.ok(again.observations.every((o) => o.created === false));
});

test('PI01: a quote first observed late applies only from when it was observed, and is flagged stale', async () => {
  const { inspector } = setup();
  const t = { tool: 'quote', args: { s: 'SYM-A' }, subject: 'SYM-A', kind: 'quote' };
  await inspector.observe({ source: tableSource({ quote: ok({ as_of: '2026-12-07T09:55:00Z', source_time: '2026-12-07T09:55:00Z', spot: 99 }, '2026-12-07T09:55:30Z') }), targets: [t], runId: 'r0' });
  await inspector.observe({ source: tableSource({ quote: ok({ as_of: '2026-12-07T10:00:00Z', source_time: '2026-12-07T10:00:00Z', spot: 100 }, '2026-12-07T10:03:04Z') }), targets: [t], runId: 'r1' });
  const at1002 = await inspector.valueAt({ tool: 'quote', args: { s: 'SYM-A' }, path: 'spot', at: '2026-12-07T10:02:00Z' });
  assert.equal(at1002.answer, 'VERIFIED');
  assert.equal(at1002.value, 99, 'the previous observation applies at 10:02');
  const at = await inspector.valueAt({ tool: 'quote', args: { s: 'SYM-A' }, path: 'spot', at: '2026-12-07T10:03:04Z' });
  assert.equal(at.answer, 'VERIFIED');
  assert.equal(at.value, 100);
  assert.equal(at.age_seconds, 184);
  assert.equal(at.limit_seconds, 60);
  assert.equal(at.stale, true);
  assert.ok(at.at.new_york.length > 0);
});

test('PI02: a later correction never changes what was shown earlier', async () => {
  const { inspector } = setup();
  const t = { tool: 'bars', args: { s: 'SYM-A' }, subject: 'SYM-A', kind: 'daily_bar' };
  await inspector.observe({ source: tableSource({ bars: ok({ as_of: '2026-12-07T21:00:00Z', close: 512.4 }, '2026-12-07T21:10:00Z') }), targets: [t], runId: 'mon' });
  await inspector.observe({ source: tableSource({ bars: ok({ as_of: '2026-12-09T21:00:00Z', close: 512.1 }, '2026-12-09T21:10:00Z') }), targets: [t], runId: 'wed' });
  // Saving the same observation twice changes nothing.
  await inspector.observe({ source: tableSource({ bars: ok({ close: 0 }, '2026-12-09T21:11:00Z') }), targets: [t], runId: 'wed' });
  assert.equal((await inspector.valueAt({ tool: 'bars', args: { s: 'SYM-A' }, path: 'close', at: '2026-12-08T12:00:00Z' })).value, 512.4);
  assert.equal((await inspector.valueAt({ tool: 'bars', args: { s: 'SYM-A' }, path: 'close', at: '2026-12-10T12:00:00Z' })).value, 512.1);
  assert.equal((await inspector.listObservations({ tool: 'bars' })).length, 2);
});

test('PI04: before observing started the answer is UNKNOWN, with only a provider-labeled value', async () => {
  const { inspector } = setup();
  const t = { tool: 'quote', args: { s: 'SYM-A' }, subject: 'SYM-A', kind: 'quote' };
  await inspector.observe({ source: tableSource({ quote: ok({ as_of: '2026-12-07T14:00:00Z', source_time: '2026-12-07T14:00:00Z', spot: 98 }, '2026-12-07T15:00:00Z') }), targets: [t], runId: 'first' });
  const r = await inspector.valueAt({ tool: 'quote', args: { s: 'SYM-A' }, path: 'spot', at: '2026-12-07T14:30:00Z' });
  assert.equal(r.answer, 'UNKNOWN');
  assert.match(r.reason, /before observing started/);
  assert.equal(r.provider.value, 98);
  assert.match(r.provider.label, /provider/);
  const never = await inspector.valueAt({ tool: 'quote', args: { s: 'SYM-Z' }, path: 'spot', at: '2026-12-07T14:30:00Z' });
  assert.equal(never.answer, 'UNKNOWN');
  assert.equal(never.provider, undefined);
});

test('PI05: a partial response gives UNKNOWN for what it lacks, never ABSENT; complete fields stay VERIFIED', async () => {
  const { inspector } = setup();
  const t = { tool: 'chain', args: { s: 'SYM-A' }, subject: 'SYM-A', kind: 'chain' };
  await inspector.observe({ source: tableSource({ chain: ok({ as_of: '2026-12-07T15:00:00Z', spot: 100, missing: ['calls'] }, '2026-12-07T15:00:05Z') }), targets: [t], runId: 'p' });
  const opt = await inspector.valueAt({ tool: 'chain', args: { s: 'SYM-A' }, path: 'calls', at: '2026-12-07T15:01:00Z' });
  assert.equal(opt.answer, 'UNKNOWN');
  assert.match(opt.reason, /partial/);
  const spot = await inspector.valueAt({ tool: 'chain', args: { s: 'SYM-A' }, path: 'spot', at: '2026-12-07T15:01:00Z' });
  assert.equal(spot.answer, 'VERIFIED');
  // A complete response without the field is ABSENT.
  const t2 = { tool: 'chain', args: { s: 'SYM-B' }, subject: 'SYM-B', kind: 'chain' };
  await inspector.observe({ source: tableSource({ chain: ok({ spot: 50 }, '2026-12-07T15:00:06Z') }), targets: [t2], runId: 'q' });
  assert.equal((await inspector.valueAt({ tool: 'chain', args: { s: 'SYM-B' }, path: 'calls', at: '2026-12-07T15:01:00Z' })).answer, 'ABSENT');
});

async function forecastWith(store, { response, cited, live = false, error, extra = {} }) {
  const fp = response === undefined ? null : await store.putBlobBytes(response);
  return {
    forecast_id: 'f1',
    original: {
      written_at: '2026-12-07T15:20:00.000Z',
      body: {
        subject: 'SYM-A',
        data_used: [{ kind: 'tool', tool: 'proj__quote', args: { s: 'SYM-A' }, response_fingerprint: fp, live, ...(error ? { error } : {}), cited }],
        ...extra,
      },
    },
  };
}

test('checkForecast: VERIFIED, CONFLICT, ABSENT, UNKNOWN for a cut response, and NOT_RECORDED', async () => {
  const { store, inspector } = setup();
  const resp = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { as_of: '2026-12-07T15:00:00Z', results: { quotes: [{ symbol: 'SYM-B', spot: 50 }, { symbol: 'SYM-A', spot: 101.53 }] } } } });
  const v = await inspector.checkForecast(await forecastWith(store, { response: resp, cited: [{ path: 'spot', value: 101.5 }, { path: 'quotes[symbol=SYM-A].spot', value: 101.53 }, { path: 'spot', value: 102 }, { path: 'iv', value: 0.2 }] }));
  assert.deepEqual(v.answers.map((a) => a.answer), ['VERIFIED', 'VERIFIED', 'CONFLICT', 'ABSENT']);
  assert.match(v.answers[2].reason, /101\.53/);
  const cut = await inspector.checkForecast(await forecastWith(store, { response: '{"results": {"spot": 1\n[truncated: 10 of 99 characters shown; ask for fewer rows]', cited: [{ path: 'iv', value: 1 }] }));
  assert.equal(cut.answers[0].answer, 'UNKNOWN');
  const failed = await inspector.checkForecast(await forecastWith(store, { cited: [{ path: 'spot', value: 1 }], error: 'TOOL_ERROR' }));
  assert.equal(failed.answers[0].answer, 'NOT_RECORDED');
  const gone = await inspector.checkForecast({ original: { body: { subject: 'SYM-A', data_used: [{ kind: 'tool', tool: 'quote', response_fingerprint: `sha256:${'0'.repeat(64)}`, cited: [{ path: 'spot', value: 1 }] }] } } });
  assert.equal(gone.answers[0].answer, 'NOT_RECORDED');
  assert.match(gone.answers[0].reason, /missing/);
  const none = await inspector.checkForecast({ original: { body: { subject: 'SYM-A' } } });
  assert.equal(none.answers[0].answer, 'NOT_RECORDED');
});

test('PI07: a cited live value is LIVE, never VERIFIED or CONFLICT', async () => {
  const { store, inspector } = setup();
  const resp = JSON.stringify({ results: { spot: 10 } });
  const v = await inspector.checkForecast(await forecastWith(store, { response: resp, live: true, cited: [{ path: 'spot', value: 10 }, { path: 'spot', value: 11 }] }));
  assert.deepEqual(v.answers.map((a) => a.answer), ['LIVE', 'LIVE']);
  assert.equal(v.answers[0].own_copy, 'matches');
  assert.match(v.answers[1].own_copy, /differs/);
  // A tool configured as live is LIVE even when the entry doesn't say so.
  const insp = createInspector({ store, liveTools: ['quote'] });
  const w = await insp.checkForecast(await forecastWith(store, { response: resp, cited: [{ path: 'spot', value: 10 }] }));
  assert.equal(w.answers[0].answer, 'LIVE');
});

test('saveCapture: chains go to blobs, one capture per ID and per time, retries return the saved one (PI03)', async () => {
  const { store, inspector } = setup();
  const chain = { as_of: '2026-12-07T15:10:00Z', expiry: '2026-12-08', calls: [{ strike: 100, bid: 1, ask: 1.1 }], puts: [] };
  const items = [
    { subject: 'SYM-A', price: 601.2, quote_as_of: '2026-12-07T15:14:58Z', source_as_of: '2026-12-07T15:15:00Z', chain },
    { subject: 'SYM-B', price: null },
  ];
  const a = await inspector.saveCapture({ captureId: 'C17', referenceTime: '2026-12-07T15:15:00Z', items });
  assert.equal(a.created, true);
  assert.ok(a.record.body.items[0].chain_blob.startsWith('sha256:'));
  assert.deepEqual(a.record.body.items[1].missing, ['price']);
  const retry = await inspector.saveCapture({ captureId: 'C17', referenceTime: '2026-12-07T15:15:00Z', items });
  assert.equal(retry.created, false);
  await assert.rejects(inspector.saveCapture({ captureId: 'C18', referenceTime: '2026-12-07T15:15:00.000Z', items }), (e) => e.code === 'DUPLICATE_CAPTURE');
  await assert.rejects(inspector.saveCapture({ captureId: 'C17', referenceTime: '2026-12-08T15:15:00Z', items }), (e) => e.code === 'DUPLICATE_CAPTURE' && /different content/.test(e.message));
  const got = await inspector.getCapture('C17', { chains: true });
  assert.deepEqual(got.items[0].chain, chain);
  assert.equal(got.written_at, a.record.written_at);
  assert.equal((await inspector.latestCapture({ at: '2026-12-07T15:25:00Z' })).capture_id, 'C17');
  assert.equal(await inspector.latestCapture({ at: '2026-12-07T15:14:59Z' }), null);
  assert.equal((await inspector.captureAt({ seq: a.record.seq, fingerprint: a.record.fingerprint })).capture_id, 'C17');
  assert.equal(await inspector.captureAt({ seq: a.record.seq, fingerprint: `sha256:${'1'.repeat(64)}` }), null);

  // PI03: the forecast says SYM-A was 600.10 at capture C17; C17 shows 601.20.
  const f = { original: { body: { subject: 'SYM-A', settle: { type: 'threshold', threshold: 600.1 }, market: { reference_capture_id: 'C17', reference_capture: { id: 'C17', seq: a.record.seq, fingerprint: a.record.fingerprint } }, data_used: [{ kind: 'web', url: 'https://example.invalid/x', read_at: '2026-12-07T15:16:00Z' }] } } };
  const v = await inspector.checkForecast(f);
  const cap = v.answers.find((x) => x.kind === 'capture');
  assert.equal(cap.answer, 'CONFLICT');
  assert.match(cap.reason, /600\.1/);
  assert.match(cap.reason, /601\.2/);
  assert.equal(cap.capture.seq, a.record.seq);
  f.original.body.settle.threshold = 601.2;
  assert.equal((await inspector.checkForecast(f)).answers.find((x) => x.kind === 'capture').answer, 'VERIFIED');
});

test('coverage shows a call that failed on purpose as failed, by run and by day', async () => {
  const { inspector } = setup();
  const src = tableSource({ 'q:SYM-A': ok({ spot: 1 }, '2026-12-07T14:40:01Z'), 'q:SYM-B': { status: 'failed', error: 'refused on purpose' } });
  await inspector.observe({ source: src, targets: [{ tool: 'q', subject: 'SYM-A' }, { tool: 'q', subject: 'SYM-B' }], runId: 'gh-1', slot: 'routine' });
  const c = await inspector.coverage({});
  assert.equal(c.runs.length, 1);
  assert.deepEqual([c.runs[0].ok, c.runs[0].failed], [1, 1]);
  assert.equal(c.runs[0].failures[0].subject, 'SYM-B');
  assert.equal(c.days[0].date, '2026-12-07');
  assert.equal(c.days[0].failed, 1);
});

test('the observation format refuses unknown fields and failures without a reason', () => {
  const good = { run_id: 'r', index: 0, slot: null, source: 's', tool: 't', args: {}, subject: null, kind: null, status: 'ok', error: null, ms: null, observed_at: '2026-12-07T15:00:00.000Z', response_blob: null, response_bytes: null, as_of: null, generated_at: null, source_time: null, warnings: [], missing: [], slim: null };
  validateObservation(good);
  assert.throws(() => validateObservation({ ...good, extra: 1 }), /unknown field/);
  assert.throws(() => validateObservation({ ...good, status: 'failed' }), /says why/);
  assert.throws(() => validateObservation({ ...good, observed_at: '2026-12-07 15:00' }), /observed_at/);
  assert.equal(OBSERVATION, 'inspector.observation');
});
