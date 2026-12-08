// Audit pass 1 on the Inspector (Rounds A1, B1, C1). Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ChainedStore, createMemoryBackend } from '../../core/shared/store/index.js';
import { fixedClock } from '../../core/shared/time.js';
import { createInspector, valuesMatch, parseResponse, folderSource } from '../../core/inspector/index.js';
import { main } from '../../adapters/mingstreet/observe.js';
import { describeMingstreet } from '../../adapters/mingstreet/observer-targets.js';

function setup() {
  const clock = fixedClock('2026-12-07T15:00:00Z');
  const store = new ChainedStore(createMemoryBackend(), { clock });
  return { clock, store, inspector: createInspector({ store, clock }) };
}
const src = (fn, calls = []) => ({ name: 'test', calls, async call(t) { calls.push(t); return fn(t); }, describe: (t, json) => ({ as_of: json?.as_of ?? null, warnings: [], slim: null, missing: json?.missing ?? [] }) });
const ok = (json, at = '2026-12-07T15:00:01Z') => ({ status: 'ok', text: JSON.stringify(json), json, observed_at: at });

test('another subject\'s value is never read as this subject\'s (A1 M1, B1 H1, C1 H1)', async () => {
  const { store, inspector } = setup();
  const batch = { as_of: '2026-12-07T15:00:00Z', results: { quotes: [{ symbol: 'SYM-Q', spot: 400.5 }] }, missing: ['quotes[SYM-A]'] };
  await inspector.observe({ source: src(() => ok(batch)), targets: [{ tool: 'quotes', args: { tickers: ['SYM-A', 'SYM-Q'] }, kind: 'quote' }], runId: 'b' });
  const v = await inspector.valueAt({ tool: 'quotes', args: { tickers: ['SYM-A', 'SYM-Q'] }, path: 'spot', subject: 'SYM-A', at: '2026-12-07T15:01:00Z' });
  assert.equal(v.answer, 'UNKNOWN');
  // A question about part of a batch finds the batch observation.
  const q = await inspector.valueAt({ tool: 'quotes', args: { tickers: ['SYM-Q'] }, path: 'spot', subject: 'SYM-Q', at: '2026-12-07T15:01:00Z' });
  assert.equal(q.answer, 'VERIFIED');
  assert.equal(q.value, 400.5);
  const fp = await store.putBlobBytes(JSON.stringify({ results: { quotes: [{ symbol: 'SYM-Q', spot: 400.5 }] } }));
  const f = { original: { body: { subject: 'SYM-A', data_used: [{ kind: 'tool', tool: 'x__quotes', response_fingerprint: fp, cited: [{ path: 'spot', value: 400.5 }, { path: 'results.quotes[0].spot', value: 400.5 }] }] } } };
  assert.deepEqual((await inspector.checkForecast(f)).answers.map((a) => a.answer), ['UNKNOWN', 'UNKNOWN']);
});

test('rounded citations match; the reference price must be the same number (A1 H1, A1 H2, B1 H4)', async () => {
  assert.equal(valuesMatch(0.45, 0.4532), true);
  assert.equal(valuesMatch('0.20', 0.2013), true);
  assert.equal(valuesMatch(-1.12, -1.118), true);
  assert.equal(valuesMatch('20.1%', 0.2013), true);
  assert.equal(valuesMatch('$600.12', 600.12), true);
  assert.equal(valuesMatch('1,234.5', 1234.52), true);
  assert.equal(valuesMatch(600.1, 600.2), false);
  assert.equal(valuesMatch(103, 101.53), false);
  const { inspector } = setup();
  const cap = await inspector.saveCapture({ captureId: 'C1', referenceTime: '2026-12-07T15:15:00Z', items: [{ subject: 'SYM-A', price: 600.4 }, { subject: 'SYM-B', price: null }] });
  const f = (threshold, subject = 'SYM-A', ref = { id: 'C1', seq: cap.record.seq, fingerprint: cap.record.fingerprint }) => ({ original: { body: { subject, settle: { type: 'threshold', threshold }, market: { reference_capture_id: ref.id, reference_capture: ref }, data_used: [] } } });
  const ans = async (x) => (await inspector.checkForecast(x)).answers.find((a) => a.kind === 'capture');
  assert.equal((await ans(f(600))).answer, 'CONFLICT');
  assert.equal((await ans(f(600.4))).answer, 'VERIFIED');
  // No price in the capture: UNKNOWN, not ABSENT (C1 M2).
  assert.equal((await ans(f(50, 'SYM-B'))).answer, 'UNKNOWN');
  // The cited ID must be the record's (B1 M1); another record at that place is a CONFLICT (C1 M2).
  assert.equal((await ans(f(600.4, 'SYM-A', { id: 'C9', seq: cap.record.seq, fingerprint: cap.record.fingerprint }))).answer, 'CONFLICT');
  assert.equal((await ans(f(600.4, 'SYM-A', { id: 'C1', seq: cap.record.seq, fingerprint: `sha256:${'2'.repeat(64)}` }))).answer, 'CONFLICT');
  assert.equal((await ans(f(600.4, 'SYM-A', { id: 'C1', seq: 99, fingerprint: cap.record.fingerprint }))).answer, 'NOT_RECORDED');
});

