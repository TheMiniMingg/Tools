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

// Re-seal edited lines with a correct end line, as a forger (or a careless tool) would.
const { canonicalize, sha256Hex, recordFingerprint } = await import('../../core/shared/index.js');
const seal = (body) => `${[...body, canonicalize({ type: 'end', lines: body.length, sha256: sha256Hex(`${body.join('\n')}\n`) })].join('\n')}\n`;

test('restore refuses a store holding another stream, and a file the anchors do not match', async () => {
  const { store } = await world();
  const lines = await exportLines(store, { now: NOW });
  const text = `${lines.join('\n')}\n`;
  const to = fresh();
  await to.store.append('other', () => ({ format: 'ledger.review', version: 1, body: { target: 'x', kind: 'unknown', note: 'made-up' }, writer: { kind: 'owner', id: 't' } }), { requestId: 'o1' });
  await assert.rejects(restoreExport(to.store, text), { code: 'RESTORE_NONEMPTY' });
  const head = (await store.read('ledger')).at(-1);
  const ok = fresh();
  await restoreExport(ok.store, text, { anchors: { ledger: { seq: head.seq, fingerprint: head.fingerprint } } });
  const bad = fresh();
  await assert.rejects(restoreExport(bad.store, text, { anchors: { ledger: { seq: head.seq, fingerprint: `sha256:${'0'.repeat(64)}` } } }), /anchors/);
  assert.deepEqual(await bad.store.streams(), []);
});

test('records the store would refuse are found before anything is written', async () => {
  const { store } = await world();
  const lines = await exportLines(store, { now: NOW });
  const body = lines.slice(0, -1);
  // A record whose body its format refuses, with its fingerprint and the chain after it recomputed.
  const recs = body.slice(1).filter((l) => l.startsWith('{"record"')).map((l) => JSON.parse(l).record);
  const fixed = [];
  let prev = null;
  for (const r of recs) {
    const copy = structuredClone(r);
    if (copy.seq === 2) copy.body.p = 7;
    copy.prev = prev;
    const { fingerprint, ...rest } = copy;
    copy.fingerprint = recordFingerprint(rest);
    prev = copy.fingerprint;
    fixed.push(copy);
  }
  const header = JSON.parse(body[0]);
  header.streams.ledger.head.fingerprint = fixed.at(-1).fingerprint;
  const blobLines = body.filter((l) => l.startsWith('{"base64"'));
  const forged = seal([canonicalize(header), ...fixed.map((r) => canonicalize({ type: 'record', record: r })), ...blobLines]);
  const to = fresh();
  await assert.rejects(restoreExport(to.store, forged), /refuses/);
  assert.deepEqual(await to.store.listBlobs(), []);
  assert.deepEqual(await to.store.streams(), []);
});

test('line endings are forgiving; malformed lines are VALIDATION errors', async () => {
  const { store, ledger } = await world();
  const lines = await exportLines(store, { now: NOW });
  const text = `${lines.join('\n')}\n`;
  for (const variant of [`﻿${text}`, text.replace(/\n/g, '\r\n'), `${text}\n\n`, text.slice(0, -1)]) {
    const to = fresh();
    await restoreExport(to.store, variant);
    assert.deepEqual(await scoresOf(to.ledger), await scoresOf(ledger));
  }
  const header = JSON.parse(lines[0]);
  header.streams.ledger = null;
  assert.throws(() => checkExport(seal([canonicalize(header), ...lines.slice(1, -1)])), { code: 'VALIDATION' });
  assert.throws(() => checkExport(seal([lines[0], 'null', ...lines.slice(1, -1)])), { code: 'VALIDATION' });
  const blob = lines.find((l) => l.startsWith('{"base64"'));
  const twice = JSON.parse(lines[0]);
  twice.blobs += 1;
  assert.throws(() => checkExport(seal([canonicalize(twice), ...lines.slice(1, -1), blob])), /twice/);
  assert.throws(() => checkExport(`${text}{"x":1}\n`), /after the end line/);
});

test('export options are checked; a file export streams to disk and back', async () => {
  const { store, ledger } = await world();
  await assert.rejects(exportLines(store, { streams: ['ledgr'] }), { code: 'VALIDATION' });
  await assert.rejects(exportLines(store, { streams: 'ledger' }), { code: 'VALIDATION' });
  await store.putBlobBytes(Buffer.alloc(3 * 1024 * 1024, 7)); // a larger blob
  const dir = await mkdtemp(join(tmpdir(), 'export-'));
  const file = join(dir, 'big.jsonl');
  const w = await writeExport(store, file, { now: NOW });
  assert.ok(w.bytes > 4 * 1024 * 1024);
  const to = fresh();
  await restoreFile(to.store, file);
  assert.deepEqual(await to.store.listBlobs(), await store.listBlobs());
  assert.deepEqual(await scoresOf(to.ledger), await scoresOf(ledger));
});

