// Shapes the real ledger gives that the demo doesn't: opaque forecast IDs, a writer saved
// as an object, previews with the stored body, and projects other than the demo's.
// Made-up data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { demoBackend } from '../../cli/lib/backend.js';
import { run, widest } from './helpers.js';

const plain = (x) => JSON.parse(JSON.stringify(x));
const dashboard = () => {
  const w = {};
  const ctx = vm.createContext({ window: w, document: { documentElement: { dataset: {} }, getElementById: () => null }, localStorage: { getItem: () => null, setItem() {} }, navigator: {}, matchMedia: () => ({ matches: false, addEventListener() {} }), location: { hash: '' }, console, URLSearchParams, Intl, Date, Math, JSON });
  for (const f of ['util.js', 'pages.js']) vm.runInContext(fs.readFileSync(new URL(`../../dashboard/public/${f}`, import.meta.url), 'utf8'), ctx);
  w.IX.setZone('America/New_York');
  return w.IX;
};
const render = (IX, s, page, id) => IX.pages[page]({ s, r: { page, id, q: {}, anchor: null }, lastList: null, savedViews: [], usage: { visits: 0, opened: 0, finds: [] } });
const PAGES = (s) => {
  const c = s.forecasts.find((f) => f.labels.includes('ARM_CONTAMINATED')) || s.forecasts[0];
  return [['overview'], ['forecasts'], ['forecast', c.id], ['forecast', s.forecasts.find((f) => f.arm === 'A').id], ['experiment'], ['explore'], ['data'], ['runs'], ['settings'], ['recovery']];
};

test('the pages name the project’s own tested source, never the demo’s', async () => {
  const IX = dashboard();
  for (const sc of ['contaminated', 'normal']) {
    // Every mention in the data itself is renamed, so any that's left came from the page code.
    const s = JSON.parse(JSON.stringify(await demoBackend(sc).snapshot()).replace(/Mingstreet/g, 'Acme Data').replace(/mingstreet/g, 'acme'));
    for (const [page, id] of PAGES(s)) assert.doesNotMatch(render(IX, s, page, id), /Mingstreet/, `${sc} ${page} ${id || ''}`);
  }
});

test('a contaminated page is marked from the blocked-site list', async () => {
  const IX = dashboard();
  const s = plain(await demoBackend('contaminated').snapshot());
  const f = s.forecasts.find((x) => x.labels.includes('ARM_CONTAMINATED') && x.pages && x.pages.length);
  const marked = (html) => (html.match(/A blocked page/g) || []).length;
  assert.equal(marked(render(IX, s, 'forecast', f.id)), 1); // the archived copy of the blocked site
  s.settings.arm_b_blocked = ['example.org'];
  assert.equal(marked(render(IX, s, 'forecast', f.id)), 0);
  f.pages[0].contaminated = true; // the server's own word wins
  assert.equal(marked(render(IX, s, 'forecast', f.id)), 1);
});

test('a writer saved as an object shows as its name, not [object Object]', async () => {
  const IX = dashboard();
  const s = plain(await demoBackend('normal').snapshot());
  s.experiment.plan.saved_by = { kind: 'owner', id: 'made-up-owner' };
  const html = render(IX, s, 'experiment');
  assert.match(html, /made-up-owner/);
  assert.doesNotMatch(html, /\[object Object\]/);
  assert.equal(IX.esc({ kind: 'x', id: '<b>' }), '&lt;b&gt;');
});

test('ledger list names the instrument and arm, so opaque IDs still read, in 80 columns', async () => {
  for (const sc of ['normal', 'contaminated', 'pastdue']) {
    const r = await run(['ledger', 'list', '--demo', sc]);
    assert.ok(widest(r.out) <= 80, `${sc}: ${widest(r.out)}`);
    assert.match(r.out.split('\n')[0], /^DAY\s+INSTR\s+ARM\s+CALL\s+P\s+STATUS\s+BRIER\s+ID$/);
  }
});

test('a preview with the stored body shows the body, not the flattened copy as well', async () => {
  const demo = demoBackend('normal');
  const record = { format: 'ledger.dispute', outcome_id: 'NVDA@2026-12-01', forecasts: ['F-1', 'F-2'], flat_only: 'not stored', body: { outcome_id: 'NVDA@2026-12-01', reason: 'made-up reason' } };
  const backend = Object.assign({}, demo, { post: async (p, b) => (b.preview ? { status: 200, ok: true, record } : demo.post(p, b)) });
  const r = await run(['ledger', 'dispute', 'NVDA@2026-12-01', '--reason', 'made-up reason', '--dry-run'], { backend });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /format\s+"ledger\.dispute"/);
  assert.match(r.out, /reason\s+"made-up reason"/);
  assert.doesNotMatch(r.out, /flat_only|body\s+\{/);
});

