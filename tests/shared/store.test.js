import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ChainedStore, createMemoryBackend, createFileBackend, recordPath, openStore, serializeRecord } from '../../core/shared/store/index.js';
import { registerFormat, recordFingerprint } from '../../core/shared/envelope.js';
import { fixedClock } from '../../core/shared/time.js';
import { RejectedError, ValidationError, IntegrityViolation } from '../../core/shared/errors.js';
import { fingerprint } from '../../core/shared/fingerprint.js';

registerFormat('test.note', 1, (b) => {
  if (typeof b.text !== 'string') throw new ValidationError('text required');
});

const W = { kind: 'system', id: 'test' };
const FIXED_VECTOR_FP = 'sha256:c7aafcd1430fec2c02591a2f01e3cd9113b197e4409772de903a7f246873188c';
const note = (text, extra = {}) => () => ({ format: 'test.note', version: 1, body: { text }, writer: W, ...extra });

async function tmp() {
  return mkdtemp(path.join(tmpdir(), 'itest-'));
}

for (const kind of ['memory', 'files']) {
  test(`${kind}: append chains records and reads them back`, async (t) => {
    const dir = kind === 'files' ? await tmp() : null;
    t.after(() => dir && rm(dir, { recursive: true, force: true }));
    const store = new ChainedStore(kind === 'memory' ? createMemoryBackend() : createFileBackend({ dir }), { clock: fixedClock('2026-01-05T15:15:00Z') });
    const a = await store.append('notes', note('one'), { requestId: 'r1' });
    const b = await store.append('notes', note('two'), { requestId: 'r2' });
    assert.equal(a.created, true);
    assert.equal(a.record.seq, 0);
    assert.equal(a.record.prev, null);
    assert.equal(b.record.seq, 1);
    assert.equal(b.record.prev, a.record.fingerprint);
    assert.equal(b.record.written_at, '2026-01-05T15:15:00.000Z');
    assert.equal(recordFingerprint(b.record), b.record.fingerprint);
    // Fresh store over the same files reads the same records.
    const again = new ChainedStore(store.backend);
    const recs = await again.read('notes');
    assert.deepEqual(recs.map((r) => r.body.text), ['one', 'two']);
    assert.deepEqual(await again.verifyChain('notes'), { ok: true, stream: 'notes', count: 2, head: { seq: 1, fingerprint: b.record.fingerprint }, problems: [], warnings: [] });
    assert.deepEqual(await store.streams(), ['notes']);
  });

  test(`${kind}: the same request sent three times is saved once (DL07)`, async (t) => {
    const dir = kind === 'files' ? await tmp() : null;
    t.after(() => dir && rm(dir, { recursive: true, force: true }));
    const store = new ChainedStore(kind === 'memory' ? createMemoryBackend() : createFileBackend({ dir }));
    const results = await Promise.all([1, 2, 3].map(() => store.append('notes', note('same'), { requestId: 'once' })));
    assert.equal(results.filter((r) => r.created).length, 1);
    assert.equal(new Set(results.map((r) => r.record.fingerprint)).size, 1);
    // A second store instance (another process) racing on the same files.
    const other = new ChainedStore(store.backend);
    const r4 = await other.append('notes', note('same'), { requestId: 'once' });
    assert.equal(r4.created, false);
    assert.equal((await store.read('notes', { fresh: true })).length, 1);
  });

  test(`${kind}: concurrent writers from separate store instances never fork the chain`, async (t) => {
    const dir = kind === 'files' ? await tmp() : null;
    t.after(() => dir && rm(dir, { recursive: true, force: true }));
    const backend = kind === 'memory' ? createMemoryBackend() : createFileBackend({ dir });
    const writers = [0, 1, 2, 3].map(() => new ChainedStore(backend));
    await Promise.all(writers.flatMap((s, w) => [0, 1, 2, 3, 4].map((i) => s.append('notes', note(`w${w}-${i}`), { requestId: `w${w}-${i}` }))));
    const v = await new ChainedStore(backend).verifyChain('notes');
    assert.equal(v.ok, true, JSON.stringify(v.problems));
    assert.equal(v.count, 20);
  });
}

