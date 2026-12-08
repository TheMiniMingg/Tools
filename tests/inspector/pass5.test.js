// Audit pass 5 on the Inspector (Rounds A5, B5, C5). Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChainedStore, createMemoryBackend } from '../../core/shared/store/index.js';
import { fixedClock } from '../../core/shared/time.js';
import { createInspector } from '../../core/inspector/index.js';
import { main } from '../../adapters/mingstreet/observe.js';

const AS_OF = '2026-12-07T15:10:00.000Z';
const env = (results) => ({ as_of: AS_OF, generated_at: AS_OF, warnings: [], results });
const SYMS = ['S01'];
const io = () => {
  const o = { out: '', err: '' };
  o.stdout = { write: (s) => (o.out += s) };
  o.stderr = { write: (s) => (o.err += s) };
  return o;
};
const calendar = { horizonEnd: () => ({ date: '2026-12-11' }) };
const at = (iso) => () => Date.parse(iso);
const argv = ['--data-dir', 'x', '--slot', 'reference', '--at', '2026-12-07T15:15:00Z', '--instruments', SYMS.join(',')];
const newStore = () => new ChainedStore(createMemoryBackend(), { clock: fixedClock('2026-12-07T15:15:02Z') });

/** `plan(tool, args)` returns 'down', 'empty' (partial, no data), 'nospot' (partial, data) or undefined (ok). */
function client(plan = () => undefined, { lateFor } = {}) {
  const calls = [];
  return {
    calls,
    async callTool(tool, args) {
      calls.push({ tool, args });
      const p = plan(tool, args);
      const observedAt = lateFor === tool ? '2026-12-07T15:21:00.000Z' : '2026-12-07T15:15:01.000Z';
      if (p === 'down') return { ok: false, error: { code: 'HTTP_503', message: 'HTTP 503' }, observedAt, ms: 1 };
      let result;
      if (tool === 'get_live_quotes') result = env({ quotes: args.tickers.map((t) => ({ symbol: t, spot: p === 'nospot' ? null : 10, quoteAsOf: '2026-12-07T15:14:58.000Z' })) });
      else if (tool === 'get_option_chain') result = p === 'empty' ? env(null) : env({ ticker: args.ticker, ...(p === 'nospot' ? {} : { spot: 10 }), expirations: ['2026-12-08', '2026-12-11'], expiry: args.expiry || '2026-12-08', calls: [{ strike: 10 }], puts: [] });
      else result = p === 'empty' ? env(null) : env({ ticker: args.ticker, bars: [{ t: '2026-12-07', c: 10 }] });
      return { ok: true, result, text: JSON.stringify(result), observedAt, ms: 1 };
    },
  };
}

test('a worse retry of the default chain never loses the horizon chain or a full chain (A5 1, B5 F1, B5 F2)', async () => {
  const store = newStore();
  // Run 1: no price, the default chain is partial (no spot) but has data; the horizon chain is saved.
  assert.equal(await main(argv, { ...io(), store, calendar, client: client((t, a) => (t === 'get_live_quotes' ? 'nospot' : t === 'get_option_chain' && !a.expiry ? 'nospot' : undefined)), env: {}, now: at('2026-12-07T15:15:01Z') }), 1);
  // Run 2: the default chain retry fails; prices are back.
  const o = io();
  assert.equal(await main(argv, { ...o, store, calendar, client: client((t, a) => (t === 'get_option_chain' && !a.expiry ? 'down' : undefined)), env: {}, now: at('2026-12-07T15:16:00Z') }), 0, o.err);
  const cap = await createInspector({ store }).getCapture(JSON.parse(o.out).capture_id, { chains: true });
  assert.equal(cap.items[0].chain.expiry, '2026-12-11');
  assert.ok(!cap.items[0].missing.includes('chain_at_horizon'));
  // Bars: a partial retry with no bars never hides the bars an earlier attempt got.
  const store2 = newStore();
  assert.equal(await main(argv, { ...io(), store: store2, calendar, client: client((t) => (t === 'get_live_quotes' ? 'nospot' : undefined)), env: {}, now: at('2026-12-07T15:15:01Z') }), 1);
  const o2 = io();
  assert.equal(await main(argv, { ...o2, store: store2, calendar, client: client((t) => (t === 'get_price_history' ? 'empty' : undefined)), env: {}, now: at('2026-12-07T15:16:00Z') }), 0, o2.err);
  const cap2 = await createInspector({ store: store2 }).getCapture(JSON.parse(o2.out).capture_id, { bars: true });
  assert.equal(cap2.items[0].bars.bars.length, 1);
});

test('a call that fails after the window does not make the capture late (B5 F3)', async () => {
  const store = newStore();
  const o = io();
  assert.equal(await main(argv, { ...o, store, calendar, client: client((t) => (t === 'get_stock' ? 'down' : t === 'get_price_history' ? 'down' : undefined), { lateFor: 'get_price_history' }), env: {}, now: at('2026-12-07T15:15:01Z') }), 0, o.err);
});

test('checkForecast: an id-less reference_capture, a live citation without a value, a forecast without a subject (B5 C1, C5 2, C5 3)', async () => {
  const store = newStore();
  const insp = createInspector({ store, liveTools: ['live'] });
  const saved = await insp.saveCapture({ captureId: 'cap-x', referenceTime: '2026-12-07T15:15:00Z', items: [{ subject: 'SPY', price: 600.1, quote_as_of: null, source_as_of: null, missing: [] }] });
  const ref = { seq: saved.record.seq, fingerprint: saved.record.fingerprint };
  const cap = async (body) => (await insp.checkForecast({ original: { body } })).answers.find((a) => a.kind === 'capture');
  assert.equal((await cap({ subject: 'SPY', data_used: [], market: { reference_capture: ref, reference_capture_id: 'cap-x' }, settle: { threshold: 600.1 } })).answer, 'UNKNOWN');
  assert.equal((await cap({ data_used: [], market: { reference_capture: { id: 'cap-x', ...ref } }, settle: { threshold: 600.1 } })).answer, 'UNKNOWN');
  const fp = await store.putBlobBytes('{"price":1}');
  const r = await insp.checkForecast({ original: { body: { subject: 'S', data_used: [{ kind: 'tool', tool: 'live', response_fingerprint: fp, cited: [{ path: 'price' }] }] } } });
  assert.equal(r.answers[0].answer, 'UNKNOWN');
});
