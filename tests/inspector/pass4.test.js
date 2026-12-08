// Audit pass 4 on the Inspector (Rounds A4, B4, C4). Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChainedStore, createMemoryBackend } from '../../core/shared/store/index.js';
import { fixedClock } from '../../core/shared/time.js';
import { createInspector } from '../../core/inspector/index.js';
import { main } from '../../adapters/mingstreet/observe.js';
import { describeMingstreet } from '../../adapters/mingstreet/observer-targets.js';

const AS_OF = '2026-12-07T15:10:00.000Z';
const env = (results) => ({ as_of: AS_OF, generated_at: AS_OF, warnings: [], results });
const SYMS = ['S01', 'S02'];

function client({ quotesDown = false, quoteTime = () => '2026-12-07T15:14:58.000Z', observedAt = '2026-12-07T15:15:01.000Z' } = {}) {
  const calls = [];
  return {
    calls,
    async callTool(tool, args) {
      calls.push({ tool, args });
      if (tool === 'get_live_quotes' && quotesDown) return { ok: false, error: { code: 'HTTP_503', message: 'HTTP 503' }, observedAt, ms: 1 };
      let result;
      if (tool === 'get_live_quotes') result = env({ quotes: args.tickers.map((t) => ({ symbol: t, spot: 10, quoteAsOf: quoteTime(t) })) });
      else if (tool === 'get_option_chain') result = env({ ticker: args.ticker, spot: 10, expirations: ['2026-12-08'], expiry: '2026-12-08', calls: [], puts: [] });
      else result = env({ ticker: args.ticker, bars: [{ t: '2026-12-07', c: 10 }] });
      return { ok: true, result, text: JSON.stringify(result), observedAt, ms: 1 };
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
const argv = (when = '2026-12-07T15:15:00Z', extra = []) => ['--data-dir', 'x', '--slot', 'reference', '--at', when, '--instruments', SYMS.join(','), ...extra];
const newStore = () => new ChainedStore(createMemoryBackend(), { clock: fixedClock('2026-12-07T15:15:02Z') });

function batch(quotes, observedAt = '2026-12-07T10:05:10Z') {
  const store = newStore();
  const insp = createInspector({ store, config: { freshness_seconds: { quote: 60, chain: 600 } } });
  const json = { as_of: observedAt, results: { quotes } };
  const source = { name: 'm', call: async () => ({ status: 'ok', text: JSON.stringify(json), json, observed_at: observedAt }), describe: describeMingstreet };
  return { store, insp, source, tickers: quotes.map((q) => q.symbol) };
}

test('each quote in a batch is judged by its own time, by selector, position or asked ticker (A4 F1, B4 F1, B4 F2, C4 M)', async () => {
  const { insp, source, tickers } = batch([{ symbol: 'AAA', spot: 111, quoteAsOf: '2026-12-07T10:05:00Z' }, { symbol: 'BBB', spot: 50, quoteAsOf: '2026-12-07 06:00' }]);
  await insp.observe({ source, targets: [{ tool: 'get_live_quotes', args: { tickers }, kind: 'quote' }], runId: 'q' });
  const ask = (args, path, subject) => insp.valueAt({ tool: 'get_live_quotes', args, path, subject, at: '2026-12-07T10:05:40Z' });
  const a = await ask({ tickers: ['AAA'] }, 'spot');
  assert.equal(a.answer, 'VERIFIED');
  assert.equal(a.age_seconds, 40, 'AAA\'s own time');
  assert.equal((await ask({ tickers }, 'results.quotes[symbol=BBB].spot')).answer, 'UNKNOWN');
  assert.equal((await ask({ tickers }, 'results.quotes[1].spot')).answer, 'UNKNOWN');
  assert.equal((await ask({ tickers }, 'results.quotes[0].spot')).answer, 'UNKNOWN', 'a position in a batch names no one');
  assert.equal((await ask({ tickers: ['BBB'] }, 'spot')).answer, 'UNKNOWN');
});

test('the provider answer uses the subject\'s own time and the latest one at or before the time asked (A4 F2, A4 F3, B4 F1)', async () => {
  const { insp, source, tickers } = batch([{ symbol: 'AAA', spot: 111, quoteAsOf: '2026-12-07T10:05:00Z' }, { symbol: 'BBB', spot: 50, quoteAsOf: '2026-12-07T09:00:00Z' }]);
  await insp.observe({ source, targets: [{ tool: 'get_live_quotes', args: { tickers }, kind: 'quote' }], runId: 'q' });
  const aaa = await insp.valueAt({ tool: 'get_live_quotes', args: { tickers: ['AAA'] }, path: 'spot', at: '2026-12-07T09:30:00Z' });
  assert.equal(aaa.provider, undefined, 'AAA\'s own quote is from after 09:30');
  assert.deepEqual(aaa.why_not, []);
  const bbb = await insp.valueAt({ tool: 'get_live_quotes', args: { tickers: ['BBB'] }, path: 'spot', at: '2026-12-07T09:30:00Z' });
  assert.equal(bbb.provider.value, 50);
  const store = newStore();
  const insp2 = createInspector({ store });
  const chain = (spot, stamp, observed) => ({ name: 'm', call: async () => {
    const json = { as_of: observed, results: { ticker: 'AAA', spot, spot_as_of: stamp, expiry: '2026-12-08', calls: [], puts: [] } };
    return { status: 'ok', text: JSON.stringify(json), json, observed_at: observed };
  }, describe: describeMingstreet });
  const t = [{ tool: 'get_option_chain', args: { ticker: 'AAA' }, subject: 'AAA', kind: 'chain' }];
  await insp2.observe({ source: chain(600, '2026-12-07T09:00:00Z', '2026-12-07T10:01:00Z'), targets: t, runId: 'c1' });
  await insp2.observe({ source: chain(610, '2026-12-07T09:58:00Z', '2026-12-07T10:02:00Z'), targets: t, runId: 'c2' });
  const v = await insp2.valueAt({ tool: 'get_option_chain', args: { ticker: 'AAA' }, path: 'spot', at: '2026-12-07T09:59:00Z' });
  assert.equal(v.provider.value, 610);
});

test('a response after the window is TOO_LATE and recorded; a reused run ID is refused before any call (A4 F4, B4 F3, B4 F4)', async () => {
  const store = newStore();
  const o = io();
  assert.equal(await main(argv(), { ...o, store, calendar, client: client({ observedAt: '2026-12-07T15:20:20.000Z' }), env: {}, now: at('2026-12-07T15:19:50Z') }), 1);
  assert.match(o.err, /TOO_LATE/);
  const runs = (await createInspector({ store }).listObservations({ tool: 'reference_capture' })).map((x) => x.run_id);
  assert.deepEqual(runs, ['cap-2026-12-07T15:15:00.000Z.late']);
  const store2 = newStore();
  assert.equal(await main(argv(undefined, ['--run-id', 'R']), { ...io(), store: store2, calendar, client: client({ quotesDown: true }), env: {}, now: at('2026-12-07T15:15:01Z') }), 1);
  const c = client();
  const o2 = io();
  assert.equal(await main(argv('2026-12-08T15:15:00Z', ['--run-id', 'R']), { ...o2, store: store2, calendar, client: c, env: {}, now: at('2026-12-08T15:15:01Z') }), 1);
  assert.match(o2.err, /OUTSIDE_WINDOW/);
  assert.equal(c.calls.length, 0);
});

test('a retry that comes back worse never hides a price an earlier attempt got (A4 F5)', async () => {
  const store = newStore();
  // First run: prices for both, S02's time has no zone (partial); it stops before saving.
  let t = 0;
  const times = ['2026-12-07T15:15:01Z', '2026-12-07T15:15:01Z', '2026-12-07T15:40:00Z'];
  const o = io();
  assert.equal(await main(argv(), { ...o, store, calendar, client: client({ quoteTime: (s) => (s === 'S02' ? '2026-12-07 15:14' : '2026-12-07T15:14:58.000Z') }), env: {}, now: () => Date.parse(times[Math.min(t++, 2)]) }), 1);
  assert.match(o.err, /TOO_LATE/);
  // The rerun, still in the window: quotes are down now.
  const o2 = io();
  assert.equal(await main(argv(), { ...o2, store, calendar, client: client({ quotesDown: true }), env: {}, now: at('2026-12-07T15:16:00Z') }), 0, o2.err);
  const cap = await createInspector({ store }).getCapture(JSON.parse(o2.out).capture_id);
  assert.deepEqual(cap.items.map((i) => i.price), [10, 10]);
});

test('a reference_capture without an id is UNKNOWN, not skipped (A4 F6)', async () => {
  const insp = createInspector({ store: newStore() });
  const r = await insp.checkForecast({ original: { body: { subject: 'SPY', data_used: [], market: { reference_capture: { seq: 0, fingerprint: 'sha256:' + '0'.repeat(64) } }, settle: { threshold: 600.1 } } } });
  assert.equal(r.answers.find((a) => a.kind === 'capture').answer, 'UNKNOWN');
});