test('a page Arm B only saw in search results says so', async () => {
  const IX = dashboard();
  const s = plain(await demoBackend('contaminated').snapshot());
  const f = s.forecasts.find((x) => x.arm === 'B' && x.pages && x.pages.length);
  f.pages[0] = Object.assign({}, f.pages[0], { via: 'search_result', title: 'A made-up result title' });
  const html = render(IX, s, 'forecast', f.id);
  assert.match(html, /A made-up result title<\/a> <span class="muted">.{0,300}?, seen in search results, not opened/);
});

/** What core gives when a record can't be read: the chain problem and nothing else. */
const brokenSnapshot = () => ({ format: 'dashboard.snapshot', version: 1, broken: true, rev: null, generated_at: '2026-12-08T02:00:00Z', now: '2026-12-08T02:00:00Z', project: { id: 'made-up', name: 'Made-up', kind: 'experiment', timezone: 'America/New_York', arms: { A: 'Arm A', B: 'Arm B' } }, projects: [], user: 'tester',
  chain: { ok: false, checked_at: '2026-12-08T02:00:00Z', records: 0, streams: 1, problems: [{ stream: 'ledger', seq: 7, kind: 'unreadable', detail: 'Record 7 is not valid JSON.', found_at: '2026-12-08T02:00:00Z', file: 'streams/ledger/00000/00000007.json' }] },
  attention: [{ key: 'chain_break:ledger:7', kind: 'chain_break', level: 'bad', title: 'Chain check failed', detail: 'Record 7 is not valid JSON.', href: '#/recovery', target: 'ledger:7', reviewable: false }],
  forecasts: [], stage: null, experiment: null, explore: null, data: null, schedule: null, today: null, runs: { list: [], months: [], month: null, observer: null }, summary: { on_hold: true, counts: {} }, settings: null, settings_log: [], reviews: [], paused: null });

test('a store with an unreadable record: the CLI and the pages point to recovery', async () => {
  const backend = { snapshot: async () => brokenSnapshot(), get: async () => ({}), post: async () => ({ ok: false, status: 409, code: 'BROKEN', error: 'x' }) };
  const st = await run(['status'], { backend });
  assert.equal(st.code, 1);
  assert.match(st.out, /records can’t be read/);
  assert.match(st.out.replace(/\s+/g, ' '), /ledger record 7 is unreadable/);
  assert.match(st.out, /^ {4}integrity open '#\/recovery'$/m);
  for (const c of [['ledger', 'list'], ['runs'], ['report'], ['explore']]) {
    const r = await run(c, { backend });
    assert.equal(r.code, 1, c.join(' '));
    assert.match(r.err, /records can’t be read/, c.join(' '));
  }
  const IX = dashboard();
  assert.match(IX.pages.broken(brokenSnapshot()), /How to restore/);
  assert.match(render(IX, brokenSnapshot(), 'recovery'), /Restore the data repository/);
});

test('a save that only finishes an earlier one says so, and what was typed isn’t claimed saved', async () => {
  const demo = demoBackend('normal');
  const seen = [];
  const backend = Object.assign({}, demo, { post: async (p, b) => { seen.push(b.request_id); return b.preview ? { status: 200, ok: true, preview: true, code: 'FINISHES_EARLIER_RESULT', kept: 380.1, message: 'An earlier settle saved the close of $380.10 but not the dispute’s closing; saving finishes it.', record: { format: 'ledger.dispute_resolution' } } : { status: 200, ok: true, code: 'FINISHED_EARLIER_RESULT', kept: 380.1, message: 'Finished the earlier settle at $380.10.' }; } });
  const r = await run(['ledger', 'settle', 'AVGO@2026-12-01', '--close', '390', '--evidence', 'x', '--yes'], { backend });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /saving finishes it\. The values you typed aren’t saved\./);
  assert.match(r.out, /✓ Finished the earlier settle at \$380\.10\./);
  assert.doesNotMatch(r.out, /settled at \$390/);
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1]); // one request ID for the preview and the save
  assert.doesNotMatch(seen[0], /:/);
});

test('the demo bar is hidden for real records: [hidden] beats .proto display', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile(new URL('../../dashboard/public/app.css', import.meta.url), 'utf8');
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/);
  const html = await readFile(new URL('../../dashboard/public/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="proto" hidden/);
});
