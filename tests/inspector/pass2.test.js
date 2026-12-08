// Audit pass 2 on the Inspector (Rounds A2, B2, C2). Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChainedStore, createMemoryBackend } from '../../core/shared/store/index.js';
import { fixedClock } from '../../core/shared/time.js';
import { createInspector, locate, parseResponse, sameNumber } from '../../core/inspector/index.js';
import { main } from '../../adapters/mingstreet/observe.js';

const AS_OF = '2026-12-07T15:10:00.000Z';
const env = (results) => ({ as_of: AS_OF, generated_at: AS_OF, warnings: [], results });
const SYMS = ['S01', 'S02', 'S03'];

/** A made-up Mingstreet: `down(tool, args)` decides which calls fail. Default chains expire 7 days out. */
function client(down = () => false, { chainNote } = {}) {
  const calls = [];
  return {
    calls,
    async callTool(tool, args) {
      calls.push({ tool, args });
      if (down(tool, args)) return { ok: false, error: { code: 'HTTP_503', message: 'HTTP 503' }, observedAt: '2026-12-07T15:15:01.000Z', ms: 1 };
      let result;
      if (tool === 'get_live_quotes') result = env({ quotes: args.tickers.map((t) => ({ symbol: t, spot: 10, quoteAsOf: '2026-12-07T15:14:58.000Z' })) });
      else if (tool === 'get_option_chain') result = env({ ticker: args.ticker, spot: 10, expirations: ['2026-12-08', '2026-12-14'], expiry: args.expiry || '2026-12-14', calls: [{ strike: 10, bid: 1, ask: 1.1, ...(chainNote ? { note: chainNote } : {}) }], puts: [] });
      else result = env({ ticker: args.ticker, bars: [{ t: '2026-12-07', c: 10 }] });
      // The raw text is JSON with a \u escape, so an odd character survives as JSON can carry it.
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
const argv = ['--data-dir', 'x', '--slot', 'reference', '--at', '2026-12-07T15:15:00Z', '--instruments', SYMS.join(',')];
const newStore = () => new ChainedStore(createMemoryBackend(), { clock: fixedClock('2026-12-07T15:15:02Z') });
const captures = async (store) => (await store.read('inspector')).filter((r) => r.format === 'inspector.capture');

test('a rerun after an outage and a chain failure saves the capture (A2 H2, B2 C1, C2 H1)', async () => {
  const store = newStore();
  const o = io();
  const down = (tool, args) => tool === 'get_live_quotes' || (tool === 'get_option_chain' && args.ticker === 'S02' && !args.expiry);
  assert.equal(await main(argv, { ...o, store, calendar, client: client(down), env: {}, now: at('2026-12-07T15:15:01Z') }), 1);
  assert.match(o.err, /NO_PRICES/);
  const o2 = io();
  assert.equal(await main(argv, { ...o2, store, calendar, client: client(), env: {}, now: at('2026-12-07T15:16:00Z') }), 0, o2.err);
  const cap = await createInspector({ store }).getCapture(JSON.parse(o2.out).capture_id, { chains: true });
  assert.deepEqual(cap.items.map((i) => [i.subject, i.price, i.chain?.expiry]), [['S01', 10, '2026-12-08'], ['S02', 10, '2026-12-08'], ['S03', 10, '2026-12-08']]);
});

test('a rerun once the capture is saved returns it and calls nothing, even after gaps or late (A2 M1, B2 M2, C2 M7)', async () => {
  const store = newStore();
  const o = io();
  assert.equal(await main(argv, { ...o, store, calendar, client: client((t, a) => t === 'get_price_history' && a.ticker === 'S03'), env: {}, now: at('2026-12-07T15:15:01Z') }), 0, o.err);
  const first = JSON.parse(o.out);
  const c = client();
  const o2 = io();
  assert.equal(await main(argv, { ...o2, store, calendar, client: c, env: {}, now: at('2026-12-07T16:00:00Z') }), 0, o2.err);
  assert.equal(c.calls.length, 0);
  assert.deepEqual(JSON.parse(o2.out), { ...first, created: false });
  assert.match(o2.err, /S03: missing bars/);
});

test('an odd character in one chain leaves that chain out instead of blocking the capture (B2 H1)', async () => {
  const store = newStore();
  const o = io();
  assert.equal(await main(argv, { ...o, store, calendar, client: client(() => false, { chainNote: 'x\uD800' }), env: {}, now: at('2026-12-07T15:15:01Z') }), 0, o.err);
  const cap = (await captures(store))[0];
  assert.ok(cap.body.items.every((i) => i.missing.includes('chain') && i.price === 10));
});

test('a capture is refused outside its window, before observing and again before saving, and the refusal is recorded (A2 L2, B2 M1, B2 L1, C2 L5)', async () => {
  const store = newStore();
  const o = io();
  assert.equal(await main(argv, { ...o, store, calendar, client: client(), env: {}, now: at('2026-12-07T15:10:00Z') }), 1);
  assert.match(o.err, /TOO_EARLY/);
  // A slow source: the window has closed by the time the capture would be saved.
  let t = Date.parse('2026-12-07T15:15:01Z');
  const slow = client();
  const call = slow.callTool;
  slow.callTool = async (...a) => {
    t += 60_000;
    return call(...a);
  };
  const o2 = io();
  assert.equal(await main(argv, { ...o2, store, calendar, client: slow, env: {}, now: () => t }), 1);
  assert.match(o2.err, /TOO_LATE/);
  assert.equal((await captures(store)).length, 0);
  const cov = await createInspector({ store }).coverage({});
  assert.ok(cov.runs.some((r) => /\.early$/.test(r.run_id) && r.failed === 1));
  assert.ok(cov.runs.some((r) => /\.late$/.test(r.run_id) && r.failed === 1));
});

test('a value cited from another instrument\'s call is checked against that call (A2 H1); selectors name their subject', async () => {
  const store = newStore();
  const insp = createInspector({ store });
  const fp = await store.putBlobBytes(JSON.stringify(env({ ticker: 'S01', spot: 721.19, calls: [{ strike: 722, ask: 1.23 }] })));
  const f = { original: { body: { subject: 'S02', data_used: [{ kind: 'tool', tool: 'm__get_option_chain', args: { ticker: 'S01' }, response_fingerprint: fp, cited: [{ path: 'spot', value: 721.19 }, { path: 'spot', value: 999 }, { path: 'calls[strike=722].ask', value: 1.5 }] }] } } };
  assert.deepEqual((await insp.checkForecast(f)).answers.map((a) => a.answer), ['VERIFIED', 'CONFLICT', 'CONFLICT']);
  const q = await store.putBlobBytes(JSON.stringify(env({ quotes: [{ symbol: 'S01', spot: 1 }, { symbol: 'S02', spot: 2 }] })));
  const g = { original: { body: { subject: 'S02', data_used: [{ kind: 'tool', tool: 'get_live_quotes', args: { tickers: ['S01', 'S02'] }, response_fingerprint: q, cited: [{ path: 'quotes[symbol=S01].spot', value: 1 }, { path: 'spot', value: 2 }] }] } } };
  assert.deepEqual((await insp.checkForecast(g)).answers.map((a) => a.answer), ['VERIFIED', 'VERIFIED']);
});

test('a batch observation answers for the asked ticker only, in any order (A2 M2, B2 M5, C2 H2, C2 L4)', async () => {
  const store = newStore();
  const insp = createInspector({ store });
  const json = env({ quotes: [{ symbol: 'S01', spot: 1, quoteAsOf: '2026-12-07T15:00:00Z' }, { symbol: 'S02', spot: 2, quoteAsOf: '2026-12-07T15:00:00Z' }] });
  await insp.observe({ source: { name: 't', call: async () => ({ status: 'ok', text: JSON.stringify(json), json, observed_at: '2026-12-07T15:00:01Z' }) }, targets: [{ tool: 'get_live_quotes', args: { tickers: ['S01', 'S02'] }, kind: 'quote' }], runId: 'b' });
  const ask = (args, path, extra = {}) => insp.valueAt({ tool: 'get_live_quotes', args, path, at: '2026-12-07T15:01:00Z', ...extra });
  assert.equal((await ask({ tickers: ['S02'] }, 'results.quotes[0].spot')).answer, 'UNKNOWN');
  assert.equal((await ask({ tickers: ['S02'] }, 'spot')).value, 2);
  assert.equal((await ask({ tickers: ['S02', 'S01'] }, 'spot', { subject: 'S01' })).value, 1);
});

test('partial and error responses are never ABSENT, VERIFIED or CONFLICT in checkForecast (A2 M4, B2 M3, C2 M1, C2 M2, C2 L7)', async () => {
  const store = newStore();
  const insp = createInspector({ store, describe: (t, json) => ({ missing: t.tool === 'get_option_chain' && !json?.results?.calls ? ['calls'] : [] }) });
  const chainNoCalls = await store.putBlobBytes(JSON.stringify(env({ ticker: 'S01', spot: 5 })));
  const err = await store.putBlobBytes(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: '{"price":5}' }] } }));
  const prose = await store.putBlobBytes(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'Upstream timed out' }] } }));
  const plain = await store.putBlobBytes(JSON.stringify({ title: 't', content: [{ type: 'text', text: '{"z":1}' }], price: 3 }));
  const e = (fp, path, value, extra = {}) => ({ kind: 'tool', tool: 'get_option_chain', args: { ticker: 'S01' }, response_fingerprint: fp, cited: [{ path, value }], ...extra });
  const f = { original: { body: { subject: 'S01', data_used: [e(chainNoCalls, 'calls[0].bid', 1), e(chainNoCalls, 'spot', 5), e(err, 'price', 5), e(prose, 'price', 5), e(plain, 'price', 3)] } } };
  assert.deepEqual((await insp.checkForecast(f)).answers.map((a) => a.answer), ['UNKNOWN', 'VERIFIED', 'UNKNOWN', 'UNKNOWN', 'VERIFIED']);
});

