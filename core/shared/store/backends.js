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
import { ConflictError, IntegrityError, ValidationError } from '../errors.js';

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
  const b = {
    kind: 'files',
    root,
    describe: () => `files:${root}`,
    async readText(p) {
      try {
        return await fs.readFile(abs(p), 'utf8');
      } catch (e) {
        if (e.code === 'ENOENT') return null;
        throw e;
      }
    },
    async readBytes(p) {
      try {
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
      await fs.mkdir(dirName, { recursive: true });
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

  /** Push local commits; rebase on rejection. Returns normally or throws ConflictError. */
  async function pushWithRebase(recordCommitIsHead) {
    for (let i = 0; i < maxPushAttempts; i++) {
      const p = await git(['push', '-q', remote, `HEAD:refs/heads/${branch}`], { allowFail: true });
      if (p.ok) {
        await git(['fetch', '-q', remote, branch], { allowFail: true });
        return;
      }
      if (!/rejected|non-fast-forward|fetch first|failed to push/i.test(p.stderr)) {
        throw new IntegrityError('GIT', `git push failed: ${p.stderr}`);
      }
      await git(['fetch', '-q', remote, branch]);
      const rb = await git(['rebase', '-q', upstream], { allowFail: true });
      if (rb.ok) continue;
      // Rebase stopped: another writer added the same path. Drop our record
      // commit, keep any blob commits, and tell the store to retry.
      await git(['rebase', '--abort'], { allowFail: true });
      if (recordCommitIsHead) await git(['reset', '-q', '--hard', 'HEAD~1']);
      const rb2 = await git(['rebase', '-q', upstream], { allowFail: true });
      if (!rb2.ok) {
        await git(['rebase', '--abort'], { allowFail: true });
        await git(['reset', '-q', '--hard', upstream]);
      }
      throw new ConflictError('another writer pushed the same record path first');
    }
    throw new IntegrityError('GIT', `push still rejected after ${maxPushAttempts} attempts`);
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
        if (push) await pushWithRebase(true);
      });
    },
    async flush() {
      return serial(async () => {
        await commitPendingBlobs();
        if (push && (await aheadCount()) > 0) await pushWithRebase(false);
      });
    },
    async sync() {
      return serial(async () => {
        if (!push) return;
        const f = await git(['fetch', '-q', remote, branch], { allowFail: true });
        if (!f.ok) return;
        if ((await aheadCount()) === 0) {
          await git(['merge', '-q', '--ff-only', upstream], { allowFail: true });
        } else {
          const rb = await git(['rebase', '-q', upstream], { allowFail: true });
          if (!rb.ok) await git(['rebase', '--abort'], { allowFail: true });
        }
      });
    },
  };
  return b;
}
