// Storage backends for ChainedStore.
//
//   createMemoryBackend()            tests
//   createFileBackend({dir})         local files (the built-in default)
//   createGitBackend({dir, ...})     a git checkout (the private data repository):
//                                    each write is a commit, pushed before append returns

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { hostname } from 'node:os';
import { promisify } from 'node:util';
import { ConflictError, IntegrityError, IntegrityViolation, ValidationError } from '../errors.js';

const execFileP = promisify(execFile);

function checkRel(p) {
  if (typeof p !== 'string' || !p || p.startsWith('/') || p.split('/').some((s) => s === '..' || s === '' || s === '.')) {
    throw new ValidationError(`unsafe store path: ${p}`);
  }
}

// ---------------- memory ----------------

export function createMemoryBackend() {
  const files = new Map(); // path -> Buffer
  const b = {
    kind: 'memory',
    files,
    describe: () => 'memory',
    async readText(p) {
      checkRel(p);
      const v = files.get(p);
      return v === undefined ? null : v.toString('utf8');
    },
    async readBytes(p) {
      checkRel(p);
      const v = files.get(p);
      return v === undefined ? null : Buffer.from(v);
    },
    async createExclusive(p, text) {
      return b.createExclusiveBytes(p, Buffer.from(text, 'utf8'));
    },
    async createExclusiveBytes(p, bytes) {
      checkRel(p);
      if (files.has(p)) return false;
      files.set(p, Buffer.from(bytes));
      return true;
    },
    async isDir(dir) {
      const prefix = dir.endsWith('/') ? dir : `${dir}/`;
      for (const k of files.keys()) if (k.startsWith(prefix)) return true;
      return false;
    },
    async list(dir) {
      const prefix = dir.endsWith('/') ? dir : `${dir}/`;
      const names = new Set();
      for (const k of files.keys()) {
        if (k.startsWith(prefix)) names.add(k.slice(prefix.length).split('/')[0]);
      }
      return [...names].sort();
    },
    // test helpers (simulate tampering)
    _delete(p) {
      files.delete(p);
    },
    _overwrite(p, text) {
      files.set(p, Buffer.from(text, 'utf8'));
    },
  };
  return b;
}

// ---------------- local files ----------------

export function createFileBackend({ dir }) {
  if (!dir) throw new ValidationError('file backend needs dir');
  const root = path.resolve(dir);
  const abs = (p) => {
    checkRel(p);
    return path.join(root, ...p.split('/'));
  };
  // Refuse to follow symbolic links anywhere below the store root, so a
  // link planted in the checkout can't redirect reads or writes elsewhere.
  const noLinks = async (p) => {
    const parts = p.split('/');
    let cur = root;
    for (const part of parts) {
      cur = path.join(cur, part);
      let st;
      try {
        st = await fs.lstat(cur);
      } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return;
        throw e;
      }
      if (st.isSymbolicLink()) throw new IntegrityError('SYMLINK', `symbolic link in store: ${path.relative(root, cur)}`);
    }
  };
  const b = {
    kind: 'files',
    root,
    describe: () => `files:${root}`,
    async readText(p) {
      try {
        await noLinks(p);
        return await fs.readFile(abs(p), 'utf8');
      } catch (e) {
        if (e.code === 'ENOENT') return null;
        throw e;
      }
    },
    async readBytes(p) {
      try {
        await noLinks(p);
        return await fs.readFile(abs(p));
      } catch (e) {
        if (e.code === 'ENOENT') return null;
        throw e;
      }
    },
    async createExclusive(p, text) {
      return b.createExclusiveBytes(p, Buffer.from(text, 'utf8'));
    },
    /**
     * Write to a temporary file, flush it to disk, then hard-link it into
     * place. link() fails if the target exists, so the write is exclusive,
     * and a crash before link() leaves no record file at all (never a
     * half-written one).
     */
    async createExclusiveBytes(p, bytes) {
      const target = abs(p);
      const dirName = path.dirname(target);
      await noLinks(p);
      await fs.mkdir(dirName, { recursive: true });
      await noLinks(p);
      const tmp = path.join(dirName, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
      const fh = await fs.open(tmp, 'wx');
      try {
        await fh.writeFile(bytes);
        await fh.sync();
      } finally {
        await fh.close();
      }
      try {
        await fs.link(tmp, target);
        // Flush the directory entry too, so a power cut can't lose the record.
        const dh = await fs.open(dirName, 'r').catch(() => null);
        if (dh) await dh.sync().catch(() => {}).finally(() => dh.close());
        return true;
      } catch (e) {
        if (e.code === 'EEXIST') return false;
        throw e;
      } finally {
        await fs.unlink(tmp).catch(() => {});
      }
    },
    async isDir(dir) {
      try {
        await noLinks(dir);
        return (await fs.lstat(abs(dir))).isDirectory();
      } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
        throw e;
      }
    },
    async list(dir) {
      try {
        await noLinks(dir);
        const entries = await fs.readdir(abs(dir));
        // Temp files of in-flight or crashed writes are not entries; every
        // other name, hidden or not, is returned so strays can be reported.
        return entries.filter((n) => !n.startsWith('.tmp-')).sort();
      } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [];
        throw e;
      }
    },
  };
  return b;
}

