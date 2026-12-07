// The data-repository backend: two checkouts of one remote writing at once,
// as Arm A and Arm B do at the reference time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ChainedStore, createGitBackend, createMemoryBackend, createFileBackend, openStore, recordPath, serializeRecord } from '../../core/shared/store/index.js';
const recordPathOf = (r) => recordPath(r.stream, r.seq);
const serializeRecordOf = (r) => serializeRecord(r);
import { registerFormat } from '../../core/shared/envelope.js';
import { ValidationError } from '../../core/shared/errors.js';

registerFormat('test.note', 1, (b) => {
  if (typeof b.text !== 'string') throw new ValidationError('text required');
});
const W = { kind: 'system', id: 'test' };
const note = (text) => () => ({ format: 'test.note', version: 1, body: { text }, writer: W });
const author = { name: 'Integrity Test', email: 'test@example.invalid' };

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e.invalid' } }).trim();
}

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'igit-'));
  const remote = path.join(root, 'remote.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  const seed = path.join(root, 'seed');
  git(root, 'clone', '-q', remote, seed);
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(seed, 'push', '-q', 'origin', 'HEAD:main');
  const clone = (name) => {
    const d = path.join(root, name);
    git(root, 'clone', '-q', remote, d);
    return d;
  };
  return { root, remote, clone };
}

test('git: each append is a pushed commit; concurrent checkouts never fork the chain', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const a = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  const b = new ChainedStore(createGitBackend({ dir: clone('b'), author }));
  await a.backend.sync();
  await b.backend.sync();

  const blobFp = await a.putBlob({ response: 'raw tool output' });
  const jobs = [];
  for (let i = 0; i < 6; i++) {
    jobs.push(a.append('ledger', note(`a${i}`), { requestId: `a${i}` }));
    jobs.push(b.append('ledger', note(`b${i}`), { requestId: `b${i}` }));
  }
  await Promise.all(jobs);
  // A retry of an already-saved request from the other checkout is not duplicated.
  await b.sync();
  assert.equal((await b.append('ledger', note('a0'), { requestId: 'a0' })).created, false);

  const c = new ChainedStore(createGitBackend({ dir: clone('c'), author }));
  const v = await c.verifyChain('ledger');
  assert.equal(v.ok, true, JSON.stringify(v.problems));
  assert.equal(v.count, 12);
  assert.deepEqual(await c.getBlob(blobFp), { response: 'raw tool output' });
  // Every record arrived as its own commit, plus the blob commit and init.
  const log = git(path.join(root, 'c'), 'log', '--oneline').split('\n');
  assert.equal(log.length, 14);
});

const noteW = (who) => () => ({ format: 'test.note', version: 1, body: { text: who }, writer: { kind: 'system', id: who } });

test('git: a retry after a failed push never reports an unsaved record as saved (Round A F2)', { timeout: 120000 }, async (t) => {
  const { root, remote, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { renameSync } = await import('node:fs');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  const B = new ChainedStore(createGitBackend({ dir: clone('b'), author }));
  await A.append('x', noteW('a0'), { requestId: 'a0' });
  await B.sync();
  renameSync(remote, `${remote}.off`); // B's push fails: remote unreachable
  await assert.rejects(B.append('x', noteW('b-important'), { requestId: 'b-important' }), (e) => e.code === 'GIT');
  renameSync(`${remote}.off`, remote);
  await A.append('x', noteW('a1'), { requestId: 'a1' }); // A takes seq 1 on the remote
  const r = await B.append('x', noteW('b-important'), { requestId: 'b-important' });
  assert.equal(r.record.seq, 2);
  const V = new ChainedStore(createGitBackend({ dir: clone('v'), author }));
  assert.deepEqual((await V.read('x')).map((x) => x.request_id), ['a0', 'a1', 'b-important']);
});

test('git: rewritten or edited history is refused on sync and found by verifyHistory (Round B F1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { readFileSync, writeFileSync } = await import('node:fs');
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const { recordPath, serializeRecord } = await import('../../core/shared/store/index.js');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  for (let i = 0; i < 3; i++) await A.append('x', noteW(`a${i}`), { requestId: `a${i}` });
  const anchors = await A.anchors();

  // An operator edits the newest record, re-seals it, and pushes an ordinary
  // fast-forward commit (no force-push needed).
  const evil = clone('evil');
  const p = path.join(evil, ...recordPath('x', 2).split('/'));
  const rec = JSON.parse(readFileSync(p, 'utf8'));
  writeFileSync(p, serializeRecord(sealRecord({ ...rec, body: { text: 'rewritten' } })));
  git(evil, 'commit', '-qam', 'innocent looking commit');
  git(evil, 'push', '-q', 'origin', 'HEAD:main');

  // The chain alone still verifies (the newest record has no successor)...
  const fresh = new ChainedStore(createGitBackend({ dir: clone('fresh'), author, push: false }));
  assert.equal((await fresh.verifyChain('x')).ok, true);
  // ...but the anchors kept outside the repo and the git history both catch it.
  const all = await fresh.verifyAll({ anchors });
  assert.equal(all.ok, false);
  assert.deepEqual(all.problems.map((x) => x.kind).sort(), ['head_mismatch', 'history_changed']);
  // An existing writer refuses to take the change and stops writing.
  await assert.rejects(A.sync(), /change or delete stored records/);
  await assert.rejects(A.append('x', noteW('a3'), { requestId: 'a3' }), /change or delete stored records/);
});

test('git: force-pushed history is refused on sync', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  for (let i = 0; i < 2; i++) await A.append('x', noteW(`a${i}`), { requestId: `a${i}` });
  const evil = clone('evil');
  git(evil, 'reset', '-q', '--hard', 'HEAD~1');
  git(evil, 'push', '-q', '--force', 'origin', 'HEAD:main');
  await assert.rejects(A.sync(), /was rewritten/);
});

test('git: concurrent writers really do race (the lost-race path runs)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  let conflicts = 0;
  const mk = (n) => {
    const b = createGitBackend({ dir: clone(n), author });
    const write = b.writeRecord;
    b.writeRecord = async (...a) => {
      try {
        return await write(...a);
      } catch (e) {
        conflicts++;
        throw e;
      }
    };
    return new ChainedStore(b);
  };
  const stores = ['a', 'b', 'c'].map(mk);
  await Promise.all(stores.flatMap((s, w) => [0, 1, 2, 3].map((i) => s.append('x', noteW(`${w}-${i}`), { requestId: `${w}-${i}` }))));
  assert.ok(conflicts > 0, 'expected at least one lost race');
  const v = await new ChainedStore(createGitBackend({ dir: clone('v'), author })).verifyAll();
  assert.equal(v.ok, true, JSON.stringify(v.problems));
  assert.equal(v.streams[0].count, 12);
});

test('git: hooks never run, and a failed commit leaves no unpublished record and no gap (Round A2 F1, A4 M1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, chmodSync, existsSync } = await import('node:fs');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  await A.append('x', noteW('a0'), { requestId: 'a0' });
  // Git hooks never run (a failing pre-commit hook changes nothing)...
  const hook = path.join(dirA, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho "hook says no" >&2; exit 1\n');
  chmodSync(hook, 0o755);
  // ...a commit that cannot run (here: git's index lock is a directory nobody can clear) leaves nothing behind...
  const { mkdirSync, rmdirSync, utimesSync } = await import('node:fs');
  const indexLock = path.join(dirA, '.git', 'index.lock');
  mkdirSync(indexLock);
  await assert.rejects(A.append('x', noteW('a1'), { requestId: 'a1' }), (e) => /index\.lock/.test(e.message));
  assert.equal(existsSync(path.join(dirA, 'streams/x/00000/00000001.json')), false);
  rmdirSync(indexLock);
  // ...and an abandoned index.lock left by a killed git command is cleared, not a wedge (Round C7 H1, B7 M1).
  writeFileSync(indexLock, '');
  const old = new Date(Date.now() - 60_000);
  utimesSync(indexLock, old, old);
  const r = await A.append('x', noteW('a1'), { requestId: 'a1' });
  assert.equal(r.created, true);
  await A.append('x', noteW('a2'), { requestId: 'a2' });
  const V = new ChainedStore(createGitBackend({ dir: clone('v'), author }));
  assert.deepEqual((await V.read('x')).map((x) => x.request_id), ['a0', 'a1', 'a2']);
});

test('git: a record left uncommitted by a crash is removed, never reported as saved', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { serializeRecord, recordPath } = await import('../../core/shared/store/index.js');
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  const r0 = (await A.append('x', noteW('a0'), { requestId: 'a0' })).record;
  // Simulate a crash between creating seq 1 and committing it.
  const orphan = sealRecord({ ...r0, seq: 1, prev: r0.fingerprint, request_id: 'crashed', written_at: new Date().toISOString() });
  mkdirSync(path.join(dirA, 'streams/x/00000'), { recursive: true });
  writeFileSync(path.join(dirA, ...recordPath('x', 1).split('/')), serializeRecord(orphan));
  const A2 = new ChainedStore(createGitBackend({ dir: dirA, author }));
  const retry = await A2.append('x', noteW('crashed'), { requestId: 'crashed' });
  assert.equal(retry.created, true); // rebuilt and published, not "already saved"
  const V = new ChainedStore(createGitBackend({ dir: clone('v'), author }));
  assert.deepEqual((await V.read('x')).map((x) => x.request_id), ['a0', 'crashed']);
  assert.equal((await V.verifyAll()).ok, true);
});

test('git: an edit hidden in a merge commit is caught by sync and by verifyAll (Round A2 F2, Round B2 F1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { readFileSync, writeFileSync } = await import('node:fs');
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const { recordPath, serializeRecord } = await import('../../core/shared/store/index.js');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  for (let i = 0; i < 3; i++) await A.append('x', noteW(`a${i}`), { requestId: `a${i}` });
  const evil = clone('evil');
  git(evil, 'checkout', '-q', '-b', 'side');
  git(evil, 'commit', '-q', '--allow-empty', '-m', 'side');
  git(evil, 'checkout', '-q', 'main');
  git(evil, 'merge', '-q', '--no-ff', '--no-commit', 'side');
  const p = path.join(evil, ...recordPath('x', 2).split('/'));
  const rec = JSON.parse(readFileSync(p, 'utf8'));
  writeFileSync(p, serializeRecord(sealRecord({ ...rec, body: { text: 'rewritten in a merge' } })));
  git(evil, 'add', '-A');
  git(evil, 'commit', '-q', '-m', 'Merge branch side');
  git(evil, 'push', '-q', 'origin', 'HEAD:main');
  const fresh = new ChainedStore(createGitBackend({ dir: clone('fresh'), author, offline: true }));
  const all = await fresh.verifyAll();
  assert.equal(all.ok, false);
  assert.ok(all.problems.some((x) => x.kind === 'history_changed'));
  assert.ok(all.problems.some((x) => x.kind === 'merge_commit'));
  await assert.rejects(A.sync(), /change or delete stored records|merge commits/);
});

test('git: one process writing two streams at once, plus blobs, gets no spurious errors (Round A2 F3)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  const B = new ChainedStore(createGitBackend({ dir: clone('b'), author }));
  const jobs = [];
  for (let i = 0; i < 5; i++) {
    jobs.push(A.putBlob({ i }).then(() => A.append('ledger', noteW(`l${i}`), { requestId: `l${i}` })));
    jobs.push(A.append('inspector', noteW(`o${i}`), { requestId: `o${i}` }));
    jobs.push(B.append('ledger', noteW(`b${i}`), { requestId: `b${i}` }));
  }
  await Promise.all(jobs);
  const V = new ChainedStore(createGitBackend({ dir: clone('v'), author }));
  const all = await V.verifyAll();
  assert.equal(all.ok, true, JSON.stringify(all.problems));
  assert.deepEqual(all.streams.map((s) => [s.stream, s.count]), [['inspector', 5], ['ledger', 10]]);
  for (let i = 0; i < 5; i++) assert.deepEqual(await V.getBlob((await import('../../core/shared/fingerprint.js')).fingerprint({ i })), { i });
});

test('git: a blob orphaned by a crash is published when it is saved again (Round B2 F5)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { blobPath } = await import('../../core/shared/store/index.js');
  const { fingerprint } = await import('../../core/shared/fingerprint.js');
  const { gzipSync } = await import('node:zlib');
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const { canonicalize } = await import('../../core/shared/canonical-json.js');
  const dirA = clone('a');
  const value = { response: 'evidence' };
  const p = path.join(dirA, ...blobPath(fingerprint(value)).split('/'));
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, gzipSync(canonicalize(value))); // left behind, never committed
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  const fp = await A.putBlob(value);
  await A.append('x', noteW('cites blob'), { requestId: 'c' });
  const V = new ChainedStore(createGitBackend({ dir: clone('v'), author }));
  assert.deepEqual(await V.getBlob(fp), value);
});

test('git: read-only checkouts still fetch; offline ones do not (Round B2 F7)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('x', noteW('a0'), { requestId: 'a0' });
  const ro = new ChainedStore(createGitBackend({ dir: clone('ro'), author, push: false }));
  const off = new ChainedStore(createGitBackend({ dir: clone('off'), author, offline: true }));
  await A.append('x', noteW('a1'), { requestId: 'a1' });
  await ro.sync();
  await off.sync();
  assert.equal((await ro.read('x')).length, 2);
  assert.equal((await off.read('x')).length, 1);
});

test('git: a refused push and an unreachable remote give clear errors (Round C F1, F2)', { timeout: 120000 }, async (t) => {
  const { root, remote, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, chmodSync } = await import('node:fs');
  const hook = path.join(remote, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\necho "GH006: Protected branch update failed" >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await assert.rejects(A.append('x', noteW('a0'), { requestId: 'a0' }), (e) => e.code === 'GIT' && /not a race/.test(e.message) && /GH006/.test(e.message));
  const dead = clone('dead');
  git(dead, 'remote', 'set-url', 'origin', path.join(root, 'nowhere.git'));
  await assert.rejects(new ChainedStore(createGitBackend({ dir: dead, author })).sync(), (e) => e.code === 'GIT' && /fetch/.test(e.message));
});

test('git: the first write to an empty data repository creates its branch', { timeout: 120000 }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'igit-empty-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'clone', '-q', remote, 'a');
  const A = new ChainedStore(createGitBackend({ dir: path.join(root, 'a'), author }));
  await A.sync();
  await A.append('x', noteW('first'), { requestId: 'first' });
  git(root, 'clone', '-q', remote, 'v');
  assert.equal((await new ChainedStore(createGitBackend({ dir: path.join(root, 'v'), author })).read('x')).length, 1);
});

test('git: several processes sharing one checkout lose nothing (Round A3 F1)', { timeout: 240000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const worker = fileURLToPath(new URL('../fixtures/git-append-worker.mjs', import.meta.url));
  const shared = clone('shared');
  const other = new ChainedStore(createGitBackend({ dir: clone('other'), author }));
  const runWorker = (id) =>
    new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [worker, shared, id, '4'], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      p.stderr.on('data', (d) => (err += d));
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(err))));
    });
  await Promise.all([...['p', 'q', 'r', 's'].map(runWorker), ...[0, 1, 2, 3].map((i) => other.append('x', noteW(`o${i}`), { requestId: `o${i}` }))]);
  const V = new ChainedStore(createGitBackend({ dir: clone('v'), author }));
  const all = await V.verifyAll();
  assert.equal(all.ok, true, JSON.stringify(all.problems));
  assert.equal(all.streams[0].count, 20);
});

test('git: a checkout cloned while the repository was empty opens after another job pushed first (Round C3 F1)', { timeout: 120000 }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'igit-unborn-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'clone', '-q', remote, 'a');
  git(root, 'clone', '-q', remote, 'b');
  const A = new ChainedStore(createGitBackend({ dir: path.join(root, 'a'), author }));
  await A.append('x', noteW('a0'), { requestId: 'a0' });
  const B = new ChainedStore(createGitBackend({ dir: path.join(root, 'b'), author }));
  await B.sync();
  await B.append('x', noteW('b0'), { requestId: 'b0' });
  assert.deepEqual((await B.read('x')).map((r) => r.request_id), ['a0', 'b0']);
});

test('git: a branch name the remote does not have is refused, not silently created (Round C3 F2)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const S = new ChainedStore(createGitBackend({ dir: clone('a'), author, branch: 'mian' }));
  await assert.rejects(S.sync(), /branch "mian" does not exist/);
});

test('git: an incoming batch that adds then edits a record is refused (Round A3 F3)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { readFileSync, writeFileSync } = await import('node:fs');
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const { recordPath, serializeRecord } = await import('../../core/shared/store/index.js');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('x', noteW('a0'), { requestId: 'a0' });
  const evilDir = clone('evil');
  const E = new ChainedStore(createGitBackend({ dir: evilDir, author, push: false }));
  await E.append('x', noteW('e1'), { requestId: 'e1' });
  const p = path.join(evilDir, ...recordPath('x', 1).split('/'));
  const rec = JSON.parse(readFileSync(p, 'utf8'));
  writeFileSync(p, serializeRecord(sealRecord({ ...rec, body: { text: 'edited before anyone fetched' } })));
  git(evilDir, 'commit', '-qam', 'tweak');
  git(evilDir, 'push', '-q', 'origin', 'HEAD:main');
  await assert.rejects(A.sync(), /change or delete stored records/);
});

test('git: record files hidden by ignore rules are still reported and cleaned (Round B3 F1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, mkdirSync, appendFileSync } = await import('node:fs');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  const r0 = (await A.append('x', noteW('a0'), { requestId: 'a0' })).record;
  appendFileSync(path.join(dirA, '.git', 'info', 'exclude'), 'streams/x/00000/00000001.json\n');
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const { recordPath, serializeRecord } = await import('../../core/shared/store/index.js');
  const fake = sealRecord({ ...r0, seq: 1, prev: r0.fingerprint, request_id: 'fake' });
  mkdirSync(path.join(dirA, 'streams/x/00000'), { recursive: true });
  writeFileSync(path.join(dirA, ...recordPath('x', 1).split('/')), serializeRecord(fake));
  const offline = new ChainedStore(createGitBackend({ dir: dirA, author, offline: true }));
  const v = await offline.verifyAll();
  assert.ok(v.problems.some((p) => p.kind === 'uncommitted'), JSON.stringify(v.problems));
  // A writer removes it (never published) and writes the real seq 1.
  const r = await A.append('x', noteW('a1'), { requestId: 'a1' });
  assert.equal(r.record.seq, 1);
  assert.equal(r.record.request_id, 'a1');
});

test('git: line-ending settings in the machine config cannot change stored bytes (Round A4 M1, B4 L1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('x', noteW('a0'), { requestId: 'a0' });
  const dirB = clone('b');
  git(dirB, 'config', 'core.autocrlf', 'true');
  git(dirB, 'config', 'core.eol', 'crlf');
  const B = new ChainedStore(createGitBackend({ dir: dirB, author }));
  await B.sync();
  await A.append('x', noteW('a1'), { requestId: 'a1' });
  await B.append('x', noteW('b2'), { requestId: 'b2' });
  assert.deepEqual((await B.read('x')).map((r) => r.request_id), ['a0', 'a1', 'b2']);
  const v = await B.verifyAll({});
  assert.equal(v.ok, true, JSON.stringify(v.problems));
});

test('git: incoming git attribute files are refused (Round A4 M1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('x', noteW('a0'), { requestId: 'a0' });
  const evil = clone('evil');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(path.join(evil, '.gitattributes'), 'streams/** merge=union\n');
  git(evil, 'add', '.gitattributes');
  git(evil, 'commit', '-q', '-m', 'attributes');
  git(evil, 'push', '-q', 'origin', 'HEAD:main');
  await assert.rejects(A.sync(), (e) => e.details?.reason === 'GIT_ATTRIBUTES');
  const v = await new ChainedStore(createGitBackend({ dir: evil, author, offline: true })).verifyAll({});
  assert.ok(v.problems.some((p) => p.kind === 'git_attributes'));
});

test('git: a fetch by another tool cannot slip edited history past the check (Round A4 M2)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { readFileSync, writeFileSync } = await import('node:fs');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  await A.append('x', noteW('a0'), { requestId: 'a0' });
  await A.append('x', noteW('a1'), { requestId: 'a1' });
  const evil = clone('evil');
  const f = path.join(evil, 'streams/x/00000/00000001.json');
  writeFileSync(f, readFileSync(f, 'utf8').replace('"a1"', '"zz"'));
  git(evil, 'commit', '-q', '-am', 'edit');
  git(evil, 'push', '-q', 'origin', 'HEAD:main');
  git(dirA, 'fetch', '-q', 'origin'); // an IDE's auto-fetch
  await assert.rejects(A.sync(), (e) => e.details?.reason === 'RECORD_MODIFIED');
});

test('git: a record must chain to the committed copy of the record before it (Round A4 M3)', { timeout: 120000 }, async (t) => {
  const { root, remote } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const empty = path.join(root, 'empty.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', empty);
  const dir = path.join(root, 'e');
  git(root, 'clone', '-q', empty, dir);
  const b = createGitBackend({ dir, author });
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const { serializeRecord } = await import('../../core/shared/store/index.js');
  const r1 = sealRecord({ format: 'test.note', version: 1, stream: 'x', seq: 1, prev: `sha256:${'0'.repeat(64)}`, request_id: 'r1', written_at: '2026-12-07T15:00:00.000Z', writer: W, body: { text: 'x' } });
  // Unborn HEAD: there is no committed #0, so #1 is refused.
  await assert.rejects(b.writeRecord('streams/x/00000/00000001.json', serializeRecord(r1), 'x#1'), (e) => e.code === 'CONFLICT');
  void remote;
});

