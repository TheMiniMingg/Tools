// Audit pass 3 on the Inspector (Rounds A3, B3, C3). Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChainedStore, createMemoryBackend } from '../../core/shared/store/index.js';
import { fixedClock } from '../../core/shared/time.js';
import { createInspector, valuesMatch } from '../../core/inspector/index.js';
import { main } from '../../adapters/mingstreet/observe.js';
import { describeMingstreet } from '../../adapters/mingstreet/observer-targets.js';

const AS_OF = '2026-12-07T15:10:00.000Z';
const env = (results) => ({ as_of: AS_OF, generated_at: AS_OF, warnings: [], results });
const SYMS = ['S01', 'S02'];

/** A made-up Mingstreet. `spot(t)` gives each quote's price; `chainTicker` swaps the chain's ticker. */
function client({ spot = () => 10, chainTicker } = {}) {
  const calls = [];
  return {
    calls,
    async callTool(tool, args) {
      calls.push({ tool, args });
      let result;
      if (tool === 'get_live_quotes') result = env({ quotes: args.tickers.map((t) => ({ symbol: t, spot: spot(t), quoteAsOf: '2026-12-07T15:14:58.000Z' })) });
      else if (tool === 'get_option_chain') result = env({ ticker: chainTicker ?? args.ticker, spot: 10, expirations: ['2026-12-08'], expiry: args.expiry || '2026-12-08', calls: [{ strike: 10 }], puts: [] });
      else result = env({ ticker: args.ticker, bars: [{ t: '2026-12-07', c: 10 }] });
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
const argv = (when = '2026-12-07T15:15:00Z', extra = []) => ['--data-dir', 'x', '--slot', 'reference', '--at', when, '--instruments', SYMS.join(','), ...extra];
const newStore = () => new ChainedStore(createMemoryBackend(), { clock: fixedClock('2026-12-07T15:15:02Z') });

test('NO_PRICES from quotes without a price is fixed by a rerun (A3 1)', async () => {
  const store = newStore();
  const o = io();
  assert.equal(await main(argv(), { ...o, store, calendar, client: client({ spot: () => null }), env: {}, now: at('2026-12-07T15:15:01Z') }), 1);
  assert.match(o.err, /NO_PRICES/);
  const c = client();
  const o2 = io();
  assert.equal(await main(argv(), { ...o2, store, calendar, client: c, env: {}, now: at('2026-12-07T15:16:00Z') }), 0, o2.err);
  assert.ok(c.calls.some((x) => x.tool === 'get_live_quotes'), 'quotes are called again');
  const cap = await createInspector({ store }).getCapture(JSON.parse(o2.out).capture_id);
  assert.deepEqual(cap.items.map((i) => i.price), [10, 10]);
});

test('a run ID reused on another day is refused, not saved with old prices (B3 M1)', async () => {
  const store = newStore();
  assert.equal(await main(argv(undefined, ['--run-id', 'R']), { ...io(), store, calendar, client: client(), env: {}, now: at('2026-12-07T15:15:01Z') }), 0);
  const o = io();
  assert.equal(await main(argv('2026-12-08T15:15:00Z', ['--run-id', 'R']), { ...o, store, calendar, client: client({ spot: () => 250 }), env: {}, now: at('2026-12-08T15:15:01Z') }), 1);
  assert.match(o.err, /OUTSIDE_WINDOW/);
  assert.equal(await createInspector({ store }).getCapture('cap-2026-12-08T15:15:00.000Z'), null);
});

test('a refused capture is recorded under the capture ID; a chain for another ticker is left out (A3 6, B3 L2, B3 L3)', async () => {
  const store = newStore();
  assert.equal(await main(argv(), { ...io(), store, calendar, client: client(), env: {}, now: at('2026-12-07T15:30:00Z') }), 1);
  const insp = createInspector({ store });
  assert.deepEqual((await insp.listObservations({})).map((x) => x.run_id), ['cap-2026-12-07T15:15:00.000Z.late']);
  const store2 = newStore();
  const o = io();
  assert.equal(await main(argv(), { ...o, store: store2, calendar, client: client({ chainTicker: 'OTHER' }), env: {}, now: at('2026-12-07T15:15:01Z') }), 0, o.err);
  const cap = await createInspector({ store: store2 }).getCapture(JSON.parse(o.out).capture_id, { chains: true });
  assert.equal(cap.items[0].chain, undefined);
  assert.ok(cap.items[0].missing.includes('chain'));
});

function quoteStore() {
  const store = newStore();
  const insp = createInspector({ store, config: { freshness_seconds: { quote: 60 } } });
  return { store, insp };
}
const quoteSource = (json, observedAt = '2026-12-07T15:05:00Z') => ({ name: 'm', call: async () => ({ status: 'ok', text: JSON.stringify(json), json, observed_at: observedAt }), describe: describeMingstreet });

test('valueAt: a value with a freshness limit and no time is UNKNOWN; one zoneless quote never hides another\'s age (A3 3, B3 M2, C3 M1)', async () => {
  const { insp } = quoteStore();
  const json = { as_of: '2026-12-07T15:05:00Z', results: { quotes: [{ symbol: 'AAA', spot: 100, quoteAsOf: '2026-12-07T09:00:00Z' }, { symbol: 'BBB', spot: 50, quoteAsOf: 'nozone' }] } };
  await insp.observe({ source: quoteSource(json), targets: [{ tool: 'get_live_quotes', args: { tickers: ['AAA', 'BBB'] }, kind: 'quote' }], runId: 'q' });
  const a = await insp.valueAt({ tool: 'get_live_quotes', args: { tickers: ['AAA'] }, path: 'spot', at: '2026-12-07T15:06:00Z' });
  assert.equal(a.answer, 'VERIFIED');
  assert.equal(a.stale, true, 'AAA is six hours old');
  const b = await insp.valueAt({ tool: 'get_live_quotes', args: { tickers: ['BBB'] }, path: 'spot', at: '2026-12-07T15:06:00Z' });
  assert.equal(b.answer, 'UNKNOWN');
  await insp.observe({ source: { name: 'n', call: async () => ({ status: 'ok', text: '{"spot":5}', json: { spot: 5 }, observed_at: '2026-12-07T15:05:00Z' }) }, targets: [{ tool: 'plain', kind: 'quote' }], runId: 'p' });
  const c = await insp.valueAt({ tool: 'plain', path: 'spot', at: '2026-12-07T15:06:00Z' });
  assert.equal(c.answer, 'UNKNOWN');
  assert.match(c.reason, /no time/);
});

test('the provider answer follows the main rules: asked ticker, positions and missing times (A3 2, B3 M3)', async () => {
  const { insp } = quoteStore();
  const json = { as_of: '2026-12-07T14:00:00Z', results: { quotes: [{ symbol: 'AAA', spot: 10, quoteAsOf: '2026-12-07T14:00:00Z' }, { symbol: 'BBB', spot: 50, quoteAsOf: '2026-12-07T14:00:00Z' }] } };
  await insp.observe({ source: quoteSource(json), targets: [{ tool: 'get_live_quotes', args: { tickers: ['AAA', 'BBB'] }, kind: 'quote' }], runId: 'q' });
  const pos = await insp.valueAt({ tool: 'get_live_quotes', args: { tickers: ['BBB'] }, path: 'results.quotes[0].spot', at: '2026-12-07T15:00:00Z' });
  assert.equal(pos.provider, undefined);
  const own = await insp.valueAt({ tool: 'get_live_quotes', args: { tickers: ['BBB'] }, path: 'spot', at: '2026-12-07T15:00:00Z' });
  assert.equal(own.provider.value, 50);
  const { insp: insp2 } = quoteStore();
  const zoneless = { as_of: '2026-12-07T14:00:00Z', results: { quotes: [{ symbol: 'AAA', spot: 10, quoteAsOf: 'nozone' }] } };
  await insp2.observe({ source: quoteSource(zoneless), targets: [{ tool: 'get_live_quotes', args: { tickers: ['AAA'] }, kind: 'quote' }], runId: 'z' });
  assert.equal((await insp2.valueAt({ tool: 'get_live_quotes', args: { tickers: ['AAA'] }, path: 'spot', at: '2026-12-07T15:00:00Z' })).provider, undefined);
});

test('the capture threshold: case, a reference without a fingerprint and a string seq (B3 M4)', async () => {
  const store = newStore();
  const insp = createInspector({ store });
  const saved = await insp.saveCapture({ captureId: 'cap-x', referenceTime: '2026-12-07T15:15:00Z', items: [{ subject: 'SPY', price: 600.12, quote_as_of: null, source_as_of: null, missing: [] }] });
  const f = (subject, ref) => ({ original: { body: { subject, data_used: [], market: { reference_capture: ref }, settle: { threshold: 600.12 } } } });
  const one = async (subject, ref) => (await insp.checkForecast(f(subject, ref))).answers.find((a) => a.kind === 'capture');
  const good = { id: 'cap-x', seq: saved.record.seq, fingerprint: saved.record.fingerprint };
  assert.equal((await one('spy', good)).answer, 'VERIFIED');
  assert.equal((await one('SPY', { id: 'cap-x', seq: saved.record.seq })).answer, 'UNKNOWN');
  assert.equal((await one('SPY', { ...good, seq: String(good.seq), fingerprint: 'sha256:' + '0'.repeat(64) })).answer, 'CONFLICT');
  assert.equal((await one('SPY', { ...good, seq: String(good.seq) })).answer, 'VERIFIED');
});

test('observe: foreign is reported on reuse, an empty source name is replaced; citations: cited_text everywhere, no value is UNKNOWN (A3 4, A3 5, C3 L2, C3 L3)', async () => {
  const store = newStore();
  const insp = createInspector({ store, liveTools: ['live'] });
  const s = { name: 's', call: async () => ({ status: 'ok', text: '{}', json: {}, source: '' }) };
  const first = await insp.observe({ source: s, targets: [{ tool: 'x' }], runId: 'shared', writer: { kind: 'observer', id: 'someone-else' } });
  assert.equal(first.observations[0].status, 'ok');
  const again = await insp.observe({ source: s, targets: [{ tool: 'x' }], runId: 'shared' });
  assert.equal(again.observations[0].created, false);
  assert.equal(again.observations[0].foreign, true);
  const fp = await store.putBlobBytes(JSON.stringify({ price: 1.46 }));
  const f = { original: { body: { subject: 'S', data_used: [
    { kind: 'tool', tool: 'live', response_fingerprint: fp, cited: [{ path: 'price', value: 1.5, cited_text: '1.50' }] },
    { kind: 'tool', tool: 'plain', response_fingerprint: fp, cited: [{ path: 'price', value: 1.5, cited_text: '1.50' }, { path: 'price' }] },
  ] } } };
  const r = await insp.checkForecast(f);
  assert.match(r.answers[0].own_copy, /differs/);
  assert.equal(r.answers[1].answer, 'CONFLICT');
  assert.match(r.answers[1].reason, /says "?1\.50"?/);
  assert.equal(r.answers[2].answer, 'UNKNOWN');
  // A value exactly half way matches either neighbour (the model may round either way).
  assert.ok(valuesMatch('600.1', 600.15) && valuesMatch('600.2', 600.15));
});

test('a runId too long for its request IDs says the real limit (C3 L5)', async () => {
  const insp = createInspector({ store: newStore() });
  await assert.rejects(insp.observe({ source: { name: 's', call: async () => ({ status: 'ok', text: '{}' }) }, targets: [{ tool: 'x' }], runId: 'r'.repeat(200) }), /at most 195 characters/);
});
