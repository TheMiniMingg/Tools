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

import { NEEDS, tmp, madeUp } from './made-up.js';

test('without --data, a folder with no integrity.config.json is refused plainly', () => {
  const d = tmp();
  assert.throws(() => findDataDir({ env: {}, cwd: d }), (e) => e.code === 'NO_DATA' && /no integrity\.config\.json/.test(e.message) && /--data/.test(e.message));
  assert.throws(() => findDataDir({ data: d, env: {}, cwd: '/' }), (e) => e.code === 'NO_DATA' && e.message.includes(d));
  fs.writeFileSync(path.join(d, 'integrity.config.json'), '{}');
  assert.equal(findDataDir({ env: { INTEGRITY_DATA: d }, cwd: '/' }), d);
  assert.equal(findDataDir({ data: path.relative('/', d), env: {}, cwd: '/' }), d);
});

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
