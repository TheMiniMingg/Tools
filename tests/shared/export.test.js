// Export and restore (roadmap Ledger step 4). Made-up instruments and prices only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChainedStore, createMemoryBackend, exportLines, writeExport, restoreExport, restoreFile, checkExport } from '../../core/shared/index.js';
import { createLedger } from '../../core/ledger/index.js';
import { setup, mk, runs, closes, CAL, CONFIG } from '../ledger/helpers.js';

const owner = { kind: 'owner', id: 'tester' };
const NOW = '2026-12-10T22:00:00Z';

async function world() {
  const { ledger, store, set } = setup();
  await runs(ledger);
  const a = (await ledger.forRun('ra').commitForecast(mk('SYM-A', 0.7, 'CALL'), { requestId: 'a' })).record.body.forecast_id;
  await ledger.forRun('rb').commitForecast(mk('SYM-A', 0.4, 'PUT'), { requestId: 'b' });
  await ledger.forRun('ra').commitForecast(mk('SYM-B', 0.55, 'CALL'), { requestId: 'c' });
  await ledger.forRun('rb').commitForecast(mk('SYM-B', 0.6, 'CALL'), { requestId: 'd' });
  await ledger.savePlan({ start_date: '2026-12-07', pilot_days: 1, main_days: 5 }, { requestId: 'plan:1', author: owner });
  set('2026-12-08T22:00:00Z');
  // A long evidence text is kept as a blob.
  await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': { value: 101, evidence: { source: 'test', text: 'x'.repeat(5000) } }, 'SYM-B@2026-12-08': 99 }) });
  set('2026-12-09T22:00:00Z');
  await ledger.settleAuto({ outcomeSource: closes({ 'SYM-A@2026-12-08': 100.5, 'SYM-B@2026-12-08': 99 }) }); // a correction
  const d = await ledger.dispute({ forecastId: a, reason: 'made-up' }, { author: owner });
  await ledger.rejectDispute({ disputeId: d.record.body.dispute_id, reason: 'made-up' }, { author: owner });
  set(NOW);
  return { ledger, store };
}

const fresh = () => {
  const clock = () => new Date(NOW);
  const store = new ChainedStore(createMemoryBackend(), { clock });
  return { store, ledger: createLedger({ store, calendar: CAL, config: CONFIG, clock }) };
};
const scoresOf = async (ledger) => {
  const s = await ledger.buildSnapshot({ now: NOW });
  return { forecasts: s.forecasts.map((f) => [f.id, f.status, f.labels, f.scores]), summary: s.summary, experiment: s.experiment, rev: s.rev };
};

test('export then restore into an empty store gives exactly the same records and scores', async () => {
  const { ledger, store } = await world();
  const blobs = await store.listBlobs();
  assert.ok(blobs.length >= 1);
  const text = `${(await exportLines(store, { now: NOW })).join('\n')}\n`;
  const to = fresh();
  const r = await restoreExport(to.store, text);
  assert.equal(r.exists, 0);
  assert.equal(r.created, (await store.read('ledger')).length);
  assert.deepEqual(await to.store.listBlobs(), blobs);
  assert.deepEqual(await to.store.read('ledger'), await store.read('ledger'));
  assert.deepEqual(await scoresOf(to.ledger), await scoresOf(ledger));
  assert.equal((await to.store.verifyAll({ now: NOW })).ok, true);
  // Restoring the same export twice creates no duplicates (DL05).
  const again = await restoreExport(to.store, text);
  assert.equal(again.created, 0);
  assert.equal(again.exists, r.created);
  assert.equal((await to.store.read('ledger')).length, r.created);
});

test('an interrupted restore resumes; a restore into a store with other records is refused', async () => {
  const { store } = await world();
  const text = `${(await exportLines(store, { now: NOW })).join('\n')}\n`;
  const to = fresh();
  const { importRecord } = await to.store.beginRestore();
  for (const rec of (await store.read('ledger')).slice(0, 3)) await importRecord(rec);
  const r = await restoreExport(to.store, text);
  assert.equal(r.exists, 3);
  assert.deepEqual(await to.store.read('ledger'), await store.read('ledger'));
  const other = fresh();
  await other.ledger.startRun({ runId: 'zz', arm: 'A', model: 'm', instructions: 'i', tools: [], capUsd: 1 });
  await assert.rejects(restoreExport(other.store, text), { code: 'RESTORE_NONEMPTY' });
});

test('a changed, cut or reordered export is refused before anything is written', async () => {
  const { store } = await world();
  const lines = await exportLines(store, { now: NOW });
  const text = `${lines.join('\n')}\n`;
  assert.throws(() => checkExport(text.replace('"p":0.7', '"p":0.9')), /sha256|fingerprint/);
  assert.throws(() => checkExport(`${lines.slice(0, -2).join('\n')}\n`), /end line/);
  const swapped = [lines[0], lines[2], lines[1], ...lines.slice(3, -1)];
  const { sha256Hex } = await import('../../core/shared/index.js');
  const forged = `${[...swapped, JSON.stringify({ type: 'end', lines: swapped.length, sha256: sha256Hex(`${swapped.join('\n')}\n`) }).replace(/\s/g, '')].join('\n')}\n`;
  const to = fresh();
  await assert.rejects(restoreExport(to.store, forged), /out of order|chain/);
  assert.deepEqual(await to.store.streams(), []);
});

test('writeExport and restoreFile go through a file', async () => {
  const { ledger, store } = await world();
  const dir = await mkdtemp(join(tmpdir(), 'export-'));
  const file = join(dir, 'ledger.export.jsonl');
  const w = await writeExport(store, file, { now: NOW });
  assert.equal(w.records, (await store.read('ledger')).length);
  assert.match(await readFile(file, 'utf8'), /^\{"blobs":/);
  const to = fresh();
  await restoreFile(to.store, file);
  assert.deepEqual(await scoresOf(to.ledger), await scoresOf(ledger));
});
