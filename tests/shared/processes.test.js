// Separate OS processes writing one files store, and writers killed mid-write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ChainedStore, createFileBackend } from '../../core/shared/store/index.js';
import { registerFormat } from '../../core/shared/envelope.js';

registerFormat('test.note', 1, () => {});
const worker = fileURLToPath(new URL('../fixtures/append-worker.mjs', import.meta.url));
const run = (args) =>
  new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [worker, ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('exit', (code, signal) => (code === 0 || signal ? resolve({ code, signal }) : reject(new Error(err))));
  });

test('six processes appending at once never fork the chain or duplicate a request', { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'iproc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await Promise.all([0, 1, 2, 3, 4, 5].map((w) => run([dir, `w${w}`, '15'])));
  await Promise.all([0, 1, 2].map((w) => run([dir, `s${w}`, '10', 'shared'])));
  const v = await new ChainedStore(createFileBackend({ dir })).verifyChain('notes');
  assert.equal(v.ok, true, JSON.stringify(v.problems));
  assert.equal(v.count, 6 * 15 + 10);
});

test('writers killed mid-write leave no partial record and a rerun adds no duplicates (PI06)', { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ikill-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (let k = 0; k < 6; k++) {
    const p = spawn(process.execPath, [worker, dir, 'k', '200', 'shared'], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 60 + k * 25));
    p.kill('SIGKILL');
    await new Promise((r) => p.on('exit', r));
  }
  const before = await new ChainedStore(createFileBackend({ dir })).verifyChain('notes');
  assert.equal(before.ok, true, JSON.stringify(before.problems));
  await run([dir, 'k', '200', 'shared']); // the same requests again, to completion
  const after = await new ChainedStore(createFileBackend({ dir })).verifyChain('notes');
  assert.equal(after.ok, true, JSON.stringify(after.problems));
  assert.equal(after.count, 200);
});
