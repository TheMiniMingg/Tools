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
import { promisify } from 'node:util';
import { ConflictError, IntegrityError, IntegrityViolation, ValidationError } from '../errors.js';
import { acquireLock } from '../lockfile.js';
import { parseStrict } from '../canonical-json.js';
import { sha256Hex } from '../fingerprint.js';
import { gunzipSync } from 'node:zlib';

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
    async exists(p) {
      return files.has(p) || (await b.isDir(p));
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
    async exists(p) {
      try {
        await noLinks(p);
        await fs.lstat(abs(p));
        return true;
      } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
        throw e;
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
 * Settings that could change stored bytes or run outside code are pinned,
 * whatever the machine's git config says: no line-ending conversion, no
 * hooks, no signing prompts, no global attributes file.
 */
const GIT_SAFE = ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '-c', 'core.safecrlf=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.attributesFile=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'core.fsmonitor=false'];
/** Files that change how git reads or writes other files; never allowed in the data repository. */
const GIT_META = [':(glob)**/.gitattributes', ':(glob)**/.gitmodules'];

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
  let lock = null;
  const exclusive = (fn) => {
    if (inside.getStore()) return fn();
    const run = queue.then(async () => {
      lock = await acquireLock(lockFile, { timeoutMs: lockTimeoutMs, readOnlyOk: offline });
      try {
        // The previous holder stopped mid-way: clear what it left before anyone reads.
        if (lock.tookOver && !offline) await inside.run(true, removeUncommittedRecords);
        return await inside.run(true, fn);
      } finally {
        const l = lock;
        lock = null;
        await l.release();
      }
    });
    queue = run.catch(() => {});
    return run;
  };
  const assertLockHeld = async () => {
    if (lock && !(await lock.held())) throw new IntegrityError('LOCKED', `the lock on the data checkout (${lockFile}) was taken over while this process held it; stopping before changing anything`);
  };
  const serial = exclusive;
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    ...(author ? { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email } : {}),
  };
  const git = async (args, { allowFail = false } = {}) => {
    try {
      const { stdout } = await execFileP('git', ['-C', root, ...GIT_SAFE, ...args], { env, maxBuffer: 64 * 1024 * 1024 });
      return { ok: true, stdout: stdout.trim() };
    } catch (e) {
      if (allowFail) return { ok: false, code: e.code, stdout: (e.stdout ?? '').trim(), stderr: (e.stderr ?? '').trim() };
      throw new IntegrityError('GIT', `git ${args[0]} failed: ${(e.stderr || e.message).trim()}`);
    }
  };
  const upstream = `${remote}/${branch}`;
  const QUARANTINE = 'refs/integrity/incoming';
  // The last remote state this checkout has checked. All local work is based
  // on it, never on the ordinary remote-tracking ref, which any other tool
  // (an IDE's auto-fetch, a manual `git fetch`) can move without checks.
  const CHECKED = 'refs/integrity/checked';
  let pendingBlobs = [];

  const revParse = async (ref) => {
    const r = await git(['rev-parse', '--verify', '--quiet', ref], { allowFail: true });
    return r.ok ? r.stdout : null;
  };
  const inTree = async (ref, p) => (await git(['cat-file', '-e', `${ref}:${p}`], { allowFail: true })).ok;
  const lines = (s) => s.split('\n').filter(Boolean);
  const unlinkRel = (f) => fs.unlink(path.join(root, ...f.split('/'))).catch(() => {});

  async function checkBranch() {
    const r = await git(['symbolic-ref', '-q', 'HEAD'], { allowFail: true });
    if (!r.ok || r.stdout !== `refs/heads/${branch}`) {
      throw new IntegrityError('GIT', `the data checkout is on ${r.ok ? `branch "${r.stdout.replace(/^refs\/heads\//, '')}"` : 'a detached HEAD'}, not "${branch}"; switch to ${branch} before writing`);
    }
  }

  /** The base local work is measured against: the last checked remote state. */
  const baseRef = async () => (await revParse(CHECKED)) ?? (await revParse(`refs/remotes/${upstream}`));

  async function aheadCount() {
    if (!(await revParse('HEAD'))) return 0;
    const base = await baseRef();
    if (!base) {
      const r = await git(['rev-list', '--count', 'HEAD'], { allowFail: true });
      return r.ok ? Number(r.stdout) : 0;
    }
    return Number((await git(['rev-list', '--count', `${base}..HEAD`])).stdout);
  }

  /** Does a blob file hold exactly the content its name says? */
  async function blobOk(f) {
    const m = /^blobs\/sha256\/([0-9a-f]{2})\/([0-9a-f]{64})\.gz$/.exec(f);
    if (!m || m[2].slice(0, 2) !== m[1]) return false;
    try {
      return sha256Hex(gunzipSync(await fs.readFile(path.join(root, ...f.split('/'))))) === m[2];
    } catch {
      return false;
    }
  }

  async function commitPendingBlobs() {
    if (!pendingBlobs.length) return;
    const paths = [];
    for (const f of new Set(pendingBlobs)) {
      if (await blobOk(f)) paths.push(f);
      else if (!(await inTree('HEAD', f))) await unlinkRel(f); // damaged and never published: drop it
    }
    pendingBlobs = [];
    if (!paths.length) return;
    await git(['add', '-f', '--', ...paths]);
    const staged = lines((await git(['diff', '--cached', '--name-only', '--', ...paths])).stdout);
    if (staged.length) await git(['commit', '-q', '--no-verify', '-m', `blobs: ${staged.length} file(s)`, '--', ...staged]);
    pendingBlobs = [];
  }

  /** Blobs a crashed process left untracked: keep the intact ones, delete the rest. */
  async function adoptOrphanBlobs() {
    const untracked = lines((await git(['ls-files', '--others', '--', 'blobs'])).stdout);
    for (const f of untracked) {
      if (!/^blobs\/sha256\/[0-9a-f]{2}\/[0-9a-f]{64}\.gz$/.test(f)) continue; // not a blob: verifyAll reports it
      if (await blobOk(f)) pendingBlobs.push(f);
      else await unlinkRel(f);
    }
    await commitPendingBlobs();
  }

  /**
   * The rules every new commit must follow, checked one commit at a time:
   * stored files are only ever added, once; no merges touch them; no git
   * attribute files. Used on what comes in (fetch) and what goes out (push).
   */
  async function checkRange(oldTip, newTip, what) {
    if (!newTip || oldTip === newTip) return;
    if (oldTip) {
      const anc = await git(['merge-base', '--is-ancestor', oldTip, newTip], { allowFail: true });
      if (!anc.ok) throw new IntegrityViolation(`history of ${upstream} was rewritten: ${newTip.slice(0, 12)} does not descend from ${oldTip.slice(0, 12)}`, { reason: 'HISTORY_REWRITTEN' });
    }
    const range = oldTip ? `${oldTip}..${newTip}` : newTip;
    const d = await git(['log', '-m', '--no-renames', '--format=', '--name-status', '--diff-filter=MDTUXB', range, '--', 'streams', 'blobs']);
    if (d.stdout) throw new IntegrityViolation(`${what} commits change or delete stored records:\n${d.stdout}`, { reason: 'RECORD_MODIFIED' });
    const added = lines((await git(['log', '--no-renames', '--format=', '--name-only', '--diff-filter=A', range, '--', 'streams', 'blobs'])).stdout);
    const seen = new Set();
    for (const f of added) {
      if (seen.has(f) || (oldTip && (await inTree(oldTip, f)))) throw new IntegrityViolation(`${what} commits add ${f} more than once`, { reason: 'RECORD_MODIFIED' });
      seen.add(f);
    }
    const merges = await git(['log', '--merges', '--format=%H', range, '--', 'streams', 'blobs']);
    if (merges.stdout) throw new IntegrityViolation(`${what} merge commits touch stored records (the store never merges): ${lines(merges.stdout).map((x) => x.slice(0, 12)).join(', ')}`, { reason: 'MERGE_COMMIT' });
    const meta = await git(['log', '-m', '--format=', '--name-only', range, '--', ...GIT_META]);
    if (meta.stdout) throw new IntegrityViolation(`${what} commits add or change git attribute files, which can alter stored files: ${[...new Set(lines(meta.stdout))].join(', ')}`, { reason: 'GIT_ATTRIBUTES' });
  }

  /** Local commits are checked by the same rules BEFORE they are published. */
  async function checkOutgoing() {
    if (!(await revParse('HEAD'))) return;
    const base = await baseRef();
    // Measured from where local work branched off (the remote may have moved on since).
    const fork = base ? (await git(['merge-base', base, 'HEAD'], { allowFail: true })).stdout || null : null;
    if (base && !fork) throw new IntegrityViolation('local history shares nothing with the remote branch', { reason: 'HISTORY_REWRITTEN' });
    await checkRange(fork, 'HEAD', 'local');
  }

  async function checkIncoming(oldTip, newTip) {
    if (!oldTip || !newTip || oldTip === newTip) return;
    await checkRange(oldTip, newTip, 'incoming');
  }

  /**
   * Fetch into a quarantine ref, check it against the last checked state,
   * then move the checked ref (and the ordinary remote-tracking ref).
   * @returns {Promise<boolean>} false only when the remote branch doesn't exist yet
   */
  async function fetchChecked() {
    const oldTip = (await revParse(CHECKED)) ?? (await revParse(`refs/remotes/${upstream}`));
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
    if (newTip) {
      await git(['update-ref', CHECKED, newTip]);
      await git(['update-ref', `refs/remotes/${upstream}`, newTip]);
    }
    return true;
  }

  /**
   * Withdraw every unpublished record commit (blob-only commits are kept).
   * Used when a push loses a race for a record path (the records are rebuilt
   * on the fresh state) and when a push fails for any other reason (a failed
   * write saves nothing, so a later write can't publish it late).
   */
  async function dropRecordCommits() {
    if (!(await revParse('HEAD'))) return;
    const base = await revParse(CHECKED);
    const shas = lines((await git(['rev-list', '--reverse', base ? `${base}..HEAD` : 'HEAD'])).stdout);
    const recordFiles = new Set();
    const keep = [];
    for (const sha of shas) {
      const changed = lines((await git(['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', sha])).stdout);
      const recs = changed.filter((f) => f.startsWith('streams/'));
      recs.forEach((f) => recordFiles.add(f));
      if (!recs.length) keep.push(sha);
    }
    if (!recordFiles.size) return;
    if (base) {
      const rs = await git(['reset', '-q', '--keep', base], { allowFail: true });
      if (!rs.ok) throw new IntegrityError('GIT', `could not withdraw unpublished records: ${rs.stderr}`);
      for (const sha of keep) {
        const cp = await git(['cherry-pick', '--allow-empty', '--keep-redundant-commits', sha], { allowFail: true });
        if (!cp.ok) {
          await git(['cherry-pick', '--abort'], { allowFail: true });
          throw new IntegrityError('GIT', `could not keep blob commit ${sha.slice(0, 12)}: ${cp.stderr}`);
        }
      }
    } else {
      // Nothing published yet: start the branch again from the index, minus the records.
      await git(['update-ref', '-d', 'HEAD']);
      for (const f of recordFiles) {
        await git(['rm', '-q', '--cached', '--ignore-unmatch', '--', f]);
        await unlinkRel(f);
      }
      const staged = lines((await git(['diff', '--cached', '--name-only'], { allowFail: true })).stdout);
      if (staged.length) await git(['commit', '-q', '--no-verify', '-m', `blobs: ${staged.length} file(s) kept after a failed push`]);
    }
  }

  /** After a rebase stopped: if it was a record race, withdraw the records; otherwise report. */
  async function dropUnpushedRecords(conflicted, why) {
    if (!conflicted.length || conflicted.some((c) => !RECORD_PATH_RE.test(c))) {
      throw new IntegrityError('GIT', `rebase failed for a reason other than a record race (conflicts: ${conflicted.join(', ') || 'none'}): ${why}`);
    }
    await dropRecordCommits();
  }

  async function rebaseOrDrop() {
    const rb = await git(['rebase', '-q', CHECKED], { allowFail: true });
    if (rb.ok) return true;
    const conflicted = lines((await git(['diff', '--name-only', '--diff-filter=U'], { allowFail: true })).stdout);
    await git(['rebase', '--abort'], { allowFail: true });
    await dropUnpushedRecords(conflicted, rb.stderr || rb.stdout);
    return false;
  }

  /**
   * Push local commits. Rebases on a lost race; ConflictError if a record
   * path was taken. On any other failure the unpublished records are
   * withdrawn before the error is thrown.
   */
  async function pushWithRebase() {
    let last = '';
    await checkBranch();
    for (let i = 0, transient = 0; i < maxPushAttempts; i++) {
      await assertLockHeld();
      await checkOutgoing();
      const p = await git(['push', '-q', remote, `HEAD:refs/heads/${branch}`], { allowFail: true });
      if (p.ok) {
        // The record is published. A network failure while refreshing the
        // checked ref must not make the caller think it wasn't; an integrity
        // problem in what came back still does.
        try {
          await fetchChecked();
        } catch (e) {
          if (e instanceof IntegrityViolation) throw e;
          await git(['update-ref', CHECKED, 'HEAD'], { allowFail: true });
        }
        return;
      }
      last = p.stderr;
      if (TRANSIENT.test(p.stderr)) {
        if (transient < 3) {
          transient++;
          await sleep(500 * 2 ** transient);
          continue;
        }
        // The push may have landed with only the reply lost: look before withdrawing.
        try {
          await fetchChecked();
          if ((await git(['merge-base', '--is-ancestor', 'HEAD', CHECKED], { allowFail: true })).ok) return;
        } catch (e) {
          if (e instanceof IntegrityViolation) throw e;
        }
        await dropRecordCommits();
        throw new IntegrityError('GIT', `could not reach ${remote} after ${transient + 1} tries (${p.stderr}); the record was withdrawn from this checkout. It may or may not have reached the remote: retry with the same requestId, which returns it if it did and writes it if it didn't`);
      }
      let race = NON_FAST_FORWARD.test(p.stderr);
      if (!race) {
        // Servers word a lost compare-and-swap in different ways: a moved
        // remote branch means it was a race whatever the message said.
        const before = await revParse(CHECKED);
        try {
          await fetchChecked();
        } catch (e) {
          if (e instanceof IntegrityViolation) throw e;
        }
        race = (await revParse(CHECKED)) !== before;
      } else {
        await fetchChecked();
      }
      if (!race) {
        await dropRecordCommits();
        throw new IntegrityError('GIT', `git push to ${remote}/${branch} was refused (not a race; check permissions and branch protection); the unpublished record was withdrawn: ${p.stderr}`);
      }
      if (!(await rebaseOrDrop())) throw new ConflictError('another writer pushed the same record path first');
    }
    await dropRecordCommits();
    throw new IntegrityError('GIT', `push still rejected after ${maxPushAttempts} attempts; the unpublished record was withdrawn: ${last}`);
  }

  /**
   * Remove the record file a crashed writer left uncommitted (it was never
   * published, so a retry rebuilds it). Only the trace a crash can leave is
   * removed: one file per stream, at the next seq after the committed ones.
   * Anything else (for example records copied in by hand) is refused, not
   * deleted.
   */
  async function removeUncommittedRecords() {
    // --others without --exclude-standard: ignored files count too.
    const untracked = lines((await git(['ls-files', '--others', '--', 'streams'])).stdout);
    const staged = lines((await git(['diff', '--cached', '--name-only', '--diff-filter=A', '--', 'streams'], { allowFail: true })).stdout);
    const leftovers = [];
    for (const f of untracked) {
      if (/\/\.tmp-[^/]*$/.test(f)) await unlinkRel(f);
      else if (RECORD_PATH_RE.test(f)) leftovers.push({ f, staged: false });
    }
    for (const f of staged) if (RECORD_PATH_RE.test(f)) leftovers.push({ f, staged: true });
    if (!leftovers.length) return;
    const byStream = new Map();
    for (const l of leftovers) {
      const m = RECORD_PATH_RE.exec(l.f);
      if (!byStream.has(m[1])) byStream.set(m[1], []);
      byStream.get(m[1]).push({ ...l, seq: Number(m[3]) });
    }
    const hasHead = !!(await revParse('HEAD'));
    for (const [stream, items] of byStream) {
      const committed = hasHead ? lines((await git(['ls-tree', '-r', '--name-only', 'HEAD', '--', `streams/${stream}`])).stdout).filter((f) => RECORD_PATH_RE.test(f)).length : 0;
      if (items.length !== 1 || items[0].seq !== committed) {
        throw new IntegrityViolation(`the data checkout has record files that were never committed (${items.map((x) => x.f).join(', ')}) and they are not what an interrupted write leaves; move them out of the checkout, or add them through the store`, { reason: 'UNCOMMITTED_RECORDS' });
      }
    }
    for (const items of byStream.values()) {
      for (const l of items) {
        if (l.staged) await git(['reset', '-q', '--', l.f]);
        await unlinkRel(l.f);
      }
    }
  }

  /**
   * Committed files missing from the working tree are restored from the
   * commit (deleting a local copy changes nothing published). A committed
   * file that was changed locally is refused.
   */
  async function restoreCommittedFiles() {
    if (!(await revParse('HEAD'))) return;
    const deleted = lines((await git(['ls-files', '--deleted', '--', 'streams', 'blobs'])).stdout);
    const modified = lines((await git(['ls-files', '--modified', '--', 'streams', 'blobs'])).stdout).filter((f) => !deleted.includes(f));
    if (modified.length) throw new IntegrityViolation(`stored files were changed in the data checkout (${modified.join(', ')}); put them back with: git checkout -- ${modified.join(' ')}`, { reason: 'WORKING_TREE_MODIFIED' });
    if (deleted.length) await git(['checkout', '-q', 'HEAD', '--', ...deleted]);
  }

  /**
   * Whole-history check: every file under streams/ and blobs/ was added
   * exactly once and never modified, deleted, renamed or made a link
   * (merge commits included); no merge commit touches them; no git
   * attribute files; the checkout is complete and has nothing uncommitted.
   */
  async function verifyHistory() {
    const problems = [];
    const warnings = [];
    const shallow = await git(['rev-parse', '--is-shallow-repository'], { allowFail: true });
    if (shallow.stdout === 'true') problems.push({ kind: 'shallow_clone', detail: 'the checkout is shallow, so older history cannot be checked; check out with full history (fetch-depth: 0)' });
    const infoAttr = await fs.readFile(path.join(root, '.git', 'info', 'attributes'), 'utf8').catch(() => '');
    if (infoAttr.trim()) problems.push({ kind: 'git_attributes', detail: '.git/info/attributes is set in this checkout; it can change how stored files are written' });
    for (const f of lines((await git(['ls-files', '--cached', '--others', '--', ...GIT_META], { allowFail: true })).stdout)) {
      problems.push({ kind: 'git_attributes', detail: `${f} is present; it can change how stored files are written` });
    }
    if (!(await revParse('HEAD'))) return { ok: problems.length === 0, problems, warnings };
    const log = await git(['log', '-m', '--no-renames', '--format=commit %H', '--name-status', '--diff-filter=MDTUXB', '--', 'streams', 'blobs']);
    let commit = null;
    for (const line of lines(log.stdout)) {
      if (line.startsWith('commit ')) commit = line.split(' ')[1];
      else problems.push({ kind: 'history_changed', detail: `commit ${commit?.slice(0, 12)}: ${line.replace('\t', ' ')}` });
    }
    for (const sha of lines((await git(['log', '--merges', '--format=%H', '--', 'streams', 'blobs'])).stdout)) {
      problems.push({ kind: 'merge_commit', detail: `merge commit ${sha.slice(0, 12)} touches stored records; the store never merges` });
    }
    const metaHist = await git(['log', '-m', '--format=%H', '--name-only', '--', ...GIT_META]);
    if (metaHist.stdout) problems.push({ kind: 'git_attributes', detail: 'git attribute files appear in the history; they can change how stored files are written' });
    const added = lines((await git(['log', '--no-renames', '--diff-filter=A', '--name-only', '--format=', '--', 'streams', 'blobs'])).stdout);
    const seen = new Set();
    for (const f of added) {
      if (seen.has(f)) problems.push({ kind: 'added_twice', detail: f });
      seen.add(f);
    }
    for (const line of lines((await git(['ls-tree', '-r', 'HEAD', '--', 'streams', 'blobs'], { allowFail: true })).stdout)) {
      const file = line.split('\t')[1];
      if (line.startsWith('120000')) problems.push({ kind: 'symlink', detail: file });
      if (/(^|\/)\.tmp-[^/]*$/.test(file)) problems.push({ kind: 'unexpected_file', detail: `${file} (a committed temp file)` });
    }
    for (const line of lines((await git(['status', '--porcelain', '--ignored', '--untracked-files=all', '--', 'streams', 'blobs'])).stdout)) {
      const file = line.slice(3);
      const untracked = line.startsWith('?? ') || line.startsWith('!! ');
      if (untracked && /(^|\/)\.tmp-[^/]*$/.test(file)) continue; // an in-flight write
      if (untracked && /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|\._[^/]*)$/.test(file)) warnings.push({ kind: 'os_junk', detail: `${file}: a file the operating system added; safe to delete` });
      else problems.push({ kind: 'uncommitted', detail: line });
    }
    return { ok: problems.length === 0, problems, warnings };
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
        await checkBranch();
        const seq = Number(m[3]);
        if (seq > 0) {
          // The record must chain to the COMMITTED copy of the one before it.
          const prevPath = `streams/${m[1]}/${String(Math.floor((seq - 1) / 1000)).padStart(5, '0')}/${String(seq - 1).padStart(8, '0')}.json`;
          const committed = (await revParse('HEAD')) ? await git(['cat-file', 'blob', `HEAD:${prevPath}`], { allowFail: true }) : { ok: false };
          if (!committed.ok) throw new ConflictError(`previous record ${prevPath} is not committed`);
          let prevFp = null;
          try {
            prevFp = parseStrict(committed.stdout).fingerprint;
          } catch {
            prevFp = null;
          }
          if (prevFp !== parseStrict(text).prev) throw new ConflictError(`previous record ${prevPath} differs from its committed copy`);
        }
        // Never write over a committed record, even one missing from the working tree.
        if ((await revParse('HEAD')) && (await inTree('HEAD', p))) {
          if (!(await files.exists(p))) await restoreCommittedFiles();
          return false;
        }
        await assertLockHeld();
        if (!(await files.createExclusive(p, text))) return false;
        try {
          await commitPendingBlobs();
          await assertLockHeld();
          await git(['add', '-f', '--', p]);
          await assertLockHeld();
          await git(['commit', '-q', '--no-verify', '-m', message, '--', p]);
        } catch (e) {
          // Undo only our own uncommitted file: never one that is committed, or not what we wrote.
          if (!(await inTree('HEAD', p)) && (await lock?.held())) {
            const now = await files.readText(p).catch(() => null);
            if (now === text) {
              await git(['reset', '-q', '--', p], { allowFail: true });
              await unlinkRel(p);
            }
          }
          throw e;
        }
        if (canPush) await pushWithRebase();
        return true;
      });
    },

    /** Store a blob; a file left untracked by a crash is staged again. */
    writeBlob(p, bytes) {
      return serial(async () => {
        let created = await files.createExclusiveBytes(p, bytes);
        const committed = (await revParse('HEAD')) && (await inTree('HEAD', p));
        if (!created && !committed && !(await blobOk(p))) {
          // A damaged leftover that was never published: replace it.
          await unlinkRel(p);
          created = await files.createExclusiveBytes(p, bytes);
        }
        if (!committed) pendingBlobs.push(p);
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
        return inTree(CHECKED, p);
      });
    },

    /** Number of local commits not yet on the remote (0 when not pushing). */
    unpublished: () => serial(aheadCount),

    flush: () =>
      serial(async () => {
        await commitPendingBlobs();
        if (canPush && (await aheadCount()) > 0) await pushWithRebase();
      }),

    sync: () =>
      serial(async () => {
        if (offline) return; // read the checkout exactly as it is
        await removeUncommittedRecords();
        await restoreCommittedFiles();
        const remoteHasBranch = await fetchChecked();
        await checkBranch();
        await adoptOrphanBlobs();
        await checkOutgoing();
        if (!remoteHasBranch) return;
        if ((await aheadCount()) === 0) {
          if (!(await revParse('HEAD'))) {
            await git(['reset', '-q', '--hard', CHECKED]);
            return;
          }
          const mg = await git(['merge', '-q', '--ff-only', CHECKED], { allowFail: true });
          if (!mg.ok) throw new IntegrityError('GIT', `cannot fast-forward the checkout to ${upstream}: ${mg.stderr}`);
        } else {
          await rebaseOrDrop();
        }
      }),

    verifyHistory: () => serial(verifyHistory),
    exclusive,
  };
  return b;
}
