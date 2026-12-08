// While the chain check fails, no score of any kind reaches a reader: the command line,
// the report and the dashboard pages (loaded here as the browser would) all agree.
// Made-up demo data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import * as F from '../../core/ledger/report-format.js';
import { demoBackend } from '../../cli/lib/backend.js';
import { cmdWrap } from '../../cli/main.js';
import { run } from './helpers.js';

const plain = (x) => JSON.parse(JSON.stringify(x));
/** The dashboard's util.js and pages.js, run in a sandbox: returns its IX. */
const dashboard = () => {
  const w = {};
  const ctx = vm.createContext({ window: w, document: { documentElement: { dataset: {} }, getElementById: () => null }, localStorage: { getItem: () => null, setItem() {} }, navigator: {}, matchMedia: () => ({ matches: false, addEventListener() {} }), location: { hash: '' }, console, URLSearchParams, Intl, Date, Math, JSON });
  for (const f of ['util.js', 'pages.js']) vm.runInContext(fs.readFileSync(new URL(`../../dashboard/public/${f}`, import.meta.url), 'utf8'), ctx);
  w.IX.setZone('America/New_York');
  return w.IX;
};
/** A demo snapshot with the chain check failing, at any stage. */
const broken = async (scenario) => {
  const s = await demoBackend(scenario).snapshot();
  s.chain = Object.assign({}, s.chain, { ok: false });
  s.summary = Object.assign({}, s.summary, { on_hold: true });
  return s;
};
const SCORE = /\b0\.\d{4}\b/; // a Brier score as shown (4 places)

test('core and the dashboard hold back the same parts of a snapshot', async () => {
  const IX = dashboard();
  for (const sc of ['chain', 'main', 'complete', 'normal']) {
    const s = await broken(sc);
    const a = plain(F.holdView(plain(s))), b = plain(IX.holdView(plain(s)));
    for (const k of ['forecasts', 'summary', 'experiment', 'explore', 'data']) assert.deepEqual(b[k], a[k], `${sc}: ${k}`);
    assert.equal(a.held, true);
    assert.deepEqual(a.experiment.series, []);
    assert.equal(a.experiment.benchmarks, null);
    assert.ok(a.forecasts.every((f) => f.scores === null && f.held_score === null && (!f.option || (f.option.result === null && f.option.value_at_expiry === null))), sc);
  }
});

test('every dashboard page renders on hold, at every stage, with no score on it', async () => {
  const IX = dashboard();
  for (const sc of ['chain', 'main', 'complete']) {
    const s = IX.holdView(plain(await broken(sc)));
    const withOption = s.forecasts.find((f) => f.option && f.status === 'settled'), settled = s.forecasts.find((f) => f.status === 'settled');
    const routes = [['overview'], ['forecasts'], ['forecast', withOption.id], ['forecast', settled.id], ['experiment'], ['explore'], ['instrument', settled.subject], ['data'], ['runs'], ['settings'], ['recovery']];
    for (const [page, id] of routes) {
      const html = IX.pages[page]({ s, r: { page, id, q: {}, anchor: null }, lastList: null, savedViews: [], usage: { visits: 0, opened: 0, finds: [] } });
      assert.equal(typeof html, 'string', `${sc} ${page}`);
      if (['overview', 'forecast', 'experiment', 'explore', 'instrument'].includes(page)) assert.doesNotMatch(html, SCORE, `${sc} ${page} ${id || ''}`);
    }
    assert.match(IX.pages.overview({ s, r: { page: 'overview', q: {} } }), /How to restore/);
  }
});