test('git: a push refused for a reason other than a race withdraws the record, so no later write publishes it (Round B4 M3)', { timeout: 120000 }, async (t) => {
  const { root, remote, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  await A.append('x', noteW('a0'), { requestId: 'a0' });
  git(remote, 'config', 'receive.maxInputSize', '10');
  await assert.rejects(A.append('x', noteW('late'), { requestId: 'late' }), (e) => e.code === 'GIT' && /withdrawn/.test(e.message));
  git(remote, 'config', '--unset', 'receive.maxInputSize');
  await A.append('y', noteW('other'), { requestId: 'other' });
  const V = new ChainedStore(createGitBackend({ dir: clone('v'), author }));
  assert.deepEqual((await V.read('x')).map((r) => r.request_id), ['a0']);
  assert.deepEqual((await V.read('y')).map((r) => r.request_id), ['other']);
  // Retrying the failed write saves it fresh.
  const again = await A.append('x', noteW('late'), { requestId: 'late' });
  assert.equal(again.created, true);
});

test('git: a blob left untracked by a crash is kept and committed at the next sync (Round C4 M2, B4 M2)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  const fp = await A.putBlob({ raw: 'response' }); // then the process dies
  const B = new ChainedStore(createGitBackend({ dir: clone('b'), author }));
  await B.putBlob({ raw: 'response' });
  await B.flush();
  const A2 = await openStore({ type: 'git', dir: dirA, author });
  await A2.append('x', noteW('a0'), { requestId: 'a0' });
  const v = await A2.verifyAll({});
  assert.equal(v.ok, true, JSON.stringify(v.problems));
  assert.deepEqual(await A2.getBlob(fp), { raw: 'response' });
});

test('git: writing from a different local branch is refused (Round A4 L1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = clone('a');
  git(dir, 'checkout', '-q', '-b', 'experiment');
  const A = new ChainedStore(createGitBackend({ dir, author }));
  await assert.rejects(A.append('x', noteW('a0'), { requestId: 'a0' }), /not "main"/);
});

test('git: a published record missing from the working tree is restored, never written over (Round A5 H1, B5 H1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { unlinkSync } = await import('node:fs');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  for (const r of ['r0', 'r1', 'r2']) await A.append('x', noteW(r), { requestId: r });
  unlinkSync(path.join(dirA, 'streams/x/00000/00000002.json'));
  // The same process carries on: the write never replaces #2.
  const r3 = await A.append('x', noteW('r3'), { requestId: 'r3' });
  assert.equal(r3.record.seq, 3);
  // A new process opening the checkout gets the file back.
  unlinkSync(path.join(dirA, 'streams/x/00000/00000001.json'));
  const A2 = await openStore({ type: 'git', dir: dirA, author });
  await A2.append('x', noteW('r4'), { requestId: 'r4' });
  const V = new ChainedStore(createGitBackend({ dir: clone('v'), author }));
  assert.deepEqual((await V.read('x')).map((r) => r.request_id), ['r0', 'r1', 'r2', 'r3', 'r4']);
  assert.equal((await V.verifyAll({})).ok, true);
});

test('git: local commits that break the rules are refused before they are pushed (Round A5 H1, B5 M3)', { timeout: 120000 }, async (t) => {
  const { root, remote, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { readFileSync, writeFileSync } = await import('node:fs');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  await A.append('x', noteW('a0'), { requestId: 'a0' });
  const before = git(remote, 'rev-parse', 'main');
  const f = path.join(dirA, 'streams/x/00000/00000000.json');
  writeFileSync(f, readFileSync(f, 'utf8').replace('"a0"', '"zz"'));
  git(dirA, 'commit', '-q', '-am', 'hand edit');
  await assert.rejects(A.append('y', noteW('other'), { requestId: 'o' }), (e) => e.details?.reason === 'RECORD_MODIFIED');
  assert.equal(git(remote, 'rev-parse', 'main'), before);
});

test('git: flush and retries refuse to push from another local branch (Round A5 M1)', { timeout: 120000 }, async (t) => {
  const { root, remote, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync } = await import('node:fs');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  await A.append('x', noteW('a0'), { requestId: 'a0' });
  git(dirA, 'checkout', '-q', '-b', 'scratch');
  writeFileSync(path.join(dirA, 'notes.txt'), 'scratch');
  git(dirA, 'add', 'notes.txt');
  git(dirA, 'commit', '-q', '-m', 'scratch work');
  const before = git(remote, 'rev-parse', 'main');
  await assert.rejects(A.flush(), /not "main"/);
  await assert.rejects(A.append('x', noteW('a0'), { requestId: 'a0' }), /not "main"/);
  assert.equal(git(remote, 'rev-parse', 'main'), before);
});

test('git: a damaged blob is never published (Round A5 M2)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const { fingerprint } = await import('../../core/shared/fingerprint.js');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  await A.append('x', noteW('a0'), { requestId: 'a0' });
  const fp = fingerprint({ raw: 1 });
  const p = path.join(dirA, 'blobs/sha256', fp.slice(7, 9));
  mkdirSync(p, { recursive: true });
  writeFileSync(path.join(p, `${fp.slice(7)}.gz`), 'garbage');
  assert.equal(await A.putBlob({ raw: 1 }), fp); // the damaged leftover is replaced
  await A.append('x', noteW('a1'), { requestId: 'a1' });
  const V = new ChainedStore(createGitBackend({ dir: clone('v'), author }));
  const v = await V.verifyAll({});
  assert.equal(v.ok, true, JSON.stringify(v.problems));
  assert.deepEqual(await V.getBlob(fp), { raw: 1 });
});

test('git: opening offline changes nothing, and records copied in by hand are refused, not deleted (Round B5 M4)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { readdirSync, mkdirSync, writeFileSync } = await import('node:fs');
  const src = new ChainedStore(createMemoryBackend());
  for (const r of ['c0', 'c1', 'c2']) await src.append('x', note(r), { requestId: r });
  const dir = clone('a');
  mkdirSync(path.join(dir, 'streams/x/00000'), { recursive: true });
  for (const r of await src.read('x')) writeFileSync(path.join(dir, recordPathOf(r)), serializeRecordOf(r));
  const O = await openStore({ type: 'git', dir, author, offline: true });
  assert.equal((await O.read('x')).length, 3);
  await assert.rejects(openStore({ type: 'git', dir, author }), (e) => e.details?.reason === 'UNCOMMITTED_RECORDS');
  assert.equal(readdirSync(path.join(dir, 'streams/x/00000')).length, 3);
});

test('git: a body nested too deep to read back is refused before anything is written (Round B5 H2)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  let deep = 'x';
  for (let i = 0; i < 511; i++) deep = [deep];
  await assert.rejects(A.append('x', () => ({ format: 'test.note', version: 1, body: { text: 'deep', deep }, writer: W }), { requestId: 'd' }), (e) => e.code === 'VALIDATION');
  await A.append('x', noteW('ok'), { requestId: 'ok' });
  assert.deepEqual((await A.read('x')).map((r) => r.request_id), ['ok']);
});

test('git: what a killed writer left half done is cleared before a long-running process reads (Round B5 M5)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync } = await import('node:fs');
  const { hostname } = await import('node:os');
  const { spawnSync } = await import('node:child_process');
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const dir = clone('a');
  const A = new ChainedStore(createGitBackend({ dir, author }));
  const f0 = await A.append('x', noteW('F'), { requestId: 'F' });
  // Another process created #1 and was killed before committing it, holding the lock.
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  const phantom = sealRecord({ format: 'test.note', version: 1, stream: 'x', seq: 1, prev: f0.record.fingerprint, request_id: 'P', written_at: new Date().toISOString(), writer: W, body: { text: 'never published' } });
  writeFileSync(path.join(dir, 'streams/x/00000/00000001.json'), serializeRecord(phantom));
  writeFileSync(path.join(dir, '.git/integrity.lock'), JSON.stringify({ pid: dead, host: hostname(), at: new Date().toISOString(), token: 'dead' }));
  assert.deepEqual((await A.read('x')).map((r) => r.request_id), ['F']);
  const r = await A.append('x', noteW('A1'), { requestId: 'A1' });
  assert.equal(r.record.seq, 1);
});

test('git: only valid records and blobs can be added; a stray can be removed again (Round B6 H1)', { timeout: 120000 }, async (t) => {
  const { root, remote, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, readFileSync, unlinkSync } = await import('node:fs');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  await A.append('ledger', noteW('a0'), { requestId: 'a0' });
  // A hand-made local commit adding a record that doesn't chain is never pushed.
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const bad = sealRecord({ format: 'test.note', version: 1, stream: 'ledger', seq: 1, prev: `sha256:${'1'.repeat(64)}`, request_id: 'bad', written_at: new Date().toISOString(), writer: W, body: { text: 'bad' } });
  writeFileSync(path.join(dirA, 'streams/ledger/00000/00000001.json'), serializeRecord(bad));
  git(dirA, 'add', 'streams');
  git(dirA, 'commit', '-q', '-m', 'hand-made');
  const before = git(remote, 'rev-parse', 'main');
  await assert.rejects(A.flush(), (e) => e.details?.reason === 'BAD_ADDITION');
  assert.equal(git(remote, 'rev-parse', 'main'), before);
  // A stray that got onto the remote somehow can be deleted without a permanent alarm.
  const evil = clone('evil');
  writeFileSync(path.join(evil, 'streams/ledger/00000/00000000.json.orig'), readFileSync(path.join(evil, 'streams/ledger/00000/00000000.json')));
  git(evil, 'add', 'streams');
  git(evil, 'commit', '-q', '-m', 'oops');
  git(evil, 'push', '-q', 'origin', 'HEAD:main');
  unlinkSync(path.join(evil, 'streams/ledger/00000/00000000.json.orig'));
  git(evil, 'commit', '-q', '-am', 'remove the stray');
  git(evil, 'push', '-q', 'origin', 'HEAD:main');
  const V = new ChainedStore(createGitBackend({ dir: clone('v'), author }));
  const v = await V.verifyAll({});
  assert.equal(v.ok, true, JSON.stringify(v.problems));
  await V.append('ledger', noteW('v1'), { requestId: 'v1' });
});

test('git: an edit hidden with assume-unchanged is still found (Round C6 H1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { readFileSync, writeFileSync } = await import('node:fs');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  await A.append('x', noteW('c'), { requestId: 'c' });
  const f = 'streams/x/00000/00000000.json';
  git(dirA, 'update-index', '--assume-unchanged', f);
  writeFileSync(path.join(dirA, f), readFileSync(path.join(dirA, f), 'utf8').replace('"c"', '"F"'));
  const v = await new ChainedStore(createGitBackend({ dir: dirA, author, offline: true })).verifyAll({});
  assert.ok(v.problems.some((p) => p.kind === 'index_flags'));
  assert.ok(v.problems.some((p) => p.kind === 'uncommitted'));
  await assert.rejects(openStore({ type: 'git', dir: dirA, author }), (e) => e.details?.reason === 'WORKING_TREE_MODIFIED');
});

test('git: a staged blob a crash left behind is committed; a dirty config file does not block a race (Round A6 M1, B6 M2)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync } = await import('node:fs');
  const dirA = clone('a');
  writeFileSync(path.join(dirA, 'integrity.config.json'), '{}\n');
  git(dirA, 'add', 'integrity.config.json');
  git(dirA, 'commit', '-q', '-m', 'config');
  git(dirA, 'push', '-q', 'origin', 'HEAD:main');
  const A = await openStore({ type: 'git', dir: dirA, author });
  const fp = await A.putBlob({ raw: 'staged' });
  git(dirA, 'add', '-f', 'blobs'); // killed between git add and git commit
  writeFileSync(path.join(dirA, 'integrity.config.json'), '{"project":"edited"}\n'); // an edit in progress
  const B = await openStore({ type: 'git', dir: clone('b'), author });
  await B.append('x', noteW('b0'), { requestId: 'b0' });
  const A2 = await openStore({ type: 'git', dir: dirA, author });
  const r = await A2.append('x', noteW('a1'), { requestId: 'a1' }); // loses the race to b0, rebases over the dirty file
  assert.equal(r.record.seq, 1);
  const V = new ChainedStore(createGitBackend({ dir: clone('v'), author }));
  assert.equal((await V.verifyAll({})).ok, true);
  assert.deepEqual(await V.getBlob(fp), { raw: 'staged' });
});

test('git: an interrupted rebase and an abandoned index lock are cleared (Round A6 M1, B6 M3, C6 M3)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, utimesSync } = await import('node:fs');
  const { hostname } = await import('node:os');
  const { spawnSync } = await import('node:child_process');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  await A.append('x', noteW('a0'), { requestId: 'a0' });
  const B = new ChainedStore(createGitBackend({ dir: clone('b'), author }));
  await B.append('x', noteW('b1'), { requestId: 'b1' });
  writeFileSync(path.join(dirA, 'notes.txt'), 'local');
  git(dirA, 'add', 'notes.txt');
  git(dirA, 'commit', '-q', '-m', 'local note');
  git(dirA, 'fetch', '-q', 'origin');
  try {
    git(dirA, 'rebase', '--exec', 'false', 'origin/main');
  } catch {
    /* stops part-way, as a kill would leave it */
  }
  const old = new Date(Date.now() - 120_000);
  writeFileSync(path.join(dirA, '.git/index.lock'), '');
  utimesSync(path.join(dirA, '.git/index.lock'), old, old);
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  writeFileSync(path.join(dirA, '.git/integrity.lock'), JSON.stringify({ pid: dead, host: hostname(), at: old.toISOString(), token: 'dead' }));
  const A2 = await openStore({ type: 'git', dir: dirA, author });
  const r = await A2.append('x', noteW('a2'), { requestId: 'a2' });
  assert.equal(r.record.seq, 2);
});

test('git: the same blob saved with different gzip bytes by two writers settles (Round A6 M4)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const { gzipSync } = await import('node:zlib');
  const { canonicalize } = await import('../../core/shared/canonical-json.js');
  const { fingerprint } = await import('../../core/shared/fingerprint.js');
  const value = { raw: 'same response' };
  const fp = fingerprint(value);
  const dirB = clone('b');
  const rel = `blobs/sha256/${fp.slice(7, 9)}/${fp.slice(7)}.gz`;
  mkdirSync(path.dirname(path.join(dirB, rel)), { recursive: true });
  writeFileSync(path.join(dirB, rel), gzipSync(Buffer.from(canonicalize(value)), { level: 1 })); // another platform's bytes
  git(dirB, 'add', '-f', 'blobs');
  git(dirB, 'commit', '-q', '-m', 'blob from elsewhere');
  const A = await openStore({ type: 'git', dir: clone('a'), author });
  git(dirB, 'push', '-q', 'origin', 'HEAD:main');
  await A.putBlob(value);
  const r = await A.append('x', noteW('a0'), { requestId: 'a0' });
  assert.equal(r.created, true);
  const V = new ChainedStore(createGitBackend({ dir: clone('v'), author }));
  assert.equal((await V.verifyAll({})).ok, true);
  assert.deepEqual(await V.getBlob(fp), value);
});

test('git: a record left committed but unpublished (a dry run or a crash) is never published later with its old time (Round B7 H1)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = clone('a');
  const live = new ChainedStore(createGitBackend({ dir, author }));
  await live.append('x', note('first'), { requestId: 'r0' });
  // A dry run on the same checkout, a day earlier by its clock, leaves an unpublished commit.
  const old = new Date(Date.now() - 86_400_000);
  const dry = new ChainedStore(createGitBackend({ dir, author, push: false }), { clock: () => old });
  await dry.append('x', note('dry'), { requestId: 'r1' });
  assert.equal(git(dir, 'rev-list', '--count', 'origin/main..HEAD'), '1');
  // The next live write withdraws it and writes everything fresh.
  const live2 = new ChainedStore(createGitBackend({ dir, author }));
  const r1 = await live2.append('x', note('dry'), { requestId: 'r1' });
  assert.equal(r1.created, true);
  assert.ok(Date.parse(r1.record.written_at) > Date.now() - 60_000, 'rewritten with a fresh time');
  await live2.append('x', note('next'), { requestId: 'r2' });
  const V = new ChainedStore(createGitBackend({ dir: clone('v'), author }));
  const got = await V.read('x');
  assert.deepEqual(got.map((x) => x.request_id), ['r0', 'r1', 'r2']);
  assert.ok(got.every((x) => Date.parse(x.written_at) > Date.now() - 600_000));
  // A sync withdraws such leftovers too.
  const dry2 = new ChainedStore(createGitBackend({ dir, author, push: false }), { clock: () => old });
  await dry2.append('x', note('dry again'), { requestId: 'r3' });
  await live2.backend.sync();
  assert.equal(git(dir, 'rev-list', '--count', 'origin/main..HEAD'), '0');
  assert.equal((await new ChainedStore(createGitBackend({ dir, author })).read('x')).length, 3);
});

test('git: a working-tree edit is still caught when the file was confirmed before (the speed-up cache) (Round B7 M2)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { readFileSync, writeFileSync, existsSync } = await import('node:fs');
  const dir = clone('a');
  const A = new ChainedStore(createGitBackend({ dir, author }));
  await A.append('x', note('one'), { requestId: 'r0' });
  await A.backend.sync();
  assert.ok(existsSync(path.join(dir, '.git', 'integrity', 'worktree-cache.json')));
  const f = path.join(dir, 'streams/x/00000/00000000.json');
  const text = readFileSync(f, 'utf8');
  writeFileSync(f, text.replace('one', 'two'));
  await assert.rejects(A.backend.sync(), (e) => e.details?.reason === 'WORKING_TREE_MODIFIED');
  writeFileSync(f, text);
  await A.backend.sync();
  // A forged cache entry cannot hide an edit: the stamp includes ctime, which an edit always moves.
  const cache = JSON.parse(readFileSync(path.join(dir, '.git', 'integrity', 'worktree-cache.json'), 'utf8'));
  writeFileSync(f, text.replace('one', 'six'));
  writeFileSync(path.join(dir, '.git', 'integrity', 'worktree-cache.json'), JSON.stringify(cache));
  await assert.rejects(A.backend.sync(), (e) => e.details?.reason === 'WORKING_TREE_MODIFIED');
});

test('git: paths are listed without quoting, and many pending blobs commit in one go (Round A7 L7)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  const fps = [];
  for (let i = 0; i < 1200; i++) fps.push(await A.putBlob({ i }));
  await A.append('x', note('with blobs'), { requestId: 'r0' });
  const V = new ChainedStore(createGitBackend({ dir: clone('v'), author }));
  await V.backend.sync();
  assert.deepEqual(JSON.parse(await V.getBlobText(fps[1199])), { i: 1199 });
  assert.equal((await V.verifyAll()).ok, true);
});

test('git: a retry is never told an unpublished record was saved when another writer took its seq (Rounds A8 H1, B8 C1)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = clone('a');
  const S = new ChainedStore(createGitBackend({ dir, author }));
  await S.append('ledger', note('r0'), { requestId: 'r0' });
  // A dry run on the same checkout commits owner-1 at #1 without pushing...
  await new ChainedStore(createGitBackend({ dir, author, push: false })).append('ledger', note('owner forecast'), { requestId: 'owner-1' });
  // ...another clone publishes a different record at #1...
  const B = new ChainedStore(createGitBackend({ dir: clone('b'), author }));
  await B.append('ledger', note('arm a'), { requestId: 'arm-a-1' });
  // ...and the long-lived store retries owner-1 without having synced.
  await S.read('ledger'); // its view includes the unpublished owner-1
  const r = await S.append('ledger', note('owner forecast'), { requestId: 'owner-1' });
  assert.equal(r.created, true, 'written fresh, not reported as already saved');
  const V = new ChainedStore(createGitBackend({ dir: clone('v'), author }));
  assert.deepEqual((await V.read('ledger')).map((x) => x.request_id), ['r0', 'arm-a-1', 'owner-1']);
});

test('git: a bad commit on the remote stops syncs until a person accepts it; then runs and anchors carry on (Round A8 H2)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { readFileSync, writeFileSync } = await import('node:fs');
  const { checkAndAdvanceAnchors, acceptHistory, loadAcceptedCommits } = await import('../../core/shared/anchors.js');
  const file = path.join(root, 'anchors.json');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  for (let i = 0; i < 3; i++) await A.append('x', note(`a${i}`), { requestId: `a${i}` });
  assert.equal((await checkAndAdvanceAnchors(A, file, { initialize: true })).ok, true);
  // Someone edits a record in the web editor and reverts it.
  const ed = clone('editor');
  const p = path.join(ed, 'streams/x/00000/00000001.json');
  const orig = readFileSync(p, 'utf8');
  writeFileSync(p, `${orig} `);
  git(ed, 'commit', '-q', '-am', 'oops');
  const bad = git(ed, 'rev-parse', 'HEAD');
  writeFileSync(p, orig);
  git(ed, 'commit', '-q', '-am', 'revert oops');
  const revert = git(ed, 'rev-parse', 'HEAD');
  git(ed, 'push', '-q', 'origin', 'HEAD:main');
  const err = await A.sync().then(() => null, (e) => e);
  assert.equal(err?.details?.reason, 'RECORD_MODIFIED');
  assert.ok(err.details.commits.some((c) => bad.startsWith(c) || revert.startsWith(c)));
  // A person reviews and accepts both commits; runs open the store with them.
  await assert.rejects(acceptHistory(file, { commits: [bad.slice(0, 12)], reason: 'x' }), /full commit ids/);
  await acceptHistory(file, { commits: [bad, revert], reason: 'web-editor edit, reverted; content unchanged' });
  const A2 = new ChainedStore(createGitBackend({ dir: dirA, author, acceptCommits: await loadAcceptedCommits(file) }));
  await A2.sync();
  await A2.append('x', note('a3'), { requestId: 'a3' });
  const r = await checkAndAdvanceAnchors(A2, file);
  assert.equal(r.ok, true, JSON.stringify(r.check?.problems));
  assert.equal(r.anchors.x.seq, 3);
  assert.ok(r.check.warnings.some((w) => w.kind === 'accepted_history'));
  // A fresh clone (as in Actions) gets the same result once the anchors pass the list on.
  const F = new ChainedStore(createGitBackend({ dir: clone('fresh'), author }));
  assert.equal((await checkAndAdvanceAnchors(F, file)).ok, true);
});

