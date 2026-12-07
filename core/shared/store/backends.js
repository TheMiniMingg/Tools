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
    async list(dir) {
      try {
        await noLinks(dir);
        const entries = await fs.readdir(abs(dir));
        return entries.filter((n) => !n.startsWith('.')).sort();
      } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [];
        throw e;
      }
    },
  };
  return b;
}

// ---------------- git ----------------

/**
 * A git checkout as a store. Every append is committed and pushed before it
 * returns. If the push is rejected because someone else pushed first, the
 * local commits are rebased; if the other writer took the same record path
 * (same stream and seq), the record commit is dropped and a ConflictError
 * makes the store reload and try the next seq. Blobs are committed without
 * pushing and travel with the next record (or flush()).
 *
 * @param {object} o
 * @param {string} o.dir      the checkout
 * @param {string} [o.remote='origin']
 * @param {string} [o.branch='main']
 * @param {boolean} [o.push=true]   false: commit locally only (tests, dry runs)
 * @param {{name:string,email:string}} [o.author]
 */
export function createGitBackend({ dir, remote = 'origin', branch = 'main', push = true, author, maxPushAttempts = 8 } = {}) {
  const files = createFileBackend({ dir });
  const root = files.root;
  let queue = Promise.resolve();
  const serial = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };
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
      if (allowFail) return { ok: false, stdout: (e.stdout ?? '').trim(), stderr: (e.stderr ?? '').trim() };
      throw new IntegrityError('GIT', `git ${args[0]} failed: ${(e.stderr || e.message).trim()}`);
    }
  };
  const upstream = `${remote}/${branch}`;
  const QUARANTINE = 'refs/integrity/incoming';
  let pendingBlobs = [];

  async function hasRemoteBranch() {
    const r = await git(['rev-parse', '--verify', '--quiet', `refs/remotes/${upstream}`], { allowFail: true });
    return r.ok;
  }

  async function aheadCount() {
    if (!(await hasRemoteBranch())) {
      const r = await git(['rev-list', '--count', 'HEAD'], { allowFail: true });
      return r.ok ? Number(r.stdout) : 0;
    }
    const r = await git(['rev-list', '--count', `${upstream}..HEAD`]);
    return Number(r.stdout);
  }

  async function commitPendingBlobs() {
    if (!pendingBlobs.length) return;
    await git(['add', '--', ...pendingBlobs]);
    await git(['commit', '-q', '-m', `blobs: ${pendingBlobs.length} file(s)`, '--', ...pendingBlobs]);
    pendingBlobs = [];
  }

  async function revParse(ref) {
    const r = await git(['rev-parse', '--verify', '--quiet', ref], { allowFail: true });
    return r.ok ? r.stdout : null;
  }

  /**
   * Before accepting anything fetched: the new remote tip must descend from
   * the tip we last saw (no rewritten history), and the new commits may only
   * ADD files under streams/ and blobs/ (no record changed, deleted or
   * renamed). Otherwise nothing is merged and writing stops.
   */
  async function checkIncoming(oldTip, newTip) {
    if (!oldTip || !newTip || oldTip === newTip) return;
    const anc = await git(['merge-base', '--is-ancestor', oldTip, newTip], { allowFail: true });
    if (!anc.ok) throw new IntegrityViolation(`history of ${upstream} was rewritten: ${newTip.slice(0, 12)} does not descend from ${oldTip.slice(0, 12)}`, { reason: 'HISTORY_REWRITTEN' });
    const d = await git(['diff', '--no-renames', '--name-status', '--diff-filter=MDTUXB', oldTip, newTip, '--', 'streams', 'blobs']);
    if (d.stdout) throw new IntegrityViolation(`incoming commits change or delete stored records:\n${d.stdout}`, { reason: 'RECORD_MODIFIED' });
  }

  /**
   * Fetch into a quarantine ref, check it, and only then move the
   * remote-tracking ref. The remote-tracking ref therefore only ever holds
   * history this checkout has checked, and a refused change stays refused
   * on every later sync.
   */
  async function fetchChecked() {
    const oldTip = await revParse(upstream);
    const f = await git(['fetch', '-q', '--refmap=', remote, `+refs/heads/${branch}:${QUARANTINE}`], { allowFail: true });
    if (!f.ok) return false;
    const newTip = await revParse(QUARANTINE);
    await checkIncoming(oldTip, newTip);
    if (newTip) await git(['update-ref', `refs/remotes/${upstream}`, newTip]);
    return true;
  }

  /**
   * After a rebase stopped on a record path that another writer also added:
   * drop every unpushed commit that adds records (their seq numbers are
   * taken and their prev links are now wrong), keep blob-only commits, and
   * let the store rebuild the records on the fresh state. Anything other
   * than a record race is left untouched and reported.
   */
  async function dropUnpushedRecords(conflicted, why) {
    const shas = (await git(['rev-list', '--reverse', `${upstream}..HEAD`])).stdout.split('\n').filter(Boolean);
    const recordFiles = new Set();
    const keep = [];
    for (const sha of shas) {
      const files = (await git(['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', sha])).stdout.split('\n').filter(Boolean);
      const recs = files.filter((f) => f.startsWith('streams/'));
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

  /** Push local commits; rebase on rejection. Returns normally or throws ConflictError. */
  async function pushWithRebase() {
    for (let i = 0; i < maxPushAttempts; i++) {
      const p = await git(['push', '-q', remote, `HEAD:refs/heads/${branch}`], { allowFail: true });
      if (p.ok) {
        await fetchChecked();
        return;
      }
      if (!/rejected|non-fast-forward|fetch first|failed to push/i.test(p.stderr)) {
        throw new IntegrityError('GIT', `git push failed: ${p.stderr}`);
      }
      if (!(await fetchChecked())) throw new IntegrityError('GIT', 'git fetch failed after a rejected push');
      const rb = await git(['rebase', '-q', upstream], { allowFail: true });
      if (rb.ok) continue;
      const conflicted = (await git(['diff', '--name-only', '--diff-filter=U'], { allowFail: true })).stdout.split('\n').filter(Boolean);
      await git(['rebase', '--abort'], { allowFail: true });
      await dropUnpushedRecords(conflicted, rb.stderr);
      throw new ConflictError('another writer pushed the same record path first');
    }
    throw new IntegrityError('GIT', `push still rejected after ${maxPushAttempts} attempts`);
  }

  /**
   * Check the whole history of the checkout: every file under streams/ and
   * blobs/ was added once and never modified, deleted, renamed or turned
   * into a link, and no symbolic links are stored.
   */
  async function verifyHistory() {
    const problems = [];
    const shallow = await git(['rev-parse', '--is-shallow-repository'], { allowFail: true });
    if (shallow.stdout === 'true') problems.push({ kind: 'shallow_clone', detail: 'the checkout is shallow, so older history cannot be checked; check out with full history (fetch-depth: 0)' });
    const log = await git(['log', '--no-renames', '--format=commit %H %cI', '--name-status', '--diff-filter=MDTUXB', '--', 'streams', 'blobs']);
    let commit = null;
    for (const line of log.stdout.split('\n').filter(Boolean)) {
      if (line.startsWith('commit ')) commit = line.split(' ')[1];
      else problems.push({ kind: 'history_changed', detail: `commit ${commit?.slice(0, 12)}: ${line.replace('\t', ' ')}` });
    }
    const tree = await git(['ls-tree', '-r', 'HEAD', '--', 'streams', 'blobs'], { allowFail: true });
    for (const line of tree.stdout.split('\n').filter(Boolean)) {
      if (line.startsWith('120000')) problems.push({ kind: 'symlink', detail: line.split('\t')[1] });
    }
    const status = await git(['status', '--porcelain', '--', 'streams', 'blobs']);
    for (const line of status.stdout.split('\n').filter(Boolean)) problems.push({ kind: 'uncommitted', detail: line });
    return { ok: problems.length === 0, problems };
  }

  const b = {
    ...files,
    kind: 'git',
    describe: () => `git:${root}`,
    async createExclusive(p, text) {
      return serial(() => files.createExclusive(p, text));
    },
    async createExclusiveBytes(p, bytes) {
      return serial(() => files.createExclusiveBytes(p, bytes));
    },
    async stageBlob(p) {
      return serial(async () => {
        pendingBlobs.push(p);
      });
    },
    async commit(paths, message) {
      return serial(async () => {
        await commitPendingBlobs();
        await git(['add', '--', ...paths]);
        await git(['commit', '-q', '-m', message, '--', ...paths]);
        if (push) await pushWithRebase();
      });
    },
    async flush() {
      return serial(async () => {
        await commitPendingBlobs();
        if (push && (await aheadCount()) > 0) await pushWithRebase();
      });
    },
    async sync() {
      return serial(async () => {
        if (!push) return;
        if (!(await fetchChecked())) return;
        if ((await aheadCount()) === 0) {
          const m = await git(['merge', '-q', '--ff-only', upstream], { allowFail: true });
          if (!m.ok) throw new IntegrityViolation(`cannot fast-forward the checkout to ${upstream}: ${m.stderr}`, { reason: 'HISTORY_REWRITTEN' });
        } else {
          const rb = await git(['rebase', '-q', upstream], { allowFail: true });
          if (!rb.ok) {
            const conflicted = (await git(['diff', '--name-only', '--diff-filter=U'], { allowFail: true })).stdout.split('\n').filter(Boolean);
            await git(['rebase', '--abort'], { allowFail: true });
            await dropUnpushedRecords(conflicted, rb.stderr);
          }
        }
      });
    },
    verifyHistory: () => serial(verifyHistory),
  };
  return b;
}