test('failed calls are NOT_RECORDED, live or not, whatever shape the error has; malformed citations are UNKNOWN (A2 M3, B2 M4, C2 L3, C2 M6)', async () => {
  const store = newStore();
  const insp = createInspector({ store, liveTools: ['get_live_quotes'] });
  const fp = await store.putBlobBytes('{"spot": 5}');
  const f = {
    original: {
      body: {
        subject: 'S01',
        data_used: [
          { kind: 'tool', tool: 'get_live_quotes', response_fingerprint: fp, ok: false, error: 'QUOTA_EXCEEDED', cited: [{ path: 'spot', value: 5 }] },
          { kind: 'tool', tool: 'get_stock', response_fingerprint: fp, error: { code: 'X', message: 'y' }, cited: [{ path: 'spot', value: 5 }] },
          { kind: 'tool', tool: 'get_stock', response_fingerprint: fp, cited: ['price=7', null] },
          { kind: 'tool', tool: 'get_stock', response_fingerprint: fp, cited: { path: 'spot', value: 5 } },
        ],
      },
    },
  };
  assert.deepEqual((await insp.checkForecast(f)).answers.map((a) => a.answer), ['NOT_RECORDED', 'NOT_RECORDED', 'UNKNOWN', 'UNKNOWN', 'UNKNOWN']);
});