test('the dashboard’s verdict reads the interval as shown, the same as core', async () => {
  const IX = dashboard();
  const base = await demoBackend('complete').snapshot();
  for (const ci of [[0.00001, 0.02], [-0.02, -0.00004], [0.0001, 0.02], [-0.03, -0.01], [-0.01, 0.01], [0.00005, 0.01], [-0.01, -0.00005]]) {
    for (const stage of ['complete', 'main', 'main-done']) {
      const s = plain(base);
      s.stage = Object.assign({}, s.stage, { name: stage.replace('-done', ''), runs_done: stage === 'main-done' });
      s.summary.diff = Object.assign({}, s.summary.diff, { ci95: ci, mean: (ci[0] + ci[1]) / 2 });
      const a = F.verdict(s), b = IX.pages.verdict(s);
      for (const k of ['title', 'plain', 'look']) assert.equal(b[k].replace(/<[^>]+>/g, ''), a[k].replace(/`/g, ''), `${stage} ${ci}: ${k}`);
      if (stage === 'main-done') assert.equal(a.title, 'Runs finished: waiting for the last results');
    }
  }
});

test('a settle preview on hold shows the outcome change but no Brier score', async () => {
  const args = ['ledger', 'settle', 'AVGO@2026-12-01', '--close', '300', '--evidence', 'x', '--dry-run', '--demo', 'chain'];
  const r = await run(args);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Higher → Not higher/);
  assert.doesNotMatch(r.out, /Brier \d|0\.\d{4}/);
  const j = JSON.parse((await run([...args, '--json'])).out);
  assert.ok(j.effects.length > 0);
  for (const e of j.effects) { assert.equal(e.after.brier, null); if (e.before) assert.equal(e.before.brier, null); }
  // With the chain check passing, the scores are there.
  assert.match((await run(['ledger', 'settle', 'AVGO@2026-12-01', '--close', '300', '--evidence', 'x', '--dry-run', '--demo', 'normal'])).out, /Brier 0\.\d{4} → /);
});

test('a project with no saved plan gets a plain answer, not a crash', async () => {
  const s = await demoBackend('normal').snapshot();
  s.stage = null;
  const v = F.verdict(s);
  assert.equal(v.title, 'No experiment plan saved yet');
  const md = F.renderReport(F.reportDataFromSnapshot(s, { from: '2026-11-30', to: '2026-12-04', week: '2026-W49' }));
  assert.match(md, /No experiment plan is saved yet/);
  assert.doesNotMatch(md, /not known/);
  assert.equal(dashboard().pages.verdict(s).title, v.title);
});

test('the report’s chain line follows the same hold rule as everything else', async () => {
  const s = await demoBackend('normal').snapshot();
  delete s.chain.ok; // not known is not a failure
  assert.equal(F.reportDataFromSnapshot(s, { from: '2026-11-30', to: '2026-12-04' }).chain_ok, true);
  s.summary.on_hold = true;
  const d = F.reportDataFromSnapshot(s, { from: '2026-11-30', to: '2026-12-04' });
  assert.equal(d.chain_ok, false);
  assert.match(F.renderReport(d), /Chain check failed/);
});

test('suggested commands for the chain failure carry --project and --demo on their own line', async () => {
  for (const extra of [[], ['--project', 'release-dates']]) {
    const r = await run(['status', ...extra, '--demo', 'chain']);
    const want = `integrity open '#/recovery'${extra.length ? ' --project release-dates' : ''} --demo chain`;
    assert.ok(r.out.split('\n').some((l) => l.trim() === want), `${extra.join(' ')}:\n${r.out}`);
    assert.doesNotMatch(r.out, /#\/recovery'\.?$/m);
  }
});

test('a wrapped command joins back to exactly the original, quotes included', () => {
  const cmds = [
    'integrity ledger settle MSFT@2026-12-04 --close PRICE --evidence FILE --project mingstreet --demo pastdue',
    'integrity ledger reject AVGO@2026-12-01 --reason "the official close matches the exchange record" --project mingstreet --demo chain',
    "integrity ledger dispute AVGO@2026-12-01 --reason it's-fine --evidence 'a b c' --project mingstreet --demo normal --extra-long-flag",
    `integrity open '#/data?day=2026-12-07' --project a-very-long-project-name --demo contaminated --and-more-words`
  ];
  for (const c of cmds) {
    for (const indent of [0, 2, 6, 12]) {
      const w = cmdWrap(c, indent);
      for (const l of w.split('\n')) assert.ok(l.length + (l === w.split('\n')[0] ? indent : 0) <= 80, l);
      assert.equal(w.split(' \\\n').map((x) => x.trim()).join(' '), c, `${indent}: ${w}`);
    }
  }
});

test('the write preview and its header fit 80 columns', async () => {
  const r = await run(['ledger', 'close', 'MSFT@2026-12-04', '--reason', 'halted', '--demo', 'pastdue', '--dry-run']);
  for (const l of r.out.split('\n')) assert.ok([...l].length <= 80, l);
  assert.match(r.out, /^Note: closing can’t be undone/m);
  // A note isn't a warning: --yes alone saves.
  assert.equal((await run(['ledger', 'close', 'MSFT@2026-12-04', '--reason', 'halted', '--demo', 'pastdue', '--yes'])).code, 0);
});

test('a bad time zone or day never crashes a page or report', () => {
  assert.equal(F.localTime('2026-12-07T15:00:00Z', false, 'Bad/Zone'), '15:00');
  assert.equal(F.zoneLabel('Bad/Zone'), 'UTC');
  assert.throws(() => F.zonedTime('2026-02-30', 10, 0, 'America/New_York'), RangeError);
});