test('rules run against the fresh state on every attempt (exactly one of two racing writes wins)', async () => {
  const backend = createMemoryBackend();
  const s1 = new ChainedStore(backend);
  const s2 = new ChainedStore(backend);
  await s1.append('notes', note('base'), { requestId: 'base' });
  // Each writer refuses to write if any 'claim' record already exists.
  const claim = (who) => (view) => {
    if (view.records.some((r) => r.body.text.startsWith('claim'))) throw new RejectedError('TAKEN', 'already claimed');
    return { format: 'test.note', version: 1, body: { text: `claim by ${who}` }, writer: W, request_id: `claim-${who}` };
  };
  const res = await Promise.allSettled([s1.append('notes', claim('a')), s2.append('notes', claim('b'))]);
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(res.filter((r) => r.status === 'rejected' && r.reason.code === 'TAKEN').length, 1);
});

test('chain check names a deleted record, an edited record, and (given an anchored head) a truncated tail (DL07)', async () => {
  const backend = createMemoryBackend();
  const store = new ChainedStore(backend);
  for (let i = 0; i < 5; i++) await store.append('notes', note(`n${i}`), { requestId: `n${i}` });
  const head = await store.head('notes');

  backend._delete(recordPath('notes', 2));
  let v = await store.verifyChain('notes');
  assert.equal(v.ok, false);
  assert.deepEqual(v.problems.map((p) => [p.seq, p.kind]), [[2, 'gap']]);
  await assert.rejects(store.read('notes', { fresh: true }), IntegrityViolation);

  const b2 = createMemoryBackend();
  const s2 = new ChainedStore(b2);
  for (let i = 0; i < 3; i++) await s2.append('notes', note(`n${i}`), { requestId: `n${i}` });
  const rec = JSON.parse(await b2.readText(recordPath('notes', 1)));
  rec.body.text = 'edited later';
  b2._overwrite(recordPath('notes', 1), JSON.stringify(rec));
  v = await s2.verifyChain('notes');
  assert.deepEqual(v.problems.map((p) => [p.seq, p.kind]), [[1, 'bad_fingerprint']]);
  // Edited AND re-fingerprinted: the next record's prev no longer matches.
  rec.fingerprint = recordFingerprint(rec);
  b2._overwrite(recordPath('notes', 1), serializeRecord(rec));
  v = await s2.verifyChain('notes');
  assert.deepEqual(v.problems.map((p) => [p.seq, p.kind]), [[2, 'bad_prev']]);

  const b3 = createMemoryBackend();
  const s3 = new ChainedStore(b3);
  for (let i = 0; i < 3; i++) await s3.append('notes', note(`n${i}`), { requestId: `n${i}` });
  const h3 = await s3.head('notes');
  b3._delete(recordPath('notes', 2));
  v = await s3.verifyChain('notes', { expectHead: h3 });
  assert.deepEqual(v.problems.map((p) => [p.seq, p.kind]), [[2, 'truncated']]);
  assert.ok(head);
});

test('a file with duplicate keys or extra fields is rejected', async () => {
  const backend = createMemoryBackend();
  const store = new ChainedStore(backend);
  await store.append('notes', note('x'), { requestId: 'x' });
  const text = await backend.readText(recordPath('notes', 0));
  backend._overwrite(recordPath('notes', 0), text.replace('{"body":', '{"body":{"text":"a"},"body":'));
  const v = await store.verifyChain('notes');
  assert.equal(v.problems[0].kind, 'unreadable');
});

test('unknown formats and bad writers are refused before writing', async () => {
  const store = new ChainedStore(createMemoryBackend());
  await assert.rejects(store.append('notes', () => ({ format: 'test.unknown', version: 1, body: {}, writer: W }), { requestId: 'a' }), /unknown format/);
  await assert.rejects(store.append('notes', () => ({ format: 'test.note', version: 1, body: { text: 'x' }, writer: { kind: 'nobody', id: 'x' } }), { requestId: 'b' }), /writer.kind/);
  await assert.rejects(store.append('Bad Stream', note('x'), { requestId: 'c' }), /stream/);
  assert.equal((await store.read('notes')).length, 0);
});