test('git: OS junk added, deleted and added again under streams/ is not a permanent history problem (Round B8 M1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, unlinkSync } = await import('node:fs');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('x', note('a0'), { requestId: 'a0' });
  const mac = clone('mac');
  const junk = path.join(mac, 'streams/x/00000/.DS_Store');
  for (let i = 0; i < 2; i++) {
    writeFileSync(junk, `junk${i}`);
    git(mac, 'add', '-f', '--', 'streams/x/00000/.DS_Store');
    git(mac, 'commit', '-q', '-m', 'finder');
    unlinkSync(junk);
    git(mac, 'commit', '-q', '-am', 'tidy');
  }
  git(mac, 'push', '-q', 'origin', 'HEAD:main');
  await A.sync();
  const v = await new ChainedStore(createGitBackend({ dir: clone('v'), author })).verifyAll();
  assert.equal(v.ok, true, JSON.stringify(v.problems));
});

test('git: paths that differ from stored paths only in letter case are refused (Round B8 M2)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, mkdirSync, readFileSync } = await import('node:fs');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('x', note('a0'), { requestId: 'a0' });
  const evil = clone('evil');
  mkdirSync(path.join(evil, 'Streams/x/00000'), { recursive: true });
  writeFileSync(path.join(evil, 'Streams/x/00000/00000001.json'), readFileSync(path.join(evil, 'streams/x/00000/00000000.json')));
  git(evil, 'add', '-A');
  git(evil, 'commit', '-q', '-m', 'case');
  git(evil, 'push', '-q', 'origin', 'HEAD:main');
  await assert.rejects(A.sync(), (e) => e.details?.reason === 'CASE_VARIANT');
  const v = await new ChainedStore(createGitBackend({ dir: clone('v'), author, offline: true })).verifyAll();
  assert.ok(v.problems.some((p) => p.kind === 'case_variant'));
});

test('git: a merge that only combines what its parents hold is accepted (Round B8 L1, revised by Rounds B13 H2, C14 H1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('x', note('a0'), { requestId: 'a0' });
  const m = clone('m');
  git(m, 'reset', '-q', '--hard', 'HEAD~1');
  git(m, 'commit', '-q', '--allow-empty', '-m', 'local work');
  git(m, 'merge', '-q', '--no-ff', '-m', 'Merge remote main', 'origin/main');
  git(m, 'push', '-q', 'origin', 'HEAD:main');
  await A.sync();
  assert.equal((await A.append('x', note('a1'), { requestId: 'a1' })).created, true);
  const v = await new ChainedStore(createGitBackend({ dir: clone('v'), author, offline: true })).verifyAll();
  assert.equal(v.ok, true, JSON.stringify(v.problems));
});

test('git: GitHub "Update branch" merge followed by a merge commit is accepted (Round C14 H1)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync } = await import('node:fs');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('x', note('0'), { requestId: 'r0' });
  const h = clone('h');
  git(h, 'checkout', '-q', '-b', 'docs');
  writeFileSync(path.join(h, 'README.md'), 'notes\n');
  git(h, 'add', 'README.md');
  git(h, 'commit', '-q', '-m', 'docs');
  await A.append('x', note('1'), { requestId: 'r1' });
  git(h, 'fetch', '-q', 'origin');
  git(h, 'merge', '-q', '--no-ff', '-m', 'Update branch', 'origin/main'); // main into the pull request
  await A.append('x', note('2'), { requestId: 'r2' });
  git(h, 'fetch', '-q', 'origin');
  git(h, 'checkout', '-q', '-B', 'main', 'origin/main');
  git(h, 'merge', '-q', '--no-ff', '-m', 'Merge pull request', 'docs');
  git(h, 'push', '-q', 'origin', 'main');
  assert.equal((await A.append('x', note('3'), { requestId: 'r3' })).created, true);
  const v = await new ChainedStore(createGitBackend({ dir: clone('c'), author })).verifyAll({});
  assert.equal(v.ok, true, JSON.stringify(v.problems));
});

test('git: a pushed record that reuses a request ID is refused; once accepted by a person, checks carry on (Round B9 H1)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, mkdirSync, readFileSync } = await import('node:fs');
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const { checkAndAdvanceAnchors, acceptHistory, loadAcceptedCommits } = await import('../../core/shared/anchors.js');
  const file = path.join(root, 'anchors.json');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  for (let i = 0; i < 2; i++) await A.append('x', note(`a${i}`), { requestId: `a${i}` });
  assert.equal((await checkAndAdvanceAnchors(A, file, { initialize: true })).ok, true);
  // Someone hand-seals #2 reusing request a0 and pushes it.
  const evil = clone('evil');
  const prev = JSON.parse(readFileSync(path.join(evil, 'streams/x/00000/00000001.json'), 'utf8'));
  const rec = sealRecord({ ...prev, seq: 2, prev: prev.fingerprint, request_id: 'a0', body: { text: 'dup' } });
  writeFileSync(path.join(evil, 'streams/x/00000/00000002.json'), serializeRecord(rec));
  git(evil, 'add', '-A');
  git(evil, 'commit', '-q', '-m', 'dup');
  const sha = git(evil, 'rev-parse', 'HEAD');
  git(evil, 'push', '-q', 'origin', 'HEAD:main');
  const err = await A.sync().then(() => null, (e) => e);
  assert.equal(err?.details?.reason, 'DUPLICATE_REQUEST');
  assert.deepEqual(err.details.commits, [sha], 'full commit ids, ready to accept');
  // The person accepts the commit and the duplicate record; runs carry on.
  await acceptHistory(file, { commits: err.details.commits, duplicates: [{ stream: 'x', seq: 2 }], reason: 'hand-pushed test record' });
  const A2 = new ChainedStore(createGitBackend({ dir: dirA, author, acceptCommits: await loadAcceptedCommits(file) }));
  await A2.sync();
  await A2.append('x', note('a3'), { requestId: 'a3' });
  const r = await checkAndAdvanceAnchors(A2, file);
  assert.equal(r.ok, true, JSON.stringify(r.check?.problems));
  assert.ok(r.check.warnings.some((w) => w.kind === 'accepted_duplicate'));
  assert.equal(r.anchors.x.seq, 3);
});

test('git: OS junk is allowed only in real folders, never in a folder named like a record (Round B9 M1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('x', note('a0'), { requestId: 'a0' });
  const mac = clone('mac');
  mkdirSync(path.join(mac, 'streams/x/00000/00000001.json'), { recursive: true });
  writeFileSync(path.join(mac, 'streams/x/00000/00000001.json/.DS_Store'), 'junk');
  git(mac, 'add', '-f', '-A');
  git(mac, 'commit', '-q', '-m', 'finder');
  git(mac, 'push', '-q', 'origin', 'HEAD:main');
  await assert.rejects(A.sync(), (e) => e.details?.reason === 'BAD_ADDITION');
});

test('git: a store opened offline refuses to write (Round B9 M2)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = clone('a');
  await new ChainedStore(createGitBackend({ dir, author })).append('x', note('a0'), { requestId: 'a0' });
  const off = new ChainedStore(createGitBackend({ dir, author, offline: true }));
  await assert.rejects(off.append('x', note('a1'), { requestId: 'a1' }), ValidationError);
  await assert.rejects(off.putBlob({ a: 1 }), ValidationError);
  assert.equal((await off.read('x')).length, 1);
});

test('git: a record that waited too long to be published is rebuilt with a fresh time (Round C9 M1)', { timeout: 180000 }, async (t) => {
  const { root, remote, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, chmodSync, rmSync, existsSync } = await import('node:fs');
  // The remote refuses the first push; the clock jumps 3 minutes once that happens, so the
  // record goes stale. (A jump tied to the refusal, not to wall time, keeps a slow CI runner
  // from moving the clock on during the retry.)
  let ms = Date.parse('2026-12-07T15:15:00Z');
  let jumped = false;
  let armed = false;
  const flag = path.join(root, 'stall-once');
  const clock = () => {
    if (!jumped && armed && !existsSync(flag)) { ms += 180_000; jumped = true; }
    return new Date(ms);
  };
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }), { clock });
  await A.append('x', note('a0'), { requestId: 'a0' });
  writeFileSync(flag, '');
  armed = true;
  const hook = path.join(remote, 'hooks', 'pre-receive');
  writeFileSync(hook, `#!/bin/sh\nif [ -f "${flag}" ]; then rm -f "${flag}"; echo "temporarily unavailable" >&2; exit 1; fi\nexit 0\n`);
  chmodSync(hook, 0o755);
  const r = await A.append('x', note('a1'), { requestId: 'a1' });
  assert.equal(jumped, true);
  rmSync(hook, { force: true });
  assert.equal(r.created, true);
  const V = new ChainedStore(createGitBackend({ dir: clone('v'), author }));
  const got = (await V.read('x'))[1];
  assert.equal(got.request_id, 'a1');
  assert.ok(ms - Date.parse(got.written_at) <= 120_000, `published with a time within 2 minutes of publishing (${got.written_at})`);
});

test('git: a forged speed-up cache cannot hide an edit from verifyAll (Round A9 M1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { readFileSync, writeFileSync, statSync, mkdirSync } = await import('node:fs');
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const dir = clone('a');
  const A = new ChainedStore(createGitBackend({ dir, author }));
  await A.append('x', note('a0'), { requestId: 'a0' });
  await A.putBlob({ pending: true }); // a staged blob's status line comes first
  const f = path.join(dir, 'streams/x/00000/00000000.json');
  const rec = JSON.parse(readFileSync(f, 'utf8'));
  writeFileSync(f, serializeRecord(sealRecord({ ...rec, body: { text: 'forged' } })));
  const st = statSync(f, { bigint: true });
  const oid = git(dir, 'rev-parse', 'HEAD:streams/x/00000/00000000.json');
  mkdirSync(path.join(dir, '.git', 'integrity'), { recursive: true });
  writeFileSync(path.join(dir, '.git', 'integrity', 'worktree-cache.json'), JSON.stringify({ 'streams/x/00000/00000000.json': `${oid}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` }));
  const v = await new ChainedStore(createGitBackend({ dir, author, offline: true })).verifyAll();
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => p.kind === 'uncommitted' && /00000000\.json/.test(p.detail)));
});

test('git: a record deleted and restored by hand can be accepted, and added_twice names the restoring commit (Round A9 M2)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { readFileSync, writeFileSync, unlinkSync } = await import('node:fs');
  const { checkAndAdvanceAnchors, acceptHistory, loadAcceptedCommits } = await import('../../core/shared/anchors.js');
  const file = path.join(root, 'anchors.json');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  for (let i = 0; i < 3; i++) await A.append('x', note(`a${i}`), { requestId: `a${i}` });
  assert.equal((await checkAndAdvanceAnchors(A, file, { initialize: true })).ok, true);
  const ed = clone('ed');
  const p = path.join(ed, 'streams/x/00000/00000001.json');
  const orig = readFileSync(p);
  unlinkSync(p);
  git(ed, 'commit', '-q', '-am', 'delete');
  const del = git(ed, 'rev-parse', 'HEAD');
  writeFileSync(p, orig);
  git(ed, 'add', '-A');
  git(ed, 'commit', '-q', '-m', 'restore');
  const res = git(ed, 'rev-parse', 'HEAD');
  git(ed, 'push', '-q', 'origin', 'HEAD:main');
  const v = await new ChainedStore(createGitBackend({ dir: clone('v'), author, offline: true })).verifyAll();
  assert.ok(v.problems.some((x) => x.kind === 'added_twice' && x.detail.includes(res.slice(0, 12))));
  await acceptHistory(file, { commits: [del, res], reason: 'deleted and restored in the web editor' });
  const A2 = new ChainedStore(createGitBackend({ dir: dirA, author, acceptCommits: await loadAcceptedCommits(file) }));
  const r = await checkAndAdvanceAnchors(A2, file);
  assert.equal(r.ok, true, JSON.stringify(r.check?.problems));
});

test('git: the anchor check fetches first, so records published on time elsewhere are not flagged late (Rounds A9 M4, B9 M3)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { checkAndAdvanceAnchors } = await import('../../core/shared/anchors.js');
  const file = path.join(root, 'anchors.json');
  let ms = Date.parse('2026-12-07T15:00:00Z');
  const clock = () => new Date(ms);
  const dash = new ChainedStore(createGitBackend({ dir: clone('dash'), author }), { clock });
  await dash.append('x', note('d0'), { requestId: 'd0' });
  assert.equal((await checkAndAdvanceAnchors(dash, file, { initialize: true })).ok, true);
  ms = Date.parse('2026-12-07T15:15:00Z');
  await new ChainedStore(createGitBackend({ dir: clone('armb'), author }), { clock }).append('x', note('b1'), { requestId: 'b1' });
  ms = Date.parse('2026-12-07T16:00:00Z');
  let r = await checkAndAdvanceAnchors(dash, file); // the dashboard never synced since 15:00
  assert.deepEqual([r.ok, r.anchors.x.seq, r.unreviewed], [true, 1, []]);
  ms = Date.parse('2026-12-07T17:00:00Z');
  r = await checkAndAdvanceAnchors(dash, file);
  assert.deepEqual(r.unreviewed, []);
});

test('git: a file named like a log header cannot borrow an accepted commit (Round A9 L1); non-ASCII paths are refused (Round B9 L1)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const dirA = clone('a');
  const ok = clone('ok');
  git(ok, 'commit', '-q', '--allow-empty', '-m', 'harmless');
  const X = git(ok, 'rev-parse', 'HEAD');
  git(ok, 'push', '-q', 'origin', 'HEAD:main');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author, acceptCommits: [X] }));
  await A.append('x', note('a0'), { requestId: 'a0' });
  const evil = clone('evil');
  writeFileSync(path.join(evil, `commit ${X}`), '');
  mkdirSync(path.join(evil, 'sTreams/x/00000'), { recursive: true });
  writeFileSync(path.join(evil, 'sTreams/x/00000/00000001.json'), '{}');
  git(evil, 'add', '-A');
  git(evil, 'commit', '-q', '-m', 'sneaky');
  git(evil, 'push', '-q', 'origin', 'HEAD:main');
  await assert.rejects(A.sync(), (e) => e.details?.reason === 'CASE_VARIANT');
  const evil2 = clone('evil2');
  git(evil2, 'reset', '-q', '--hard', 'HEAD~1');
  writeFileSync(path.join(evil2, '.gitattributeſ'), '* text=auto\n');
  git(evil2, 'add', '-A');
  git(evil2, 'commit', '-q', '-m', 'unicode');
  git(evil2, 'push', '-q', '-f', 'origin', 'HEAD:main');
  // A fresh clone already holds it, so the whole-history check is what reports it.
  const v = await new ChainedStore(createGitBackend({ dir: clone('b'), author, offline: true })).verifyAll();
  assert.ok(v.problems.some((p) => p.kind === 'case_variant' && p.detail.includes('ASCII')), JSON.stringify(v.problems));
});

test('git: blob files set aside while records are withdrawn are put back after a kill (Round A9 L2)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { mkdirSync, linkSync, existsSync } = await import('node:fs');
  const dir = clone('a');
  await new ChainedStore(createGitBackend({ dir, author })).append('x', note('a0'), { requestId: 'a0' });
  const dry = new ChainedStore(createGitBackend({ dir, author, push: false }));
  const fp = await dry.putBlob({ kept: 'blob' });
  await dry.append('x', note('dry'), { requestId: 'd1' });
  // What a kill between the reset and the cherry-pick leaves: the blob only in the rescue folder.
  const hex = fp.slice(7);
  const rel = `blobs/sha256/${hex.slice(0, 2)}/${hex}.gz`;
  mkdirSync(path.join(dir, '.git', 'integrity', 'rescue'), { recursive: true });
  linkSync(path.join(dir, rel), path.join(dir, '.git', 'integrity', 'rescue', `${hex}.gz`));
  git(dir, 'update-index', '-q', '--refresh'); // as rescueBlobs does after linking
  git(dir, 'reset', '-q', '--keep', 'origin/main');
  assert.equal(existsSync(path.join(dir, rel)), false);
  const live = new ChainedStore(createGitBackend({ dir, author }));
  await live.backend.sync();
  await live.append('x', note('cites the blob'), { requestId: 'a1' });
  const V = new ChainedStore(createGitBackend({ dir: clone('v'), author }));
  assert.deepEqual(JSON.parse(await V.getBlobText(fp)), { kept: 'blob' });
});

test('git: a submodule entry, a linked junk file or a quoted file name under streams/ is refused with commit ids, and never wedges a checkout (Rounds A10 H1, B10 H1, B10 M1)', { timeout: 240000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, symlinkSync } = await import('node:fs');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  await A.append('x', note('a0'), { requestId: 'a0' });
  const base = git(dirA, 'rev-parse', 'HEAD');
  const attempts = {
    gitlink: (d) => git(d, 'update-index', '--add', '--cacheinfo', `160000,${base},streams/x/00001`),
    junklink: (d) => {
      symlinkSync('/etc/passwd', path.join(d, 'streams/x/00000/.DS_Store'));
      git(d, 'add', '-f', 'streams/x/00000/.DS_Store');
    },
    quoted: (d) => {
      writeFileSync(path.join(d, 'streams/x/00000/notes "draft".txt'), 'x');
      git(d, 'add', '-f', '-A');
    },
  };
  for (const [name, make] of Object.entries(attempts)) {
    const e = clone(`evil-${name}`);
    git(e, 'reset', '-q', '--hard', base);
    make(e);
    git(e, 'commit', '-q', '-m', name);
    const sha = git(e, 'rev-parse', 'HEAD');
    git(e, 'push', '-q', '-f', 'origin', 'HEAD:main');
    const err = await A.sync().then(() => null, (x) => x);
    assert.ok(['BAD_ADDITION', 'CASE_VARIANT'].includes(err?.details?.reason), `${name}: ${err?.message}`);
    assert.deepEqual(err.details.commits, [sha], name);
    // A fresh clone opens without being wedged, and its checks report the entry.
    const F = new ChainedStore(createGitBackend({ dir: clone(`fresh-${name}`), author }));
    await F.backend.sync();
    const v = await F.verifyAll();
    assert.equal(v.ok, false, name);
    // Put the remote back for the next case.
    git(e, 'reset', '-q', '--hard', base);
    git(e, 'push', '-q', '-f', 'origin', 'HEAD:main');
    git(dirA, 'update-ref', 'refs/integrity/checked', base);
  }
});

test('git: after a lost race the store keeps its cache and drops only the withdrawn record (Round A10 H2)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  const B = new ChainedStore(createGitBackend({ dir: clone('b'), author }));
  for (let i = 0; i < 5; i++) await A.append('x', note(`a${i}`), { requestId: `a${i}` });
  await B.backend.sync();
  await B.read('x');
  await A.append('x', note('a5'), { requestId: 'a5' });
  const r = await B.append('x', note('b'), { requestId: 'b' });
  assert.deepEqual([r.created, r.record.seq], [true, 6]);
  assert.deepEqual((await B.read('x')).map((x) => x.request_id), ['a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'b']);
  // The request-ID index survives and still catches reuse.
  assert.equal((await B.append('x', note('again'), { requestId: 'a2' })).created, false);
});

test('new deployment: when the very first check already fails, a person can accept and start custody (Rounds C10 M2, B10 M2)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { readFileSync, writeFileSync } = await import('node:fs');
  const { checkAndAdvanceAnchors, acceptHistory, loadAcceptedCommits } = await import('../../core/shared/anchors.js');
  const file = path.join(root, 'anchors.json');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  for (let i = 0; i < 2; i++) await A.append('x', note(`a${i}`), { requestId: `a${i}` });
  const ed = clone('ed');
  const p = path.join(ed, 'streams/x/00000/00000001.json');
  const orig = readFileSync(p, 'utf8');
  writeFileSync(p, `${orig} `);
  git(ed, 'commit', '-q', '-am', 'oops');
  const c1 = git(ed, 'rev-parse', 'HEAD');
  writeFileSync(p, orig);
  git(ed, 'commit', '-q', '-am', 'undo');
  const c2 = git(ed, 'rev-parse', 'HEAD');
  git(ed, 'push', '-q', 'origin', 'HEAD:main');
  const fresh = new ChainedStore(createGitBackend({ dir: clone('fresh'), author }));
  assert.equal((await checkAndAdvanceAnchors(fresh, file, { initialize: true })).reason, 'CHECK_FAILED');
  await assert.rejects(acceptHistory(file, { commits: [c1, c2], reason: 'r' }), /startCustody/);
  await acceptHistory(file, { commits: [c1, c2], reason: 'edited and undone before custody began', startCustody: true });
  const F2 = new ChainedStore(createGitBackend({ dir: clone('fresh2'), author, acceptCommits: await loadAcceptedCommits(file) }));
  const r = await checkAndAdvanceAnchors(F2, file);
  assert.deepEqual([r.ok, r.anchors.x.seq], [true, 1]);
});

