// Cross-process lock files with safe takeover of stale locks.
//
// A lock is a file created atomically with its contents (temp file + link),
// holding {pid, host, at, token}. While held, the owner touches it every few
// seconds (heartbeat). A waiter treats a lock as stale when its process is
// gone (same host), or when it has watched the same lock go untouched for
// `staleMs` by its own clock (so clocks on other machines don't matter).
// Breaking a stale lock happens under a second, short-lived "breaker" lock,
// and every removal is token-checked: the file is first moved aside, and put
// back if it turns out not to be the one that was meant.
//
// Limits: the same-host check uses the host name and process id, so
// containers that share a checkout must have distinct host names.

import { promises as fs } from 'node:fs';
import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { IntegrityError } from './errors.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function createWithContent(file, content) {
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmp, content, { flag: 'wx' });
  try {
    await fs.link(tmp, file);
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}

async function readHolder(file) {
  let st;
  try {
    st = await fs.stat(file);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  let h = null;
  try {
    h = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    h = null;
  }
  const token = typeof h?.token === 'string' ? h.token : null;
  return {
    pid: h?.pid,
    host: h?.host,
    at: h?.at,
    token,
    // Identifies this exact lock file and its last heartbeat.
    stamp: `${st.ino}:${st.mtimeMs}:${token ?? ''}`,
  };
}

function processGone(h) {
  if (!h || h.host !== hostname() || !Number.isInteger(h.pid)) return false;
  try {
    process.kill(h.pid, 0);
    return false;
  } catch (e) {
    return e.code === 'ESRCH';
  }
}

/**
 * Remove `file` only if it still carries `token` (null: unreadable content).
 * Moves it aside first, then checks, and puts it back if it was not ours.
 * @returns {Promise<boolean>} true if removed
 */
async function removeIfToken(file, token) {
  // Cheap check first, so a lock that is plainly someone else's is never moved at all.
  const before = await readHolder(file).catch(() => null);
  if (!before || before.token !== token) return false;
  const aside = `${file}.${randomBytes(6).toString('hex')}.aside`;
  try {
    await fs.rename(file, aside);
  } catch {
    return false;
  }
  let t = null;
  try {
    const h = JSON.parse(await fs.readFile(aside, 'utf8'));
    t = typeof h?.token === 'string' ? h.token : null;
  } catch {
    t = null;
  }
  if (t === token) {
    await fs.rm(aside, { force: true, recursive: true }).catch(() => {});
    return true;
  }
  // Not the one we meant: put it back (unless someone has made a new one meanwhile).
  await fs.link(aside, file).catch(() => {});
  await fs.unlink(aside).catch(() => {});
  return false;
}

/** Stale = its process is gone, or WE have seen the same lock untouched for staleMs. */
function staleWatcher(staleMs) {
  const seen = new Map(); // stamp -> first seen (ms)
  return (h) => {
    if (!h) return false;
    if (processGone(h)) return true;
    // A monotonic clock: a wall-clock jump or a laptop waking up can't make a live lock look old.
    if (!seen.has(h.stamp)) seen.set(h.stamp, performance.now());
    return performance.now() - seen.get(h.stamp) > staleMs;
  };
}

async function breakStale(file, holder, breakerStale) {
  const breaker = `${file}.break`;
  const btoken = randomBytes(12).toString('hex');
  const me = JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString(), token: btoken });
  if (!(await createWithContent(breaker, me))) {
    // A breaker that died mid-break (a window of milliseconds) is cleared after a while.
    const b = await readHolder(breaker);
    if (b && breakerStale(b)) await removeIfToken(breaker, b.token);
    return false;
  }
  try {
    return await removeIfToken(file, holder.token);
  } finally {
    await removeIfToken(breaker, btoken);
  }
}

/**
 * Take a lock file. Resolves to a handle {release(), held(), token, tookOver}.
 * `tookOver` is true when a stale lock was broken to get it (its holder may
 * have left work half done).
 * @param {string} file
 * @param {object} [o]
 * @param {number} [o.timeoutMs=120000]   give up (code LOCKED) after this long (never less than 1.5 x staleMs + 1 s)
 * @param {number} [o.staleMs=60000]      a lock seen untouched this long is stale
 * @param {number} [o.heartbeatMs=5000]
 * @param {boolean} [o.readOnlyOk=false]  if the lock can't be created because the
 *   location is read-only, return a no-op handle (for read-only verification)
 */
export async function acquireLock(file, { timeoutMs = 120_000, staleMs = 60_000, heartbeatMs = 5_000, readOnlyOk = false } = {}) {
  const token = randomBytes(12).toString('hex');
  const content = JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString(), token });
  // Always wait long enough to see a stale lock go stale.
  const deadline = performance.now() + Math.max(timeoutMs, staleMs * 1.5 + 1000);
  const isStale = staleWatcher(staleMs);
  const breakerStale = staleWatcher(Math.max(30_000, staleMs));
  let tookOver = false;
  for (let i = 0; ; i++) {
    let created;
    try {
      created = await createWithContent(file, content);
    } catch (e) {
      if (readOnlyOk && ['EACCES', 'EROFS', 'EPERM'].includes(e.code)) return { token: null, tookOver: false, held: async () => true, release: async () => {} };
      throw e;
    }
    if (created) return handle(file, token, heartbeatMs, tookOver);
    const h = await readHolder(file);
    if (h && isStale(h) && (await breakStale(file, h, breakerStale))) {
      tookOver = true;
      continue;
    }
    if (performance.now() > deadline) {
      throw new IntegrityError('LOCKED', `locked by another process (${h?.pid ? `pid ${h.pid} on ${h.host} since ${h.at}` : 'unknown holder'}); lock file ${file}`);
    }
    await sleep(Math.min(1000, 20 * 2 ** Math.min(i, 6)) * (0.5 + Math.random()));
  }
}

function handle(file, token, heartbeatMs, tookOver) {
  let lost = false;
  const beat = setInterval(async () => {
    if (lost) return;
    let h = await readHolder(file).catch(() => null);
    if (!h || h.token !== token) {
      // Another process may have the file moved aside for a moment while it
      // checks it: look again before calling the lock lost.
      await sleep(250);
      h = await readHolder(file).catch(() => null);
    }
    if (!h || h.token !== token) {
      lost = true;
      return;
    }
    const now = new Date();
    await fs.utimes(file, now, now).catch(() => {});
  }, heartbeatMs);
  beat.unref();
  return {
    token,
    tookOver,
    /** Is the lock still ours? (false if it was broken as stale) */
    async held() {
      if (lost) return false;
      const h = await readHolder(file).catch(() => null);
      return !!h && h.token === token;
    },
    async release() {
      clearInterval(beat);
      await removeIfToken(file, token);
    },
  };
}
