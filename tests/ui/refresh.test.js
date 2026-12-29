// A dashboard that stays open sees what others save: every read of the page pulls the data
// repository first, and says so when it can't. Made-up records on a local git remote.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { startServer } from '../../dashboard/server.js';
import { ledgerBackend, demoBackend } from '../../cli/lib/backend.js';
import { run } from './helpers.js';
import { NEEDS, tmp, madeUp } from './made-up.js';

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const clone = (base, name) => {
  git(base, 'clone', '-q', path.join(base, 'o.git'), name);
  const dir = path.join(base, name);
  git(dir, 'config', 'user.name', 'tester'); git(dir, 'config', 'user.email', 'tester@example.invalid');
  return dir;
};
/** Made-up records on a bare remote, with two copies of it. */
const twoCopies = async () => {
  const src = await madeUp(), base = tmp();
  git(base, 'init', '-q', '--bare', '-b', 'main', 'o.git');
  const a = clone(base, 'a');
  git(a, 'checkout', '-q', '-B', 'main');
  fs.cpSync(src, a, { recursive: true });
  git(a, 'add', '.'); git(a, 'commit', '-qm', 'made-up records'); git(a, 'push', '-q', 'origin', 'main');
  return { base, remote: path.join(base, 'o.git'), a, b: clone(base, 'b') };
};
/** Settle the first waiting result from another copy, through the command line as a person would. */
const settleFrom = async (dir) => {
  const waiting = JSON.parse((await run(['ledger', 'list', '--status', 'waiting', '--json', '--data', dir], { env: {} })).out);
  assert.ok(waiting.length > 0);
  const o = waiting[0].outcome_id;
  const r = await run(['ledger', 'settle', o, '--close', '101.25', '--evidence', 'evidence/made-up.png', '--yes', '--data', dir], { env: { INTEGRITY_USER: 'other' } });
  assert.equal(r.code, 0, r.err);
  return o;
};
const statusOf = (s, o) => s.forecasts.find((f) => f.outcome_id === o).status;
const withPage = async (dir, fn) => {
  const backend = await ledgerBackend({ data: dir, env: {} });
  const srv = await startServer({ backend, port: 0 });
  const read = async () => {
    const res = await fetch(`${srv.origin}/api/snapshot`, { headers: { 'x-integrity-key': srv.key } });
    assert.equal(res.status, 200);
    return res.json();
  };
  try { await fn({ backend, read }); } finally { await srv.close(); }
};
/** The dashboard's util.js, run in a sandbox: returns its IX. */
const util = () => {
  const w = {};
  const ctx = vm.createContext({ window: w, document: { documentElement: { dataset: {} }, getElementById: () => null }, localStorage: { getItem: () => null, setItem() {} }, navigator: {}, matchMedia: () => ({ matches: false, addEventListener() {} }), location: { hash: '' }, console, URLSearchParams, Intl, Date, Math, JSON });
  vm.runInContext(fs.readFileSync(new URL('../../dashboard/public/util.js', import.meta.url), 'utf8'), ctx);
  return w.IX;
};

test('an open dashboard shows a result another copy saved, without a restart', { skip: NEEDS }, async () => {
  const { a, b } = await twoCopies();
  await withPage(a, async ({ backend, read }) => {
    const first = await read();
    assert.equal(first.stale, undefined);
    const o = await settleFrom(b);
    // Without a pull (the commands, which have just opened the copy) only this copy is read.
    assert.equal((await backend.snapshot()).rev, first.rev);
    const next = await read();
    assert.notEqual(next.rev, first.rev);
    assert.equal(statusOf(first, o), 'waiting');
    assert.equal(statusOf(next, o), 'settled');
    assert.ok(next.chain.records > first.chain.records);
    assert.equal(next.chain.ok, true);
    assert.equal(util().sameData(first, next), false);
  });
});

test('nothing new is not “newer data”: only the times differ', { skip: NEEDS }, async () => {
  const { a } = await twoCopies();
  await withPage(a, async ({ read }) => {
    const x = await read(), y = await read();
    assert.notEqual(x.generated_at, y.generated_at);
    assert.equal(util().sameData(x, y), true);
    const z = JSON.parse(JSON.stringify(y));
    z.chain.ok = false; // a change that saves no record still counts
    assert.equal(util().sameData(x, z), false);
  });
});

