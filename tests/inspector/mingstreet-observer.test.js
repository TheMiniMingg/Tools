import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ChainedStore, createMemoryBackend } from '../../core/shared/store/index.js';
import { fixedClock } from '../../core/shared/time.js';
import { createInspector } from '../../core/inspector/index.js';
import { main, usageProblem } from '../../adapters/mingstreet/observe.js';
import { describeMingstreet, expiryFor, routineTargets } from '../../adapters/mingstreet/observer-targets.js';

// Made-up instruments and prices; the envelope shape follows Mingstreet's tools.
const AS_OF = '2026-12-07T15:10:00.000Z';
const env = (tool, results) => ({ schema_version: '1.0', tool, as_of: AS_OF, generated_at: '2026-12-07T15:11:00.000Z', warnings: [], results });
const quotes = (tickers) => env('get_live_quotes', { quotes: tickers.filter((t) => t !== 'SYM-X').map((t, i) => ({ symbol: t, spot: 100 + i, bid: 99.9 + i, ask: 100.1 + i, quoteAsOf: '2026-12-07T15:14:58.000Z' })) });
const chain = (ticker, expiry) => env('get_option_chain', { ticker, spot: 100, spot_as_of: '2026-12-07T15:00:00.000Z', expirations: [{ date: '2026-12-08' }, { date: '2026-12-18' }], expiry, calls: [{ strike: 100, bid: 1, ask: 1.1 }], puts: [{ strike: 100, bid: 0.9, ask: 1 }] });
const bars = (ticker) => env('get_price_history', { ticker, interval: 'daily', bars: [{ t: '2026-12-04', c: 99 }, { t: '2026-12-07', c: 100 }] });

function fakeClient({ failTool } = {}) {
  const calls = [];
  return {
    calls,
    async callTool(tool, args) {
      calls.push({ tool, args });
      if (tool === failTool) return { ok: false, tool, args, result: null, error: { code: 'TOOL_ERROR', message: 'made-up failure' }, observedAt: '2026-12-07T15:15:01.000Z', ms: 3 };
      const result = tool === 'get_live_quotes' ? quotes(args.tickers) : tool === 'get_option_chain' ? chain(args.ticker, args.expiry || '2026-12-18') : tool === 'get_price_history' ? bars(args.ticker) : env(tool, { ticker: args.ticker });
      const text = JSON.stringify({ jsonrpc: '2.0', id: calls.length, result: { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] } });
      return { ok: true, tool, args, result, text, observedAt: '2026-12-07T15:15:01.000Z', ms: 3 };
    },
  };
}

function io() {
  let out = '';
  let err = '';
  return { stdout: { write: (s) => (out += s) }, stderr: { write: (s) => (err += s) }, get out() { return out; }, get err() { return err; } };
}

const calendar = { horizonEnd: () => ({ date: '2026-12-08', end: '2026-12-08T21:00:00.000Z' }) };