test('an offline check does not move checked_at, so it cannot cause false late-publish warnings (Round A10 L1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { readFile } = await import('node:fs/promises');
  const { checkAndAdvanceAnchors } = await import('../../core/shared/anchors.js');
  const file = path.join(root, 'anchors.json');
  const dir = clone('a');
  const A = new ChainedStore(createGitBackend({ dir, author }));
  await A.append('x', note('a0'), { requestId: 'a0' });
  await checkAndAdvanceAnchors(A, file, { initialize: true });
  const before = JSON.parse(await readFile(file, 'utf8')).checked_at;
  await new Promise((res) => setTimeout(res, 20));
  const r = await checkAndAdvanceAnchors(new ChainedStore(createGitBackend({ dir, author, offline: true })), file);
  assert.equal(r.ok, true);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).checked_at, before);
});

test('git: a record committed as an executable can be accepted, its edits are still caught, and checks carry on (Round A11 H1, M3)', { timeout: 240000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { readFileSync, writeFileSync } = await import('node:fs');
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const { checkAndAdvanceAnchors, acceptHistory, loadAcceptedCommits } = await import('../../core/shared/anchors.js');
  const file = path.join(root, 'anchors.json');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  for (let i = 0; i < 2; i++) await A.append('x', note(`a${i}`), { requestId: `a${i}` });
  assert.equal((await checkAndAdvanceAnchors(A, file, { initialize: true })).ok, true);
  const w = clone('wsl');
  const prev = JSON.parse(readFileSync(path.join(w, 'streams/x/00000/00000001.json'), 'utf8'));
  writeFileSync(path.join(w, 'streams/x/00000/00000002.json'), serializeRecord(sealRecord({ ...prev, seq: 2, prev: prev.fingerprint, request_id: 'by-hand', body: { text: 'from WSL' } })));
  git(w, 'add', '-A');
  git(w, 'update-index', '--chmod=+x', 'streams/x/00000/00000002.json');
  git(w, 'commit', '-q', '-m', 'by hand');
  const sha = git(w, 'rev-parse', 'HEAD');
  git(w, 'push', '-q', 'origin', 'HEAD:main');
  const err = await A.sync().then(() => null, (e) => e);
  assert.deepEqual([err?.details?.reason, err?.details?.commits], ['BAD_ADDITION', [sha]]);
  await acceptHistory(file, { commits: [sha], reason: 'pushed from WSL; content checked' });
  const A2 = new ChainedStore(createGitBackend({ dir: dirA, author, acceptCommits: await loadAcceptedCommits(file) }));
  await A2.append('x', note('a3'), { requestId: 'a3' });
  let r = await checkAndAdvanceAnchors(A2, file);
  assert.equal(r.ok, true, JSON.stringify(r.check?.problems));
  assert.ok(r.check.warnings.some((x) => x.kind === 'accepted_history' && /bad_mode/.test(x.detail)));
  // An edit to that file in the working tree is caught like any other.
  const f2 = path.join(dirA, 'streams/x/00000/00000002.json');
  const orig = readFileSync(f2, 'utf8');
  writeFileSync(f2, orig.replace('from WSL', 'EDITED!!'));
  await assert.rejects(A2.backend.sync(), (e) => e.details?.reason === 'WORKING_TREE_MODIFIED');
  writeFileSync(f2, orig);
});

test('git: a wrong request-ID index never refuses an honest write; it is rebuilt from the records (Round A11 M2)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { readFileSync, writeFileSync } = await import('node:fs');
  const dir = clone('a');
  const A = new ChainedStore(createGitBackend({ dir, author }));
  for (let i = 0; i < 3; i++) await A.append('x', note(`r${i}`), { requestId: `r${i}` });
  const idx = path.join(dir, '.git', 'integrity', 'request-ids', 'x.json');
  const v = JSON.parse(readFileSync(idx, 'utf8'));
  v.ids['arm-a:2026-12-08:SPY'] = 1;
  writeFileSync(idx, JSON.stringify(v));
  const A2 = new ChainedStore(createGitBackend({ dir, author }));
  const r = await A2.append('x', note('honest'), { requestId: 'arm-a:2026-12-08:SPY' });
  assert.equal(r.created, true);
  // A real reuse is still refused at the gate (hand-made local commit).
  assert.equal((await A2.append('x', note('again'), { requestId: 'r1' })).created, false);
});

test('git: files outside streams/ and blobs/ may have any name (Round C11 M1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('x', note('a0'), { requestId: 'a0' });
  const o = clone('o');
  mkdirSync(path.join(o, 'docs'), { recursive: true });
  writeFileSync(path.join(o, 'docs', 'Résumé "v2".md'), 'x');
  writeFileSync(path.join(o, 'Screenshot 10.15 AM.png'), 'x');
  git(o, 'add', '-A');
  git(o, 'commit', '-q', '-m', 'docs');
  git(o, 'push', '-q', 'origin', 'HEAD:main');
  await A.append('x', note('a1'), { requestId: 'a1' });
  const v = await new ChainedStore(createGitBackend({ dir: clone('v'), author, offline: true })).verifyAll();
  assert.equal(v.ok, true, JSON.stringify(v.problems));
});

test('git: an offline store refuses a retry too, and changes nothing (Round B11 M1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = clone('a');
  await new ChainedStore(createGitBackend({ dir, author })).append('x', note('a0'), { requestId: 'a0' });
  await new ChainedStore(createGitBackend({ dir, author, push: false })).append('x', note('dry'), { requestId: 'd1' });
  const off = new ChainedStore(createGitBackend({ dir, author, offline: true }));
  await assert.rejects(off.append('x', note('dry'), { requestId: 'd1' }), ValidationError);
  assert.equal(git(dir, 'rev-list', '--count', 'origin/main..HEAD'), '1');
});

test('git: an append against a dead remote gives up after writeTimeoutMs (Round C11 M3)', { timeout: 180000 }, async (t) => {
  const { root, remote, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, chmodSync } = await import('node:fs');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author, networkTimeoutMs: 1000 }), { writeTimeoutMs: 3000 });
  await A.append('x', note('a0'), { requestId: 'a0' });
  const hook = path.join(remote, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\nsleep 30\n');
  chmodSync(hook, 0o755);
  const t0 = Date.now();
  await assert.rejects(A.append('x', note('a1'), { requestId: 'a1' }), (e) => e.code === 'REMOTE_UNAVAILABLE' || e.code === 'GIT');
  assert.ok(Date.now() - t0 < 90_000, `took ${Date.now() - t0} ms`);
});

test('git: a force-push that replaces a just-published record is refused as a rewrite, never adopted (Round B12 H1)', { timeout: 180000 }, async (t) => {
  const { root, remote, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, chmodSync } = await import('node:fs');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('x', noteW('a0'), { requestId: 'r0' });
  // The forger prepares a valid record at the same seq with the same request ID.
  const fdir = clone('f');
  const F = new ChainedStore(createGitBackend({ dir: fdir, author, push: false }));
  await F.append('x', noteW('FORGED'), { requestId: 'r1' });
  const forged = git(fdir, 'rev-parse', 'HEAD');
  git(fdir, 'push', '-q', 'origin', `${forged}:refs/heads/forge`);
  // The moment the honest push lands, the branch is moved back over it.
  const hook = path.join(remote, 'hooks', 'post-receive');
  writeFileSync(hook, `#!/bin/sh\nwhile read old new ref; do\n  if [ "$ref" = refs/heads/main ] && [ ! -f forged ]; then touch forged; git update-ref refs/heads/main ${forged}; fi\ndone\n`);
  chmodSync(hook, 0o755);
  await assert.rejects(A.append('x', noteW('honest'), { requestId: 'r1' }), (e) => e.code === 'INTEGRITY' && e.details?.reason === 'HISTORY_REWRITTEN');
  // And it stays refused: the checkout never adopts the forgery.
  await assert.rejects(A.append('x', noteW('honest'), { requestId: 'r1' }), (e) => e.code === 'INTEGRITY');
});

test('git: a sync killed part-way through its fast-forward recovers by itself (Round A12 M2)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  const bdir = clone('b');
  const B = new ChainedStore(createGitBackend({ dir: bdir, author }));
  await A.append('x', note('a0'), { requestId: 'a0' });
  await B.sync();
  for (const i of [1, 2, 3]) await A.append('x', note(`a${i}`), { requestId: `a${i}` });
  // B fetched and checked the new records, then died after writing two of the three files.
  git(bdir, 'fetch', '-q', 'origin', 'main');
  git(bdir, 'update-ref', 'refs/integrity/checked', 'origin/main');
  for (const seq of [1, 2]) {
    const p = recordPath('x', seq);
    mkdirSync(path.dirname(path.join(bdir, p)), { recursive: true });
    writeFileSync(path.join(bdir, p), git(bdir, 'show', `refs/integrity/checked:${p}`) + '\n');
  }
  const B2 = new ChainedStore(createGitBackend({ dir: bdir, author }));
  await B2.sync();
  assert.equal((await B2.verifyChain('x')).count, 4);
  assert.equal((await B2.append('x', note('b4'), { requestId: 'b4' })).created, true);
});

test('git: remote and branch names that git could read as options are refused (Round C12 L4)', () => {
  for (const remote of ['--upload-pack=touch /tmp/x', '-o', '', 'a/../x', '/tmp/elsewhere']) assert.throws(() => createGitBackend({ dir: tmpdir(), remote }), ValidationError, remote);
  for (const branch of ['-main', 'a..b', 'main.lock', 'has space', 'x/', '@', 'HEAD', 'refs/heads/x']) assert.throws(() => createGitBackend({ dir: tmpdir(), branch }), ValidationError, branch);
  assert.doesNotThrow(() => createGitBackend({ dir: tmpdir(), branch: 'test-ledger' }));
});

test('a record edited after sealing reads back as RECORD_MODIFIED (Round B12 L3)', async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { readFileSync, writeFileSync } = await import('node:fs');
  const dir = clone('a');
  const A = new ChainedStore(createGitBackend({ dir, author }));
  await A.append('x', note('original'), { requestId: 'a0' });
  const f = path.join(dir, recordPath('x', 0));
  writeFileSync(f, readFileSync(f, 'utf8').replace('original', 'rewrites'));
  const fresh = new ChainedStore(createGitBackend({ dir, author, offline: true }));
  await assert.rejects(fresh.read('x'), (e) => e.code === 'INTEGRITY' && e.details?.reason === 'RECORD_MODIFIED');
});

test('git: a README pull request merged with a merge commit does not block writes or checks (Round B13 H2)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync } = await import('node:fs');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('x', note('0'), { requestId: 'r0' });
  const h = clone('h');
  git(h, 'checkout', '-q', '-b', 'docs');
  writeFileSync(path.join(h, 'README.md'), 'notes\n');
  git(h, 'add', 'README.md');
  git(h, 'commit', '-q', '-m', 'docs');
  for (const i of [1, 2]) await A.append('x', note(String(i)), { requestId: `r${i}` });
  git(h, 'fetch', '-q', 'origin');
  git(h, 'checkout', '-q', '-B', 'main', 'origin/main');
  git(h, 'merge', '-q', '--no-ff', '-m', 'Merge docs', 'docs');
  git(h, 'push', '-q', 'origin', 'main');
  assert.equal((await A.append('x', note('3'), { requestId: 'r3' })).created, true);
  const v = await new ChainedStore(createGitBackend({ dir: clone('c'), author })).verifyAll({});
  assert.equal(v.ok, true, JSON.stringify(v.problems));
  // A merge that brings a stored change is still refused.
  git(h, 'checkout', '-q', '-b', 'evil', 'origin/main');
  git(h, 'fetch', '-q', 'origin');
  git(h, 'checkout', '-q', '-B', 'evil', 'origin/main');
  writeFileSync(path.join(h, 'streams', 'x', '00000', '00000004.json'), '{}\n');
  git(h, 'add', '-A');
  git(h, 'commit', '-q', '-m', 'sneak');
  git(h, 'checkout', '-q', '-B', 'main', 'origin/main');
  git(h, 'merge', '-q', '--no-ff', '-m', 'Merge evil', 'evil');
  git(h, 'push', '-q', 'origin', 'main');
  await assert.rejects(A.append('x', note('5'), { requestId: 'r5' }), (e) => e.code === 'INTEGRITY');
});

test('git: against a stalled network an append ends with REMOTE_UNAVAILABLE close to writeTimeoutMs (Round B13 H1)', { timeout: 120000 }, async (t) => {
  const net = await import('node:net');
  const { root, clone } = await setup();
  const sockets = new Set();
  const srv = net.createServer((s) => {
    sockets.add(s);
    s.on('error', () => {});
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const s of sockets) s.destroy();
    srv.close();
    return rm(root, { recursive: true, force: true });
  });
  const saved = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
  process.env.NO_PROXY = process.env.no_proxy = '127.0.0.1';
  const dir = clone('a');
  const A = new ChainedStore(createGitBackend({ dir, author, networkTimeoutMs: 1500 }), { writeTimeoutMs: 3000 });
  Object.assign(process.env, saved);
  await A.append('x', note('0'), { requestId: 'r0' });
  git(dir, 'remote', 'set-url', 'origin', `http://127.0.0.1:${srv.address().port}/x.git`);
  const t0 = performance.now();
  await assert.rejects(A.append('x', note('1'), { requestId: 'r1' }), (e) => e.code === 'REMOTE_UNAVAILABLE');
  assert.ok(performance.now() - t0 < 9000, `took ${Math.round(performance.now() - t0)} ms`);
});

test('git: after a sync refused a rewrite, nothing is written until a person looks (Round A13 M1)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const adir = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: adir, author }));
  for (const i of [0, 1, 2]) await A.append('x', note(String(i)), { requestId: `r${i}` });
  // Someone rewinds the remote branch, removing the newest record.
  const h = clone('h');
  git(h, 'push', '-q', '-f', 'origin', 'HEAD~1:main');
  await assert.rejects(A.sync(), (e) => e.details?.reason === 'HISTORY_REWRITTEN');
  await assert.rejects(A.append('x', note('3'), { requestId: 'r3' }), (e) => e.code === 'INTEGRITY');
  await assert.rejects(A.sync(), (e) => e.details?.reason === 'HISTORY_REWRITTEN', 'the evidence is kept');
});

test('git: a file half written by a killed fast-forward is set aside, not left to wedge the checkout (Round A13 M3)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, mkdirSync, existsSync } = await import('node:fs');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  const bdir = clone('b');
  const B = new ChainedStore(createGitBackend({ dir: bdir, author }));
  await A.append('x', note('a0'), { requestId: 'a0' });
  await B.sync();
  for (const i of [1, 2, 3]) await A.append('x', note(`a${i}`), { requestId: `a${i}` });
  git(bdir, 'fetch', '-q', 'origin', 'main');
  git(bdir, 'update-ref', 'refs/integrity/checked', 'origin/main');
  for (const seq of [1, 2]) {
    const p = recordPath('x', seq);
    mkdirSync(path.dirname(path.join(bdir, p)), { recursive: true });
    const full = git(bdir, 'show', `refs/integrity/checked:${p}`) + '\n';
    writeFileSync(path.join(bdir, p), seq === 2 ? full.slice(0, 40) : full);
  }
  const B2 = new ChainedStore(createGitBackend({ dir: bdir, author }));
  await B2.sync();
  assert.equal((await B2.verifyChain('x')).count, 4);
  assert.ok(existsSync(path.join(bdir, '.git', 'integrity', 'set-aside', recordPath('x', 2))));
});

test('git: a push that timed out but landed is returned as this call\'s own write, not as someone else\'s (Round A14 M1)', { timeout: 120000 }, async (t) => {
  const { root, remote, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, chmodSync } = await import('node:fs');
  const hook = path.join(remote, 'hooks', 'pre-receive');
  writeFileSync(hook, `#!/bin/sh\nif [ ! -f ${root}/stalled ]; then touch ${root}/stalled; sleep 1.4; fi\n`);
  chmodSync(hook, 0o755);
  let calls = 0;
  // Stand-in for time passing during the stall: after the first push the record is more than 2 minutes old.
  const clock = () => new Date(Date.now() + (++calls > 2 ? 180_000 : 0));
  const s = new ChainedStore(createGitBackend({ dir: clone('a'), author, networkTimeoutMs: 1000 }), { clock });
  await s.backend.sync();
  const r = await s.append('ledger', noteW('arm-a'), { requestId: 'arm-a:2026-12-07:SPY' });
  assert.deepEqual([r.created, r.foreign, r.landed_late, r.record.seq], [true, false, true, 0]);
});

test('git: appends queued behind each other in one process do not use up their time limit waiting (Round A14 L1)', { timeout: 120000 }, async (t) => {
  const { root, remote, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, chmodSync } = await import('node:fs');
  const hook = path.join(remote, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\nsleep 1.5\n');
  chmodSync(hook, 0o755);
  const s = new ChainedStore(createGitBackend({ dir: clone('a'), author }), { writeTimeoutMs: 5000 });
  const results = await Promise.all(['s1', 's2', 's3', 's4'].map((st) => s.append(st, note(st), { requestId: st })));
  assert.deepEqual(results.map((r) => r.created), [true, true, true, true]);
});

test('git: a checkout cloned with Windows line endings gets a message that names the cause (Round B14 M1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('x', note('a0'), { requestId: 'a0' });
  const lap = path.join(root, 'laptop');
  git(root, 'clone', '-q', '-c', 'core.autocrlf=true', path.join(root, 'remote.git'), lap);
  const { readFileSync } = await import('node:fs');
  if (!readFileSync(path.join(lap, recordPath('x', 0)), 'utf8').includes('\r\n')) return; // this git did not convert
  const B = new ChainedStore(createGitBackend({ dir: lap, author }));
  await assert.rejects(B.sync(), (e) => e.details?.reason === 'WORKING_TREE_MODIFIED' && e.details?.crlf === true && /autocrlf/.test(e.message));
});

test('git: a hand-pushed record whose body its format refuses is refused, and verifyChain reports one already there (Round B15 H1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  const first = await A.append('x', note('a0'), { requestId: 'a0' });
  const h = clone('h');
  const bad = sealRecord({ format: 'test.note', version: 1, stream: 'x', seq: 1, prev: first.record.fingerprint, request_id: 'h1', written_at: new Date().toISOString(), writer: W, body: { text: 42 } });
  const p = path.join(h, recordPath('x', 1));
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, serializeRecord(bad));
  git(h, 'add', '-A');
  git(h, 'commit', '-q', '-m', 'by hand');
  git(h, 'push', '-q', 'origin', 'HEAD:main');
  await assert.rejects(A.sync(), (e) => e.details?.reason === 'BAD_ADDITION' && /refuses/.test(e.message));
  const fresh = new ChainedStore(createGitBackend({ dir: clone('f'), author, offline: true }));
  assert.deepEqual((await fresh.verifyChain('x')).problems.map((x) => x.kind), ['bad_body']);
});

test('git: a refused settle check still counts as a check for late publication (Round B15 M1)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, mkdirSync, unlinkSync } = await import('node:fs');
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const { checkAndAdvanceAnchors } = await import('../../core/shared/anchors.js');
  const { fixedClock } = await import('../../core/shared/time.js');
  const clock = fixedClock('2026-12-07T15:20:00Z');
  const arm = new ChainedStore(createGitBackend({ dir: clone('arm'), author }), { clock });
  await arm.backend.sync();
  const custody = path.join(root, 'custody.json');
  await checkAndAdvanceAnchors(arm, custody, { initialize: true });
  const f = await arm.append('ledger', note('arm A'), { requestId: 'a' });
  clock.set('2026-12-07T15:21:00Z');
  await checkAndAdvanceAnchors(arm, custody);
  // An insider makes the settle check fail with a throwaway stray file...
  const ins = clone('ins');
  mkdirSync(path.join(ins, 'streams'), { recursive: true });
  writeFileSync(path.join(ins, 'streams', 'notes.txt'), 'x');
  git(ins, 'add', '-A');
  git(ins, 'commit', '-q', '-m', 'notes');
  git(ins, 'push', '-q', 'origin', 'HEAD:main');
  const settle = new ChainedStore(createGitBackend({ dir: clone('settle'), author }), { clock: fixedClock('2026-12-07T15:36:00Z') });
  const r1 = await checkAndAdvanceAnchors(settle, custody);
  assert.deepEqual([r1.ok, r1.reason], [false, 'CHECK_FAILED']);
  // ...then removes it and publishes a forecast dated inside the window, after the close.
  git(ins, 'pull', '-q', 'origin', 'main');
  unlinkSync(path.join(ins, 'streams', 'notes.txt'));
  const late = sealRecord({ format: 'test.note', version: 1, stream: 'ledger', seq: 1, prev: f.record.fingerprint, request_id: 'b', written_at: '2026-12-07T15:28:00.000Z', writer: W, body: { text: 'after the close' } });
  const p = path.join(ins, recordPath('ledger', 1));
  writeFileSync(p, serializeRecord(late));
  git(ins, 'add', '-A');
  git(ins, 'commit', '-q', '-m', 'f');
  git(ins, 'push', '-q', 'origin', 'HEAD:main');
  const next = new ChainedStore(createGitBackend({ dir: clone('next'), author }), { clock: fixedClock('2026-12-08T15:00:00Z') });
  const r = await checkAndAdvanceAnchors(next, custody);
  assert.equal(r.ok, true);
  assert.deepEqual(r.unreviewed.map((u) => [u.stream, u.seq, u.kind]), [['ledger', 1, 'late_publish']]);
});

