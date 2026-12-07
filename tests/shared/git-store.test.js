// The data-repository backend: two checkouts of one remote writing at once,
// as Arm A and Arm B do at the reference time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ChainedStore, createGitBackend } from '../../core/shared/store/index.js';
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
  const { recordPath } = await import('../../core/shared/store/index.js');
  const A = new ChainedStore(createGitBackend({ dir: clone('a'), author }));
  for (let i = 0; i < 3; i++) await A.append('x', noteW(`a${i}`), { requestId: `a${i}` });
  const anchors = await A.anchors();

  // An operator edits the newest record, re-seals it, and pushes an ordinary
  // fast-forward commit (no force-push needed).
  const evil = clone('evil');
  const p = path.join(evil, ...recordPath('x', 2).split('/'));
  const rec = JSON.parse(readFileSync(p, 'utf8'));
  writeFileSync(p, JSON.stringify(sealRecord({ ...rec, body: { text: 'rewritten' } })));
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
    const commit = b.commit;
    b.commit = async (...a) => {
      try {
        return await commit(...a);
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