test('the reference capture observes, takes the chain at the horizon expiry, saves one capture and prints one line; a rerun saves nothing new', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'obs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ChainedStore(createMemoryBackend(), { clock: fixedClock('2026-12-07T15:15:02Z') });
  const client = fakeClient();
  const o = io();
  const out = path.join(dir, 'capture.jsonl');
  const argv = ['--data-dir', dir, '--slot', 'reference', '--at', '2026-12-07T15:15:00Z', '--instruments', 'SYM-A,SYM-B,SYM-X', '--out', out];
  assert.equal(await main(argv, { ...o, client, calendar, store, env: {}, now: () => Date.parse('2026-12-07T15:15:01Z') }), 0, o.err);
  const line = JSON.parse(o.out.trim());
  assert.equal(line.capture_id, 'cap-2026-12-07T15:15:00.000Z');
  assert.equal(line.created, true);
  assert.equal(JSON.parse((await readFile(out, 'utf8')).trim()).fingerprint, line.fingerprint);
  // Quotes once (3 symbols), the default chain and bars per symbol, then the 2026-12-08 chain per symbol.
  assert.equal(client.calls.filter((c) => c.tool === 'get_option_chain' && c.args.expiry === '2026-12-08').length, 3);
  const insp = createInspector({ store });
  const cap = await insp.getCapture(line.capture_id, { chains: true });
  assert.equal(cap.seq, line.seq);
  const a = cap.items.find((i) => i.subject === 'SYM-A');
  assert.equal(a.price, 100);
  assert.equal(a.quote_as_of, '2026-12-07T15:14:58.000Z');
  assert.equal(a.chain.expiry, '2026-12-08');
  assert.equal(a.chain.as_of, AS_OF);
  assert.ok(a.bars_blob);
  assert.ok(a.observations.length >= 3);
  const x = cap.items.find((i) => i.subject === 'SYM-X');
  assert.equal(x.price, null);
  assert.ok(x.missing.includes('price'));
  assert.match(o.err, /SYM-X: missing/);
  // Rerun: nothing called, nothing written, same line with created false.
  const n = (await store.read('inspector')).length;
  const before = client.calls.length;
  const o2 = io();
  assert.equal(await main(argv, { ...o2, client, calendar, store, env: {}, now: () => Date.parse('2026-12-07T15:15:01Z') }), 0, o2.err);
  assert.equal(client.calls.length, before);
  assert.equal((await store.read('inspector')).length, n);
  assert.equal(JSON.parse(o2.out.trim()).created, false);
  assert.equal(JSON.parse(o2.out.trim()).seq, line.seq);
});

test('a routine slot records every call, a failed one as failed, and names the GitHub run', async () => {
  const store = new ChainedStore(createMemoryBackend(), { clock: fixedClock('2026-12-07T14:40:02Z') });
  const client = fakeClient({ failTool: 'get_stock' });
  const o = io();
  assert.equal(await main(['--data-dir', 'x', '--slot', 'routine', '--instruments', 'SYM-A'], { ...o, client, store, env: { GITHUB_RUN_ID: '42' } }), 0, o.err);
  const line = JSON.parse(o.out.trim());
  assert.deepEqual(line, { run_id: 'gh-42', observations: 4, ok: 3, partial: 0, failed: 1 });
  assert.match(o.err, /get_stock SYM-A failed: TOOL_ERROR: made-up failure/);
});

test('observer arguments are checked before anything runs', () => {
  const base = { dataDir: 'd', slot: 'reference', at: '2026-12-07T15:15:00Z', instruments: 'SYM-A', git: false };
  assert.equal(usageProblem(base), null);
  assert.match(usageProblem({ ...base, at: undefined }), /needs --at/);
  assert.match(usageProblem({ ...base, at: '2026-12-07T15:15:00' }), /zone/);
  assert.match(usageProblem({ ...base, instruments: 'SYM-A,SYM-A' }), /twice/);
  assert.match(usageProblem({ ...base, instruments: 'A B' }), /symbols/);
  assert.match(usageProblem({ ...base, branch: 'main' }), /needs --git/);
  assert.match(usageProblem({ ...base, slot: 'other' }), /slot/);
});

test('describeMingstreet marks what a response lacks, and expiryFor picks the first expiry on or after the horizon', () => {
  const t = { tool: 'get_live_quotes', args: { tickers: ['SYM-A', 'SYM-X'] } };
  const d = describeMingstreet(t, quotes(['SYM-A', 'SYM-X']));
  assert.deepEqual(d.missing, ['quotes[SYM-X]']);
  assert.equal(d.source_time, null, 'a batch with a quote lacking a time has no batch time');
  assert.deepEqual(d.subject_times, { 'SYM-A': '2026-12-07T15:14:58.000Z', 'SYM-X': null });
  const c = describeMingstreet({ tool: 'get_option_chain' }, env('get_option_chain', { ticker: 'SYM-A', spot: 1, expiry: '2026-12-08' }));
  assert.deepEqual(c.missing, ['calls', 'puts']);
  assert.equal(expiryFor([{ date: '2026-12-18' }, { date: '2026-12-08' }], '2026-12-08'), '2026-12-08');
  assert.equal(expiryFor(['2026-12-01'], '2026-12-08'), null);
  assert.equal(routineTargets(Array.from({ length: 12 }, (_, i) => `S${i}`)).filter((x) => x.tool === 'get_live_quotes').length, 2);
});