test('files: an interrupted write leaves no record file (PI06 storage part)', async (t) => {
  const dir = await tmp();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const backend = createFileBackend({ dir });
  // Simulate a crash after the temp file is written but before link(): a stray temp file.
  const shard = path.join(dir, 'streams', 'notes', '00000');
  await (await import('node:fs/promises')).mkdir(shard, { recursive: true });
  await writeFile(path.join(shard, '.tmp-999-abc'), '{"half":');
  const store = new ChainedStore(backend);
  assert.equal((await store.read('notes')).length, 0);
  const r = await store.append('notes', note('after crash'), { requestId: 'once' });
  assert.equal(r.record.seq, 0);
  const again = await store.append('notes', note('after crash'), { requestId: 'once' });
  assert.equal(again.created, false);
  assert.ok((await readdir(shard)).includes('00000000.json'));
});

test('blobs are content-addressed, verified and idempotent', async () => {
  const backend = createMemoryBackend();
  const store = new ChainedStore(backend);
  const value = { b: 2, a: [1, 'x'] };
  const fp = await store.putBlob(value);
  assert.equal(fp, fingerprint(value));
  assert.equal(await store.putBlob({ a: [1, 'x'], b: 2 }), fp);
  assert.deepEqual(await store.getBlob(fp), value);
  const raw = '{"raw" : true}';
  const fpRaw = await store.putBlobBytes(raw);
  assert.equal(await store.getBlobText(fpRaw), raw);
  assert.deepEqual(await store.listBlobs(), [fp, fpRaw].sort());
  assert.equal(await store.getBlob(`sha256:${'0'.repeat(64)}`), null);
});

test('restore copies exact records, twice without duplicates, only into empty streams', async () => {
  const src = new ChainedStore(createMemoryBackend());
  for (let i = 0; i < 3; i++) await src.append('notes', note(`n${i}`), { requestId: `n${i}` });
  const records = await src.read('notes');
  const dst = new ChainedStore(createMemoryBackend());
  const r1 = await dst.beginRestore();
  for (const r of records) assert.equal(await r1.importRecord(structuredClone(r)), 'created');
  const r2 = await dst.beginRestore();
  for (const r of records) assert.equal(await r2.importRecord(structuredClone(r)), 'exists');
  assert.deepEqual(await dst.read('notes'), records);
  // A forged record fails its fingerprint check.
  const forged = structuredClone(records[1]);
  forged.body.text = 'forged';
  await assert.rejects(r2.importRecord(forged), IntegrityViolation);
  // A restore can't add to a stream that holds records it didn't match.
  await src.append('notes', note('n3'), { requestId: 'n3' });
  await src.append('notes', note('n4'), { requestId: 'n4' });
  const [extra3, extra4] = (await src.read('notes')).slice(3);
  await dst.append('notes', note('live'), { requestId: 'live' }); // a live writer takes seq 3
  const r3 = await dst.beginRestore();
  await assert.rejects(r3.importRecord(structuredClone(extra3)), (e) => e.code === 'IMPORT_CONFLICT');
  const r4 = await dst.beginRestore();
  await assert.rejects(r4.importRecord(structuredClone(extra4)), (e) => e.code === 'RESTORE_NONEMPTY');
  // An interrupted restore resumes when every record already there matches the export
  // from #0 in order (Round B15 M2, revising A3 F2); skipping ahead does not reopen the stream.
  const partial = new ChainedStore(createMemoryBackend());
  await (await partial.beginRestore()).importRecord(structuredClone(records[0]));
  const skip = await partial.beginRestore();
  await assert.rejects(skip.importRecord(structuredClone(records[1])), (e) => e.code === 'RESTORE_NONEMPTY');
  const again = await partial.beginRestore();
  assert.equal(await again.importRecord(structuredClone(records[0])), 'exists');
  assert.equal(await again.importRecord(structuredClone(records[1])), 'created');
  assert.equal(await again.importRecord(structuredClone(records[2])), 'created');
  // Future-dated records are restored as they are and stay flagged as warnings (Round A6 L5).
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const future = sealRecord({ ...records[0], written_at: '2099-01-01T00:00:00.000Z' });
  const fstore = new ChainedStore(createMemoryBackend());
  assert.equal(await (await fstore.beginRestore()).importRecord(future), 'created');
  assert.deepEqual((await fstore.verifyChain(future.stream)).warnings.map((w) => w.kind), ['time_future']);
  // Out of order is refused.
  const other = new ChainedStore(createMemoryBackend());
  await assert.rejects((await other.beginRestore()).importRecord(structuredClone(records[1])), /next seq is 0/);
});