test('git: a README merge after a stray file came and went is accepted (Round A15 M2)', { timeout: 180000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, mkdirSync, unlinkSync } = await import('node:fs');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('x', note('0'), { requestId: 'r0' });
  const s = clone('s');
  mkdirSync(path.join(s, 'streams'), { recursive: true });
  writeFileSync(path.join(s, 'streams', 'notes.txt'), 'x');
  git(s, 'add', '-A');
  git(s, 'commit', '-q', '-m', 'stray');
  git(s, 'push', '-q', 'origin', 'HEAD:main');
  const h = clone('h');
  git(h, 'checkout', '-q', '-b', 'docs');
  writeFileSync(path.join(h, 'README.md'), 'notes\n');
  git(h, 'add', 'README.md');
  git(h, 'commit', '-q', '-m', 'docs');
  unlinkSync(path.join(s, 'streams', 'notes.txt'));
  git(s, 'commit', '-qam', 'remove stray');
  git(s, 'push', '-q', 'origin', 'HEAD:main');
  git(h, 'fetch', '-q', 'origin');
  git(h, 'merge', '-q', '--no-ff', '-m', 'Update branch', 'origin/main');
  git(h, 'checkout', '-q', '-B', 'main', 'origin/main');
  git(h, 'merge', '-q', '--no-ff', '-m', 'Merge pull request', 'docs');
  git(h, 'push', '-q', 'origin', 'main');
  assert.equal((await A.append('x', note('1'), { requestId: 'r1' })).created, true);
});

test('git: a remote name that is not configured is refused, never read as a path (Round A15 L1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = clone('a');
  git(root, 'init', '-q', '--bare', '-b', 'main', path.join(dir, 'mirror'));
  const B = new ChainedStore(createGitBackend({ dir, author, remote: 'mirror' }));
  await assert.rejects(B.append('x', note('0'), { requestId: 'r0' }), /not configured/);
  await assert.rejects(openStore({ type: 'git', dir, author, accpetCommits: [] }), /unknown openStore option/);
});

// Pass 16: refused checks are kept as a list of attempts, at every step that fetched.
async function pass16Setup(t) {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const fs = await import('node:fs');
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const anchors = await import('../../core/shared/anchors.js');
  const { fixedClock } = await import('../../core/shared/time.js');
  const custody = path.join(root, 'custody.json');
  // Publish a record by hand, dated whenever the insider likes.
  const publish = (dir, stream, seq, prev, rid, writtenAt) => {
    const rec = sealRecord({ format: 'test.note', version: 1, stream, seq, prev, request_id: rid, written_at: writtenAt, writer: W, body: { text: rid } });
    const p = path.join(dir, recordPath(stream, seq));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, serializeRecord(rec));
    return rec;
  };
  return { root, clone, fs, custody, publish, fixedClock, ...anchors };
}

test('git: a check refused at the sync step still records what it saw (Round A16 H1, B16 H1, C16 M3)', { timeout: 180000 }, async (t) => {
  const { clone, fs, custody, publish, fixedClock, checkAndAdvanceAnchors, loadAnchorFile } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }), { clock });
  const r0 = (await A.append('x', note('0'), { requestId: 'x0' })).record;
  clock.set('2026-12-07T10:10:00Z');
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  const gen1 = (await loadAnchorFile(custody)).generation;
  // An insider pushes a stray file, so every sync refuses...
  const atk = clone('atk');
  fs.mkdirSync(path.join(atk, 'streams', 'x'), { recursive: true });
  fs.writeFileSync(path.join(atk, 'streams', 'x', 'junk.txt'), 'x');
  git(atk, 'add', '-A');
  git(atk, 'commit', '-q', '-m', 'junk');
  git(atk, 'push', '-q', 'origin', 'HEAD:main');
  clock.set('2026-12-07T11:00:00Z');
  const r2 = await checkAndAdvanceAnchors(C, custody);
  assert.deepEqual([r2.ok, r2.reason, r2.file_written, r2.generation], [false, 'CHECK_FAILED', true, gen1 + 1]);
  const f2 = await loadAnchorFile(custody);
  // x#0 is the anchor already, so the attempt stores no head for it: it saw nothing newer.
  assert.deepEqual(f2.attempts.map((a) => [a.at, a.heads.x?.seq]), [['2026-12-07T11:00:00.000Z', undefined]]);
  // ...then hours later removes it and publishes a record dated before the refused check.
  publish(atk, 'x', 1, r0.fingerprint, 'x1', '2026-12-07T10:20:00.000Z');
  fs.unlinkSync(path.join(atk, 'streams', 'x', 'junk.txt'));
  git(atk, 'add', '-A');
  git(atk, 'commit', '-q', '-m', 'late');
  git(atk, 'push', '-q', 'origin', 'HEAD:main');
  clock.set('2026-12-07T15:00:00Z');
  const r3 = await checkAndAdvanceAnchors(C, custody);
  assert.equal(r3.ok, true);
  assert.deepEqual(r3.unreviewed.map((u) => [u.stream, u.seq, u.kind]), [['x', 1, 'late_publish']]);
  assert.deepEqual((await loadAnchorFile(custody)).attempts, [], 'a successful check that fetched clears the attempts');
});

test('git: every refused check is kept, and an offline pass keeps them (Round A16 H2, C16 M2)', { timeout: 180000 }, async (t) => {
  const { clone, custody, publish, fixedClock, checkAndAdvanceAnchors, loadAnchorFile } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }), { clock });
  const r0 = (await A.append('x', note('0'), { requestId: 'x0' })).record;
  clock.set('2026-12-07T10:10:00Z');
  // A stream whose anchor is lost (it was checked, then dropped from the file) makes checks refuse until a person looks.
  const atk = clone('atk');
  publish(atk, 'y', 0, null, 'y0', '2026-12-07T09:00:00.000Z');
  git(atk, 'add', '-A');
  git(atk, 'commit', '-q', '-m', 'y');
  git(atk, 'push', '-q', 'origin', 'HEAD:main');
  const stale = clone('stale'); // a checkout that never sees what comes next
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  const fs = await import('node:fs');
  const file = JSON.parse(fs.readFileSync(custody, 'utf8'));
  delete file.heads.y;
  fs.writeFileSync(custody, JSON.stringify(file));
  clock.set('2026-12-07T11:00:00Z');
  assert.equal((await checkAndAdvanceAnchors(C, custody)).reason, 'UNANCHORED_STREAM');
  // Published between two refused checks: the first did not see it, the second did.
  publish(atk, 'x', 1, r0.fingerprint, 'x1', '2026-12-07T10:20:00.000Z');
  git(atk, 'add', '-A');
  git(atk, 'commit', '-q', '-m', 'x1');
  git(atk, 'push', '-q', 'origin', 'HEAD:main');
  clock.set('2026-12-07T13:00:00Z');
  assert.equal((await checkAndAdvanceAnchors(C, custody)).reason, 'UNANCHORED_STREAM');
  clock.set('2026-12-07T13:30:00Z');
  assert.equal((await checkAndAdvanceAnchors(C, custody)).reason, 'UNANCHORED_STREAM');
  // Identical heads keep only the latest time.
  assert.deepEqual((await loadAnchorFile(custody)).attempts.map((a) => a.at), ['2026-12-07T11:00:00.000Z', '2026-12-07T13:30:00.000Z']);
  // A check on an offline checkout fetches nothing, so the attempts stay.
  const off = new ChainedStore(createGitBackend({ dir: stale, author, offline: true }), { clock: fixedClock('2026-12-07T14:00:00Z') });
  const roff = await checkAndAdvanceAnchors(off, custody, { acknowledgeStreams: ['y'] });
  assert.equal(roff.ok, true, JSON.stringify([roff.reason, roff.detail, roff.check?.problems]));
  assert.equal((await loadAnchorFile(custody)).attempts.length, 2);
  clock.set('2026-12-07T15:00:00Z');
  const r = await checkAndAdvanceAnchors(C, custody, { acknowledgeStreams: ['y'] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.unreviewed.map((u) => [u.stream, u.seq, u.kind, u.detail.includes('11:00:00')]), [['x', 1, 'late_publish', true]]);
});

test('git: a refused check from a clock far ahead is reported and kept until a reset; settleMs is checked (Round A16 L1, L2)', { timeout: 120000 }, async (t) => {
  const { clone, custody, fs, fixedClock, checkAndAdvanceAnchors, loadAnchorFile, SETTLE_MS, settleMs } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }), { clock });
  await A.append('x', note('0'), { requestId: 'x0' });
  assert.equal((await checkAndAdvanceAnchors(A, custody, { initialize: true })).ok, true);
  const file = JSON.parse(fs.readFileSync(custody, 'utf8'));
  file.attempts = [{ at: '2026-12-07T18:00:00.000Z', heads: {} }];
  fs.writeFileSync(custody, JSON.stringify(file));
  clock.set('2026-12-07T10:30:00Z');
  await assert.rejects(checkAndAdvanceAnchors(A, custody, { settleMs: 1000 }), /settleMs/);
  // Kept (never dropped for another checker's clock) until a person resets the check time.
  const r0 = await checkAndAdvanceAnchors(A, custody, { settleMs: settleMs({ networkTimeoutMs: 300_000 }) });
  assert.equal(r0.ok, true);
  assert.ok(r0.check.warnings.some((w) => w.kind === 'attempt_future'));
  assert.equal(r0.covered_through, null);
  assert.equal((await loadAnchorFile(custody)).attempts.length, 1);
  const r = await checkAndAdvanceAnchors(A, custody, { settleMs: settleMs({ networkTimeoutMs: 300_000 }), resetCheckTime: true });
  assert.equal(r.ok, true);
  assert.deepEqual((await loadAnchorFile(custody)).attempts, []);
  assert.equal(r.checked_at, '2026-12-07T10:30:00.000Z');
  assert.equal(r.covered_through, new Date(Date.parse('2026-12-07T10:30:00Z') - settleMs({ networkTimeoutMs: 300_000 })).toISOString());
  assert.ok(settleMs({ networkTimeoutMs: 300_000 }) > SETTLE_MS);
});

test('git: signing settings in the machine config never block writes (Round C16 M1)', { timeout: 120000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync } = await import('node:fs');
  const cfg = path.join(root, 'system.gitconfig');
  writeFileSync(cfg, '[push]\n\tgpgSign = true\n[tag]\n\tgpgSign = true\n[log]\n\tshowSignature = true\n[commit]\n\tgpgSign = true\n');
  const old = process.env.GIT_CONFIG_SYSTEM;
  process.env.GIT_CONFIG_SYSTEM = cfg;
  t.after(() => (old === undefined ? delete process.env.GIT_CONFIG_SYSTEM : (process.env.GIT_CONFIG_SYSTEM = old)));
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  for (let i = 0; i < 2; i++) assert.equal((await A.append('x', note(String(i)), { requestId: `r${i}` })).created, true);
  assert.equal((await A.verifyAll({})).ok, true);
});