test('a file changed between the check and the write is refused, with no records and no unchecked blobs written', async () => {
  const { store } = await world();
  const dir = await mkdtemp(join(tmpdir(), 'export-'));
  const file = join(dir, 'a.jsonl');
  await writeExport(store, file, { now: NOW });
  const original = await readFile(file, 'utf8');
  // Another export of the same store with one more blob, swapped in once the first reading is done.
  const extra = await store.putBlobBytes(Buffer.from('made-up extra evidence'));
  const other = `${(await exportLines(store, { now: NOW })).join('\n')}\n`;
  const { writeFile } = await import('node:fs/promises');
  for (const swapIn of [other, original.replace('"p":0.7', '"p":0.71')]) {
    await writeFile(file, original);
    const to = fresh();
    const begin = to.store.beginRestore.bind(to.store);
    to.store.beginRestore = async (o) => {
      await writeFile(file, swapIn);
      return begin(o);
    };
    await assert.rejects(restoreFile(to.store, file), { code: 'RESTORE_CHANGED' });
    assert.deepEqual(await to.store.streams(), []);
    assert.ok(!(await to.store.listBlobs()).includes(extra));
  }
  // A store error while writing is reported as itself, not as a changed file.
  await writeFile(file, original);
  const to = fresh();
  const { ValidationError } = await import('../../core/shared/index.js');
  to.store.putBlobBytes = async () => {
    throw new ValidationError('made-up store refusal');
  };
  await assert.rejects(restoreFile(to.store, file), (e) => e.code === 'VALIDATION' && /made-up store refusal/.test(e.message));
  assert.deepEqual(await to.store.streams(), []);
});

test('evidence a record points to must travel with it', async () => {
  const { store } = await world();
  const lines = await exportLines(store, { now: NOW });
  // In the file: drop the blob lines and fix the header count.
  const header = JSON.parse(lines[0]);
  header.blobs = 0;
  const noBlobs = seal([canonicalize(header), ...lines.slice(1, -1).filter((l) => !l.startsWith('{"base64"'))]);
  assert.throws(() => checkExport(noBlobs), /names blob .* not in this export/);
  // In the store: a blob the records name has gone missing.
  store.listBlobs = async () => [];
  await assert.rejects(exportLines(store, { now: NOW }), /missing from this store/);
});

test('oversize records, CR-only files and bad options are refused as VALIDATION', async () => {
  const { store } = await world();
  const lines = await exportLines(store, { now: NOW });
  const recs = lines.slice(1, -1).filter((l) => l.startsWith('{"record"')).map((l) => JSON.parse(l).record);
  const big = structuredClone(recs[0]);
  big.body.padding = 'x'.repeat(256 * 1024 - 400); // just over the record limit, within a record line
  const { fingerprint, ...rest } = big;
  big.fingerprint = recordFingerprint(rest);
  const header = JSON.parse(lines[0]);
  header.streams = { ledger: { count: 1, head: { seq: 0, fingerprint: big.fingerprint } } };
  header.blobs = 0;
  assert.throws(() => checkExport(seal([canonicalize(header), canonicalize({ type: 'record', record: big })])), /larger than a record may be/);
  // A line far past what a record line can be is refused before it is parsed.
  assert.throws(() => checkExport(seal([canonicalize(header), `{"record":[${'{},'.repeat(400000)}{}],"type":"record"}`])), /longer than any valid line/);
  // A blob line not in its exact form is refused.
  const blob = lines.find((l) => l.startsWith('{"base64"'));
  assert.throws(() => checkExport(seal([lines[0], ...lines.slice(1, -1).filter((l) => l !== blob), blob.replace('","fingerprint"', '", "fingerprint"')])), /exact form/);
  const dir = await mkdtemp(join(tmpdir(), 'export-'));
  const file = join(dir, 'cr.jsonl');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(file, `${lines.join('\r')}\r`);
  const { checkExportFile } = await import('../../core/shared/index.js');
  await assert.rejects(checkExportFile(file), { code: 'VALIDATION' });
  const text = `${lines.join('\n')}\n`;
  for (const opts of [{ anchors: { ledger: 'sha256:x' } }, { anchors: [] }, { acceptedDuplicates: 'ledger#1' }, { acceptedDuplicates: [{ stream: 'ledger', seq: -1 }] }]) {
    assert.throws(() => checkExport(text, opts), { code: 'VALIDATION' });
  }
  // An empty anchors object (a missing or mistyped anchors file) must not quietly skip the check.
  assert.throws(() => checkExport(text, { anchors: {} }), /anchors: null on purpose/);
  assert.throws(() => checkExport(text, { anchors: { inspector: { seq: 0, fingerprint: 'sha256:0' } } }), /no inspector stream/);
});

test('blob links are found at any depth, also inside lists', async () => {
  const { blobRefs } = await import('../../core/shared/export.js');
  const fp = (c) => `sha256:${c.repeat(64)}`;
  let deep = { z_blob: fp('e') };
  for (let i = 0; i < 200; i++) deep = { n: deep };
  const refs = blobRefs({ items: [{ chain_blob: fp('a') }], a: { x_blob: fp('b') }, s_blob: [fp('c'), { y_blob: fp('d') }, [fp('f')]], deep, plain: [fp('9')] });
  assert.deepEqual([...refs].sort(), [fp('a'), fp('b'), fp('c'), fp('d'), fp('e'), fp('f')]);
});

test('a free-form field that only looks like a blob link can be confirmed and exported', async () => {
  const { ledger, store } = await world();
  const ghost = `sha256:${'ab'.repeat(32)}`;
  const id = (await ledger.buildSnapshot({ now: NOW })).forecasts[0].id;
  await ledger.dispute({ forecastId: id, reason: 'made-up', evidence: { notes: [{ content_blob: ghost }] } }, { author: owner });
  await assert.rejects(exportLines(store, { now: NOW }), /missingBlobsOk/);
  const text = `${(await exportLines(store, { now: NOW, missingBlobsOk: [ghost] })).join('\n')}\n`;
  assert.throws(() => checkExport(text), /not in this export/);
  checkExport(text, { missingBlobsOk: [ghost] });
  const to = fresh();
  await restoreExport(to.store, text, { missingBlobsOk: [ghost] });
  assert.equal((await to.store.read('ledger')).length, (await store.read('ledger')).length);
});