test('when the data repository goes away the page keeps the last copy and says since when', { skip: NEEDS }, async () => {
  const { a, b, remote } = await twoCopies();
  await withPage(a, async ({ read }) => {
    const first = await read();
    const o = await settleFrom(b);
    fs.renameSync(remote, `${remote}.away`);
    const gone = await read();
    assert.ok(gone.stale.since <= first.generated_at, 'since is when the last good pull began');
    assert.equal(gone.generated_at, gone.stale.since); // “Data as of” is that time, and doesn’t move forward
    assert.equal(gone.stale.kind, 'failed');
    assert.match(gone.stale.message, /couldn't be read again/);
    assert.equal(gone.rev, first.rev);
    assert.equal(gone.forecasts.length, first.forecasts.length);
    assert.equal((await read()).generated_at, gone.generated_at);
    fs.renameSync(`${remote}.away`, remote);
    const back = await read();
    assert.equal(back.stale, undefined);
    assert.equal(statusOf(back, o), 'settled');
  });
});

test('a refused update (a stored record changed on the remote) keeps the last good copy and says why', { skip: NEEDS }, async () => {
  const { a, b } = await twoCopies();
  await withPage(a, async ({ read }) => {
    const first = await read();
    const f = 'streams/ledger/00000/00000003.json';
    fs.appendFileSync(path.join(b, f), ' ');
    git(b, 'commit', '-qam', 'an edit by hand'); git(b, 'push', '-q', 'origin', 'main');
    const s = await read();
    assert.equal(s.stale.kind, 'refused');
    assert.ok(s.stale.since <= first.generated_at);
    assert.equal(s.generated_at, s.stale.since);
    assert.match(s.stale.detail, /change or delete stored records/);
    assert.ok(s.stale.detail.includes(f));
    assert.doesNotMatch(s.stale.detail, /\n/);
    assert.equal(s.rev, first.rev);
    assert.equal(s.chain.ok, true);
  });
});

test('a remote that never answers is given up on, and reads go on', { skip: NEEDS }, async () => {
  const { a } = await twoCopies();
  const { openStore } = await import('../../core/shared/index.js');
  const store = await openStore({ type: 'git', dir: a, author: { name: 'tester', email: 'tester@example.invalid' } });
  const sockets = new Set();
  const silent = http.createServer(() => { /* never answers */ });
  silent.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((r) => silent.listen(0, '127.0.0.1', r));
  try {
    git(a, 'remote', 'set-url', 'origin', `http://127.0.0.1:${silent.address().port}/o.git`);
    const t0 = Date.now();
    await assert.rejects(store.sync({ timeoutMs: 1500 }), (e) => e.code === 'REMOTE_UNAVAILABLE');
    assert.ok(Date.now() - t0 < 20000, `took ${Date.now() - t0} ms`);
    assert.ok((await store.head('ledger')).seq > 0);
    await assert.rejects(store.sync({ timeoutMs: 0 }), (e) => e.code === 'VALIDATION');
  } finally { sockets.forEach((s) => s.destroy()); await new Promise((r) => silent.close(r)); }
});

test('why a pull failed, in words: reads made together share one pull, and a password never shows', { skip: NEEDS }, async () => {
  const backend = async (sync) => {
    const { ChainedStore, createMemoryBackend, loadConfig } = await import('../../core/shared/index.js');
    const { createLedger, openDashboardBackend } = await import('../../core/ledger/index.js');
    const store = new ChainedStore(createMemoryBackend());
    store.sync = sync;
    return openDashboardBackend({ ledger: createLedger({ store, config: await loadConfig(await madeUp()), writer: { kind: 'owner', id: 'tester' } }) });
  };
  const failing = async (code, message) => (await (await backend(async () => { throw Object.assign(new Error(message), { code }); })).snapshot(undefined, { pull: true })).stale;
  const away = await failing('REMOTE_UNAVAILABLE', 'git fetch failed: Could not resolve host');
  assert.deepEqual([away.kind, away.message, away.detail], ['unreachable', "The data repository didn't answer.", undefined]);
  assert.equal((await failing('LOCKED', 'x')).kind, 'busy');
  const denied = await failing('GIT', 'git fetch from origin failed:\n  fatal: unable to access \'https://me:s3cret@example.invalid/o.git/\': 403');
  assert.equal(denied.kind, 'failed');
  assert.equal(denied.detail, 'git fetch from origin failed: fatal: unable to access \'https://example.invalid/o.git/\': 403');
  let calls = 0;
  const be = await backend(async () => { calls++; await new Promise((r) => setTimeout(r, 50)); });
  await Promise.all([be.snapshot(undefined, { pull: true }), be.snapshot(undefined, { pull: true })]);
  assert.equal(calls, 1);
  assert.equal((await be.snapshot(undefined, { pull: true })).stale, undefined);
  assert.equal(calls, 2);
  await be.snapshot();
  assert.equal(calls, 2); // a command doesn’t pull again
});

test('the demo answers the same call', async () => {
  assert.equal((await demoBackend('normal').snapshot(undefined, { pull: true })).format, 'dashboard.snapshot');
});