test('git: a push of very many files outside the store cannot block every check (Round B16 M1)', { timeout: 240000 }, async (t) => {
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { checkAndAdvanceAnchors } = await import('../../core/shared/anchors.js');
  const custody = path.join(root, 'custody.json');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('x', note('0'), { requestId: 'r0' });
  assert.equal((await checkAndAdvanceAnchors(A, custody, { initialize: true })).ok, true);
  const atk = clone('atk');
  const g = (args, input) => execFileSync('git', args, { cwd: atk, input, encoding: 'utf8', maxBuffer: 1 << 30, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e.invalid' } }).trim();
  git(atk, 'pull', '-q', 'origin', 'main');
  const empty = g(['hash-object', '-w', '--stdin'], '');
  // About 75 MB of `git log --name-only` output: more than any fixed output buffer allowed.
  const pad = 'x'.repeat(180);
  let lines = '';
  for (let i = 0; i < 200000; i++) lines += `100644 blob ${empty}\t${pad}${String(i).padStart(7, '0')}\n`;
  const big = g(['mktree'], lines);
  const base = g(['rev-parse', 'HEAD^{tree}']);
  const t1 = g(['mktree'], `${g(['ls-tree', 'HEAD'])}\n040000 tree ${big}\tjunk\n`);
  const c1 = g(['commit-tree', t1, '-p', 'HEAD', '-m', 'add junk']);
  const c2 = g(['commit-tree', base, '-p', c1, '-m', 'remove junk']);
  g(['push', '-q', 'origin', `${c2}:refs/heads/main`]);
  // More paths than any honest commit: refused at once (not a buffer error), and once a person
  // has accepted both commits, checks pass on this checkout and on a fresh clone.
  const r = await checkAndAdvanceAnchors(A, custody);
  assert.deepEqual([r.ok, r.reason, new Set(r.commits)], [false, 'CHECK_FAILED', new Set([c1, c2])]);
  const { acceptHistory } = await import('../../core/shared/anchors.js');
  await acceptHistory(custody, { commits: [c1, c2], reason: 'reviewed' });
  assert.equal((await checkAndAdvanceAnchors(A, custody)).ok, true);
  const fresh = new ChainedStore(createGitBackend({ dir: clone('fresh'), author, acceptCommits: [c1, c2] }));
  assert.equal((await fresh.verifyAll({})).ok, true);
});

test('git: a clone with Windows line endings opened offline names the fix (Round B16 L2)', { timeout: 120000 }, async (t) => {
  const { root, remote, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('x', note('0'), { requestId: 'r0' });
  const win = path.join(root, 'win');
  git(root, 'clone', '-q', '-c', 'core.autocrlf=true', remote, win);
  const s = await openStore({ type: 'git', dir: win, offline: true });
  await assert.rejects(s.read('x'), (e) => e.details?.reason === 'NON_CANONICAL' && e.details.crlf === true && /autocrlf false/.test(e.message));
  const v = await s.verifyAll({});
  assert.ok(v.problems.some((p) => p.kind === 'uncommitted' && p.crlf === true && /autocrlf/.test(p.detail)));
});

test('openStore: bad options are refused clearly (Round C16 L3)', async () => {
  await assert.rejects(openStore(null), (e) => e.code === 'VALIDATION');
  await assert.rejects(openStore({ dir: 'x' }), (e) => e.code === 'VALIDATION' && /unknown store type/.test(e.message));
  await assert.rejects(openStore({ type: 'constructor' }), (e) => e.code === 'VALIDATION' && /unknown store type/.test(e.message));
  await assert.rejects(openStore({ type: 'git', dir: '/tmp', acceptDuplicates: [null] }), (e) => e.code === 'VALIDATION');
  await assert.rejects(openStore({ type: 'git', dir: '/tmp', maxPushAttempts: 0 }), (e) => e.code === 'VALIDATION');
  const m = await openStore({ type: 'memory', writeTimeoutMs: 1000 });
  assert.equal(m.writeTimeoutMs ?? 1000, 1000);
});

test('restore: an accepted record skips only its body check, never format registration (Round A16 L3)', async () => {
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const store = new ChainedStore(createMemoryBackend());
  const rec = sealRecord({ format: 'nobody.registered', version: 1, stream: 'x', seq: 0, prev: null, request_id: 'r0', written_at: '2026-12-07T10:00:00.000Z', writer: W, body: {} });
  const { importRecord } = await store.beginRestore({ acceptedDuplicates: [{ stream: 'x', seq: 0 }] });
  await assert.rejects(importRecord(rec), (e) => e.code === 'VALIDATION' && /not registered/.test(e.message));
  const bad = sealRecord({ format: 'test.note', version: 1, stream: 'y', seq: 0, prev: null, request_id: 'r0', written_at: '2026-12-07T10:00:00.000Z', writer: W, body: {} });
  const r2 = await store.beginRestore({ acceptedDuplicates: [{ stream: 'y', seq: 0 }] });
  assert.equal(await r2.importRecord(bad), 'created');
});

// Pass 17.
async function memCustody(t) {
  const fs = await import('node:fs');
  const dir = await mkdtemp(path.join(tmpdir(), 'p17-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const anchors = await import('../../core/shared/anchors.js');
  const { fixedClock } = await import('../../core/shared/time.js');
  const clock = fixedClock('2026-12-07T14:00:00Z');
  const be = createMemoryBackend();
  const store = new ChainedStore(be, { clock });
  const w = (stream, rid, at, format = 'test.note', version = 1) => {
    clock.set(at);
    return store.append(stream, () => ({ format, version, body: { text: rid }, writer: W }), { requestId: rid });
  };
  return { fs, file: path.join(dir, 'anchors.json'), clock, be, store, w, ...anchors };
}

test('anchors: every record of a stream new to the anchors is judged for late publication (Round A17, B17)', async (t) => {
  const { file, clock, store, w, checkAndAdvanceAnchors } = await memCustody(t);
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  await w('ledger', 'f1', '2026-12-07T15:00:00Z');
  await w('ledger', 'f2', '2026-12-07T15:15:00Z');
  clock.set('2026-12-07T15:40:00Z');
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  // A day later an insider starts a new stream with records dated before that check.
  await w('inspector', 'c0', '2026-12-07T15:14:00Z');
  await w('inspector', 'c1', '2026-12-01T09:00:00Z');
  clock.set('2026-12-08T16:10:00Z');
  const r = await checkAndAdvanceAnchors(store, file);
  assert.equal(r.ok, true);
  assert.deepEqual(r.unreviewed.map((u) => `${u.stream}#${u.seq} ${u.kind}`), ['inspector#0 late_publish', 'inspector#1 time_backwards', 'inspector#1 late_publish']);
  // An honest new stream started after the last check is not flagged.
  await w('notes', 'n0', '2026-12-08T16:20:00Z');
  clock.set('2026-12-08T16:30:00Z');
  const r2 = await checkAndAdvanceAnchors(store, file);
  assert.ok(!r2.unreviewed.some((u) => u.stream === 'notes'));
});

test('anchors: a refused check from a slow clock never drops an earlier one (Round B17, C17)', async (t) => {
  const { file, clock, be, store, w, checkAndAdvanceAnchors, loadAnchorFile } = await memCustody(t);
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  await w('ledger', 'f0', '2026-12-07T15:00:00Z');
  clock.set('2026-12-07T15:10:00Z');
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  be.files.set('blobs/stray.txt', Buffer.from('x'));
  clock.set('2026-12-07T16:00:00Z');
  assert.equal((await checkAndAdvanceAnchors(store, file)).reason, 'CHECK_FAILED');
  clock.set('2026-12-07T15:45:00Z'); // another checker, 20 minutes slow
  const slow = await checkAndAdvanceAnchors(store, file);
  assert.equal(slow.reason, 'CHECK_FAILED');
  assert.deepEqual((await loadAnchorFile(file)).attempts.map((a) => a.at), ['2026-12-07T16:00:00.000Z']);
  await w('ledger', 'late', '2026-12-07T15:50:00Z');
  be.files.delete('blobs/stray.txt');
  clock.set('2026-12-07T16:40:00Z');
  const r = await checkAndAdvanceAnchors(store, file);
  assert.deepEqual(r.unreviewed.map((u) => `${u.stream}#${u.seq} ${u.kind}`), ['ledger#1 late_publish']);
});

test('anchors: a record in a format nobody registered goes to a person (Round B17)', async (t) => {
  const { file, clock, be, store, w, checkAndAdvanceAnchors } = await memCustody(t);
  await w('ledger', 'f0', '2026-12-07T15:00:00Z');
  assert.equal((await checkAndAdvanceAnchors(store, file, { initialize: true })).ok, true);
  const loose = new ChainedStore(be, { clock, strictFormats: false }); // stands in for a hand-made record
  clock.set('2026-12-07T15:01:00Z');
  await loose.append('ledger', () => ({ format: 'test.note', version: 99, body: { anything: 'goes' }, writer: W }), { requestId: 'v99' });
  clock.set('2026-12-07T15:10:00Z');
  const r = await checkAndAdvanceAnchors(store, file);
  assert.equal(r.ok, true);
  assert.deepEqual(r.unreviewed.map((u) => `${u.stream}#${u.seq} ${u.kind}`), ['ledger#1 unregistered_format']);
});

test('stream names: Windows device names and constructor are refused; a hand-pushed one is a stray (Round A17, B17)', { timeout: 120000 }, async (t) => {
  const store = new ChainedStore(createMemoryBackend());
  for (const s of ['aux', 'con', 'nul', 'prn', 'com1', 'lpt9', 'constructor']) {
    await assert.rejects(store.append(s, note('x'), { requestId: 'r' }), (e) => e.code === 'VALIDATION');
  }
  assert.equal((await store.append('auxiliary', note('x'), { requestId: 'r' })).created, true);
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { writeFileSync, mkdirSync, unlinkSync } = await import('node:fs');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('x', note('0'), { requestId: 'r0' });
  const h = clone('h');
  const p = path.join(h, 'streams', 'constructor', '00000', '00000000.json');
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, '{}\n');
  git(h, 'add', '-A');
  git(h, 'commit', '-q', '-m', 'by hand');
  unlinkSync(p);
  git(h, 'add', '-A');
  git(h, 'commit', '-q', '-m', 'removed');
  git(h, 'push', '-q', 'origin', 'HEAD:main');
  // Came and went: a stray, so the history passes.
  assert.equal((await A.append('x', note('1'), { requestId: 'r1' })).created, true);
});

test('openStore: on/off options must be true or false (Round C17)', async () => {
  for (const k of ['push', 'offline', 'createBranch']) {
    await assert.rejects(openStore({ type: 'git', dir: '/tmp', [k]: 'false' }), (e) => e.code === 'VALIDATION' && e.message.includes(k));
  }
});

// Pass 18.
test('git: a record a refused check saw must still be there (Round A18 H1)', { timeout: 180000 }, async (t) => {
  const { clone, custody, publish, fixedClock, checkAndAdvanceAnchors, loadAnchorFile } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const A = new ChainedStore(createGitBackend({ dir: clone('arm'), author }), { clock });
  await A.append('ledger', note('f0'), { requestId: 'f0' });
  clock.set('2026-12-07T10:10:00Z');
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  const atk = clone('atk');
  const before = git(atk, 'rev-parse', 'HEAD');
  clock.set('2026-12-07T15:15:00Z');
  await A.append('ledger', note('forecast'), { requestId: 'f1' });
  // A file that is not a record makes checks refuse while the forecast is on the remote...
  git(atk, 'pull', '-q', 'origin', 'main');
  (await import('node:fs')).mkdirSync(path.join(atk, 'streams', 'zz'), { recursive: true });
  (await import('node:fs')).writeFileSync(path.join(atk, 'streams', 'zz', 'junk.txt'), 'x');
  git(atk, 'add', '-A');
  git(atk, 'commit', '-q', '-m', 'zz');
  git(atk, 'push', '-q', 'origin', 'HEAD:main');
  clock.set('2026-12-07T15:40:00Z');
  assert.equal((await checkAndAdvanceAnchors(C, custody)).reason, 'CHECK_FAILED');
  assert.equal((await loadAnchorFile(custody)).attempts[0].heads.ledger.seq, 1);
  // ...then the branch is rewound to before the forecast.
  git(atk, 'reset', '-q', '--hard', before);
  git(atk, 'push', '-q', '-f', 'origin', 'HEAD:main');
  clock.set('2026-12-07T16:00:00Z');
  const r = await checkAndAdvanceAnchors(new ChainedStore(createGitBackend({ dir: clone('fresh'), author }), { clock }), custody);
  assert.deepEqual([r.ok, r.reason], [false, 'CHECK_FAILED']);
  assert.ok(r.check.problems.some((p) => p.kind === 'attempt_head_lost' && p.stream === 'ledger' && p.seq === 1));
  // A person who has reviewed it clears the refused checks once.
  clock.set('2026-12-07T16:10:00Z');
  const r2 = await checkAndAdvanceAnchors(new ChainedStore(createGitBackend({ dir: clone('fresh2'), author }), { clock }), custody, { dropAttempts: true });
  assert.deepEqual([r2.ok, r2.file_written], [true, true]);
  assert.deepEqual((await loadAnchorFile(custody)).attempts, []);
});

test('git: a tiny push describing a billion paths is refused at once and can be accepted (Round A18 H2)', { timeout: 180000 }, async (t) => {
  const { clone, custody, fixedClock, checkAndAdvanceAnchors, acceptHistory } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const A = new ChainedStore(createGitBackend({ dir: clone('arm'), author }), { clock });
  await A.append('ledger', note('f0'), { requestId: 'f0' });
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  const atk = clone('atk');
  const g = (args, input) => execFileSync('git', args, { cwd: atk, input, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e.invalid' } }).trim();
  git(atk, 'pull', '-q', 'origin', 'main');
  const blob = g(['hash-object', '-w', '--stdin'], 'x\n');
  let tree = g(['mktree'], Array.from({ length: 1000 }, (_, i) => `100644 blob ${blob}\tf${i}\n`).join(''));
  for (let d = 1; d < 3; d++) tree = g(['mktree'], Array.from({ length: 1000 }, (_, i) => `040000 tree ${tree}\td${i}\n`).join(''));
  const head = g(['rev-parse', 'HEAD^{tree}']);
  const withBomb = g(['mktree'], `${g(['ls-tree', 'HEAD'])}\n040000 tree ${tree}\tdocs\n`);
  const c1 = g(['commit-tree', withBomb, '-p', 'HEAD', '-m', 'add']);
  const c2 = g(['commit-tree', head, '-p', c1, '-m', 'remove']);
  g(['push', '-q', 'origin', `${c2}:refs/heads/main`]);
  clock.set('2026-12-07T10:10:00Z');
  const t0 = Date.now();
  const r = await checkAndAdvanceAnchors(C, custody);
  assert.ok(Date.now() - t0 < 30000, 'refused in moments, not after listing a billion paths');
  assert.deepEqual([r.ok, r.reason], [false, 'CHECK_FAILED']);
  assert.match(r.detail, /100000 per commit/);
  assert.deepEqual(new Set(r.commits), new Set([c1, c2]));
  const fresh = new ChainedStore(createGitBackend({ dir: clone('fresh'), author, offline: true }), { clock });
  assert.ok((await fresh.verifyAll({})).problems.some((p) => p.kind === 'too_many_paths'));
  await acceptHistory(custody, { commits: [c1, c2], reason: 'reviewed: junk folder added and removed' });
  clock.set('2026-12-07T10:20:00Z');
  const C2 = new ChainedStore(createGitBackend({ dir: clone('c2'), author, acceptCommits: [c1, c2] }), { clock });
  const r2 = await checkAndAdvanceAnchors(C2, custody);
  assert.equal(r2.ok, true);
  assert.ok(r2.check.warnings.some((w) => w.kind === 'accepted_history' && /reviewed and accepted/.test(w.detail)));
});

test('git: a check that finds the data branch missing records that it saw nothing (Round C18 M1)', { timeout: 120000 }, async (t) => {
  const { root, clone, custody, fixedClock, checkAndAdvanceAnchors, loadAnchorFile } = await pass16Setup(t);
  const remote = path.join(root, 'remote.git');
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  await C.append('ledger', note('f0'), { requestId: 'f0' });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  git(remote, 'branch', '-m', 'main', 'gone');
  clock.set('2026-12-07T11:00:00Z');
  const r = await checkAndAdvanceAnchors(C, custody);
  assert.deepEqual([r.ok, r.reason, r.file_written], [false, 'SYNC_FAILED', true]);
  assert.deepEqual((await loadAnchorFile(custody)).attempts.map((a) => [a.at, a.heads]), [['2026-12-07T11:00:00.000Z', {}]]);
});

test('anchors: a slow first push to a new stream is not taken for a lost anchor (Round B18 M1, C18 M2)', async (t) => {
  const { file, clock, store, w, checkAndAdvanceAnchors } = await memCustody(t);
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  await w('ledger', 'f0', '2026-12-07T15:13:00Z');
  clock.set('2026-12-07T15:13:30Z');
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  // Written at 15:10 by a slow writer, landed after the 15:13:30 check.
  await w('inspector', 'c0', '2026-12-07T15:10:00Z');
  clock.set('2026-12-07T15:20:00Z');
  const r = await checkAndAdvanceAnchors(store, file);
  assert.equal(r.ok, true);
  assert.deepEqual(r.unreviewed, []);
});

test('anchors: accepting a stream never waives a refused check that did not see a record (Round B18 M2, A18 L1)', async (t) => {
  const { file, clock, store, w, checkAndAdvanceAnchors } = await memCustody(t);
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  await w('ledger', 'f0', '2026-12-07T15:13:00Z');
  clock.set('2026-12-07T15:14:00Z');
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  await w('notes', 'n0', '2026-12-07T09:00:00Z'); // an old-looking new stream: refused until a person looks
  clock.set('2026-12-07T15:20:00Z');
  assert.equal((await checkAndAdvanceAnchors(store, file)).reason, 'UNANCHORED_STREAM');
  await w('notes', 'n1', '2026-12-07T15:12:00Z'); // backdated before newest_at, published after the refusal
  clock.set('2026-12-07T17:00:00Z');
  const r = await checkAndAdvanceAnchors(store, file, { acknowledgeStreams: ['notes'] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.unreviewed.map((u) => `${u.stream}#${u.seq} ${u.kind}`), ['notes#1 late_publish']);
});

test('options: timeouts, author, format names and settleMs are bounded (Round A18 L2, M1, C18 L2, L3)', async (t) => {
  const { file, store, checkAndAdvanceAnchors } = await memCustody(t);
  for (const bad of [{ networkTimeoutMs: 30 * 86400_000 }, { lockTimeoutMs: -5 }, { author: 'x' }, { author: { name: 'a\nb', email: 'e@x' } }]) {
    assert.throws(() => createGitBackend({ dir: '/tmp', ...bad }), (e) => e.code === 'VALIDATION');
  }
  await assert.rejects(openStore({ type: 'git', dir: '/tmp', networkTimeoutMs: 30 * 86400_000 }), (e) => e.code === 'VALIDATION');
  await assert.rejects(store.append('x', () => ({ format: `${'a'.repeat(200)}.b`, version: 1, body: {}, writer: W }), { requestId: 'r' }), (e) => e.code === 'VALIDATION');
  await assert.rejects(checkAndAdvanceAnchors(store, file, { settleMs: 1e16 }), (e) => e.code === 'VALIDATION');
});

test('git: one damaged record never hides the records a refused check saw before it (Round A19 H1)', { timeout: 180000 }, async (t) => {
  const { clone, custody, fixedClock, checkAndAdvanceAnchors, loadAnchorFile } = await pass16Setup(t);
  const fs = await import('node:fs');
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const A = new ChainedStore(createGitBackend({ dir: clone('arm'), author }), { clock });
  await A.append('ledger', note('f0'), { requestId: 'f0' });
  clock.set('2026-12-07T10:10:00Z');
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  const atk = clone('atk');
  const before = git(atk, 'rev-parse', 'HEAD');
  clock.set('2026-12-07T15:15:00Z');
  await A.append('ledger', note('forecast'), { requestId: 'f1' });
  // The insider's refusing push adds a damaged ledger#2 after the forecast.
  git(atk, 'pull', '-q', 'origin', 'main');
  const p = path.join(atk, recordPath('ledger', 2));
  fs.writeFileSync(p, '{"not":"a record"}\n');
  git(atk, 'add', '-A');
  git(atk, 'commit', '-q', '-m', 'x');
  git(atk, 'push', '-q', 'origin', 'HEAD:main');
  clock.set('2026-12-07T15:40:00Z');
  const r1 = await checkAndAdvanceAnchors(C, custody);
  assert.deepEqual([r1.reason, r1.file_written], ['CHECK_FAILED', true]);
  assert.equal((await loadAnchorFile(custody)).attempts[0].heads.ledger.seq, 1);
  git(atk, 'reset', '-q', '--hard', before);
  git(atk, 'push', '-q', '-f', 'origin', 'HEAD:main');
  clock.set('2026-12-07T16:00:00Z');
  const r = await checkAndAdvanceAnchors(new ChainedStore(createGitBackend({ dir: clone('fresh'), author }), { clock }), custody);
  assert.ok(r.check.problems.some((x) => x.kind === 'attempt_head_lost' && x.stream === 'ledger' && x.seq === 1));
});

test('git: a billion paths under streams/ are refused at once, and what was seen is still recorded (Round A19 H2, C19 H2)', { timeout: 180000 }, async (t) => {
  const { clone, custody, fixedClock, checkAndAdvanceAnchors, loadAnchorFile } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const A = new ChainedStore(createGitBackend({ dir: clone('arm'), author }), { clock });
  await A.append('ledger', note('f0'), { requestId: 'f0' });
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  clock.set('2026-12-07T10:30:00Z');
  await A.append('ledger', note('f1'), { requestId: 'f1' });
  const atk = clone('atk');
  const g = (args, input) => execFileSync('git', args, { cwd: atk, input, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e.invalid' } }).trim();
  const blob = g(['hash-object', '-w', '--stdin'], 'x\n');
  let tree = g(['mktree'], Array.from({ length: 1000 }, (_, i) => `100644 blob ${blob}\tf${i}\n`).join(''));
  for (let d = 1; d < 3; d++) tree = g(['mktree'], Array.from({ length: 1000 }, (_, i) => `040000 tree ${tree}\td${i}\n`).join(''));
  const streams = g(['ls-tree', 'HEAD:streams']);
  const newStreams = g(['mktree'], `${streams}\n040000 tree ${tree}\tzz\n`);
  const top = g(['ls-tree', 'HEAD']).split('\n').filter((l) => !l.endsWith('\tstreams'));
  const root = g(['mktree'], `${[...top.filter(Boolean), `040000 tree ${newStreams}\tstreams`].join('\n')}\n`);
  const c1 = g(['commit-tree', root, '-p', 'HEAD', '-m', 'bomb']);
  g(['push', '-q', 'origin', `${c1}:refs/heads/main`]);
  clock.set('2026-12-07T10:40:00Z');
  const t0 = Date.now();
  const r = await checkAndAdvanceAnchors(C, custody);
  assert.ok(Date.now() - t0 < 30000);
  assert.deepEqual([r.ok, r.reason, r.commits, r.file_written], [false, 'CHECK_FAILED', [c1], true]);
  assert.equal((await loadAnchorFile(custody)).attempts[0].heads.ledger.seq, 1);
});

test('git: checks scan only history newer than the last verified commit, and a rewrite past it is caught (Round A19 C1, H3, B19 C1)', { timeout: 240000 }, async (t) => {
  const { clone, custody, fixedClock, checkAndAdvanceAnchors, loadAnchorFile } = await pass16Setup(t);
  const fs = await import('node:fs');
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const A = new ChainedStore(createGitBackend({ dir: clone('arm'), author }), { clock });
  await A.append('ledger', note('f0'), { requestId: 'f0' });
  // Many honest-sized commits, each changing a 3,000-file folder outside the store.
  const other = clone('other');
  fs.mkdirSync(path.join(other, 'notes'));
  for (let k = 0; k < 12; k++) {
    if (k % 2 === 0) fs.mkdirSync(path.join(other, 'notes'), { recursive: true });
    if (k % 2 === 0) for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(other, 'notes', `n${i}`), `${k}\n`);
    else fs.rmSync(path.join(other, 'notes'), { recursive: true, force: true });
    git(other, 'add', '-A');
    git(other, 'commit', '-q', '-m', `notes ${k}`);
  }
  git(other, 'pull', '-q', '--rebase', 'origin', 'main');
  git(other, 'push', '-q', 'origin', 'HEAD:main');
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  clock.set('2026-12-07T10:10:00Z');
  const r1 = await checkAndAdvanceAnchors(C, custody, { initialize: true });
  assert.equal(r1.ok, true);
  const verified = (await loadAnchorFile(custody)).historyVerified;
  assert.equal(verified, git(path.dirname(custody) + '/c', 'rev-parse', 'HEAD'));
  assert.equal(r1.check.history.head, verified);
  // The next check starts from it.
  clock.set('2026-12-07T10:20:00Z');
  await A.append('ledger', note('f1'), { requestId: 'f1' });
  clock.set('2026-12-07T10:30:00Z');
  const r2 = await checkAndAdvanceAnchors(C, custody);
  assert.equal(r2.ok, true);
  assert.notEqual((await loadAnchorFile(custody)).historyVerified, verified);
  // A verified commit that is no longer in the history is a problem.
  const dangling = git(other, 'commit-tree', git(other, 'rev-parse', 'HEAD^{tree}'), '-m', 'elsewhere');
  const f = JSON.parse(fs.readFileSync(custody, 'utf8'));
  fs.writeFileSync(custody, JSON.stringify({ ...f, history_verified: dangling }));
  clock.set('2026-12-07T10:40:00Z');
  const r3 = await checkAndAdvanceAnchors(C, custody);
  assert.equal(r3.reason, 'CHECK_FAILED');
  assert.ok(r3.check.problems.some((p) => p.kind === 'history_rewritten'));
});

test('openStore: sync: false lets an anchor check record a refused fetch (Round B19 M2)', { timeout: 180000 }, async (t) => {
  const { clone, custody, fixedClock, checkAndAdvanceAnchors, loadAnchorFile } = await pass16Setup(t);
  const fs = await import('node:fs');
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const A = new ChainedStore(createGitBackend({ dir: clone('arm'), author }), { clock });
  await A.append('ledger', note('f0'), { requestId: 'f0' });
  const dir = clone('c');
  const C = new ChainedStore(createGitBackend({ dir, author }), { clock });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  const atk = clone('atk');
  fs.writeFileSync(path.join(atk, '.gitattributes'), '* text\n');
  git(atk, 'add', '-A');
  git(atk, 'commit', '-q', '-m', 'attrs');
  git(atk, 'push', '-q', 'origin', 'HEAD:main');
  await assert.rejects(openStore({ type: 'git', dir, author }), (e) => e.code === 'INTEGRITY');
  const S = await openStore({ type: 'git', dir, author, sync: false });
  const r = await checkAndAdvanceAnchors(S, custody);
  assert.deepEqual([r.reason, r.file_written], ['CHECK_FAILED', true]);
  assert.equal((await loadAnchorFile(custody)).attempts.length, 1);
  await assert.rejects(openStore({ type: 'git', dir, author, sync: 'no' }), (e) => e.code === 'VALIDATION');
});

test('anchors: the list of refused checks stays bounded and only ever claims less (Round B19 M3, A19 M2)', async (t) => {
  const { file, clock, store, w, checkAndAdvanceAnchors, loadAnchorFile } = await memCustody(t);
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  await w('ledger', 'f0', '2026-12-07T14:00:00Z');
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  await w('old', 'o0', '2026-12-01T00:00:00Z'); // an old-looking new stream keeps every check refused
  for (let i = 1; i <= 26; i++) {
    await w('ledger', `f${i}`, `2026-12-07T15:${String(i).padStart(2, '0')}:00Z`);
    clock.set(`2026-12-07T15:${String(i).padStart(2, '0')}:30Z`);
    // (Past 20, the merged oldest entry is partial, so later checks fail on that first.)
    assert.equal((await checkAndAdvanceAnchors(store, file)).reason, i <= 21 ? 'UNANCHORED_STREAM' : 'CHECK_FAILED');
  }
  const { attempts } = await loadAnchorFile(file);
  assert.equal(attempts.length, 20);
  // The oldest entry now carries a later time with the lowest head of those merged into it.
  assert.equal(attempts[0].heads.ledger.seq, 1);
  assert.equal(attempts[0].at, '2026-12-07T15:07:30.000Z');
  assert.equal(attempts.at(-1).heads.ledger.seq, 26);
});

test('formats: names over 100 characters are refused when registered, but stored records are read whatever their length (Round A19 L1, C19 L3)', async () => {
  const { sealRecord, verifyRecord } = await import('../../core/shared/envelope.js');
  assert.throws(() => registerFormat(`${'a'.repeat(120)}.b`, 1, () => {}));
  assert.throws(() => registerFormat('x.y', 2 ** 60, () => {}));
  const rec = sealRecord({ format: `${'a'.repeat(120)}.b`, version: 1, stream: 's', seq: 0, prev: null, request_id: 'r', written_at: '2026-12-07T10:00:00.000Z', writer: W, body: {} });
  assert.doesNotThrow(() => verifyRecord(rec));
  assert.throws(() => verifyRecord(sealRecord({ ...rec, seq: 2 ** 60, prev: rec.fingerprint })));
});

// ---------- pass 20 ----------

async function pass20Refused(t, attack) {
  const ctx = await pass16Setup(t);
  const { clone, custody, fixedClock, checkAndAdvanceAnchors, loadAnchorFile } = ctx;
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const A = new ChainedStore(createGitBackend({ dir: clone('arm'), author }), { clock });
  await A.append('ledger', note('f0'), { requestId: 'f0' });
  clock.set('2026-12-07T10:10:00Z');
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  const atk = clone('atk');
  const before = git(atk, 'rev-parse', 'HEAD');
  clock.set('2026-12-07T15:15:00Z');
  await A.append('ledger', note('forecast1'), { requestId: 'f1' });
  await A.append('ledger', note('forecast2'), { requestId: 'f2' });
  git(atk, 'pull', '-q', 'origin', 'main');
  await attack(atk, ctx);
  git(atk, 'add', '-A');
  git(atk, 'commit', '-q', '-m', 'x');
  git(atk, 'push', '-q', 'origin', 'HEAD:main');
  clock.set('2026-12-07T15:40:00Z');
  const r1 = await checkAndAdvanceAnchors(C, custody);
  assert.deepEqual([r1.ok, r1.reason, r1.file_written], [false, 'CHECK_FAILED', true]);
  const attempts = (await loadAnchorFile(custody)).attempts;
  git(atk, 'reset', '-q', '--hard', before);
  git(atk, 'push', '-q', '-f', 'origin', 'HEAD:main');
  clock.set('2026-12-07T16:00:00Z');
  const r = await checkAndAdvanceAnchors(new ChainedStore(createGitBackend({ dir: clone('fresh'), author }), { clock }), custody);
  return { attempts, r };
}

test('git: a refusing push that deletes, edits or bloats a record, or adds decoy streams, cannot erase what the check saw (Round A20 H1, C20 H1)', { timeout: 300000 }, async (t) => {
  const fs = await import('node:fs');
  const attacks = {
    delete: (atk) => fs.unlinkSync(path.join(atk, recordPath('ledger', 1))),
    edit: (atk) => {
      const p = path.join(atk, recordPath('ledger', 1));
      fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('forecast1', 'forecastX'));
    },
    bloat: (atk) => fs.writeFileSync(path.join(atk, recordPath('ledger', 3)), ' '.repeat(3 * 1024 * 1024)),
    decoys: (atk) => {
      for (let i = 0; i < 400; i++) {
        fs.mkdirSync(path.join(atk, 'streams', `a${String(i).padStart(4, '0')}`), { recursive: true });
        fs.writeFileSync(path.join(atk, 'streams', `a${String(i).padStart(4, '0')}`, 'junk.txt'), 'x');
      }
    },
  };
  for (const [name, attack] of Object.entries(attacks)) {
    const { attempts, r } = await pass20Refused(t, attack);
    assert.equal(attempts[0].heads.ledger?.seq, 2, name);
    assert.equal(attempts[0].partial, undefined, name);
    assert.ok(r.check.problems.some((p) => p.kind === 'attempt_head_lost' && p.stream === 'ledger'), name);
  }
});

test('git: a folder written with an odd mode spelling is counted, not handed to git (Round A20 H2)', { timeout: 180000 }, async (t) => {
  const { clone, custody, fixedClock, checkAndAdvanceAnchors } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  await C.append('ledger', note('f0'), { requestId: 'f0' });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  const atk = clone('atk');
  const g = (args, input) => execFileSync('git', args, { cwd: atk, input, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e.invalid' } }).toString().trim();
  const raw = (entries) => g(['hash-object', '-w', '-t', 'tree', '--literally', '--stdin'], Buffer.concat(entries.sort((a, b) => (a[1] < b[1] ? -1 : 1)).map(([m, n, id]) => Buffer.concat([Buffer.from(`${m} ${n}\0`), Buffer.from(id, 'hex')]))));
  const blob = g(['hash-object', '-w', '--stdin'], 'x\n');
  let tree = raw(Array.from({ length: 1000 }, (_, i) => ['100644', `f${String(i).padStart(3, '0')}`, blob]));
  for (let d = 1; d < 3; d++) tree = raw(Array.from({ length: 1000 }, (_, i) => ['40000', `d${String(i).padStart(3, '0')}`, tree]));
  const head = g(['ls-tree', 'HEAD']).split('\n').map((l) => {
    const [meta, name] = l.split('\t');
    const [m, , id] = meta.split(' ');
    return [m === '040000' ? '40000' : m, name, id];
  });
  const root = raw([...head, ['40755', 'docs', tree]]);
  const c1 = g(['commit-tree', root, '-p', 'HEAD', '-m', 'notes']);
  g(['push', '-q', 'origin', `${c1}:refs/heads/main`]);
  clock.set('2026-12-07T10:10:00Z');
  const t0 = Date.now();
  const r = await checkAndAdvanceAnchors(C, custody);
  assert.ok(Date.now() - t0 < 30000);
  assert.deepEqual([r.reason, r.commits], ['CHECK_FAILED', [c1]]);
});

test('git: an oversized commit object is named and can be accepted (Round A20 H3)', { timeout: 180000 }, async (t) => {
  const { clone, custody, fixedClock, checkAndAdvanceAnchors, acceptHistory, loadAnchorFile } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  await C.append('ledger', note('f0'), { requestId: 'f0' });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  const atk = clone('atk');
  const g = (args, input) => execFileSync('git', args, { cwd: atk, input, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e.invalid' }, maxBuffer: 1 << 26 }).toString().trim();
  const c1 = g(['commit-tree', g(['rev-parse', 'HEAD^{tree}']), '-p', 'HEAD', '-F', '-'], 'm'.repeat(200 * 1024));
  g(['push', '-q', 'origin', `${c1}:refs/heads/main`]);
  clock.set('2026-12-07T10:10:00Z');
  const r = await checkAndAdvanceAnchors(C, custody);
  assert.deepEqual([r.reason, r.commits, r.file_written], ['CHECK_FAILED', [c1], true]);
  assert.equal((await loadAnchorFile(custody)).attempts[0].heads.ledger, undefined);
  await acceptHistory(custody, { commits: [c1], reason: 'reviewed: a long commit message' });
  clock.set('2026-12-07T10:20:00Z');
  const C2 = new ChainedStore(createGitBackend({ dir: clone('c2'), author, acceptCommits: [c1] }), { clock });
  assert.equal((await checkAndAdvanceAnchors(C2, custody)).ok, true);
});

test('records: at most MAX_RECORD_BYTES, refused on append, in the push gate by size, and by readers (Round B20 F2, F1, C20 H2, A20 M2)', { timeout: 180000 }, async (t) => {
  const { MAX_RECORD_BYTES } = await import('../../core/shared/index.js');
  const mem = new ChainedStore(createMemoryBackend());
  await assert.rejects(mem.append('ledger', note('x'.repeat(MAX_RECORD_BYTES)), { requestId: 'big' }), (e) => e.code === 'VALIDATION');
  const { clone, custody, fixedClock, checkAndAdvanceAnchors } = await pass16Setup(t);
  const fs = await import('node:fs');
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  await C.append('ledger', note('f0'), { requestId: 'f0' });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  const atk = clone('atk');
  fs.writeFileSync(path.join(atk, recordPath('ledger', 1)), ' '.repeat(MAX_RECORD_BYTES + 1));
  git(atk, 'add', '-A');
  git(atk, 'commit', '-q', '-m', 'x');
  git(atk, 'push', '-q', 'origin', 'HEAD:main');
  clock.set('2026-12-07T10:10:00Z');
  const r = await checkAndAdvanceAnchors(C, custody);
  assert.equal(r.reason, 'CHECK_FAILED');
  assert.match(r.detail, /more than a record can be/);
  // A file store holding one reports it without reading it.
  const dir = await mkdtemp(path.join(tmpdir(), 'p20-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const F = await openStore({ type: 'files', dir });
  await F.append('ledger', note('ok'), { requestId: 'a' });
  fs.writeFileSync(path.join(dir, recordPath('ledger', 1)), ' '.repeat(MAX_RECORD_BYTES + 1));
  const v = await new ChainedStore(createFileBackend({ dir })).verifyAll({});
  assert.ok(v.problems.some((p) => /larger than/.test(p.detail ?? '')));
});

test('git: the verified commit is always one the remote has (Round B20 F4)', { timeout: 180000 }, async (t) => {
  const { clone, custody, fixedClock, checkAndAdvanceAnchors, loadAnchorFile } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const dir = clone('c');
  const C = new ChainedStore(createGitBackend({ dir, author }), { clock });
  await C.append('ledger', note('f0'), { requestId: 'f0' });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  // A blob saved, its writer killed before the record that would publish it.
  await C.putBlob({ big: 'data' });
  clock.set('2026-12-07T10:10:00Z');
  assert.equal((await checkAndAdvanceAnchors(new ChainedStore(createGitBackend({ dir, author }), { clock }), custody)).ok, true);
  const hv = (await loadAnchorFile(custody)).historyVerified;
  assert.equal(git(dir, 'branch', '-r', '--contains', hv).includes('origin/main'), true);
  clock.set('2026-12-07T10:20:00Z');
  assert.equal((await checkAndAdvanceAnchors(new ChainedStore(createGitBackend({ dir: clone('fresh'), author }), { clock }), custody)).ok, true);
});

test('stores: a file named streams, piles of OS files, and bad format registrations are refused (Round B20 F6, C20 M1, L1, B20 F5)', { timeout: 180000 }, async (t) => {
  const fs = await import('node:fs');
  const dir = await mkdtemp(path.join(tmpdir(), 'p20b-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'streams'), 'x');
  assert.ok((await new ChainedStore(createFileBackend({ dir })).verifyAll({})).problems.some((p) => p.kind === 'unexpected_file'));
  assert.throws(() => registerFormat('p20.x', 1, 'notfn'), (e) => e.code === 'VALIDATION');
  registerFormat('p20.y', 1, () => {});
  assert.throws(() => registerFormat('p20.y', 1, () => {}), (e) => e.code === 'VALIDATION');
  const same = () => {};
  registerFormat('p20.z', 1, same);
  registerFormat('p20.z', 1, same);
  const { loadConfig } = await import('../../core/shared/config.js');
  fs.mkdirSync(path.join(dir, 'cfg'));
  fs.symlinkSync('/dev/zero', path.join(dir, 'cfg', 'integrity.config.json'));
  await assert.rejects(loadConfig(path.join(dir, 'cfg')), (e) => e.code === 'VALIDATION');
  // More than 1000 OS files left in a git store are refused.
  const { clone, fixedClock } = await pass16Setup(t);
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock: fixedClock('2026-12-07T10:00:00Z') });
  await C.append('ledger', note('f0'), { requestId: 'f0' });
  const atk = clone('atk');
  for (let i = 0; i < 1001; i++) fs.writeFileSync(path.join(atk, 'streams', 'ledger', `._j${i}`), 'x');
  git(atk, 'add', '-A');
  git(atk, 'commit', '-q', '-m', 'junk');
  git(atk, 'push', '-q', 'origin', 'HEAD:main');
  await assert.rejects(C.sync(), (e) => /operating-system files/.test(e.message));
});

test('anchors: a refused check that could not record everything it saw fails later checks until a person drops it (Round A20 H1)', async (t) => {
  const { file, clock, store, w, checkAndAdvanceAnchors, loadAnchorFile } = await memCustody(t);
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  await w('ledger', 'f0', '2026-12-07T14:00:00Z');
  clock.set('2026-12-07T14:10:00Z');
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  const fs = await import('node:fs');
  const f = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...f, attempts: [{ at: '2026-12-07T14:20:00.000Z', heads: {}, partial: 'more than 1000 streams' }] }));
  clock.set('2026-12-07T14:30:00Z');
  const r = await checkAndAdvanceAnchors(store, file);
  assert.equal(r.reason, 'CHECK_FAILED');
  assert.ok(r.check.problems.some((p) => p.kind === 'attempt_partial'));
  assert.equal((await checkAndAdvanceAnchors(store, file, { dropAttempts: true })).ok, true);
  assert.deepEqual((await loadAnchorFile(file)).attempts, []);
});

// ---------- audit pass 21 ----------

/** A valid ledger#seq record chained to the record before it in `dir` (written by hand, as an insider would). */
async function handRecord(dir, stream, seq, text, writtenAt = '2026-12-07T15:16:00.000Z') {
  const fs = await import('node:fs');
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const prev = seq === 0 ? null : JSON.parse(fs.readFileSync(path.join(dir, recordPath(stream, seq - 1)), 'utf8')).fingerprint;
  const rec = sealRecord({ format: 'test.note', version: 1, stream, seq, prev, request_id: `hand-${text}`, written_at: writtenAt, writer: W, body: { text } });
  const p = path.join(dir, recordPath(stream, seq));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, serializeRecord(rec));
  return rec;
}
const gitIn = (cwd, args, input) => execFileSync('git', args, { cwd, input, maxBuffer: 1 << 28, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e.invalid' } }).toString().trim();

test('git: a record added in a commit too large to list, or in a merge, is still recorded by a refused check (Round A21 H1, C21 H1)', { timeout: 300000 }, async (t) => {
  const fs = await import('node:fs');
  const attacks = {
    // ledger#3 added by a commit whose object is over 64 KiB, then deleted again
    bigcommit: async (atk) => {
      await handRecord(atk, 'ledger', 3, 'hidden');
      git(atk, 'add', '-A');
      gitIn(atk, ['commit', '-q', '-F', '-'], 'm'.repeat(70 * 1024));
      fs.unlinkSync(path.join(atk, recordPath('ledger', 3)));
    },
    // ledger#3 added only by a merge commit, then deleted again
    merge: async (atk) => {
      const H = git(atk, 'rev-parse', 'HEAD');
      fs.writeFileSync(path.join(atk, 'README'), 'side\n');
      git(atk, 'add', 'README');
      const side = git(atk, 'commit-tree', git(atk, 'write-tree'), '-p', H, '-m', 'side');
      await handRecord(atk, 'ledger', 3, 'hidden');
      git(atk, 'add', '-A');
      const m = git(atk, 'commit-tree', git(atk, 'write-tree'), '-p', H, '-p', side, '-m', 'merge');
      git(atk, 'reset', '-q', m);
      fs.unlinkSync(path.join(atk, recordPath('ledger', 3)));
    },
  };
  for (const [name, attack] of Object.entries(attacks)) {
    const { attempts, r } = await pass20Refused(t, attack);
    assert.equal(attempts[0].heads.ledger?.seq, 3, name);
    assert.equal(attempts[0].partial, undefined, name);
    assert.ok(r.check.problems.some((p) => p.kind === 'attempt_head_lost' && p.stream === 'ledger'), name);
  }
  // Two different valid versions of one record: what was seen can't be pinned down, so a person looks.
  const { attempts, r } = await pass20Refused(t, async (atk) => {
    await handRecord(atk, 'ledger', 3, 'one');
    git(atk, 'add', '-A');
    git(atk, 'commit', '-q', '-m', 'one');
    await handRecord(atk, 'ledger', 3, 'two');
  });
  assert.match(attempts[0].partial ?? '', /ledger#3 was published in 2 different versions/);
  assert.ok(r.check.problems.some((p) => p.kind === 'attempt_partial'));
});

test('git: a folder with an odd mode spelling never blocks later honest writes (Round A21 H3)', { timeout: 180000 }, async (t) => {
  const { clone, custody, fixedClock, checkAndAdvanceAnchors } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  await C.append('ledger', note('f0'), { requestId: 'f0' });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  const atk = clone('atk');
  const raw = (entries) => gitIn(atk, ['hash-object', '-w', '-t', 'tree', '--literally', '--stdin'], Buffer.concat(entries.map(([m, n, id]) => Buffer.concat([Buffer.from(`${m} ${n}\0`), Buffer.from(id, 'hex')]))));
  const sub = raw([['100644', 'a', gitIn(atk, ['hash-object', '-w', '--stdin'], 'x\n')]]);
  const head = git(atk, 'ls-tree', 'HEAD').split('\n').map((l) => {
    const [meta, n] = l.split('\t');
    const [m, , id] = meta.split(' ');
    return [m === '040000' ? '40000' : m, n, id];
  });
  const c1 = git(atk, 'commit-tree', raw([['40755', 'docs', sub], ...head]), '-p', 'HEAD', '-m', 'docs');
  git(atk, 'push', '-q', 'origin', `${c1}:refs/heads/main`);
  clock.set('2026-12-07T10:10:00Z');
  assert.equal((await checkAndAdvanceAnchors(C, custody)).ok, true);
  // The next honest commit rewrites the folder's mode as git spells it: still one unchanged folder.
  const W2 = new ChainedStore(createGitBackend({ dir: clone('w2'), author }), { clock });
  assert.equal((await W2.append('ledger', note('honest'), { requestId: 'h1' })).created, true);
  clock.set('2026-12-07T10:20:00Z');
  assert.equal((await checkAndAdvanceAnchors(C, custody)).ok, true);
});

test('git: one check reads at most 64 MiB of new records and 1 GiB of unpacked new blobs (Round B21 F2, F5)', { timeout: 300000 }, async (t) => {
  const fs = await import('node:fs');
  const { gzipSync } = await import('node:zlib');
  const { createHash } = await import('node:crypto');
  const { clone, custody, fixedClock, checkAndAdvanceAnchors } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  await C.append('ledger', note('f0'), { requestId: 'f0' });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  // 280 valid records of 250 KiB each, in one push.
  const atk = clone('atk');
  const { sealRecord } = await import('../../core/shared/envelope.js');
  let prev = JSON.parse(fs.readFileSync(path.join(atk, recordPath('ledger', 0)), 'utf8')).fingerprint;
  for (let q = 1; q <= 280; q++) {
    const rec = sealRecord({ format: 'test.note', version: 1, stream: 'ledger', seq: q, prev, request_id: `big${q}`, written_at: '2026-12-07T10:05:00.000Z', writer: W, body: { text: `${q}`.padEnd(250 * 1024, 'x') } });
    const p = path.join(atk, recordPath('ledger', q));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, serializeRecord(rec));
    prev = rec.fingerprint;
  }
  git(atk, 'add', '-A');
  git(atk, 'commit', '-q', '-m', 'big records');
  const c1 = git(atk, 'rev-parse', 'HEAD');
  git(atk, 'push', '-q', 'origin', 'HEAD:main');
  clock.set('2026-12-07T10:10:00Z');
  const r1 = await checkAndAdvanceAnchors(C, custody);
  assert.equal(r1.reason, 'CHECK_FAILED');
  assert.match(r1.detail, /bytes of records, more than 67108864/);
  assert.deepEqual(r1.commits, [c1]);
  git(atk, 'reset', '-q', '--hard', 'HEAD~1');
  git(atk, 'push', '-q', '-f', 'origin', 'HEAD:main');
  // Five valid blobs that unpack to 256 MiB each (a few hundred KB as files).
  const raw = Buffer.alloc(256 * 1024 * 1024 - 16);
  for (let i = 0; i < 5; i++) {
    raw.write(`unique-${i}`, raw.length - 10);
    const hex = createHash('sha256').update(raw).digest('hex');
    const gz = gzipSync(raw, { level: 1 });
    gz[9] = 255;
    const p = path.join(atk, 'blobs', 'sha256', hex.slice(0, 2), `${hex}.gz`);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, gz);
  }
  git(atk, 'add', '-A');
  git(atk, 'commit', '-q', '-m', 'blobs');
  git(atk, 'push', '-q', 'origin', 'HEAD:main');
  clock.set('2026-12-07T10:20:00Z');
  const r2 = await checkAndAdvanceAnchors(C, custody);
  assert.equal(r2.reason, 'CHECK_FAILED');
  assert.match(r2.detail, /once unpacked/);
});

test('verifyAll: blobs unchanged since the last verified commit are not unpacked again (Round B21 F5)', { timeout: 180000 }, async (t) => {
  const { clone, custody, fixedClock, checkAndAdvanceAnchors } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }), { clock });
  const fp = await A.putBlob({ raw: 'response' });
  await A.append('ledger', note('f0'), { requestId: 'f0' });
  const dirC = clone('c');
  const C = new ChainedStore(createGitBackend({ dir: dirC, author }), { clock });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  clock.set('2026-12-07T10:10:00Z');
  assert.equal((await checkAndAdvanceAnchors(C, custody)).ok, true); // history_verified now holds the blob
  let reads = 0;
  const orig = C.getBlobBytes.bind(C);
  C.getBlobBytes = async (f) => {
    reads++;
    return orig(f);
  };
  clock.set('2026-12-07T10:20:00Z');
  assert.equal((await checkAndAdvanceAnchors(C, custody)).ok, true);
  assert.equal(reads, 0);
  // A blob file changed in the checkout is still caught (it is no longer what the commit holds).
  const fs = await import('node:fs');
  const p = path.join(dirC, 'blobs', 'sha256', fp.slice(7, 9), `${fp.slice(7)}.gz`);
  fs.writeFileSync(p, 'not gzip');
  const v = await C.verifyAll({ historyFrom: git(dirC, 'rev-parse', 'HEAD') });
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((x) => x.kind === 'bad_blob'));
});

test('putBlobBytes: more than MAX_BLOB_BYTES is refused before writing (Round C21 M2)', async () => {
  const { MAX_BLOB_BYTES } = await import('../../core/shared/index.js');
  const S = new ChainedStore(createMemoryBackend());
  await assert.rejects(S.putBlobBytes(Buffer.alloc(MAX_BLOB_BYTES + 1)), (e) => e.code === 'VALIDATION' && /limit/.test(e.message));
  assert.deepEqual(await S.listBlobs(), []);
});

test('anchors: a stream new since the last verified commit is judged as new, never refused as unanchored (Round B21 F3)', { timeout: 180000 }, async (t) => {
  const { clone, custody, fixedClock, checkAndAdvanceAnchors } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }), { clock });
  await A.append('ledger', note('f0'), { requestId: 'f0' });
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  clock.set('2026-12-07T15:00:00Z');
  await A.append('ledger', note('f1'), { requestId: 'f1' });
  clock.set('2026-12-07T15:10:00Z');
  assert.equal((await checkAndAdvanceAnchors(C, custody)).ok, true);
  // A new stream whose records are dated hours back, published by hand after that check.
  const atk = clone('atk');
  await handRecord(atk, 'side', 0, 's0', '2026-12-07T09:00:00.000Z');
  git(atk, 'add', '-A');
  git(atk, 'commit', '-q', '-m', 'side');
  git(atk, 'push', '-q', 'origin', 'HEAD:main');
  clock.set('2026-12-07T15:30:00Z');
  const r = await checkAndAdvanceAnchors(C, custody);
  assert.equal(r.ok, true);
  assert.ok(r.unreviewed.some((u) => u.stream === 'side' && u.seq === 0 && u.kind === 'late_publish'));
});

test('git: a path too long to check out is refused and its commit named (Round B21 F4)', { timeout: 180000 }, async (t) => {
  const { clone, custody, fixedClock, checkAndAdvanceAnchors } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  await C.append('ledger', note('f0'), { requestId: 'f0' });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  const atk = clone('atk');
  const blob = gitIn(atk, ['hash-object', '-w', '--stdin'], 'x\n');
  const notes = gitIn(atk, ['mktree'], `100644 blob ${blob}\t${'x'.repeat(300)}.txt\n`);
  const head = git(atk, 'ls-tree', 'HEAD');
  const c1 = git(atk, 'commit-tree', gitIn(atk, ['mktree'], `${head}\n040000 tree ${notes}\tnotes\n`), '-p', 'HEAD', '-m', 'notes');
  git(atk, 'push', '-q', 'origin', `${c1}:refs/heads/main`);
  clock.set('2026-12-07T10:10:00Z');
  const r = await checkAndAdvanceAnchors(C, custody);
  assert.deepEqual([r.reason, r.commits], ['CHECK_FAILED', [c1]]);
  assert.match(r.detail, /too long to check out/);
});

test('anchors: merging old refused checks that drops a stream marks the merged one partial (Round C21 M3)', async (t) => {
  const { file, clock, store, w, checkAndAdvanceAnchors, loadAnchorFile } = await memCustody(t);
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  await w('ledger', 'f0', '2026-12-07T14:00:00Z');
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  await w('old', 'o0', '2026-12-01T00:00:00Z'); // keeps every check refused
  for (let i = 1; i <= 21; i++) {
    await w('ledger', `f${i}`, `2026-12-07T15:${String(i).padStart(2, '0')}:00Z`);
    if (i === 2) await w('extra', 'e0', '2026-12-07T15:02:10Z'); // seen from the second attempt on
    clock.set(`2026-12-07T15:${String(i).padStart(2, '0')}:30Z`);
    assert.equal((await checkAndAdvanceAnchors(store, file)).reason, 'UNANCHORED_STREAM');
  }
  const { attempts } = await loadAnchorFile(file);
  assert.equal(attempts.length, 20);
  assert.match(attempts[0].partial ?? '', /left out/);
  assert.equal(attempts[1].partial, undefined);
});

test('formats: registerFormat options must be an object with a true/false replace (Round A21)', () => {
  const v = () => {};
  assert.throws(() => registerFormat('test.opts', 1, v, null), (e) => e.code === 'VALIDATION');
  assert.throws(() => registerFormat('test.opts', 1, v, { replace: 'yes' }), (e) => e.code === 'VALIDATION');
  registerFormat('test.opts', 1, v, { replace: false });
});

// ---------- audit pass 22 ----------

test('git: a reverted pair of commits with 100,000 bad paths can be accepted, and checks then pass (Round B22 H1)', { timeout: 180000 }, async (t) => {
  const { clone, custody, fixedClock, checkAndAdvanceAnchors, acceptHistory } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  await C.append('ledger', note('f0'), { requestId: 'f0' });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  const X = clone('x');
  const E = gitIn(X, ['hash-object', '-w', '--stdin'], '');
  const T1 = gitIn(X, ['mktree'], Array.from({ length: 1000 }, (_, i) => `100644 blob ${E}\tf${i}`).join('\n') + '\n');
  const T100 = gitIn(X, ['mktree'], Array.from({ length: 100 }, (_, i) => `040000 tree ${T1}\td${i}`).join('\n') + '\n');
  const base = git(X, 'rev-parse', 'HEAD');
  const withS = gitIn(X, ['mktree'], [...git(X, 'ls-tree', 'HEAD').split('\n'), `040000 tree ${T100}\tStreams`].join('\n') + '\n');
  const add = git(X, 'commit-tree', withS, '-p', base, '-m', 'add Streams/ by mistake');
  const rm = git(X, 'commit-tree', git(X, 'rev-parse', 'HEAD^{tree}'), '-p', add, '-m', 'remove it again');
  git(X, 'push', '-q', 'origin', `${rm}:refs/heads/main`);
  clock.set('2026-12-07T10:10:00Z');
  const r1 = await checkAndAdvanceAnchors(C, custody);
  assert.equal(r1.reason, 'CHECK_FAILED');
  assert.deepEqual(new Set(r1.commits), new Set([add, rm])); // both named, so both can be accepted at once
  assert.ok(r1.detail.length < 100000);
  await acceptHistory(custody, { commits: r1.commits, reason: 'reviewed: added by mistake, removed again' });
  clock.set('2026-12-07T10:20:00Z');
  const r2 = await checkAndAdvanceAnchors(C, custody);
  assert.equal(r2.ok, true, r2.detail);
  assert.equal(r2.check.warnings.filter((w) => w.kind === 'accepted_history').length, 2);
});

test('git: path listings are bounded in bytes, not just lines, and the heaviest commits are named (Round B22 H2, C22 H1)', { timeout: 240000 }, async (t) => {
  const { clone, custody, fixedClock, checkAndAdvanceAnchors } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  await C.append('ledger', note('f0'), { requestId: 'f0' });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  // Two commits, each adding 100,000 stray files whose paths are ~2.5 KB long (a push of a few KB).
  const X = clone('x');
  const E = gitIn(X, ['hash-object', '-w', '--stdin'], '');
  const leaf = gitIn(X, ['mktree'], Array.from({ length: 1000 }, (_, i) => `100644 blob ${E}\tf${i}`).join('\n') + '\n');
  let deep = gitIn(X, ['mktree'], Array.from({ length: 100 }, (_, i) => `040000 tree ${leaf}\td${i}`).join('\n') + '\n');
  for (let k = 0; k < 10; k++) deep = gitIn(X, ['mktree'], `040000 tree ${deep}\t${String(k).padEnd(240, 'n')}\n`);
  let h = git(X, 'rev-parse', 'HEAD');
  const named = [];
  for (const top of ['za', 'zb']) {
    const streams = gitIn(X, ['mktree'], [...(named.length ? [`040000 tree ${deep}\tza`] : []), `040000 tree ${deep}\t${top}`].join('\n') + '\n');
    const rootTree = gitIn(X, ['mktree'], [...git(X, 'ls-tree', h).split('\n').filter((l) => !l.endsWith('\tstreams')), `040000 tree ${gitIn(X, ['mktree'], [...git(X, 'ls-tree', `${h}:streams`).split('\n').filter((l) => l && !/\tz[ab]$/.test(l)), ...gitIn(X, ['ls-tree', streams], '').split('\n')].join('\n') + '\n')}\tstreams`].join('\n') + '\n');
    h = git(X, 'commit-tree', rootTree, '-p', h, '-m', top);
    named.push(h);
  }
  git(X, 'push', '-q', 'origin', `${h}:refs/heads/main`);
  clock.set('2026-12-07T10:10:00Z');
  const before = process.memoryUsage().rss;
  const r = await checkAndAdvanceAnchors(C, custody);
  assert.equal(r.reason, 'CHECK_FAILED');
  assert.match(r.detail, /path bytes/);
  assert.ok(r.commits.length > 0 && r.commits.every((c) => named.includes(c)));
  assert.ok(process.memoryUsage().rss - before < 1.5 * 1024 ** 3);
});

test('git: a blob padded to many times its content is refused, and a writer\'s own large blobs never hit the per-check volume caps (Round A22 H2, M1)', { timeout: 240000 }, async (t) => {
  const fs = await import('node:fs');
  const { createHash } = await import('node:crypto');
  const { gzipSync } = await import('node:zlib');
  const { clone, custody, fixedClock, checkAndAdvanceAnchors } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }), { clock });
  await A.append('ledger', note('f0'), { requestId: 'f0' });
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  // A gzip whose header carries a 4 MB comment, around 12 bytes of content.
  const X = clone('x');
  const content = Buffer.from('hello padded');
  const hex = createHash('sha256').update(content).digest('hex');
  const plain = gzipSync(content);
  const padded = Buffer.concat([plain.subarray(0, 3), Buffer.from([0x10]), plain.subarray(4, 10), Buffer.alloc(4 * 1024 * 1024, 0x61), Buffer.from([0]), plain.subarray(10)]);
  const { gunzipSync } = await import('node:zlib');
  assert.deepEqual(gunzipSync(padded), content); // valid gzip, right content
  const p = path.join(X, 'blobs', 'sha256', hex.slice(0, 2), `${hex}.gz`);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, padded);
  git(X, 'add', '-A');
  git(X, 'commit', '-q', '-m', 'padded');
  const c1 = git(X, 'rev-parse', 'HEAD');
  git(X, 'push', '-q', 'origin', 'HEAD:main');
  clock.set('2026-12-07T10:10:00Z');
  const r = await checkAndAdvanceAnchors(C, custody);
  assert.deepEqual([r.reason, r.commits], ['CHECK_FAILED', [c1]]);
  git(X, 'reset', '-q', '--hard', 'HEAD~1');
  git(X, 'push', '-q', '-f', 'origin', 'HEAD:main');
  // A writer saves 5 blobs of 220 MiB (over 1 GiB unpacked) and then a record: its own write goes out.
  const big = Buffer.alloc(220 * 1024 * 1024);
  for (let i = 0; i < 5; i++) {
    big.write(`blob-${i}`, 0);
    await A.putBlobBytes(big);
  }
  clock.set('2026-12-07T10:20:00Z');
  assert.equal((await A.append('ledger', note('after blobs'), { requestId: 'f1' })).created, true);
});