// ---------------- git ----------------

const RECORD_PATH_RE = /^streams\/([a-z][a-z0-9-]{0,62})\/(\d{5})\/(\d{8})\.json$/;
const NON_FAST_FORWARD = /non-fast-forward|fetch first|cannot lock ref|Updates were rejected because the (remote|tip)/i;
const TRANSIENT = /Could not resolve host|Failed to connect|Connection refused|returned error: 429|Connection timed out|Connection reset|Operation timed out|returned error: 5\d\d|early EOF|RPC failed|unexpected disconnect|TLS connection was non-properly terminated/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A git checkout as a store (the private data repository).
 *
 * Every record write is one serialized step: create the file exclusively,
 * commit it, push it. Nothing else touches the checkout in between, even
 * for writes to other streams in the same process. If the push loses a race
 * to another writer that took the same record path, every unpushed record
 * commit is dropped (blob commits are kept) and a ConflictError makes the
 * store rebuild the record on the fresh state. If the commit itself fails,
 * the file is removed again so no unpublished record lingers.
 *
 * Fetches land in a quarantine ref and are checked before they are used:
 * history that was rewritten, or commits that change, delete or rename a
 * stored file, are refused and writing stops.
 *
 * @param {object} o
 * @param {string} o.dir                    the checkout
 * @param {string} [o.remote='origin']
 * @param {string} [o.branch='main']
 * @param {boolean} [o.push=true]           false: commit locally, never push (dry runs)
 * @param {boolean} [o.offline=false]       true: never fetch or push (reading a checkout as is)
 * @param {{name:string,email:string}} [o.author]  commit identity
 * @param {number} [o.maxPushAttempts=8]
 */