test('restore refuses unregistered formats and reused request IDs', async () => {
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const dst = new ChainedStore(createMemoryBackend());
  const rs = await dst.beginRestore();
  const base = { stream: 'notes', written_at: '2026-01-01T15:00:00.000Z', writer: W };
  const r0 = sealRecord({ ...base, format: 'test.note', version: 1, seq: 0, prev: null, request_id: 'a', body: { text: 'x' } });
  await rs.importRecord(r0);
  const dup = sealRecord({ ...base, format: 'test.note', version: 1, seq: 1, prev: r0.fingerprint, request_id: 'a', body: { text: 'y' } });
  await assert.rejects(rs.importRecord(dup), (e) => e.code === 'IMPORT_DUPLICATE_REQUEST');
  const unknown = sealRecord({ ...base, format: 'test.unknown', version: 1, seq: 1, prev: r0.fingerprint, request_id: 'b', body: {} });
  await assert.rejects(rs.importRecord(unknown), /unknown format/);
});

test('a second copy of a seq in another shard, or a moved file, is reported (Round A F1)', async () => {
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const backend = createMemoryBackend();
  const store = new ChainedStore(backend);
  for (let i = 0; i < 3; i++) await store.append('notes', note(`n${i}`), { requestId: `n${i}` });
  const recs = await store.read('notes');
  const fork = sealRecord({ ...recs[2], body: { text: 'forked' }, request_id: 'fork' });
  await backend.createExclusive('streams/notes/00001/00000002.json', JSON.stringify(fork));
  let v = await store.verifyChain('notes');
  assert.equal(v.ok, false);
  assert.deepEqual(v.problems.map((p) => p.kind), ['misplaced']);
  await assert.rejects(store.read('notes', { fresh: true }), /stray files/);
  backend._delete('streams/notes/00001/00000002.json');
  await backend.createExclusive('streams/notes/junk.txt', 'x');
  v = await store.verifyChain('notes');
  assert.deepEqual(v.problems.map((p) => p.kind), ['unexpected_file']);
});

test('written_at is the store clock only; records out of time order are flagged (Round B F2)', async () => {
  const clock = fixedClock('2026-12-07T15:15:00Z');
  const backend = createMemoryBackend();
  const store = new ChainedStore(backend, { clock });
  await assert.rejects(store.append('notes', note('x', { written_at: '2020-01-01T00:00:00Z' }), { requestId: 'x' }), /set by the store/);
  await store.append('notes', note('a'), { requestId: 'a' });
  clock.set('2026-12-07T15:14:30Z'); // within tolerance: not flagged
  await store.append('notes', note('c'), { requestId: 'c' });
  clock.set('2026-12-07T14:00:00Z'); // a writer whose clock is an hour behind
  await store.append('notes', note('d'), { requestId: 'd' });
  const v = await store.verifyChain('notes', { now: new Date('2026-12-07T15:20:00Z') });
  // A clock problem is a warning: it is shown, but it doesn't fail the check.
  assert.equal(v.ok, true);
  assert.deepEqual(v.warnings.map((p) => [p.seq, p.kind]), [[2, 'time_backwards']]);
});

test('a retry with a different body is flagged as a mismatch (Round B F5)', async () => {
  const store = new ChainedStore(createMemoryBackend());
  await store.append('notes', note('p=0.62'), { requestId: 'same' });
  const same = await store.append('notes', note('p=0.62'), { requestId: 'same' });
  assert.deepEqual([same.created, same.mismatch], [false, false]);
  const diff = await store.append('notes', note('p=0.99'), { requestId: 'same' });
  assert.deepEqual([diff.created, diff.mismatch], [false, true]);
  assert.equal(diff.record.body.text, 'p=0.62');
});