test('anchors: a flood of warned records is kept as one range per stream and kind, cleared by acknowledge through (Round B22 M2)', async (t) => {
  const { file, clock, store, w, checkAndAdvanceAnchors, loadAnchorFile, fs } = await memCustody(t);
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  await w('ledger', 'f0', '2026-12-07T14:00:00Z');
  clock.set('2026-12-07T14:10:00Z');
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  // 1500 records dated well before that check, published after it.
  for (let i = 0; i < 1500; i++) await w('flood', `x${i}`, '2026-12-07T14:02:00Z');
  clock.set('2026-12-07T15:00:00Z');
  const r = await checkAndAdvanceAnchors(store, file);
  assert.equal(r.ok, true);
  const late = r.unreviewed.filter((u) => u.kind === 'late_publish');
  assert.deepEqual(late.map((u) => [u.stream, u.seq, u.through, u.count]), [['flood', 0, 1499, 1500]]);
  assert.ok(fs.statSync(file).size < 20000);
  assert.equal((await loadAnchorFile(file)).unreviewed.length, r.unreviewed.length);
  // A partial acknowledgement doesn't clear a range; one through its end does.
  clock.set('2026-12-07T15:10:00Z');
  assert.ok((await checkAndAdvanceAnchors(store, file, { acknowledge: [{ stream: 'flood', through: 10 }] })).unreviewed.some((u) => u.stream === 'flood'));
  clock.set('2026-12-07T15:20:00Z');
  const r3 = await checkAndAdvanceAnchors(store, file, { acknowledge: [{ stream: 'flood', through: 1499 }] });
  assert.equal(r3.unreviewed.filter((u) => u.stream === 'flood' && u.kind === 'late_publish').length, 0);
});

