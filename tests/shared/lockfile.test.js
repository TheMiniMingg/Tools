import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, utimes } from 'node:fs/promises';
import { tmpdir, hostname } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { acquireLock } from '../../core/shared/lockfile.js';

const worker = fileURLToPath(new URL('../fixtures/lock-worker.mjs', import.meta.url));
const run = (args) =>
  new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [worker, ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    c.stderr.on('data', (d) => (err += d));
    c.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`worker failed: ${err}`))));
  });

/** A pid that certainly isn't running. */
async function deadPid() {
  const c = spawn(process.execPath, ['-e', '0']);
  await new Promise((r) => c.on('exit', r));
  return c.pid;
}

test('a stale lock is taken over by exactly one waiter, never two at once (Round A4 H1, B4 M5)', { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ilock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (let round = 0; round < 4; round++) {
    const lockFile = path.join(dir, `r${round}.lock`);
    const log = path.join(dir, `r${round}.log`);
    await writeFile(log, '');
    // Left behind by a process that was killed while holding it.
    await writeFile(lockFile, JSON.stringify({ pid: await deadPid(), host: hostname(), at: new Date().toISOString(), token: 'dead' }));
    await Promise.all(Array.from({ length: 6 }, (_, i) => run([lockFile, log, `w${i}`, '3'])));
    let inside = 0;
    let max = 0;
    let entries = 0;
    const events = (await readFile(log, 'utf8')).trim().split('\n').map((l) => l.split(' '));
    events.sort((a, b) => (BigInt(a[2]) < BigInt(b[2]) ? -1 : 1));
    for (const [kind] of events) {
      inside += kind === 'enter' ? 1 : -1;
      if (kind === 'enter') entries++;
      max = Math.max(max, inside);
    }
    assert.equal(max, 1, `round ${round}: ${max} holders at once`);
    assert.equal(entries, 18);
  }
});

test('release never removes a lock someone else holds; a lock with a stopped heartbeat is stale', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ilock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'x.lock');
  const a = await acquireLock(file, { staleMs: 500, heartbeatMs: 50 });
  // A holds it and its heartbeat keeps it fresh: B times out.
  await assert.rejects(acquireLock(file, { timeoutMs: 800, staleMs: 500 }), (e) => e.code === 'LOCKED');
  assert.equal(await a.held(), true);
  await a.release();
  // A lock from another host whose heartbeat stopped long ago is taken over.
  await writeFile(file, JSON.stringify({ pid: 1, host: 'elsewhere', at: '2020-01-01T00:00:00Z', token: 'old' }));
  const old = new Date(Date.now() - 10_000);
  await utimes(file, old, old);
  const b = await acquireLock(file, { staleMs: 500, timeoutMs: 5000 });
  assert.equal(await b.held(), true);
  // Someone breaks B's lock and takes it: B's release leaves the new holder alone.
  await rm(file);
  const c = await acquireLock(file, { timeoutMs: 1000 });
  assert.equal(await b.held(), false);
  await b.release();
  assert.equal(await c.held(), true);
  await c.release();
});

test('a lock that cannot be removed ends in LOCKED, not a hang; a future-dated lock from a dead holder is still taken over (Round C5 M1, L2)', { timeout: 30000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ilock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { mkdir } = await import('node:fs/promises');
  // A directory where the lock file should be, inside a folder we then make unwritable is hard to set up as root,
  // so use a breaker that never goes stale (a live holder) to block every takeover.
  const file = path.join(dir, 'x.lock');
  await writeFile(file, JSON.stringify({ pid: process.pid, host: 'elsewhere', at: 'x', token: 'other' }));
  await writeFile(`${file}.break`, JSON.stringify({ pid: process.pid, host: hostname(), at: 'x', token: 'b' }));
  const t0 = Date.now();
  await assert.rejects(acquireLock(file, { timeoutMs: 1500, staleMs: 200 }), (e) => e.code === 'LOCKED');
  assert.ok(Date.now() - t0 < 5000);
  await rm(`${file}.break`);
  // Dated a day ahead by another machine's clock: watched untouched for staleMs, it is stale.
  const future = new Date(Date.now() + 86_400_000);
  await utimes(file, future, future);
  const l = await acquireLock(file, { timeoutMs: 5000, staleMs: 300 });
  assert.equal(await l.held(), true);
  await l.release();
  void mkdir;
});