test('the read cache notices a tampered newest record before appending (Round B F7)', async () => {
  const backend = createMemoryBackend();
  const store = new ChainedStore(backend);
  await store.append('notes', note('a'), { requestId: 'a' });
  await store.append('notes', note('b'), { requestId: 'b' });
  const rec = JSON.parse(await backend.readText(recordPath('notes', 1)));
  rec.body.text = 'changed';
  backend._overwrite(recordPath('notes', 1), JSON.stringify(rec));
  await assert.rejects(store.append('notes', note('c'), { requestId: 'c' }), IntegrityViolation);
});

test('fixed fingerprint vector: canonical form never drifts (Round B F6)', async () => {
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const r = sealRecord({ format: 'test.note', version: 1, stream: 'notes', seq: 0, prev: null, request_id: 'vector-1', written_at: '2026-12-07T15:15:00.000Z', writer: { kind: 'system', id: 'test' }, body: { text: 'é 😀', n: 0.1, list: [3, 2, 1] } });
  // Computed independently: printf '%s' "$canonical" | sha256sum
  assert.equal(
    (await import('../../core/shared/canonical-json.js')).canonicalize({ ...r, fingerprint: undefined }),
    '{"body":{"list":[3,2,1],"n":0.1,"text":"é 😀"},"format":"test.note","prev":null,"request_id":"vector-1","seq":0,"stream":"notes","version":1,"writer":{"id":"test","kind":"system"},"written_at":"2026-12-07T15:15:00.000Z"}',
  );
  assert.equal(r.fingerprint, FIXED_VECTOR_FP);
});