test('anchors: merging refused checks that lowers a head marks the merged one partial (Round A22 M2, C22 M2)', async (t) => {
  const { file, clock, store, w, checkAndAdvanceAnchors, loadAnchorFile } = await memCustody(t);
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  await w('ledger', 'f0', '2026-12-07T14:00:00Z');
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  await w('old', 'o0', '2026-12-01T00:00:00Z'); // keeps every check refused
  for (let i = 1; i <= 21; i++) {
    await w('ledger', `f${i}`, `2026-12-07T15:${String(i).padStart(2, '0')}:00Z`);
    clock.set(`2026-12-07T15:${String(i).padStart(2, '0')}:30Z`);
    assert.equal((await checkAndAdvanceAnchors(store, file)).reason, 'UNANCHORED_STREAM');
  }
  const { attempts } = await loadAnchorFile(file);
  assert.match(attempts[0].partial ?? '', /1 kept at the lower head/);
  const r = await checkAndAdvanceAnchors(store, file, { acknowledgeStreams: ['old'] });
  assert.ok(r.check.problems.some((p) => p.kind === 'attempt_partial'));
});

// ---------- audit pass 23 ----------

test('git: what an accepted commit did to stored records is shown before accepting and in every check after (Round A23 H2)', { timeout: 180000 }, async (t) => {
  const fs = await import('node:fs');
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }));
  await A.append('ledger', note('r0'), { requestId: 'r0' });
  await A.append('ledger', note('r1'), { requestId: 'r1' });
  const verified = git(dirA, 'rev-parse', 'HEAD');
  await A.append('ledger', note('r2'), { requestId: 'r2' });
  // One commit adds a case-variant path and deletes ledger#2; the next removes the path again.
  const m = clone('m');
  fs.mkdirSync(path.join(m, 'Streams'));
  fs.writeFileSync(path.join(m, 'Streams', 'x'), 'x\n');
  git(m, 'add', 'Streams/x');
  git(m, 'rm', '-q', recordPath('ledger', 2));
  git(m, 'commit', '-q', '-m', 'tidy');
  git(m, 'rm', '-q', 'Streams/x');
  git(m, 'commit', '-q', '-m', 'tidy 2');
  git(m, 'push', '-q', 'origin', 'main');
  const e = await A.sync().then(() => null, (x) => x);
  assert.equal(e?.details?.reason, 'RECORD_MODIFIED');
  assert.match(e.message, /D streams\/ledger\/00000\/00000002\.json/);
  const CI = new ChainedStore(createGitBackend({ dir: clone('ci'), author, acceptCommits: e.details.commits }));
  const v = await CI.verifyAll({ historyFrom: verified });
  assert.ok(v.warnings.some((w) => w.kind === 'accepted_history' && /changed a stored file: D streams\/ledger\/00000\/00000002\.json/.test(w.detail)));
});

test('git: many commits comparing the same two large trees are named in seconds, not walked for hours (Round A23 H1)', { timeout: 300000 }, async (t) => {
  const { clone, custody, fixedClock, checkAndAdvanceAnchors } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  await C.append('ledger', note('f0'), { requestId: 'f0' });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  const X = clone('x');
  const E = gitIn(X, ['hash-object', '-w', '--stdin'], '');
  // Two ~12 MiB folders that differ in one entry, and 600 commits switching between them.
  const names = Array.from({ length: 300000 }, (_, i) => `100644 blob ${E}\tf${String(i).padStart(7, '0')}`);
  const x1 = gitIn(X, ['mktree'], names.join('\n') + '\n');
  const x2 = gitIn(X, ['mktree'], [...names, `100644 blob ${E}\tzz`].join('\n') + '\n');
  const top = git(X, 'ls-tree', 'HEAD').split('\n');
  const r1 = gitIn(X, ['mktree'], [...top, `040000 tree ${x1}\tx`].join('\n') + '\n');
  const r2 = gitIn(X, ['mktree'], [...top, `040000 tree ${x2}\tx`].join('\n') + '\n');
  let h = git(X, 'rev-parse', 'HEAD');
  const lines = [];
  for (let i = 0; i < 600; i++) lines.push(`commit refs/heads/main\nmark :${i + 1}\ncommitter T <t@e.invalid> 1765100000 +0000\ndata 1\nx\n${i === 0 ? `from ${h}\n` : ''}M 040000 ${i % 2 ? x2 : x1} x\n`);
  gitIn(X, ['fast-import', '--quiet'], lines.join('\n'));
  h = git(X, 'rev-parse', 'refs/heads/main');
  void r1;
  void r2;
  git(X, 'push', '-q', '-f', 'origin', `${h}:refs/heads/main`);
  clock.set('2026-12-07T10:10:00Z');
  const t0 = Date.now();
  const r = await checkAndAdvanceAnchors(C, custody);
  assert.ok(Date.now() - t0 < 60000, `${Date.now() - t0} ms`);
  assert.equal(r.reason, 'CHECK_FAILED');
  assert.match(r.detail, /need more reading than any honest push/);
  assert.ok(r.commits.length > 0);
});

test('git: a fresh clone names a flood of records added since the last verified check (Round B23 H1)', { timeout: 240000 }, async (t) => {
  const fs = await import('node:fs');
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const { clone, custody, fixedClock, checkAndAdvanceAnchors } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }), { clock });
  await A.append('ledger', note('f0'), { requestId: 'f0' });
  const C0 = new ChainedStore(createGitBackend({ dir: clone('c0'), author }), { clock });
  assert.equal((await checkAndAdvanceAnchors(C0, custody, { initialize: true })).ok, true);
  clock.set('2026-12-07T10:10:00Z');
  assert.equal((await checkAndAdvanceAnchors(C0, custody)).ok, true);
  const atk = clone('atk');
  let prev = JSON.parse(fs.readFileSync(path.join(atk, recordPath('ledger', 0)), 'utf8')).fingerprint;
  for (let q = 1; q <= 280; q++) {
    const rec = sealRecord({ format: 'test.note', version: 1, stream: 'ledger', seq: q, prev, request_id: `big${q}`, written_at: '2026-12-07T10:12:00.000Z', writer: W, body: { text: `${q}`.padEnd(250 * 1024, 'x') } });
    fs.mkdirSync(path.dirname(path.join(atk, recordPath('ledger', q))), { recursive: true });
    fs.writeFileSync(path.join(atk, recordPath('ledger', q)), serializeRecord(rec));
    prev = rec.fingerprint;
  }
  git(atk, 'add', '-A');
  git(atk, 'commit', '-q', '-m', 'flood');
  const c1 = git(atk, 'rev-parse', 'HEAD');
  git(atk, 'push', '-q', 'origin', 'HEAD:main');
  // A fresh clone (as in CI) never ran the push gate on these.
  clock.set('2026-12-07T10:20:00Z');
  const r = await checkAndAdvanceAnchors(new ChainedStore(createGitBackend({ dir: clone('fresh'), author }), { clock }), custody);
  assert.equal(r.reason, 'CHECK_FAILED');
  assert.ok(r.check.problems.some((p) => p.kind === 'too_much_added' && p.detail.includes(c1.slice(0, 12))));
});

test('git: a blob file that is not plain gzip is a bad_blob for verifyAll too (Round A23 M1)', { timeout: 120000 }, async (t) => {
  const fs = await import('node:fs');
  const { createHash } = await import('node:crypto');
  const { gzipSync } = await import('node:zlib');
  const { root, clone } = await setup();
  t.after(() => rm(root, { recursive: true, force: true }));
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  await A.append('ledger', note('r0'), { requestId: 'r0' });
  const X = clone('x');
  const content = Buffer.from('hi');
  const hex = createHash('sha256').update(content).digest('hex');
  const plain = gzipSync(content);
  // FEXTRA with 1000 bytes of padding: valid gzip of the right content.
  const extra = Buffer.alloc(1002);
  extra.writeUInt16LE(1000, 0);
  const gz = Buffer.concat([plain.subarray(0, 3), Buffer.from([0x04]), plain.subarray(4, 10), extra, plain.subarray(10)]);
  const p = path.join(X, 'blobs', 'sha256', hex.slice(0, 2), `${hex}.gz`);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, gz);
  git(X, 'add', '-A');
  git(X, 'commit', '-q', '-m', 'blob');
  git(X, 'push', '-q', 'origin', 'HEAD:main');
  const F = new ChainedStore(createGitBackend({ dir: clone('fresh'), author }));
  const v = await F.verifyAll({});
  assert.ok(v.problems.some((x) => x.kind === 'bad_blob' && /not plain gzip/.test(x.detail)));
  assert.deepEqual(await F.getBlobBytes(`sha256:${hex}`), content); // readers still get the content
});

test('git: a fetch may not put more than 256 MiB of files outside the store on disk; editing .DS_Store is fine (Round B23 M1, L1)', { timeout: 240000 }, async (t) => {
  const fs = await import('node:fs');
  const { clone, custody, fixedClock, checkAndAdvanceAnchors } = await pass16Setup(t);
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const dirA = clone('a');
  const A = new ChainedStore(createGitBackend({ dir: dirA, author }), { clock });
  await A.append('ledger', note('f0'), { requestId: 'f0' });
  const C = new ChainedStore(createGitBackend({ dir: clone('c'), author }), { clock });
  assert.equal((await checkAndAdvanceAnchors(C, custody, { initialize: true })).ok, true);
  const X = clone('x');
  // .DS_Store added, then edited: allowed.
  fs.writeFileSync(path.join(X, 'streams', '.DS_Store'), 'a');
  git(X, 'add', '-f', '-A');
  git(X, 'commit', '-q', '-m', 'ds');
  fs.writeFileSync(path.join(X, 'streams', '.DS_Store'), 'b');
  git(X, 'add', '-f', '-A');
  git(X, 'commit', '-q', '-m', 'ds2');
  git(X, 'push', '-q', 'origin', 'HEAD:main');
  clock.set('2026-12-07T10:10:00Z');
  assert.equal((await A.append('ledger', note('f1'), { requestId: 'f1' })).created, true);
  // One 16 MiB file at 20 paths: a small push, 320 MiB on disk.
  git(X, 'pull', '-q', 'origin', 'main');
  const big = gitIn(X, ['hash-object', '-w', '--stdin'], Buffer.alloc(16 * 1024 * 1024, 0x41));
  const assets = gitIn(X, ['mktree'], Array.from({ length: 20 }, (_, i) => `100644 blob ${big}\tcopy${i}`).join('\n') + '\n');
  const rootTree = gitIn(X, ['mktree'], [...git(X, 'ls-tree', 'HEAD').split('\n'), `040000 tree ${assets}\tassets`].join('\n') + '\n');
  const c1 = git(X, 'commit-tree', rootTree, '-p', 'HEAD', '-m', 'assets');
  git(X, 'push', '-q', 'origin', `${c1}:refs/heads/main`);
  clock.set('2026-12-07T10:20:00Z');
  const r = await checkAndAdvanceAnchors(C, custody);
  assert.deepEqual([r.reason, r.commits], ['CHECK_FAILED', [c1]]);
  assert.match(r.detail, /outside the store/);
});
