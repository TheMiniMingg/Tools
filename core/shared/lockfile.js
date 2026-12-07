// Cross-process lock files with safe takeover of stale locks.
//
// A lock is a file created atomically with its contents (temp file + link),
// holding {pid, host, at, token}. While held, the owner touches it every few
// seconds (heartbeat). A lock is stale when its process is gone (same host)
// or its heartbeat stopped for `staleMs`. Breaking a stale lock happens under
// a second, short-lived "breaker" lock, and only removes the lock if it still
// holds the very token that was judged stale, so two waiters can never both
// break it, and nobody ever removes a lock it doesn't own.

import { promises as fs } from 'node:fs';
import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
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
  try {
    const [text, st] = await Promise.all([fs.readFile(file, 'utf8'), fs.stat(file)]);
    const h = JSON.parse(text);
    return { ...h, token: typeof h?.token === 'string' ? h.token : null, mtimeMs: st.mtimeMs };
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    return { token: null, mtimeMs: (await fs.stat(file).catch(() => null))?.mtimeMs ?? 0 };
  }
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

const isStale = (h, staleMs) => !!h && (processGone(h) || Date.now() - h.mtimeMs > staleMs);

async function breakStale(file, staleToken, staleMs) {
  const breaker = `${file}.break`;
  const me = JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString(), token: randomBytes(12).toString('hex') });
  if (!(await createWithContent(breaker, me))) {
    // A breaker that died mid-break (a window of milliseconds) is cleared after a while.
    const b = await readHolder(breaker);
    if (b && (processGone(b) || Date.now() - b.mtimeMs > Math.max(30_000, staleMs))) await fs.unlink(breaker).catch(() => {});
    return;
  }
  try {
    const h = await readHolder(file);
    if (h && h.token === staleToken && isStale(h, staleMs)) await fs.unlink(file).catch(() => {});
  } finally {
    await fs.unlink(breaker).catch(() => {});
  }
}

/**
 * Take a lock file. Resolves to a handle {release(), held(), token}.
 * @param {string} file
 * @param {object} [o]
 * @param {number} [o.timeoutMs=120000]   give up (code LOCKED) after this long
 * @param {number} [o.staleMs=60000]      a lock whose heartbeat stopped this long ago is stale
 * @param {number} [o.heartbeatMs=5000]
 * @param {boolean} [o.readOnlyOk=false]  if the lock can't be created because the
 *   location is read-only, return a no-op handle (for read-only verification)
 */
export async function acquireLock(file, { timeoutMs = 120_000, staleMs = 60_000, heartbeatMs = 5_000, readOnlyOk = false } = {}) {
  const token = randomBytes(12).toString('hex');
  const content = JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString(), token });
  const deadline = Date.now() + timeoutMs;
  for (let i = 0; ; i++) {
    let created;
    try {
      created = await createWithContent(file, content);
    } catch (e) {
      if (readOnlyOk && ['EACCES', 'EROFS', 'EPERM'].includes(e.code)) return { token: null, held: async () => true, release: async () => {} };
      throw e;
    }
    if (created) return handle(file, token, heartbeatMs);
    const h = await readHolder(file);
    if (h && h.token && isStale(h, staleMs)) {
      await breakStale(file, h.token, staleMs);
      continue;
    }
    if (h && !h.token && Date.now() - h.mtimeMs > staleMs) {
      // Unreadable lock content (not written by this module): treat by age only.
      await breakStale(file, null, staleMs);
      continue;
    }
    if (Date.now() > deadline) {
      throw new IntegrityError('LOCKED', `locked by another process (${h?.pid ? `pid ${h.pid} on ${h.host} since ${h.at}` : 'unknown holder'}); lock file ${file}`);
    }
    await sleep(Math.min(1000, 20 * 2 ** Math.min(i, 6)) * (0.5 + Math.random()));
  }
}

function handle(file, token, heartbeatMs) {
  let lost = false;
  const beat = setInterval(async () => {
    const h = await readHolder(file);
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
    /** Is the lock still ours? (false if it was broken as stale) */
    async held() {
      if (lost) return false;
      const h = await readHolder(file);
      return !!h && h.token === token;
    },
    async release() {
      clearInterval(beat);
      const h = await readHolder(file);
      if (h && h.token === token) await fs.unlink(file).catch(() => {});
    },
  };
}