test('paths: an owner at the top of the envelope counts, and a positional path not where it says is UNKNOWN (C2 M3, C2 M4)', () => {
  const r = locate({ symbol: 'S09', results: { price: 1 } }, 'price', { subject: 'S01' });
  assert.equal(r.found, false);
  assert.equal(r.resolvable, false);
  const p = locate({ data: { quotes: [{ spot: 5 }] } }, 'quotes[0].spot');
  assert.equal(p.found, false);
  assert.equal(p.resolvable, false);
  assert.equal(parseResponse('event: message\ndata: {"jsonrpc":"2.0","id":1,\ndata: "result":{"structuredContent":{"a":1}}}\n\n').json.a, 1);
});

test('a response that can\'t be kept is a failed observation, and a quote without a usable time is UNKNOWN (C2 M5, B2 H2)', async () => {
  const store = newStore();
  const insp = createInspector({ store });
  const put = store.putBlobBytes.bind(store);
  store.putBlobBytes = async () => {
    throw new Error('disk full');
  };
  const r = await insp.observe({ source: { name: 't', call: async () => ({ status: 'ok', text: '{"a":1}', json: { a: 1 } }) }, targets: [{ tool: 'x' }], runId: 'k' });
  assert.equal(r.observations[0].status, 'failed');
  assert.match(r.observations[0].error, /disk full/);
  store.putBlobBytes = put;
  const json = env({ quotes: [{ symbol: 'S01', spot: 1, quoteAsOf: '2026-12-04 16:00' }, { symbol: 'S02', spot: 2, quoteAsOf: '2026-12-07T15:14:00Z' }] });
  const { describeMingstreet } = await import('../../adapters/mingstreet/observer-targets.js');
  await insp.observe({ source: { name: 'm', call: async () => ({ status: 'ok', text: JSON.stringify(json), json, observed_at: '2026-12-07T15:15:00Z' }), describe: describeMingstreet }, targets: [{ tool: 'get_live_quotes', args: { tickers: ['S01', 'S02'] }, kind: 'quote' }], runId: 'z' });
  const a = await insp.valueAt({ tool: 'get_live_quotes', args: { tickers: ['S01'] }, path: 'spot', at: '2026-12-07T15:15:30Z' });
  assert.equal(a.answer, 'UNKNOWN');
  const b = await insp.valueAt({ tool: 'get_live_quotes', args: { tickers: ['S02'] }, path: 'spot', at: '2026-12-07T15:15:30Z' });
  assert.equal(b.answer, 'VERIFIED');
  assert.equal(b.age_seconds, 90, 'S02 is judged by the oldest usable quote time, never the envelope');
});

test('the reference price: float noise only, and a numeric string threshold is read (C2 L1, C2 L2)', async () => {
  assert.equal(sameNumber(600.1200005, 600.12), false);
  assert.equal(sameNumber(0.1 + 0.2, 0.3), true);
  const store = newStore();
  const insp = createInspector({ store });
  await insp.saveCapture({ captureId: 'C1', referenceTime: '2026-12-07T15:15:00Z', items: [{ subject: 'S01', price: 601.5 }] });
  const ans = async (threshold) => (await insp.checkForecast({ original: { body: { subject: 'S01', settle: { threshold }, market: { reference_capture_id: 'C1' }, data_used: [] } } })).answers.find((a) => a.kind === 'capture')?.answer;
  assert.equal(await ans('601.5'), 'VERIFIED');
  assert.equal(await ans('abc'), 'UNKNOWN');
});

test('a routine slot where every call failed exits 1 (C2 L9)', async () => {
  const o = io();
  assert.equal(await main(['--data-dir', 'x', '--slot', 'routine', '--instruments', 'S01'], { ...o, store: newStore(), client: client(() => true), env: { GITHUB_RUN_ID: '7' } }), 1);
  assert.equal(JSON.parse(o.out).failed, 4);
});
