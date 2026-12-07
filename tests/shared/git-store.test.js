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