test('failed calls, web pages and odd entries always get an answer; bad paths never crash or read as ABSENT (A1 L2, A1 M2, B1 M4, B1 L1, C1 M1, C1 M5)', async () => {
  const { store, inspector } = setup();
  const err = await store.putBlobBytes('TOOL_ERROR: made-up');
  const good = await store.putBlobBytes(JSON.stringify({ results: { calls: [{ strike: 1, ask: 2 }, { strike: 2, ask: 3 }], spot: 9 } }));
  const isErr = await store.putBlobBytes(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: true, structuredContent: { error: { code: 'X' } } } }));
  const f = {
    original: {
      body: {
        subject: 'SYM-A',
        data_used: [
          { kind: 'tool', tool: 't', response_fingerprint: err, ok: false, cited: [{ path: 'spot', value: 1 }] },
          { kind: 'tool', tool: 't', response_fingerprint: null, error: 'boom', cited: [] },
          { kind: 'web', url: 'https://example.invalid/', read_at: '2026-12-07T15:00:00Z' },
          { kind: 'file' },
          { kind: 'tool', tool: 't', response_fingerprint: good, cited: [{ path: null, value: 1 }, { path: '722 call ask', value: 2 }, { path: 'calls.ask', value: 2 }, { path: 'calls[strike=1].ask', value: 2 }, { path: 'iv', value: 1 }] },
          { kind: 'tool', tool: 't', response_fingerprint: isErr, cited: [{ path: 'price', value: 1 }] },
        ],
      },
    },
  };
  const r = await inspector.checkForecast(f);
  assert.deepEqual(r.answers.map((a) => a.answer), ['NOT_RECORDED', 'NOT_RECORDED', 'NOT_RECORDED', 'UNKNOWN', 'UNKNOWN', 'UNKNOWN', 'UNKNOWN', 'VERIFIED', 'ABSENT', 'UNKNOWN']);
});

test('a cut event stream or a "[truncated:" inside a complete response is read correctly (B1 M3, B1 L3)', () => {
  assert.equal(parseResponse('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n').complete, false);
  const whole = parseResponse(JSON.stringify({ note: 'x\n[truncated: not really]' }));
  assert.equal(whole.complete, true);
  assert.equal(parseResponse('{"a": 1\n[truncated: 5 of 9 characters shown]').complete, false);
});

test('a run ID reused for other targets is refused before anything is called (A1 M3, B1 M6, C1 M3)', async () => {
  const { inspector } = setup();
  const calls = [];
  const s = src(() => ok({ v: 1 }), calls);
  await inspector.observe({ source: s, targets: [{ tool: 'q', args: { t: 'SYM-A' }, subject: 'SYM-A' }], runId: 'r' });
  await assert.rejects(inspector.observe({ source: s, targets: [{ tool: 'q', args: { t: 'SYM-B' }, subject: 'SYM-B' }], runId: 'r' }), (e) => e.code === 'RUN_ID_REUSED');
  assert.equal(calls.length, 1);
});

test('every failed call is saved, whatever its error text; bad args are refused before any call (B1 H2, C1 M4, A1 L1, B1 L5, B1 L4)', async () => {
  const { store, inspector } = setup();
  const calls = [];
  const s = src((t) => (t.tool === 'emoji' ? { status: 'failed', error: `${'x'.repeat(497)}😀tail` } : t.tool === 'empty' ? { status: 'failed', error: '' } : t.tool === 'lone' ? { status: 'ok', text: '{}', json: { missing: ['a\uD800'] } } : ok({ v: 1 })), calls);
  const r = await inspector.observe({ source: s, targets: [{ tool: 'emoji' }, { tool: 'empty' }, { tool: 'lone' }, { tool: 'fine' }], runId: 'f' });
  assert.deepEqual(r.observations.map((o) => o.status), ['failed', 'failed', 'partial', 'ok']);
  assert.equal(r.observations[1].error, 'failed with no reason given');
  assert.equal((await store.read('inspector')).length, 4);
  await assert.rejects(inspector.observe({ source: s, targets: [{ tool: 'fine' }, { tool: 'big', args: { x: 'y'.repeat(9000) } }], runId: 'g' }), /args/);
  await assert.rejects(inspector.observe({ source: s, targets: [{ tool: 'fine' }], runId: 'é' }), /runId/);
  assert.equal(calls.length, 4);
});

test('the slim copy keeps counts under their own names (A1 M4), and quote times are compared as times (B1 L7)', () => {
  const c = describeMingstreet({ tool: 'get_option_chain' }, { results: { ticker: 'SYM-A', spot: 1, expiry: '2026-12-08', calls: [{}], puts: [] } });
  assert.equal(c.slim.calls, undefined);
  assert.equal(c.slim.calls_count, 1);
  const q = describeMingstreet({ tool: 'get_live_quotes', args: { tickers: ['SYM-A', 'SYM-B'] } }, { results: { quotes: [{ symbol: 'SYM-A', spot: 1, quoteAsOf: '2026-12-07T10:00:00-05:00' }, { symbol: 'SYM-B', spot: 1, quoteAsOf: '2026-12-07T14:50:00Z' }] } });
  assert.equal(q.source_time, '2026-12-07T14:50:00.000Z');
});