test('files: symbolic links inside the store are refused (Round A F5)', async (t) => {
  const dir = await tmp();
  const outside = await tmp();
  t.after(() => Promise.all([rm(dir, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]));
  const { symlink, mkdir } = await import('node:fs/promises');
  await mkdir(path.join(dir, 'streams'), { recursive: true });
  await symlink(outside, path.join(dir, 'streams', 'notes'));
  const store = new ChainedStore(createFileBackend({ dir }));
  await assert.rejects(store.append('notes', note('x'), { requestId: 'x' }), (e) => e.code === 'SYMLINK');
  assert.deepEqual(await readdir(outside), []);
});

test('openStore builds each type', async (t) => {
  const dir = await tmp();
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal((await openStore({ type: 'memory' })).backend.kind, 'memory');
  assert.equal((await openStore({ type: 'files', dir })).backend.kind, 'files');
  await assert.rejects(openStore({ type: 'nope' }), /unknown store type/);
  assert.ok(unlink);
});

test('verifyAll reports stray regular files and damaged blobs (Round A3 R08, R09)', async () => {
  const backend = createMemoryBackend();
  const store = new ChainedStore(backend);
  await store.append('notes', note('a'), { requestId: 'a' });
  await backend.createExclusive('streams/ledger2', 'x');
  await backend.createExclusive('streams/notes/00009', 'x');
  await backend.createExclusiveBytes(`blobs/sha256/ab/${'ab'.repeat(32)}.gz`, Buffer.from('not gzip'));
  const v = await store.verifyAll();
  assert.deepEqual(v.problems.map((p) => p.kind).sort(), ['bad_blob', 'unexpected_file', 'unexpected_file']);
  await assert.rejects(store.getBlob(`sha256:${'ab'.repeat(32)}`), (e) => e.code === 'INTEGRITY');
});

test('callers cannot disturb the store through what read() and view() return (Round B4 M4)', async () => {
  const store = new ChainedStore(createMemoryBackend());
  for (let i = 0; i < 4; i++) await store.append('notes', note(`n${i}`), { requestId: `n${i}` });
  const recs = await store.read('notes');
  assert.throws(() => recs.reverse());
  const v = await store.view('notes');
  assert.throws(() => v.records.splice(1, 1));
  v.byRequestId.delete('n0');
  assert.deepEqual((await store.read('notes')).map((r) => r.seq), [0, 1, 2, 3]);
  assert.equal((await store.head('notes')).seq, 3);
  const again = await store.append('notes', note('n0'), { requestId: 'n0' });
  assert.equal(again.created, false);
});

test('what is sealed is a plain snapshot of the body (Round C4 L3)', async () => {
  const backend = createMemoryBackend();
  const store = new ChainedStore(backend);
  let n = 0;
  const body = { get text() { return `call ${n++}`; }, gone: undefined };
  const r = await store.append('notes', () => ({ format: 'test.note', version: 1, body, writer: W }), { requestId: 'g' });
  assert.deepEqual(Object.keys(r.record.body), ['text']);
  const fresh = new ChainedStore(backend);
  assert.equal((await fresh.verifyChain('notes')).ok, true);
  assert.equal((await fresh.read('notes'))[0].body.text, r.record.body.text);
});

test('OS junk files never block reads or writes, and are reported as warnings (Round A4 L4, B4 L7)', async () => {
  const backend = createMemoryBackend();
  const store = new ChainedStore(backend);
  await store.append('notes', note('a'), { requestId: 'a' });
  backend.files.set('streams/notes/00000/.DS_Store', Buffer.from('x'));
  backend.files.set('streams/.DS_Store', Buffer.from('x'));
  const fresh = new ChainedStore(backend);
  assert.equal((await fresh.read('notes')).length, 1);
  await fresh.append('notes', note('b'), { requestId: 'b' });
  const v = await fresh.verifyAll({ anchors: { notes: await fresh.head('notes') } });
  assert.equal(v.ok, true, JSON.stringify(v.problems));
  assert.deepEqual(v.warnings.map((w) => w.kind), ['os_junk', 'os_junk']);
});

test('record files must match canonical form byte for byte (Round C4 L2)', async () => {
  const backend = createMemoryBackend();
  const store = new ChainedStore(backend);
  await store.append('notes', note('caf\uFFFD'), { requestId: 'a' });
  const p = 'streams/notes/00000/00000000.json';
  const bytes = backend.files.get(p);
  const i = bytes.indexOf(Buffer.from([0xef, 0xbf, 0xbd]));
  assert.ok(i > 0);
  backend.files.set(p, Buffer.concat([bytes.subarray(0, i), Buffer.from([0xff]), bytes.subarray(i + 3)]));
  const v = await new ChainedStore(backend).verifyChain('notes');
  assert.deepEqual(v.problems.map((x) => x.kind), ['non_canonical']);
});

test('a damaged blob already in place is not accepted as a new save; stray blob entries are reported (Round C4 L5, A4 L3)', async () => {
  const backend = createMemoryBackend();
  const store = new ChainedStore(backend);
  const fp = await store.putBlob({ a: 1 });
  const p = `blobs/sha256/${fp.slice(7, 9)}/${fp.slice(7)}.gz`;
  backend.files.set(p, Buffer.from('not gzip'));
  await assert.rejects(store.putBlob({ a: 1 }), (e) => e.code === 'INTEGRITY');
  const b2 = createMemoryBackend();
  b2.files.set('blobs/sha256/ab', Buffer.from('a file where a folder should be'));
  const v = await new ChainedStore(b2).verifyAll({});
  assert.deepEqual(v.problems.map((x) => x.kind), ['unexpected_file']);
});

test('restore copies chains with clock warnings as they are; damaged record files read as integrity errors (Round B5 M6, L7)', async () => {
  const clock = fixedClock('2026-12-07T15:00:00Z');
  const src = new ChainedStore(createMemoryBackend(), { clock });
  await src.append('notes', note('a'), { requestId: 'a' });
  clock.set('2026-12-07T14:00:00Z'); // a slow clock
  await src.append('notes', note('b'), { requestId: 'b' });
  clock.set('2026-12-07T15:05:00Z');
  const dst = new ChainedStore(createMemoryBackend(), { clock });
  const r = await dst.beginRestore();
  for (const rec of await src.read('notes')) assert.equal(await r.importRecord(structuredClone(rec)), 'created');
  assert.deepEqual((await dst.verifyChain('notes')).warnings.map((w) => w.kind), ['time_backwards']);
  const backend = createMemoryBackend();
  const s = new ChainedStore(backend);
  await s.append('notes', note('a'), { requestId: 'a' });
  backend._overwrite('streams/notes/00000/00000000.json', '{"trunc');
  await assert.rejects(new ChainedStore(backend).read('notes'), (e) => e.code === 'INTEGRITY');
});
