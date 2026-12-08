// The command line on real records: a made-up data folder written through core's
// ledger, read back with --data. Needs core's ledger (core/ledger/index.js); until
// that is in this copy the ledger tests say so and are skipped, and the rest run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from './helpers.js';
import { findDataDir } from '../../cli/lib/backend.js';

const hasLedger = fs.existsSync(new URL('../../core/ledger/index.js', import.meta.url));
const NEEDS = hasLedger ? false : 'needs core’s Decision Ledger (core/ledger/index.js), not in this copy yet';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'integrity-ui-'));

test('without --data, a folder with no integrity.config.json is refused plainly', () => {
  const d = tmp();
  assert.throws(() => findDataDir({ env: {}, cwd: d }), (e) => e.code === 'NO_DATA' && /no integrity\.config\.json/.test(e.message) && /--data/.test(e.message));
  assert.throws(() => findDataDir({ data: d, env: {}, cwd: '/' }), (e) => e.code === 'NO_DATA' && e.message.includes(d));
  fs.writeFileSync(path.join(d, 'integrity.config.json'), '{}');
  assert.equal(findDataDir({ env: { INTEGRITY_DATA: d }, cwd: '/' }), d);
  assert.equal(findDataDir({ data: path.relative('/', d), env: {}, cwd: '/' }), d);
});

/** Five made-up trading days written through the real ledger, with the store's clock set back. */
const madeUp = async () => {
  const { ChainedStore, createFileBackend, loadConfig } = await import('../../core/shared/index.js');
  const { createLedger } = await import('../../core/ledger/index.js');
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'integrity.config.json'), JSON.stringify({ config_version: 1, project: 'made-up', instruments: ['SYM-A', 'SYM-B', 'SYM-C'], timezone: 'America/New_York', arms: { A: { label: 'with the made-up tool', forbidden_tools: [] }, B: { label: 'web search only', forbidden_tools: ['*madeup*'] } } }));
  const clk = { t: '2026-11-25T15:00:00Z' }, clock = () => new Date(clk.t);
  const store = new ChainedStore(createFileBackend({ dir }), { clock });
  const ledger = createLedger({ store, config: await loadConfig(dir), clock, writer: { kind: 'run', id: 'runner' } });
  await ledger.savePlan({ start_date: '2026-11-30', pilot_days: 2, main_days: 3 }, { requestId: 'plan:1', author: { kind: 'owner', id: 'tester' } });
  const DAYS = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'], SYMS = ['SYM-A', 'SYM-B', 'SYM-C'], map = {};
  for (const [i, d] of DAYS.entries()) {
    clk.t = `${d}T15:14:00Z`;
    for (const arm of ['A', 'B']) {
      const runId = `r${arm}-${d}`;
      await ledger.startRun({ runId, arm, model: 'model-x', instructions: 'made-up', tools: arm === 'A' ? [{ name: 'madeup__get', source: 'madeup' }] : [{ name: 'web_search', source: 'anthropic' }], capUsd: 2 });
      for (const [k, s] of SYMS.entries()) await ledger.forRun(runId).commitForecast({ subject: s, p: arm === 'A' ? 0.6 - 0.1 * ((i + k) % 2) : 0.5, reference_time: `${d}T15:15:00Z`, market: { call: 'CALL', predicted_move_pct: 0.3, reference_price: 100 + i } }, { requestId: `f:${runId}:${s}` });
      await ledger.finishRun(runId, { status: 'ok', spendUsd: 1 });
    }
    if (i < DAYS.length - 1) for (const [k, s] of SYMS.entries()) map[`${s}@${DAYS[i + 1]}`] = 100 + i + ((i + k) % 2 ? 1 : -1);
  }
  clk.t = '2026-12-07T23:00:00Z';
  await ledger.settleAuto({ outcomeSource: { name: 'made-up closes', async getClose(subject, date) { const v = map[`${subject}@${date}`]; return v === undefined ? { status: 'missing', code: 'NO_BAR_YET', reason: 'no bar' } : { status: 'ok', value: v, as_of: new Date(Date.parse(`${date}T12:00:00Z`) + 86400000).toISOString() /* after the plain calendar's 23:59 close */, evidence: { source: 'made-up' } }; } } });
  return dir;
};

test('status, list and the report read real records from --data', { skip: NEEDS }, async () => {
  const dir = await madeUp();
  const st = await run(['status', '--data', dir], { env: { INTEGRITY_USER: 'tester' } });
  assert.equal(st.code, 0, st.err);
  assert.match(st.out, /^made-up · /);
  assert.match(st.out, /Interim look \(\d+ pairs on \d+ days\)/);
  assert.match(st.out, /closes? past due/);
  assert.match(st.out, new RegExp(`--data ${dir.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`)); // suggested commands carry --data
  const ls = await run(['ledger', 'list', '--data', dir], { env: {} });
  assert.equal(ls.code, 0, ls.err);
  assert.match(ls.out, /SYM-A\s+A\s+Call/);
  const rp = await run(['report', '--week', '2026-W49', '--data', dir], { env: {} });
  assert.equal(rp.code, 0, rp.err);
  assert.match(rp.out, /^# made-up: week of 30 Nov to 4 Dec 2026/);
});

test('a save through --data is written to the data folder', { skip: NEEDS }, async () => {
  const dir = await madeUp();
  const before = (await run(['status', '--json', '--data', dir], { env: {} }));
  const waiting = JSON.parse((await run(['ledger', 'list', '--status', 'waiting', '--json', '--data', dir], { env: {} })).out);
  assert.ok(waiting.length > 0);
  const o = waiting[0].outcome_id;
  const r = await run(['ledger', 'settle', o, '--close', '101.25', '--evidence', 'evidence/made-up.png', '--yes', '--data', dir], { env: { INTEGRITY_USER: 'tester' } });
  assert.equal(r.code, 0, r.err);
  const show = await run(['ledger', 'show', o, '--data', dir], { env: {} });
  assert.match(show.out, /settled \$101\.25/);
  assert.ok(JSON.parse(before.out).chain.records < JSON.parse((await run(['status', '--json', '--data', dir], { env: {} })).out).chain.records);
});