export function createGitBackend({ dir, remote = 'origin', branch = 'main', push = true, offline = false, createBranch = false, author, maxPushAttempts = 8, lockTimeoutMs = 120_000 } = {}) {
  const files = createFileBackend({ dir });
  const root = files.root;
  const canPush = push && !offline;

  // One writer at a time per checkout, across processes as well as within
  // one: an in-process queue plus a lock file in .git. Reentrant, so store
  // operations that call several backend steps hold it once.
  const inside = new AsyncLocalStorage();
  const lockFile = path.join(root, '.git', 'integrity.lock');
  let queue = Promise.resolve();
  async function acquireFileLock() {
    const me = JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString() });
    const deadline = Date.now() + lockTimeoutMs;
    for (let i = 0; ; i++) {
      try {
        await fs.writeFile(lockFile, me, { flag: 'wx' });
        return;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
      let holder = null;
      try {
        holder = JSON.parse(await fs.readFile(lockFile, 'utf8'));
      } catch {
        holder = null;
      }
      let stale = false;
      if (holder && holder.host === hostname()) {
        try {
          process.kill(holder.pid, 0);
        } catch (e) {
          stale = e.code === 'ESRCH';
        }
      }
      if (holder && Date.now() - Date.parse(holder.at) > 10 * 60_000) stale = true;
      if (stale) {
        await fs.unlink(lockFile).catch(() => {});
        continue;
      }
      if (Date.now() > deadline) throw new IntegrityError('LOCKED', `the data checkout is locked by another process (${holder ? `pid ${holder.pid} on ${holder.host} since ${holder.at}` : 'unknown'}); lock file ${lockFile}`);
      await sleep(Math.min(1000, 20 * 2 ** Math.min(i, 6)) * (0.5 + Math.random()));
    }
  }
  const exclusive = (fn) => {
    if (inside.getStore()) return fn();
    const run = queue.then(async () => {
      await acquireFileLock();
      try {
        return await inside.run(true, fn);
      } finally {
        await fs.unlink(lockFile).catch(() => {});
      }
    });
    queue = run.catch(() => {});
    return run;
  };
  const serial = exclusive;
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    ...(author ? { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email } : {}),
  };
  const git = async (args, { allowFail = false } = {}) => {
    try {
      const { stdout } = await execFileP('git', ['-C', root, ...args], { env, maxBuffer: 64 * 1024 * 1024 });
      return { ok: true, stdout: stdout.trim() };
    } catch (e) {
      if (allowFail) return { ok: false, code: e.code, stdout: (e.stdout ?? '').trim(), stderr: (e.stderr ?? '').trim() };
      throw new IntegrityError('GIT', `git ${args[0]} failed: ${(e.stderr || e.message).trim()}`);
    }
  };
  const upstream = `${remote}/${branch}`;
  const QUARANTINE = 'refs/integrity/incoming';
  let pendingBlobs = [];

  const revParse = async (ref) => {
    const r = await git(['rev-parse', '--verify', '--quiet', ref], { allowFail: true });
    return r.ok ? r.stdout : null;
  };
  const inTree = async (ref, p) => (await git(['cat-file', '-e', `${ref}:${p}`], { allowFail: true })).ok;
  const lines = (s) => s.split('\n').filter(Boolean);

  async function aheadCount() {
    if (!(await revParse('HEAD'))) return 0;
    if (!(await revParse(`refs/remotes/${upstream}`))) {
      const r = await git(['rev-list', '--count', 'HEAD'], { allowFail: true });
      return r.ok ? Number(r.stdout) : 0;
    }
    return Number((await git(['rev-list', '--count', `${upstream}..HEAD`])).stdout);
  }

  async function commitPendingBlobs() {
    if (!pendingBlobs.length) return;
    const paths = [...new Set(pendingBlobs)];
    await git(['add', '-f', '--', ...paths]);
    const staged = lines((await git(['diff', '--cached', '--name-only', '--', ...paths])).stdout);
    if (staged.length) await git(['commit', '-q', '-m', `blobs: ${staged.length} file(s)`, '--', ...staged]);
    pendingBlobs = [];
  }

  async function checkIncoming(oldTip, newTip) {
    if (!oldTip || !newTip || oldTip === newTip) return;
    const anc = await git(['merge-base', '--is-ancestor', oldTip, newTip], { allowFail: true });
    if (!anc.ok) throw new IntegrityViolation(`history of ${upstream} was rewritten: ${newTip.slice(0, 12)} does not descend from ${oldTip.slice(0, 12)}`, { reason: 'HISTORY_REWRITTEN' });
    // Every incoming commit on its own (merges against each parent), not only
    // the net difference: a record added and then edited in one batch is refused.
    const d = await git(['log', '-m', '--no-renames', '--format=', '--name-status', '--diff-filter=MDTUXB', `${oldTip}..${newTip}`, '--', 'streams', 'blobs']);
    if (d.stdout) throw new IntegrityViolation(`incoming commits change or delete stored records:\n${d.stdout}`, { reason: 'RECORD_MODIFIED' });
    const added = lines((await git(['log', '--no-renames', '--format=', '--name-only', '--diff-filter=A', `${oldTip}..${newTip}`, '--', 'streams', 'blobs'])).stdout);
    const seen = new Set();
    for (const f of added) {
      if (seen.has(f) || (await inTree(oldTip, f))) throw new IntegrityViolation(`incoming commits add ${f} more than once`, { reason: 'RECORD_MODIFIED' });
      seen.add(f);
    }
    const merges = await git(['log', '--merges', '--format=%H', `${oldTip}..${newTip}`, '--', 'streams', 'blobs']);
    if (merges.stdout) throw new IntegrityViolation(`incoming merge commits touch stored records (the store never merges): ${lines(merges.stdout).map((x) => x.slice(0, 12)).join(', ')}`, { reason: 'MERGE_COMMIT' });
  }

  /**
   * Fetch into a quarantine ref, check it, then move the remote-tracking
   * ref. That ref only ever holds history this checkout has checked, so a
   * refused change stays refused on every later sync.
   * @returns {Promise<boolean>} false only when the remote branch doesn't exist yet
   */
  async function fetchChecked() {
    const oldTip = await revParse(upstream);
    let f;
    for (let i = 0; i < 3; i++) {
      f = await git(['fetch', '-q', '--refmap=', remote, `+refs/heads/${branch}:${QUARANTINE}`], { allowFail: true });
      if (f.ok || !TRANSIENT.test(f.stderr)) break;
      await sleep(500 * 2 ** i);
    }
    if (!f.ok) {
      const ls = await git(['ls-remote', remote], { allowFail: true });
      if (ls.ok) {
        const heads = lines(ls.stdout).map((l) => l.split('\t')[1]).filter((r) => r?.startsWith('refs/heads/'));
        if (!heads.length) return false; // empty repository: the first push creates the branch
        if (!heads.includes(`refs/heads/${branch}`)) {
          if (createBranch) return false;
          throw new IntegrityError('GIT', `branch "${branch}" does not exist on ${remote} (it has: ${heads.map((h) => h.slice(11)).join(', ')}); check the branch name, or pass createBranch: true to start it`);
        }
      }
      throw new IntegrityError('GIT', `git fetch from ${remote} failed: ${f.stderr}`);
    }
    const newTip = await revParse(QUARANTINE);
    await checkIncoming(oldTip, newTip);
    if (newTip) await git(['update-ref', `refs/remotes/${upstream}`, newTip]);
    return true;
  }

  /**
   * After a rebase stopped on a record path that another writer also added:
   * drop every unpushed commit that adds records (their seqs are taken and
   * their prev links are now wrong), keep blob-only commits, and let the
   * store rebuild. Anything other than a record race is reported, untouched.
   */
  async function dropUnpushedRecords(conflicted, why) {
    const shas = lines((await git(['rev-list', '--reverse', `${upstream}..HEAD`])).stdout);
    const recordFiles = new Set();
    const keep = [];
    for (const sha of shas) {
      const changed = lines((await git(['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', sha])).stdout);
      const recs = changed.filter((f) => f.startsWith('streams/'));
      recs.forEach((f) => recordFiles.add(f));
      if (!recs.length) keep.push(sha);
    }
    if (!conflicted.length || conflicted.some((c) => !recordFiles.has(c))) {
      throw new IntegrityError('GIT', `rebase failed for a reason other than a record race (conflicts: ${conflicted.join(', ') || 'none'}): ${why}`);
    }
    await git(['reset', '-q', '--hard', upstream]);
    for (const sha of keep) {
      const cp = await git(['cherry-pick', '--allow-empty', '--keep-redundant-commits', sha], { allowFail: true });
      if (!cp.ok) {
        await git(['cherry-pick', '--abort'], { allowFail: true });
        throw new IntegrityError('GIT', `could not keep blob commit ${sha.slice(0, 12)}: ${cp.stderr}`);
      }
    }
  }

  async function rebaseOrDrop() {
    const rb = await git(['rebase', '-q', upstream], { allowFail: true });
    if (rb.ok) return true;
    const conflicted = lines((await git(['diff', '--name-only', '--diff-filter=U'], { allowFail: true })).stdout);
    await git(['rebase', '--abort'], { allowFail: true });
    await dropUnpushedRecords(conflicted, rb.stderr || rb.stdout);
    return false;
  }

  /** Push local commits. Rebases on a lost race; ConflictError if a record path was taken. */
  async function pushWithRebase() {
    let last = '';
    for (let i = 0, transient = 0; i < maxPushAttempts; i++) {
      const p = await git(['push', '-q', remote, `HEAD:refs/heads/${branch}`], { allowFail: true });
      if (p.ok) {
        // The record is published. A network failure while refreshing the
        // tracking ref must not make the caller think it wasn't; an
        // integrity problem in what came back still does.
        try {
          await fetchChecked();
        } catch (e) {
          if (!(e instanceof IntegrityViolation)) await git(['update-ref', `refs/remotes/${upstream}`, 'HEAD'], { allowFail: true });
          else throw e;
        }
        return;
      }
      last = p.stderr;
      if (TRANSIENT.test(p.stderr) && transient < 3) {
        transient++;
        await sleep(500 * 2 ** transient);
        continue;
      }
      if (!NON_FAST_FORWARD.test(p.stderr)) throw new IntegrityError('GIT', `git push to ${remote}/${branch} was refused (not a race; check permissions and branch protection): ${p.stderr}`);
      await fetchChecked();
      if (!(await rebaseOrDrop())) throw new ConflictError('another writer pushed the same record path first');
    }
    throw new IntegrityError('GIT', `push still rejected after ${maxPushAttempts} attempts: ${last}`);
  }

  /** Remove record files a crash left uncommitted (they were never published). */
  async function removeUncommittedRecords() {
    // --others without --exclude-standard: ignored files count too.
    const untracked = lines((await git(['ls-files', '--others', '--', 'streams'])).stdout);
    for (const f of untracked) {
      if (RECORD_PATH_RE.test(f) || /\/\.tmp-[^/]*$/.test(f)) await fs.unlink(path.join(root, ...f.split('/'))).catch(() => {});
    }
    const staged = lines((await git(['diff', '--cached', '--name-only', '--diff-filter=A', '--', 'streams'])).stdout);
    for (const f of staged) {
      await git(['reset', '-q', '--', f]);
      await fs.unlink(path.join(root, ...f.split('/'))).catch(() => {});
    }
  }

  /**
   * Whole-history check: every file under streams/ and blobs/ was added
   * exactly once and never modified, deleted, renamed or made a link
   * (merge commits included); no merge commit touches them; the checkout
   * is complete and has nothing uncommitted.
   */
  async function verifyHistory() {
    const problems = [];
    const shallow = await git(['rev-parse', '--is-shallow-repository'], { allowFail: true });
    if (shallow.stdout === 'true') problems.push({ kind: 'shallow_clone', detail: 'the checkout is shallow, so older history cannot be checked; check out with full history (fetch-depth: 0)' });
    if (!(await revParse('HEAD'))) return { ok: problems.length === 0, problems };
    const log = await git(['log', '-m', '--no-renames', '--format=commit %H', '--name-status', '--diff-filter=MDTUXB', '--', 'streams', 'blobs']);
    let commit = null;
    for (const line of lines(log.stdout)) {
      if (line.startsWith('commit ')) commit = line.split(' ')[1];
      else problems.push({ kind: 'history_changed', detail: `commit ${commit?.slice(0, 12)}: ${line.replace('\t', ' ')}` });
    }
    for (const sha of lines((await git(['log', '--merges', '--format=%H', '--', 'streams', 'blobs'])).stdout)) {
      problems.push({ kind: 'merge_commit', detail: `merge commit ${sha.slice(0, 12)} touches stored records; the store never merges` });
    }
    const added = lines((await git(['log', '--no-renames', '--diff-filter=A', '--name-only', '--format=', '--', 'streams', 'blobs'])).stdout);
    const seen = new Set();
    for (const f of added) {
      if (seen.has(f)) problems.push({ kind: 'added_twice', detail: f });
      seen.add(f);
    }
    for (const line of lines((await git(['ls-tree', '-r', 'HEAD', '--', 'streams', 'blobs'], { allowFail: true })).stdout)) {
      if (line.startsWith('120000')) problems.push({ kind: 'symlink', detail: line.split('\t')[1] });
    }
    for (const line of lines((await git(['status', '--porcelain', '--ignored', '--untracked-files=all', '--', 'streams', 'blobs'])).stdout)) {
      if (!/\/\.tmp-[^/]*$/.test(line)) problems.push({ kind: 'uncommitted', detail: line });
    }
    return { ok: problems.length === 0, problems };
  }

  const b = {
    ...files,
    kind: 'git',
    describe: () => `git:${root}`,
    createExclusive: (p, text) => serial(() => files.createExclusive(p, text)),
    createExclusiveBytes: (p, bytes) => serial(() => files.createExclusiveBytes(p, bytes)),

    /** Create, commit and publish one record as a single serialized step. */
    writeRecord(p, text, message) {
      return serial(async () => {
        const m = RECORD_PATH_RE.exec(p);
        if (!m) throw new ValidationError(`not a record path: ${p}`);
        const seq = Number(m[3]);
        if (seq > 0) {
          const prevPath = `streams/${m[1]}/${String(Math.floor((seq - 1) / 1000)).padStart(5, '0')}/${String(seq - 1).padStart(8, '0')}.json`;
          if ((await revParse('HEAD')) && !(await inTree('HEAD', prevPath))) throw new ConflictError(`previous record ${prevPath} is not committed`);
        }
        if (!(await files.createExclusive(p, text))) return false;
        try {
          await commitPendingBlobs();
          await git(['add', '-f', '--', p]);
          await git(['commit', '-q', '-m', message, '--', p]);
        } catch (e) {
          await git(['reset', '-q', '--', p], { allowFail: true });
          await fs.unlink(path.join(root, ...p.split('/'))).catch(() => {});
          throw e;
        }
        if (canPush) await pushWithRebase();
        return true;
      });
    },

    /** Store a blob; a file left untracked by a crash is staged again. */
    writeBlob(p, bytes) {
      return serial(async () => {
        const created = await files.createExclusiveBytes(p, bytes);
        if (created || !(await revParse('HEAD')) || !(await inTree('HEAD', p))) pendingBlobs.push(p);
        return created;
      });
    },

    /** Is this record committed and (when pushing) on the remote branch? Publishes pending work first. */
    ensurePublished(p) {
      return serial(async () => {
        if (!(await revParse('HEAD')) || !(await inTree('HEAD', p))) {
          await removeUncommittedRecords();
          return false;
        }
        await commitPendingBlobs();
        if (!canPush) return true;
        if ((await aheadCount()) > 0) await pushWithRebase();
        return inTree(upstream, p);
      });
    },

    flush: () =>
      serial(async () => {
        await commitPendingBlobs();
        if (canPush && (await aheadCount()) > 0) await pushWithRebase();
      }),

    sync: () =>
      serial(async () => {
        await removeUncommittedRecords();
        if (offline) return;
        if (!(await fetchChecked())) return;
        if ((await aheadCount()) === 0) {
          if (!(await revParse('HEAD'))) {
            await git(['reset', '-q', '--hard', upstream]);
            return;
          }
          const mg = await git(['merge', '-q', '--ff-only', upstream], { allowFail: true });
          if (!mg.ok) throw new IntegrityViolation(`cannot fast-forward the checkout to ${upstream}: ${mg.stderr}`, { reason: 'HISTORY_REWRITTEN' });
        } else {
          await rebaseOrDrop();
        }
      }),

    verifyHistory: () => serial(verifyHistory),
    exclusive,
  };
  return b;
}