test('folderSource keeps the exact bytes and refuses links out of its folder (B1 M7)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fs-'));
  const out = await mkdtemp(path.join(tmpdir(), 'out-'));
  t.after(() => Promise.all([rm(dir, { recursive: true, force: true }), rm(out, { recursive: true, force: true })]));
  await writeFile(path.join(dir, 'a.json'), Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]));
  await writeFile(path.join(out, 'secret.json'), '{"secret":1}');
  await symlink(path.join(out, 'secret.json'), path.join(dir, 'link.json'));
  const { store, inspector } = setup();
  const r = await inspector.observe({ source: folderSource(dir), targets: [{ tool: 'f', file: 'a.json' }, { tool: 'f', file: 'link.json' }], runId: 'fs' });
  const recs = await store.read('inspector');
  assert.equal(recs[0].body.response_bytes, 5);
  assert.equal(r.observations[1].status, 'failed');
});

// ---- the reference capture under failure ----

const AS_OF = '2026-12-07T15:10:00.000Z';
const env = (results) => ({ as_of: AS_OF, generated_at: AS_OF, warnings: [], results });
function client({ down = () => false, quoteAsOf = '2026-12-07T15:14:58.000Z' } = {}) {
  const calls = [];
  return {
    calls,
    async callTool(tool, args) {
      calls.push(tool);
      if (down(tool)) return { ok: false, error: { code: 'HTTP_503', message: 'HTTP 503' }, observedAt: '2026-12-07T15:15:01.000Z', ms: 1 };
      const result = tool === 'get_live_quotes' ? env({ quotes: args.tickers.map((t) => ({ symbol: t, spot: 10, quoteAsOf })) }) : tool === 'get_option_chain' ? env({ ticker: args.ticker, spot: 10, expirations: ['2026-12-08'], expiry: '2026-12-08', calls: [], puts: [] }) : env({ ticker: args.ticker, bars: [{ t: '2026-12-07', c: 10 }] });
      return { ok: true, result, text: JSON.stringify(result), observedAt: '2026-12-07T15:15:01.000Z', ms: 1 };
    },
  };
}
const io = () => {
  const o = { out: '', err: '' };
  o.stdout = { write: (s) => (o.out += s) };
  o.stderr = { write: (s) => (o.err += s) };
  return o;
};
const calendar = { horizonEnd: () => ({ date: '2026-12-08' }) };
const at = (iso) => () => Date.parse(iso);
const argv = ['--data-dir', 'x', '--slot', 'reference', '--at', '2026-12-07T15:15:00Z', '--instruments', 'SYM-A'];

test('an outage saves no capture and a rerun after it recovers saves one (A1 H3, B1 M8, C1 H3)', async () => {
  const store = new ChainedStore(createMemoryBackend(), { clock: fixedClock('2026-12-07T15:15:02Z') });
  const o = io();
  assert.equal(await main(argv, { ...o, store, calendar, client: client({ down: () => true }), env: {}, now: at('2026-12-07T15:15:01Z') }), 1);
  assert.match(o.err, /NO_PRICES/);
  assert.equal((await store.read('inspector')).filter((r) => r.format === 'inspector.capture').length, 0);
  const o2 = io();
  assert.equal(await main(argv, { ...o2, store, calendar, client: client(), env: {}, now: at('2026-12-07T15:16:01Z') }), 0, o2.err);
  const line = JSON.parse(o2.out);
  assert.equal(line.created, true);
  const cap = await createInspector({ store }).getCapture(line.capture_id);
  assert.equal(cap.items[0].price, 10);
  // The failed observations stay, beside the ones that worked.
  assert.ok((await store.read('inspector')).some((r) => r.body.status === 'failed'));
});

test('a capture is not taken long after its reference time (C1 H2), and a quote time without a zone is missing, not fatal (B1 H3)', async () => {
  const store = new ChainedStore(createMemoryBackend(), { clock: fixedClock('2026-12-08T21:05:00Z') });
  const o = io();
  assert.equal(await main(argv, { ...o, store, calendar, client: client(), env: {}, now: at('2026-12-08T21:05:00Z') }), 1);
  assert.match(o.err, /TOO_LATE/);
  const o2 = io();
  assert.equal(await main(argv, { ...o2, store, calendar, client: client({ quoteAsOf: '2026-12-07T10:14:58' }), env: {}, now: at('2026-12-07T15:15:30Z') }), 0, o2.err);
  const cap = await createInspector({ store }).getCapture(JSON.parse(o2.out).capture_id);
  assert.ok(cap.items[0].missing.includes('quote_as_of'));
  assert.equal(cap.items[0].price, 10);
});

test('the command line upper-cases symbols before looking for duplicates (B1 L6)', async () => {
  const o = io();
  assert.equal(await main(['--data-dir', 'x', '--slot', 'routine', '--instruments', 'sym-a,SYM-A'], { ...o, env: {} }), 2);
  assert.match(o.err, /twice/);
});
