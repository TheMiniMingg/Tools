// Storage backends for ChainedStore.
//
//   createMemoryBackend()            tests
//   createFileBackend({dir})         local files (the built-in default)
//   createGitBackend({dir, ...})     a git checkout (the private data repository):
//                                    each write is a commit, pushed before append returns

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { promisify } from 'node:util';
import { ConflictError, IntegrityError, IntegrityViolation, ValidationError } from '../errors.js';
import { acquireLock } from '../lockfile.js';
import { parseStrict } from '../canonical-json.js';
import { sha256Hex } from '../fingerprint.js';
import { gunzipSync } from 'node:zlib';
import { verifyRecord, isRegisteredFormat, validateBody } from '../envelope.js';
import { recordPath, serializeRecord, MAX_BLOB_BYTES } from './chained-store.js';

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

// Stream names as STREAM_RE allows them (a reserved name is a stray, which may be removed again).
const RECORD_PATH_RE = /^streams\/((?!(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|constructor)\/)[a-z][a-z0-9-]{0,62})\/(\d{5})\/(\d{8})\.json$/;
const BLOB_PATH_RE = /^blobs\/sha256\/([0-9a-f]{2})\/([0-9a-f]{64})\.gz$/;
/** Largest blob the checks will decompress (a gzip bomb can't exhaust memory). */
const OS_JUNK_PATH = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|\._[^/]*)$/;
// Folders where an operating system's junk file may sit (never one named like a record or blob file).
const JUNK_PARENT_RE = /^(streams(\/[a-z][a-z0-9-]{0,62}(\/\d{5})?)?|blobs(\/sha256(\/[0-9a-f]{2})?)?)$/;
const okJunk = (f) => OS_JUNK_PATH.test(f) && JUNK_PARENT_RE.test(f.split('/').slice(0, -1).join('/'));

/** A path under streams/ or blobs/ that is neither a record nor a blob. */
function isStrayPath(f) {
  return (f.startsWith('streams/') || f.startsWith('blobs/')) && !RECORD_PATH_RE.test(f) && !BLOB_PATH_RE.test(f);
}

/**
 * A path that a case-insensitive checkout (macOS, Windows) would put among
 * the stored files or read as a git attribute file, while git's
 * case-sensitive checks would miss it: `Streams/...`, `BLOBS/...`,
 * `.GitAttributes`.
 */
function caseVariantProblem(f) {
  // Only names that could land among the stored files or be read as git attribute files matter;
  // the rest of the repository (docs, config) may use any names.
  const raw = f.startsWith('"') ? f.slice(1, -1).replace(/\\(.)/g, '$1') : f;
  const fold = raw.normalize('NFKD').replace(/[\p{M}\p{Cf}\p{Zs}]/gu, (c) => (/\p{Zs}/u.test(c) ? ' ' : '')).toLowerCase().replace(/ſ/g, 's').replace(/ı/g, 'i');
  const base = fold.split('/').pop();
  const relevant = fold.startsWith('streams/') || fold.startsWith('blobs/') || base === '.gitattributes' || base === '.gitmodules';
  if (!relevant) return null;
  // git prints a name holding a quote, a backslash or a control character in quotes; refused outright.
  if (f.startsWith('"')) return 'has characters git has to quote (a quote, a backslash or a control character)';
  // Unicode case folding differs between disks (ſ folds to s on some); stored names are plain ASCII.
  if (/[^\x20-\x7e]/.test(f)) return 'has characters outside plain ASCII, which some disks fold into stored names';
  if ((fold.startsWith('streams/') && !f.startsWith('streams/')) || (fold.startsWith('blobs/') && !f.startsWith('blobs/'))) return 'differs from a stored path only in letter case';
  if ((base === '.gitattributes' || base === '.gitmodules') && f.split('/').pop() !== base) return 'is a git attribute file in different letter case';
  return null;
}

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** No honest commit to the data repository changes more paths than this (each write adds a file or two). */
export const MAX_COMMIT_PATHS = 100_000;

function blobBytesOk(f, gz) {
  const m = BLOB_PATH_RE.exec(f);
  if (!m || m[2].slice(0, 2) !== m[1]) return false;
  try {
    return sha256Hex(gunzipSync(gz, { maxOutputLength: MAX_BLOB_BYTES })) === m[2];
  } catch {
    return false;
  }
}
const NON_FAST_FORWARD = /non-fast-forward|fetch first|cannot lock ref|Updates were rejected because the (remote|tip)/i;
const TRANSIENT = /Could not resolve host|Failed to connect|Connection refused|No route to host|Network is unreachable|SSL_ERROR_SYSCALL|from proxy after CONNECT|Connection was reset|HTTP\/2 stream|returned error: 429|Connection timed out|Connection reset|Operation timed out|returned error: 5\d\d|early EOF|RPC failed|unexpected disconnect|TLS connection was non-properly terminated/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** git's own rule for branch names (the caller has already refused a leading '-'). */
function validBranchName(b) {
  try {
    execFileSync('git', ['check-ref-format', `refs/heads/${b}`], { stdio: 'ignore', env: { ...process.env, LC_ALL: 'C' } });
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') throw new IntegrityError('GIT', 'git was not found on this machine');
    return false;
  }
}
/**
 * Settings that could change stored bytes or run outside code are pinned,
 * whatever the machine's git config says: no line-ending conversion, no
 * hooks, no signing prompts, no global attributes file.
 */
const GIT_SAFE = ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '-c', 'core.safecrlf=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.attributesFile=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgSign=false', '-c', 'push.gpgSign=false', '-c', 'log.showSignature=false', '-c', 'log.showRoot=true', '-c', 'core.fsmonitor=false', '-c', 'core.ignoreStat=false', '-c', 'core.quotePath=false'];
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
export function createGitBackend({ dir, remote = 'origin', branch = 'main', push = true, offline = false, createBranch = false, author, maxPushAttempts = 8, lockTimeoutMs = 120_000, networkTimeoutMs = 120_000, acceptCommits = [], acceptDuplicates = [] } = {}) {
  // Names go to git as arguments: never let one start with '-' (it would be read as an option).
  // A remote is a configured remote's name (never a path or URL: git would read those as a place to push to).
  if (typeof remote !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(remote) || remote.includes('..') || remote.endsWith('.lock')) throw new ValidationError(`remote must be the name of a configured git remote (letters, digits, '.', '_', '-'), got ${JSON.stringify(remote)}`);
  if (typeof branch !== 'string' || !/^[A-Za-z0-9_][\x21-\x7e]*$/.test(branch) || ['HEAD', 'FETCH_HEAD', 'ORIG_HEAD', 'MERGE_HEAD'].includes(branch) || branch.startsWith('refs/') || !validBranchName(branch)) {
    throw new ValidationError(`branch must be a plain git branch name (printable ASCII, starting with a letter, digit or '_'), got ${JSON.stringify(branch)}`);
  }
  // Node timers take at most 2^31-1 ms (a larger value fires at once).
  for (const [k, v] of Object.entries({ lockTimeoutMs, networkTimeoutMs })) if (!Number.isFinite(v) || v <= 0 || v > 2_147_483_647) throw new ValidationError(`${k} must be a positive number of milliseconds, at most 2147483647`);
  if (author !== undefined && (!author || typeof author !== 'object' || [author.name, author.email].some((x) => typeof x !== 'string' || !x.trim() || x.length > 200 || /[\x00-\x1f<>]/.test(x)))) throw new ValidationError('author must be { name, email }: plain text without line breaks or < >');
  for (const [k, v] of Object.entries({ push, offline, createBranch })) if (typeof v !== 'boolean') throw new ValidationError(`${k} must be true or false, got ${JSON.stringify(v)}`);
  if (!Number.isSafeInteger(maxPushAttempts) || maxPushAttempts < 1) throw new ValidationError('maxPushAttempts must be a whole number, at least 1');
  if (!Array.isArray(acceptDuplicates) || acceptDuplicates.some((d) => !d || typeof d !== 'object' || typeof d.stream !== 'string' || !Number.isInteger(d.seq) || d.seq < 0)) throw new ValidationError('acceptDuplicates must be [{stream, seq}] (the anchors file\'s accepted_duplicates)');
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
      const gitDir = await fs.lstat(path.join(root, '.git')).catch(() => null);
      if (!gitDir?.isDirectory()) throw new IntegrityError('GIT', `${root} is not the top of a git checkout with its own .git folder (worktrees and submodules are not supported)`);
      lock = await acquireLock(lockFile, { timeoutMs: lockTimeoutMs, readOnlyOk: offline });
      try {
        // The previous holder stopped mid-way: clear what it left before anyone reads.
        if (lock.tookOver && !offline) {
          await inside.run(true, async () => {
            await clearGitLeftovers({ tookOver: true });
            await removeUncommittedRecords();
          });
        }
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
    // English messages, which the race and network checks below read.
    LC_ALL: 'C',
    LANGUAGE: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ATTR_NOSYSTEM: '1',
    ...(author ? { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email } : {}),
  };
  // Set when git runs this from a hook or another tool; they would point git elsewhere.
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CONFIG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS']) delete env[k];
  const NETWORK = new Set(['fetch', 'push', 'ls-remote']);
  // An overall deadline (performance.now() time) for the store operation in
  // progress (one append), read through the store's async context so
  // concurrent operations keep their own: every network step is cut to the
  // time left, and none starts after it.
  const deadlineSources = [];
  const deadlineOf = () => {
    for (const f of deadlineSources) {
      const d = f();
      if (d !== null && d !== undefined) return d;
    }
    return null;
  };
  const git = async (args, { allowFail = false, raw = false } = {}) => {
    let timeout = 0;
    if (NETWORK.has(args[0])) {
      // Network commands get a time limit, so a stalled connection can't hold the checkout forever.
      timeout = networkTimeoutMs;
      const deadline = deadlineOf();
      if (deadline !== null) {
        const left = Math.floor(deadline - performance.now());
        if (left <= 0) throw new IntegrityError('REMOTE_UNAVAILABLE', `the write ran out of time before git ${args[0]} (writeTimeoutMs); retrying later with the same requestId is safe`);
        timeout = Math.min(timeout, left);
      }
    }
    try {
      // Kept below what one string can hold, so an oversized answer is a reported error, never a crash;
      // listings that grow with the store (ls-tree, log) are read as streams instead (gitLines, logByCommit).
      const { stdout } = await execFileP('git', ['-C', root, ...GIT_SAFE, ...args], { env, maxBuffer: 256 * 1024 * 1024, timeout, killSignal: 'SIGKILL' });
      return { ok: true, stdout: raw ? stdout : stdout.trimEnd() };
    } catch (e) {
      const stderr = e.killed ? `Operation timed out: git ${args[0]} took longer than ${timeout / 1000}s` : (e.stderr ?? '').trim();
      if (allowFail) return { ok: false, code: e.code, stdout: (e.stdout ?? '').trim(), stderr };
      throw new IntegrityError(NETWORK.has(args[0]) && TRANSIENT.test(stderr) ? 'REMOTE_UNAVAILABLE' : 'GIT', `git ${args[0]} failed: ${stderr || e.message}`);
    }
  };
  const gitBytes = async (args) => {
    try {
      const { stdout } = await execFileP('git', ['-C', root, ...GIT_SAFE, ...args], { env, encoding: 'buffer', maxBuffer: 512 * 1024 * 1024 });
      return stdout;
    } catch {
      return null;
    }
  };
  const upstream = `${remote}/${branch}`;
  const QUARANTINE = 'refs/integrity/incoming';
  const acceptedDuplicates = new Set((acceptDuplicates ?? []).map((d) => `${d.stream}#${d.seq}`));
  const REFUSED = 'refs/integrity/refused';
  // The last remote state this checkout has checked. All local work is based
  // on it, never on the ordinary remote-tracking ref, which any other tool
  // (an IDE's auto-fetch, a manual `git fetch`) can move without checks.
  const CHECKED = 'refs/integrity/checked';
  let pendingBlobs = [];
  let remoteEmpty = false;
  // Record paths this process committed and still means to publish. Any other
  // unpublished record commit in the checkout is a leftover (a crashed or
  // failed write, or a dry run) and is withdrawn, never published.
  const madeHere = new Set();
  let currentWrite = null;
  let currentStale = null; // () => true once the record being published has waited too long
  let poisoned = false;
  const refuseOffline = () => {
    if (offline) throw new ValidationError('this store was opened offline (read only); open it without offline: true to write');
  };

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
    try {
      return blobBytesOk(f, await fs.readFile(path.join(root, ...f.split('/'))));
    } catch {
      return false;
    }
  }

  /** Run a git command over many paths in groups, to stay under the OS argument limit. */
  async function gitEach(args, paths, size = 500) {
    const out = [];
    for (let i = 0; i < paths.length; i += size) out.push(await git([...args, ...paths.slice(i, i + size)]));
    return out;
  }

  /** Run a git command with its paths in a file (for commands that must see them all at once). */
  async function gitWithPathspecFile(args, paths) {
    const dir = path.join(root, '.git', 'integrity');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `pathspec.${process.pid}`);
    await fs.writeFile(file, paths.map((p) => `${p}\0`).join(''));
    try {
      return await git([...args, `--pathspec-from-file=${file}`, '--pathspec-file-nul']);
    } finally {
      await fs.unlink(file).catch(() => {});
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
    await gitEach(['add', '-f', '--'], paths);
    const staged = (await gitEach(['diff', '--cached', '--name-only', '--'], paths)).flatMap((r) => lines(r.stdout));
    if (staged.length) await gitWithPathspecFile(['commit', '-q', '--no-verify', '-m', `blobs: ${staged.length} file(s)`], staged);
    pendingBlobs = [];
  }

  /** Blobs a crashed process left untracked: keep the intact ones, delete the rest. */
  // Blob files of commits being rebuilt are linked here first, so a kill
  // between the reset and the cherry-pick can't lose them.
  const rescueDir = path.join(root, '.git', 'integrity', 'rescue');
  async function rescueBlobs(shas) {
    await fs.mkdir(rescueDir, { recursive: true });
    for (const sha of shas) {
      for (const f of lines((await git(['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', sha])).stdout)) {
        if (!BLOB_PATH_RE.test(f)) continue;
        await fs.link(path.join(root, ...f.split('/')), path.join(rescueDir, f.split('/').pop())).catch(() => {});
      }
    }
  }
  async function clearRescue() {
    await fs.rm(rescueDir, { recursive: true, force: true });
  }
  async function restoreRescued() {
    for (const name of await fs.readdir(rescueDir).catch(() => [])) {
      const f = `blobs/sha256/${name.slice(0, 2)}/${name}`;
      if (!BLOB_PATH_RE.test(f)) continue;
      const dest = path.join(root, ...f.split('/'));
      if (!(await inTree('HEAD', f)) && !(await fs.access(dest).then(() => true, () => false))) {
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.copyFile(path.join(rescueDir, name), dest);
      }
    }
    await clearRescue();
  }

  async function adoptOrphanBlobs() {
    await restoreRescued();
    const untracked = lines((await git(['ls-files', '--others', '--', 'blobs'])).stdout);
    // Blobs a crash left staged but not committed count too.
    const staged = lines((await git(['diff', '--cached', '--name-only', '--diff-filter=A', '--', 'blobs'], { allowFail: true })).stdout);
    for (const f of [...untracked, ...staged]) {
      if (!BLOB_PATH_RE.test(f)) continue; // not a blob: verifyAll reports it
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
  /**
   * Commits a person has reviewed and accepted despite breaking the history
   * rules (for example an edit made in the GitHub web editor and reverted):
   * their problems no longer stop syncs or anchor checks, and are listed as
   * `accepted_history` warnings instead. Content is still checked: a record
   * that is wrong at the tip fails verifyChain whatever its history.
   */
  let accepted = new Set();
  function setAcceptedCommits(list) {
    if (!Array.isArray(list)) throw new ValidationError('acceptCommits must be a list');
    const next = new Set();
    for (const c of list) {
      const sha = typeof c === 'string' ? c : c?.commit;
      if (typeof sha !== 'string' || !SHA_RE.test(sha)) throw new ValidationError(`acceptCommits: ${JSON.stringify(sha)} is not a full commit id`);
      next.add(sha);
    }
    accepted = next;
  }
  setAcceptedCommits(acceptCommits);

  /** Output lines of a local git command, read as a stream (no size limit). */
  async function gitLines(args, { allowFail = false } = {}) {
    try {
      return (await logByCommit(args, undefined, null, { raw: true })).map((x) => x.line);
    } catch (e) {
      if (allowFail) return [];
      throw e;
    }
  }

  /**
   * `git log` output with `commit <sha>` lines turned into [{ commit, line }].
   * Read as a stream (no output size limit, so a push of very many files
   * can't make every check fail), keeping only entries `keep` passes.
   */
  function logByCommit(args, keep = () => true, stdin = null, { raw = false } = {}) {
    return new Promise((resolve, reject) => {
      const out = [];
      let commit = null;
      let rest = '';
      let stderr = '';
      // --full-history: path-limited logs list every commit that touches the paths, never a simplified history.
      const full = raw ? args : ['log', '--full-history', '--format=%x00%H', ...args];
      const child = spawn('git', ['-C', root, ...GIT_SAFE, ...full], { env, stdio: [stdin === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
      if (stdin !== null) {
        child.stdin.on('error', () => {});
        child.stdin.end(stdin);
      }
      const take = (line) => {
        if (!line) return;
        // Headers start with a NUL, which no path can contain (paths with control characters are quoted).
        if (!raw && line.startsWith('\0')) commit = line.slice(1);
        else if (keep(commit, line)) out.push({ commit, line });
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        const parts = (rest + d).split('\n');
        rest = parts.pop();
        for (const l of parts) take(l);
      });
      child.stderr.on('data', (d) => {
        if (stderr.length < 65536) stderr += d;
      });
      child.on('error', reject);
      child.on('close', (code) => {
        take(rest);
        if (code === 0) resolve(out);
        else reject(new IntegrityError('GIT', `git ${full[0]} failed: ${stderr.trim() || `exit code ${code}`}`));
      });
    });
  }

  /** Which of these paths exist in `tree`? (one `cat-file --batch-check`, not a full tree listing) */
  function existsIn(tree, paths) {
    return new Promise((resolve, reject) => {
      const found = new Set();
      if (!tree || !paths.length) return resolve(found);
      const child = spawn('git', ['-C', root, ...GIT_SAFE, 'cat-file', '--batch-check'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      let outText = '';
      child.stdout.on('data', (d) => (outText += d));
      child.on('error', reject);
      child.on('close', () => {
        const res = outText.split('\n');
        paths.forEach((p, i) => {
          if (res[i] && !/ missing$| ambiguous$/.test(res[i])) found.add(p);
        });
        resolve(found);
      });
      child.stdin.end(paths.map((p) => `${tree}:${p}\n`).join(''));
    });
  }

  /**
   * Commits in `range` whose change (against any parent, or the whole tree for
   * a root commit) touches more than MAX_COMMIT_PATHS paths, as Map(commit ->
   * paths counted). Counted by walking each distinct tree once with a
   * multiplier, so a tiny push that reuses one folder a billion times costs
   * a few tree reads, never a billion listed paths.
   */
  let hashBytes = 0;
  async function commitsWithTooManyPaths(range) {
    if (!hashBytes) hashBytes = (await git(['rev-parse', '--show-object-format'], { allowFail: true })).stdout === 'sha256' ? 32 : 20;
    const rows = lines((await git(['log', '--format=%H %T %P', range])).stdout).map((l) => l.split(' ').filter(Boolean));
    const treeOf = new Map(rows.map(([c, t]) => [c, t]));
    const outside = [...new Set(rows.flatMap((r) => r.slice(2)))].filter((c) => !treeOf.has(c));
    for (let i = 0; i < outside.length; i += 500) {
      const chunk = outside.slice(i, i + 500);
      const ts = lines((await git(['rev-parse', ...chunk.map((c) => `${c}^{tree}`)])).stdout);
      chunk.forEach((c, j) => treeOf.set(c, ts[j]));
    }
    const pairs = [];
    for (const [c, t, ...parents] of rows) {
      if (!parents.length) pairs.push({ c, a: null, b: t });
      for (const p of parents) pairs.push({ c, a: treeOf.get(p) ?? null, b: t });
    }
    const counts = new Array(pairs.length).fill(0);
    let level = new Map();
    const add = (map, pi, a, b, mult) => {
      if (a === b) return;
      const k = `${pi} ${a} ${b}`;
      const it = map.get(k);
      if (it) it.mult += mult;
      else map.set(k, { pi, a, b, mult });
    };
    pairs.forEach((x, pi) => add(level, pi, x.a, x.b, 1));
    const cache = new Map();
    const parse = (buf) => {
      const out = new Map();
      if (!buf) return out;
      let pos = 0;
      while (pos < buf.length) {
        const sp = buf.indexOf(0x20, pos);
        const nul = buf.indexOf(0, sp);
        if (sp < 0 || nul < 0) break;
        const mode = buf.toString('latin1', pos, sp);
        out.set(buf.toString('latin1', sp + 1, nul), { tree: mode === '40000', id: buf.toString('hex', nul + 1, nul + 1 + hashBytes), mode });
        pos = nul + 1 + hashBytes;
      }
      return out;
    };
    while (level.size) {
      const need = new Set();
      for (const it of level.values()) for (const t of [it.a, it.b]) if (t && !cache.has(t)) need.add(t);
      const objs = await catBatch([...need]);
      for (const t of need) cache.set(t, parse(objs.get(t)));
      const next = new Map();
      for (const it of level.values()) {
        if (counts[it.pi] > MAX_COMMIT_PATHS) continue;
        const ea = it.a ? cache.get(it.a) : new Map();
        const eb = it.b ? cache.get(it.b) : new Map();
        for (const name of new Set([...ea.keys(), ...eb.keys()])) {
          const x = ea.get(name);
          const y = eb.get(name);
          if (x && y && x.id === y.id && x.mode === y.mode) continue;
          if ((x && !x.tree) || (y && !y.tree)) counts[it.pi] += it.mult;
          if (x?.tree || y?.tree) add(next, it.pi, x?.tree ? x.id : null, y?.tree ? y.id : null, it.mult);
        }
      }
      level = next;
    }
    const huge = new Map();
    pairs.forEach((x, pi) => {
      if (counts[pi] > MAX_COMMIT_PATHS) huge.set(x.c, Math.max(huge.get(x.c) ?? 0, counts[pi]));
    });
    return huge;
  }

  /**
   * `git log` over `range` (pathspec after `--`), leaving out the commits in
   * `skip` (ones that change too many paths, which a person accepted).
   */
  async function scanLog(range, skip, args, pathspec = [], keep = undefined, { reverse = false } = {}) {
    const ps = pathspec.length ? ['--', ...pathspec] : [];
    if (!skip.size) return logByCommit([...args, ...(reverse ? ['--reverse'] : []), range, ...ps], keep);
    const list = lines((await git(['rev-list', ...(reverse ? ['--reverse'] : []), range])).stdout).filter((c) => !skip.has(c));
    if (!list.length) return [];
    return logByCommit(['--no-walk=unsorted', ...args, '--stdin', ...ps], keep, `${list.join('\n')}\n`);
  }

  /**
   * Merge commits in the range that bring a stored change of their own. A
   * merge may only combine what its parents already hold: compared with each
   * parent, it may add stored files (ones another parent has, byte for byte),
   * never change, delete or retype one, and it may not add a stored file that
   * no parent has. So merging a README pull request is fine whichever way the
   * branches were merged (including GitHub's "Update branch", which merges
   * main into the pull request first), while any stored edit that enters
   * through a merge is refused.
   */
  async function mergesTouchingStore(range, skip = new Set()) {
    const out = [];
    for (const line of lines((await git(['rev-list', '--merges', '--parents', range])).stdout)) {
      const [sha, ...parents] = line.split(' ');
      if (skip.has(sha)) continue;
      let bad = false;
      let addedToAll = null;
      for (const p of parents) {
        const d = lines((await git(['diff-tree', '-r', '--no-renames', '--name-status', '--no-commit-id', p, sha, '--', 'streams', 'blobs'])).stdout);
        const added = new Set();
        for (const l of d) {
          const tab = l.indexOf('\t');
          const status = l.slice(0, tab);
          if (status === 'D' && isStrayPath(l.slice(tab + 1))) continue; // a stray may come and go
          if (status !== 'A') bad = true;
          else added.add(l.slice(tab + 1));
        }
        addedToAll = addedToAll === null ? added : new Set([...addedToAll].filter((x) => added.has(x)));
        if (bad) break;
      }
      if (bad || (addedToAll && addedToAll.size)) out.push(sha);
    }
    return out;
  }

  async function checkRange(oldTip, newTip, what) {
    if (!newTip || oldTip === newTip) return;
    if (oldTip) {
      const anc = await git(['merge-base', '--is-ancestor', oldTip, newTip], { allowFail: true });
      if (!anc.ok) throw new IntegrityViolation(`history of ${upstream} was rewritten: ${newTip.slice(0, 12)} does not descend from ${oldTip.slice(0, 12)}`, { reason: 'HISTORY_REWRITTEN' });
    }
    const range = oldTip ? `${oldTip}..${newTip}` : newTip;
    const ok = (c) => accepted.has(c);
    // items: [{ commit (full id), text }]; the error lists the full ids so a person can accept them as they are.
    const fail = (msg, reason, items) => {
      const commits = [...new Set(items.map((x) => x.commit).filter(Boolean))];
      const advice = what === 'local'
        ? `these commits exist only in this checkout: remove them with \`git reset --keep ${CHECKED}\` (never accept local commits: accepting would publish them)`
        : 'if a person has reviewed these commits, they can accept them with acceptHistory, using the full commit ids above';
      throw new IntegrityViolation(`${msg}:\n${items.map((x) => `${x.commit ?? ''} ${x.text}`.trim()).join('\n')}\n(${advice})`, { reason, commits, local: what === 'local' });
    };
    // A commit that changes more paths than any honest one would can't be listed path by path
    // (a tiny push can describe a billion paths); a person reviews it, and accepted ones are skipped.
    const huge = await commitsWithTooManyPaths(range);
    const hugeBad = [...huge.keys()].filter((c) => !ok(c));
    if (hugeBad.length) fail(`${what} commits change more than ${MAX_COMMIT_PATHS} paths each`, 'TOO_MANY_PATHS', hugeBad.map((c) => ({ commit: c, text: `${huge.get(c)}+ paths` })));
    const scan = (args, pathspec, keep, opts) => scanLog(range, new Set(huge.keys()), args, pathspec, keep, opts);
    // Any path, in any letter case, that a case-insensitive checkout would treat as stored or as an attribute file.
    const cvPaths = await scan(['-m', '--no-renames', '--name-only'], [], (c, line) => !ok(c) && caseVariantProblem(line));
    const cv = cvPaths.map((x) => ({ commit: x.commit, text: `${x.line} (${caseVariantProblem(x.line)})` }));
    if (cv.length) fail(`${what} commits add paths that would slip past the checks on a case-insensitive disk`, 'CASE_VARIANT', cv);
    // Everything added under streams/ and blobs/ must be a plain file (no links, submodule entries or executables).
    const modes = (await scan(['-m', '--no-renames', '--raw', '--no-abbrev', '--diff-filter=A'], ['streams', 'blobs']))
      .filter((x) => !ok(x.commit))
      .map((x) => ({ commit: x.commit, m: /^:\d{6} (\d{6}) [0-9a-f]+ [0-9a-f]+ A\t(.*)$/.exec(x.line) }))
      .filter((x) => x.m && x.m[1] !== '100644');
    if (modes.length) fail(`${what} commits add entries under streams/ or blobs/ that are not plain files (a link, a submodule entry or an executable)`, 'BAD_ADDITION', modes.map((x) => ({ commit: x.commit, text: `${x.m[2]} (mode ${x.m[1]})` })));
    const d = (await scan(['-m', '--no-renames', '--name-status', '--diff-filter=MDTUXB'], ['streams', 'blobs']))
      .filter((x) => !(x.line.startsWith('D\t') && isStrayPath(x.line.slice(2)))) // removing a stray (never a record or blob) is allowed
      .filter((x) => !ok(x.commit));
    if (d.length) fail(`${what} commits change or delete stored records`, 'RECORD_MODIFIED', d.map((x) => ({ commit: x.commit, text: x.line.replace('\t', ' ') })));
    const addedBy = (await scan(['--no-renames', '--name-only', '--diff-filter=A'], ['streams', 'blobs'], (c) => !ok(c), { reverse: true }));
    const added = addedBy.map((x) => x.line);
    // Records and blobs can never be deleted, so one added again was either in the old tip or added twice in the range.
    const stored = added.filter((f) => !isStrayPath(f));
    const before = await existsIn(oldTip, [...new Set(stored)]);
    const seen = new Set();
    for (const x of addedBy) {
      if (isStrayPath(x.line)) continue; // a stray may come and go; it must be gone again (or OS junk), checked below
      if (seen.has(x.line) || before.has(x.line)) fail(`${what} commits add a stored file more than once`, 'RECORD_MODIFIED', [{ commit: x.commit, text: x.line }]);
      seen.add(x.line);
    }
    await checkAddedFiles(newTip, addedBy, what, fail);
    const merges = (await mergesTouchingStore(range, new Set(huge.keys()))).filter((c) => !ok(c));
    if (merges.length) fail(`${what} merge commits touch stored records (the store never merges)`, 'MERGE_COMMIT', merges.map((c) => ({ commit: c, text: 'merge' })));
    const meta = await scan(['-m', '--name-only'], GIT_META, (c) => !ok(c));
    if (meta.length) fail(`${what} commits add or change git attribute files, which can alter stored files`, 'GIT_ATTRIBUTES', meta.map((x) => ({ commit: x.commit, text: x.line })));
  }

  /** Read many objects through one `git cat-file --batch`. @returns Map spec -> Buffer | null */
  function catBatch(specs) {
    return new Promise((resolve, reject) => {
      const out = new Map();
      if (!specs.length) return resolve(out);
      const child = spawn('git', ['-C', root, ...GIT_SAFE, 'cat-file', '--batch'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      const chunks = [];
      child.stdout.on('data', (d) => chunks.push(d));
      child.on('error', reject);
      child.on('close', () => {
        const buf = Buffer.concat(chunks);
        let pos = 0;
        for (const spec of specs) {
          const nl = buf.indexOf(10, pos);
          if (nl < 0) break;
          const header = buf.subarray(pos, nl).toString('utf8');
          pos = nl + 1;
          if (header.endsWith(' missing') || header.endsWith(' ambiguous')) {
            out.set(spec, null);
            continue;
          }
          const size = Number(header.split(' ')[2]);
          out.set(spec, buf.subarray(pos, pos + size));
          pos += size + 1;
        }
        resolve(out);
      });
      child.stdin.end(`${specs.join('\n')}\n`);
    });
  }

  /**
   * Every added file must be a valid record (sealed, canonical byte for byte,
   * at its own path, chained to the record before it) or a blob whose content
   * matches its name. A stray (neither) is allowed only if it is gone again
   * by the tip, or is a file an operating system drops into folders.
   */
  async function checkAddedFiles(tip, addedBy, what, fail) {
    const commitOf = new Map(addedBy.map((x) => [x.line, x.commit]));
    const added = [...commitOf.keys()];
    const bad = (f, why, reason = 'BAD_ADDITION') => fail(`${what} commits add ${f}, which ${why}`, reason, [{ commit: commitOf.get(f), text: f }]);
    const specs = new Set();
    for (const f of added) {
      specs.add(`${tip}:${f}`);
      const m = RECORD_PATH_RE.exec(f);
      if (m && Number(m[3]) > 0) specs.add(`${tip}:${recordPath(m[1], Number(m[3]) - 1)}`);
    }
    const objs = await catBatch([...specs]);
    const newRecords = new Map(); // stream -> [{ f, rec }]
    for (const f of added) {
      const bytes = objs.get(`${tip}:${f}`) ?? null;
      const m = RECORD_PATH_RE.exec(f);
      if (m) {
        if (!bytes) bad(f, 'is missing at the tip');
        let rec;
        try {
          rec = parseStrict(bytes.toString('utf8'));
          verifyRecord(rec);
        } catch (e) {
          bad(f, `is not a valid record (${e.message})`);
        }
        if (!Buffer.from(serializeRecord(rec), 'utf8').equals(bytes)) bad(f, 'is not in canonical form');
        // The format's own rules apply to records pushed by hand too (formats this process
        // doesn't know are left to processes that do; verifyChain reports them).
        if (isRegisteredFormat(rec.format, rec.version) && !acceptedDuplicates.has(`${rec.stream}#${rec.seq}`)) {
          try {
            validateBody(rec.format, rec.version, rec.body);
          } catch (e) {
            bad(f, `has a body its format ${rec.format} v${rec.version} refuses (${e.message})`);
          }
        }
        if (rec.stream !== m[1] || rec.seq !== Number(m[3]) || recordPath(rec.stream, rec.seq) !== f) bad(f, `holds ${rec.stream}#${rec.seq}`);
        if (rec.seq === 0) {
          if (rec.prev !== null) bad(f, 'is the first record but has a prev');
        } else {
          const prevPath = recordPath(rec.stream, rec.seq - 1);
          let prevFp = null;
          try {
            const pb = objs.get(`${tip}:${prevPath}`);
            prevFp = pb ? parseStrict(pb.toString('utf8')).fingerprint : null;
          } catch {
            prevFp = null;
          }
          if (prevFp === null || rec.prev !== prevFp) bad(f, `does not chain to ${prevPath}`);
        }
        if (!newRecords.has(rec.stream)) newRecords.set(rec.stream, []);
        newRecords.get(rec.stream).push({ f, rec });
      } else if (BLOB_PATH_RE.test(f)) {
        if (!bytes || !blobBytesOk(f, bytes)) bad(f, 'does not hold the content its name says');
      } else if (bytes && !okJunk(f)) {
        bad(f, 'is neither a record nor a blob (delete it again to clear this)');
      }
    }
    // Each request_id is used once per stream: a new record may not reuse one already in the stream.
    for (const [stream, recs] of newRecords) {
      recs.sort((a, b) => a.rec.seq - b.rec.seq);
      let used = await requestIdsBefore(tip, stream, recs[0].rec.seq);
      // A hit is confirmed against the record at the tip before anything is refused;
      // if the index was wrong (stale or edited), it is rebuilt from the records.
      const confirmed = async (rid, q) => {
        const spec = `${tip}:${recordPath(stream, q)}`;
        try {
          return parseStrict((await catBatch([spec])).get(spec)?.toString('utf8') ?? 'null')?.request_id === rid;
        } catch {
          return false;
        }
      };
      for (const { f, rec } of recs) {
        if (used.has(rec.request_id) && used.get(rec.request_id) < recs[0].rec.seq && !(await confirmed(rec.request_id, used.get(rec.request_id)))) {
          ridIndex.delete(stream);
          await fs.rm(ridFile(stream), { force: true });
          used = await requestIdsBefore(tip, stream, recs[0].rec.seq);
          for (const x of recs) if (x.rec.seq < rec.seq) used.set(x.rec.request_id, x.rec.seq);
        }
        if (used.has(rec.request_id)) {
          // A reused request ID a person accepted (acceptHistory duplicates), as when restoring an export that holds one.
          if (acceptedDuplicates.has(`${stream}#${rec.seq}`)) continue;
          bad(f, `reuses request_id ${JSON.stringify(rec.request_id)} already used by #${used.get(rec.request_id)}`, 'DUPLICATE_REQUEST');
        }
        used.set(rec.request_id, rec.seq);
      }
    }
  }

  /**
   * The request IDs of records #0..#upto-1 of a stream at `tip`, kept as an
   * index that grows with the stream (in memory and in .git/integrity), so a
   * check reads only records it hasn't seen. The index is trusted only while
   * its newest record still has the fingerprint it recorded (the chain makes
   * every earlier one the same); otherwise it is rebuilt. It only speeds up
   * the push gate: verifyChain checks request IDs from scratch.
   * @returns {Promise<Map<string, number>>} a copy the caller may extend
   */
  const ridIndex = new Map();
  const ridFile = (stream) => path.join(root, '.git', 'integrity', 'request-ids', `${stream}.json`);
  async function requestIdsBefore(tip, stream, upto) {
    let e = ridIndex.get(stream);
    if (!e) {
      try {
        const v = JSON.parse(await fs.readFile(ridFile(stream), 'utf8'));
        const ok = Number.isInteger(v.n) && v.n > 0 && typeof v.lastFp === 'string' && v.ids && typeof v.ids === 'object' && !Array.isArray(v.ids)
          && Object.values(v.ids).every((q) => Number.isInteger(q) && q >= 0 && q < v.n) && Object.keys(v.ids).length <= v.n;
        if (ok) e = { n: v.n, lastFp: v.lastFp, ids: new Map(Object.entries(v.ids)) };
      } catch {
        e = null;
      }
    }
    const fpAt = async (q) => {
      const spec = `${tip}:${recordPath(stream, q)}`;
      try {
        return parseStrict((await catBatch([spec])).get(spec)?.toString('utf8') ?? 'null')?.fingerprint ?? null;
      } catch {
        return null;
      }
    };
    // An index past `upto` (records withdrawn and rebuilt, or checked again) can't be cut back safely: rebuilt (rare).
    if (e && e.n > upto) e = null;
    if (e && e.n > 0 && (e.lastFp === null || (await fpAt(e.n - 1)) !== e.lastFp)) e = null;
    if (!e) e = { n: 0, lastFp: null, ids: new Map() };
    if (e.n < upto) {
      const specs = [];
      for (let q = e.n; q < upto; q++) specs.push(`${tip}:${recordPath(stream, q)}`);
      const got = await catBatch(specs);
      for (let q = e.n; q < upto; q++) {
        const b = got.get(`${tip}:${recordPath(stream, q)}`);
        let o = null;
        try {
          o = b ? parseStrict(b.toString('utf8')) : null;
        } catch {
          o = null;
        }
        if (!o) {
          // a missing or unreadable older record: verifyChain reports it; don't index past it
          e = { ...e, n: q };
          break;
        }
        if (!e.ids.has(o.request_id)) e.ids.set(o.request_id, o.seq);
        e.n = q + 1;
        e.lastFp = o.fingerprint;
      }
      ridIndex.set(stream, e);
      try {
        await fs.mkdir(path.dirname(ridFile(stream)), { recursive: true });
        const tmp = `${ridFile(stream)}.${process.pid}.tmp`;
        await fs.writeFile(tmp, JSON.stringify({ n: e.n, lastFp: e.lastFp, ids: Object.fromEntries(e.ids) }));
        await fs.rename(tmp, ridFile(stream));
      } catch {
        // only a speed-up
      }
    } else {
      ridIndex.set(stream, e);
    }
    // Exactly #0..#upto-1 (or fewer, after an unreadable record).
    return new Map(e.ids);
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
  // The remote must be configured: git would read an unknown name as a path to push to.
  let remoteOk = false;
  async function assertRemote() {
    if (remoteOk) return;
    const r = await git(['config', '--get', `remote.${remote}.url`], { allowFail: true });
    if (!r.ok || !r.stdout) throw new IntegrityError('GIT', `remote "${remote}" is not configured in the data checkout (git remote -v lists the configured ones)`);
    remoteOk = true;
  }

  let fetchCount = 0;
  let fetchedTip = null;
  async function fetchChecked() {
    await assertRemote();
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
        if (!heads.includes(`refs/heads/${branch}`)) {
          // The remote answered and has no such branch: this fetch saw no records (it counts as a look).
          fetchCount++;
          fetchedTip = null;
        }
        if (!heads.length) {
          remoteEmpty = true;
          return false; // empty repository: the first push creates the branch
        }
        if (!heads.includes(`refs/heads/${branch}`)) {
          if (createBranch) return false;
          throw new IntegrityError('GIT', `branch "${branch}" does not exist on ${remote} (it has: ${heads.map((h) => h.slice(11)).join(', ')}); check the branch name, or pass createBranch: true to start it`);
        }
      }
      throw new IntegrityError(TRANSIENT.test(f.stderr) ? 'REMOTE_UNAVAILABLE' : 'GIT', `git fetch from ${remote} failed: ${f.stderr}`);
    }
    const newTip = await revParse(QUARANTINE);
    // What this fetch saw, whether or not its checks pass (an anchor check that is
    // refused still records it, so a refusal made on purpose can't hide late records).
    fetchCount++;
    fetchedTip = newTip;
    try {
      await checkIncoming(oldTip, newTip);
    } catch (e) {
      // Remember the refusal (a rewind leaves nothing else behind: its tip is an ancestor
      // of what was checked), so no write papers over it until a sync passes again.
      if (e instanceof IntegrityViolation && newTip) await git(['update-ref', REFUSED, newTip], { allowFail: true });
      throw e;
    }
    await git(['update-ref', '-d', REFUSED], { allowFail: true });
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
    const base = await baseRef();
    // Without a known remote state, only a remote known to be empty lets us treat every commit as unpublished.
    if (!base && !remoteEmpty) throw new IntegrityError('GIT', 'cannot tell which local commits are published (the remote state is unknown); run sync first');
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
      await rescueBlobs(keep);
      const rs = await git(['reset', '-q', '--keep', base], { allowFail: true });
      if (!rs.ok) throw new IntegrityError('GIT', `could not withdraw unpublished records: ${rs.stderr}`);
      for (const sha of keep) await cherryPickKeepingBlobs(sha);
      await clearRescue();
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

  /**
   * Same blob, different gzip bytes: both copies hold the content the name
   * says, so keep the one already in HEAD. Returns true if every conflict was resolved.
   */
  async function resolveBlobConflicts() {
    const conflicted = lines((await git(['diff', '--name-only', '--diff-filter=U'], { allowFail: true })).stdout);
    if (!conflicted.length || !conflicted.every((f) => BLOB_PATH_RE.test(f))) return false;
    for (const f of conflicted) {
      const a = await gitBytes(['cat-file', 'blob', `:2:${f}`]);
      const b = await gitBytes(['cat-file', 'blob', `:3:${f}`]);
      if (!a || !b || !blobBytesOk(f, a) || !blobBytesOk(f, b)) return false;
    }
    await gitEach(['checkout', '--ours', '--'], conflicted);
    await gitEach(['add', '--'], conflicted);
    return true;
  }

  async function cherryPickKeepingBlobs(sha) {
    let cp = await git(['cherry-pick', '--allow-empty', '--keep-redundant-commits', sha], { allowFail: true });
    if (!cp.ok && (await resolveBlobConflicts())) {
      const empty = (await git(['diff', '--cached', '--quiet'], { allowFail: true })).ok;
      cp = await git(empty ? ['cherry-pick', '--skip'] : ['-c', 'core.editor=true', 'cherry-pick', '--continue'], { allowFail: true });
    }
    if (!cp.ok) {
      await git(['cherry-pick', '--abort'], { allowFail: true });
      throw new IntegrityError('GIT', `could not keep blob commit ${sha.slice(0, 12)}: ${cp.stderr}`);
    }
  }

  /**
   * Withdraw unpublished record commits this process did not make (leftovers
   * of crashed or failed writes, or of dry runs), keeping its own and blob-only
   * commits. Measured from where local work forked off the checked remote
   * state, so nothing from the remote is involved. @returns true if any were withdrawn
   */
  async function dropForeignRecordCommits() {
    if (!(await revParse('HEAD'))) return false;
    await checkOutgoing(); // bad local history is reported for a person to look at, never quietly discarded
    const base = await baseRef();
    if (!base && !remoteEmpty) return false;
    const fork = base ? (await git(['merge-base', base, 'HEAD'], { allowFail: true })).stdout || null : null;
    if (base && !fork) return false; // unrelated history: checkOutgoing reports it
    const shas = lines((await git(['rev-list', '--reverse', fork ? `${fork}..HEAD` : 'HEAD'])).stdout);
    const keep = [];
    const foreign = [];
    for (const sha of shas) {
      const recs = lines((await git(['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', sha])).stdout).filter((f) => f.startsWith('streams/'));
      if (recs.length && !recs.every((f) => madeHere.has(f))) foreign.push(...recs);
      else keep.push(sha);
    }
    if (!foreign.length) return false;
    if (fork) {
      await rescueBlobs(keep);
      const rs = await git(['reset', '-q', '--keep', fork], { allowFail: true });
      if (!rs.ok) throw new IntegrityError('GIT', `could not withdraw leftover records: ${rs.stderr}`);
      for (const sha of keep) await cherryPickKeepingBlobs(sha);
      await clearRescue();
    } else {
      await dropRecordCommits();
    }
    for (const f of foreign) await unlinkRel(f).catch(() => {});
    return true;
  }

  /** After a rebase stopped: if it was a record race, withdraw the records; otherwise report. */
  async function dropUnpushedRecords(conflicted, why) {
    if (!conflicted.length || conflicted.some((c) => !RECORD_PATH_RE.test(c))) {
      throw new IntegrityError('GIT', `rebase failed for a reason other than a record race (conflicts: ${conflicted.join(', ') || 'none'}): ${why}`);
    }
    await dropRecordCommits();
  }

  async function rebaseOrDrop() {
    let rb = await git(['rebase', '-q', '--autostash', CHECKED], { allowFail: true });
    // The same blob saved by two writers with different gzip bytes: keep the remote's copy and carry on.
    for (let i = 0; !rb.ok && i < 50 && (await resolveBlobConflicts()); i++) {
      const empty = (await git(['diff', '--cached', '--quiet'], { allowFail: true })).ok;
      rb = await git(empty ? ['rebase', '--skip'] : ['-c', 'core.editor=true', 'rebase', '--continue'], { allowFail: true });
    }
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
    try {
      return await pushWithRebaseInner();
    } catch (e) {
      // A failed write saves nothing: withdraw unpublished records before reporting,
      // unless the failure is in local history itself (left for a person to look at)
      // or the records were already dropped for a rebuild.
      // The write being published is withdrawn whatever happens next.
      if (currentWrite) madeHere.delete(currentWrite);
      const keep = (e instanceof IntegrityViolation && ['RECORD_MODIFIED', 'MERGE_COMMIT', 'GIT_ATTRIBUTES', 'BAD_ADDITION', 'HISTORY_REWRITTEN', 'CASE_VARIANT', 'DUPLICATE_REQUEST'].includes(e.details?.reason)) || e.code === 'LOCKED';
      if (!keep) {
        try {
          await dropRecordCommits();
        } catch {
          poisoned = true; // nothing more is pushed from here until a sync has withdrawn it
        }
      }
      throw e;
    }
  }

  /**
   * A fetch this checkout refused (the remote was rewritten, or brought
   * commits that break the rules) leaves the quarantine ref apart from the
   * checked state. Until a sync passes again nothing is written or pushed
   * (a push could paper over a removal) and nothing is confirmed published.
   */
  async function assertNoRefusedIncoming() {
    const q = await revParse(REFUSED);
    if (q) {
      // Look again: a person may have accepted the commits, or restored the branch.
      // A refusal that still holds is thrown with its own reason.
      try {
        await fetchChecked();
      } catch (e) {
        if (e instanceof IntegrityViolation) throw e;
      }
      if (!(await revParse(REFUSED))) return;
      throw new IntegrityViolation(`the remote branch was refused by this checkout's last fetch (${q.slice(0, 12)}: rewritten, or commits that break the rules); run sync to see why, and have a person look before writing again`, { reason: 'INCOMING_REFUSED' });
    }
  }

  async function pushWithRebaseInner() {
    let last = '';
    let unknown = 0;
    await checkBranch();
    await assertNoRefusedIncoming();
    if (poisoned) throw new IntegrityError('GIT', 'an earlier failed write could not be withdrawn; run sync before writing again');
    // Leftover records from other writes are withdrawn, never published.
    await dropForeignRecordCommits();
    for (let i = 0, transient = 0; i < maxPushAttempts; i++) {
      await assertLockHeld();
      // A record that sat through retries, a slow network or a paused process
      // is rebuilt with a fresh time rather than published with an old one.
      if (currentStale?.()) throw new ConflictError('the record waited too long to be published; rebuilding it with a fresh time');
      await checkOutgoing();
      await assertRemote();
      const p = await git(['push', '-q', remote, `HEAD:refs/heads/${branch}`], { allowFail: true });
      if (p.ok) {
        // The record is published. HEAD is now on the remote, so it becomes
        // the checked state: if the remote branch is moved back over it
        // before the fetch below, the fetch is refused as a rewrite
        // (HISTORY_REWRITTEN) rather than read as a lost race.
        await git(['update-ref', CHECKED, 'HEAD']);
        // A network failure while refreshing the checked ref must not make
        // the caller think it wasn't published; an integrity problem in what
        // came back still does.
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
        throw new IntegrityError('REMOTE_UNAVAILABLE', `could not reach ${remote} after ${transient + 1} tries (${p.stderr}); the record was withdrawn from this checkout. It may or may not have reached the remote: retry with the same requestId, which returns it if it did and writes it if it didn't`);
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
      if (!race && unknown < 2 && !/denied|permission|protected|403|401|authentication/i.test(p.stderr)) {
        // An unfamiliar refusal: give it a moment and try again before calling it final.
        unknown++;
        await sleep(1000 * unknown);
        continue;
      }
      if (!race) {
        throw new IntegrityError('GIT', `git push to ${remote}/${branch} was refused (not a race; check permissions and branch protection); the unpublished record was withdrawn: ${p.stderr}`);
      }
      if (!(await rebaseOrDrop())) throw new ConflictError('another writer pushed the same record path first');
      await sleep(Math.random() * 300 * (i + 1)); // spread out writers that keep colliding
    }
    await dropRecordCommits();
    // Busy, not broken: the store rebuilds the record on fresh state and tries again.
    throw new ConflictError(`push still rejected after ${maxPushAttempts} attempts (${last}); rebuilding`);
  }

  /**
   * Remove the record file a crashed writer left uncommitted (it was never
   * published, so a retry rebuilds it). Only the trace a crash can leave is
   * removed: one file per stream, at the next seq after the committed ones.
   * Anything else (for example records copied in by hand) is refused, not
   * deleted.
   */
  async function removeUncommittedRecords() {
    await removePublishedCopies();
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
   * A fast-forward or first checkout that was killed part-way leaves files
   * that are already published (in the checked state) but not yet in HEAD.
   * Copies identical byte for byte to the checked state lose nothing when
   * removed (the merge writes them again); anything else is left for the
   * leftover rules.
   */
  async function removePublishedCopies() {
    if (!(await revParse(CHECKED))) return;
    const untracked = lines((await git(['ls-files', '--others', '--', 'streams', 'blobs'])).stdout).filter((f) => RECORD_PATH_RE.test(f) || BLOB_PATH_RE.test(f));
    for (const f of untracked) {
      const inChecked = await git(['rev-parse', '-q', '--verify', `${CHECKED}:${f}`], { allowFail: true });
      if (!inChecked.ok) continue;
      const here = await git(['hash-object', '--', f], { allowFail: true });
      if (here.ok && here.stdout === inChecked.stdout) {
        await unlinkRel(f);
      } else if (!(await inTree('HEAD', f))) {
        // A partly written copy of a published file (the fast-forward was killed while
        // writing it): set it aside rather than wedge the checkout; the merge writes it again.
        const aside = path.join(root, '.git', 'integrity', 'set-aside', ...f.split('/'));
        await fs.mkdir(path.dirname(aside), { recursive: true });
        await fs.rename(path.join(root, ...f.split('/')), aside);
      }
    }
  }

  /**
   * Committed files missing from the working tree are restored from the
   * commit (deleting a local copy changes nothing published). A committed
   * file that was changed locally is refused.
   */
  /**
   * Compare every committed stored file with the working tree byte for byte
   * (not trusting git's stat cache or index flags such as assume-unchanged).
   */
  const wtCacheFile = path.join(root, '.git', 'integrity', 'worktree-cache.json');
  async function loadWtCache() {
    try {
      const c = JSON.parse(await fs.readFile(wtCacheFile, 'utf8'));
      return c && typeof c === 'object' && !Array.isArray(c) ? c : {};
    } catch {
      return {};
    }
  }
  async function saveWtCache(c) {
    try {
      await fs.mkdir(path.dirname(wtCacheFile), { recursive: true });
      const tmp = `${wtCacheFile}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(c));
      await fs.rename(tmp, wtCacheFile);
    } catch {
      // only a speed-up
    }
  }

  async function workingTreeState({ useCache = true } = {}) {
    const flagged = lines((await git(['ls-files', '-v', '--', 'streams', 'blobs'])).stdout)
      .filter((l) => /^[a-zS]/.test(l))
      .map((l) => l.slice(2));
    const deleted = [];
    const modified = [];
    if (await revParse('HEAD')) {
      // Files already confirmed and untouched since (same inode, size, mtime and
      // ctime; ctime can't be set back by ordinary tools) are not hashed again.
      const cache = useCache ? await loadWtCache() : {};
      const next = {};
      for (const line of await gitLines(['ls-tree', '-r', 'HEAD', '--', 'streams', 'blobs'])) {
        const [meta, file] = line.split('\t');
        const [mode, , oid] = meta.split(' ');
        // Links and submodule entries are not stored files: verifyHistory reports them, and a sync must
        // still be able to fetch the commit that removes them.
        if (!['100644', '100755'].includes(mode) || file.startsWith('"')) continue;
        let bytes;
        let st;
        try {
          st = await fs.lstat(path.join(root, ...file.split('/')), { bigint: true });
          if (!st.isFile()) {
            modified.push(file);
            continue;
          }
        } catch {
          deleted.push(file);
          continue;
        }
        const stamp = `${oid}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
        if (cache[file] === stamp) {
          next[file] = stamp;
          continue;
        }
        try {
          bytes = await fs.readFile(path.join(root, ...file.split('/')));
        } catch {
          deleted.push(file);
          continue;
        }
        const h = createHash(oid.length === 64 ? 'sha256' : 'sha1');
        h.update(`blob ${bytes.length}\0`);
        h.update(bytes);
        if (h.digest('hex') !== oid) modified.push(file);
        else next[file] = stamp;
      }
      await saveWtCache(next);
    }
    return { flagged, deleted, modified };
  }

  /** Do these files differ from their committed copies only by Windows line endings? */
  async function onlyLineEndings(files) {
    for (const f of files) {
      const here = await fs.readFile(path.join(root, ...f.split('/')), 'utf8').catch(() => null);
      const committed = await git(['cat-file', 'blob', `HEAD:${f}`], { allowFail: true, raw: true });
      if (here === null || !committed.ok || !here.includes('\r\n') || here.replace(/\r\n/g, '\n') !== committed.stdout) return false;
    }
    return files.length > 0;
  }
  const crlfAdvice = (files) =>
    `stored files in the data checkout have Windows line endings (${files.length} files, e.g. ${files[0]}): it was cloned with line-ending conversion on. Fix the checkout with: git config core.autocrlf false && git rm -r -q --cached . && git reset -q --hard (and clone the data repository with: git clone -c core.autocrlf=false ...)`;

  async function restoreCommittedFiles() {
    if (!(await revParse('HEAD'))) return;
    const { flagged, deleted, modified } = await workingTreeState();
    // Index flags that hide local edits from git are cleared, so nothing stays hidden.
    if (flagged.length) await gitEach(['update-index', '--no-assume-unchanged', '--no-skip-worktree', '--'], flagged);
    if (modified.length) {
      // The usual honest cause: a clone made with line-ending conversion on (Git for Windows' default).
      const crlf = await onlyLineEndings(modified);
      if (crlf) {
        throw new IntegrityViolation(crlfAdvice(modified), { reason: 'WORKING_TREE_MODIFIED', crlf: true });
      }
      throw new IntegrityViolation(`stored files were changed in the data checkout (${modified.join(', ')}); put them back with: git checkout -- ${modified.join(' ')}`, { reason: 'WORKING_TREE_MODIFIED' });
    }
    if (deleted.length) await gitEach(['checkout', '-q', 'HEAD', '--'], deleted);
  }

  /**
   * Clear what a killed git command left behind: an interrupted rebase or
   * cherry-pick, and git's own lock files once they are clearly abandoned.
   * Runs only while this process holds the checkout's lock.
   */
  async function clearGitLeftovers({ tookOver, minAgeMs }) {
    const gitDir = path.join(root, '.git');
    const exists = (p) => fs.access(path.join(gitDir, p)).then(() => true, () => false);
    // Only this process runs git in the checkout while it holds the lock, so a
    // git lock file is a killed command's leftover once it has sat unchanged a
    // moment. After a takeover the old holder is gone: wait 5 s, then clear.
    // Otherwise only clearly abandoned ones (30 s) are cleared.
    const age = minAgeMs ?? (tookOver ? 5_000 : 30_000);
    const found = [];
    const walk = async (dir) => {
      for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const p = path.join(dir, e.name);
        if (e.isDirectory() && !['objects', 'integrity'].includes(e.name)) await walk(p);
        else if (e.isFile() && e.name.endsWith('.lock') && !e.name.startsWith('integrity.lock')) found.push(p);
      }
    };
    await walk(gitDir);
    for (const p of found) {
      const st = await fs.stat(p).catch(() => null);
      if (!st) continue;
      const wait = age - (Date.now() - st.mtimeMs);
      if (wait > 0) {
        if (!tookOver) continue;
        await sleep(Math.min(wait, age));
        const again = await fs.stat(p).catch(() => null);
        if (!again || again.mtimeMs !== st.mtimeMs) continue; // something is still using it
      }
      await fs.unlink(p).catch(() => {});
    }
    if ((await exists('rebase-merge')) || (await exists('rebase-apply'))) await git(['rebase', '--abort'], { allowFail: true });
    if (await exists('CHERRY_PICK_HEAD')) await git(['cherry-pick', '--abort'], { allowFail: true });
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
    // A problem in a commit a person has accepted becomes a warning.
    const report = (commit, kind, detail) => {
      if (commit && accepted.has(commit)) warnings.push({ kind: 'accepted_history', detail: `${detail} (${kind}; commit ${commit.slice(0, 12)} was reviewed and accepted)` });
      else problems.push({ kind, detail });
    };
    const huge = await commitsWithTooManyPaths('HEAD');
    for (const [c, n] of huge) report(c, 'too_many_paths', `commit ${c.slice(0, 12)} changes ${n}+ paths, more than ${MAX_COMMIT_PATHS}; its changes are not listed path by path (review it, then accept it with acceptHistory)`);
    const skip = new Set(huge.keys());
    for (const x of await scanLog('HEAD', skip, ['-m', '--no-renames', '--name-status', '--diff-filter=MDTUXB'], ['streams', 'blobs'])) {
      if (x.line.startsWith('D\t') && isStrayPath(x.line.slice(2))) continue; // a stray removed: allowed
      report(x.commit, 'history_changed', `commit ${x.commit?.slice(0, 12)}: ${x.line.replace('\t', ' ')}`);
    }
    for (const sha of await mergesTouchingStore('HEAD', skip)) report(sha, 'merge_commit', `merge commit ${sha.slice(0, 12)} touches stored records; the store never merges`);
    for (const x of await scanLog('HEAD', skip, ['-m', '--name-only'], GIT_META)) report(x.commit, 'git_attributes', `${x.line} appears in commit ${x.commit.slice(0, 12)}; git attribute files can change how stored files are written`);
    for (const x of await scanLog('HEAD', skip, ['-m', '--no-renames', '--name-only'], [], (c, line) => caseVariantProblem(line))) {
      const why = caseVariantProblem(x.line);
      if (why) report(x.commit, 'case_variant', `${x.line} in commit ${x.commit.slice(0, 12)} ${why}; a case-insensitive checkout would treat it as stored`);
    }
    const seen = new Set();
    for (const x of await scanLog('HEAD', skip, ['--no-renames', '--diff-filter=A', '--name-only'], ['streams', 'blobs'], undefined, { reverse: true })) {
      if (isStrayPath(x.line)) continue; // strays may come and go; one still present is reported below
      if (seen.has(x.line)) report(x.commit, 'added_twice', `${x.line} (again in commit ${x.commit.slice(0, 12)})`);
      seen.add(x.line);
    }
    for (const line of await gitLines(['ls-tree', '-r', 'HEAD', '--', 'streams', 'blobs'], { allowFail: true })) {
      const file = line.split('\t')[1];
      if (line.startsWith('120000')) problems.push({ kind: 'symlink', detail: file });
      else if (!line.startsWith('100644')) {
        const by = (await git(['log', '-1', '--format=%H', '--', file], { allowFail: true })).stdout || null;
        report(by, 'bad_mode', `${file} is committed as mode ${line.slice(0, 6)}, not a plain file, by commit ${by ?? '?'}; after checking its content, accept that commit with acceptHistory (never delete a record: later records chain to it)`);
      }
      if (/(^|\/)\.tmp-[^/]*$/.test(file)) problems.push({ kind: 'unexpected_file', detail: `${file} (a committed temp file)` });
    }
    for (const line of lines((await git(['status', '--porcelain', '--ignored', '--untracked-files=all', '--', 'streams', 'blobs'])).stdout)) {
      const file = line.slice(3);
      const untracked = line.startsWith('?? ') || line.startsWith('!! ');
      if (untracked && /(^|\/)\.tmp-[^/]*$/.test(file)) continue; // an in-flight write
      if (untracked && /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|\._[^/]*)$/.test(file)) warnings.push({ kind: 'os_junk', detail: `${file}: a file the operating system added; safe to delete` });
      else if ((untracked || line.startsWith('A  ')) && BLOB_PATH_RE.test(file) && (await blobOk(file))) warnings.push({ kind: 'pending_blob', detail: `${file}: saved, not yet committed (it goes out with the next record)` });
      else if (!line.startsWith(' M ') && !line.startsWith(' D ')) problems.push({ kind: 'uncommitted', detail: line });
      // ' M' and ' D' are reported once, from the byte-for-byte comparison below.
    }
    // Committed files compared byte for byte (git's own status can be told to look away),
    // always rehashed here: the speed-up cache is for syncs only and is not trusted by checks.
    const wt = await workingTreeState({ useCache: false });
    for (const f of wt.flagged) problems.push({ kind: 'index_flags', detail: `${f} is marked assume-unchanged or skip-worktree, which hides local edits from git` });
    if (wt.modified.length && (await onlyLineEndings(wt.modified))) problems.push({ kind: 'uncommitted', detail: crlfAdvice(wt.modified), crlf: true });
    else for (const f of wt.modified) problems.push({ kind: 'uncommitted', detail: `${f} differs from its committed copy` });
    for (const f of wt.deleted) problems.push({ kind: 'uncommitted', detail: `${f} is committed but missing from the working tree` });
    return { ok: problems.length === 0, problems, warnings };
  }

  const b = {
    ...files,
    kind: 'git',
    offline,
    describe: () => `git:${root}`,
    createExclusive: (p, text) => serial(() => (refuseOffline(), files.createExclusive(p, text))),
    createExclusiveBytes: (p, bytes) => serial(() => (refuseOffline(), files.createExclusiveBytes(p, bytes))),

    /** Create, commit and publish one record as a single serialized step. */
    writeRecord(p, text, message, { isStale } = {}) {
      return serial(async () => {
        refuseOffline();
        const m = RECORD_PATH_RE.exec(p);
        if (!m) throw new ValidationError(`not a record path: ${p}`);
        await checkBranch();
        if (canPush) await assertNoRefusedIncoming();
        if (poisoned) throw new IntegrityError('GIT', 'an earlier failed write could not be withdrawn; run sync before writing again');
        // Leftover unpublished records from a crash or a dry run are withdrawn
        // first; the caller's view may chain to them, so it rebuilds.
        if (canPush && (await dropForeignRecordCommits())) throw new ConflictError('withdrew leftover unpublished records; rebuilding');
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
          madeHere.add(p);
        } catch (e) {
          // git's own lock left by a killed command: clear it once abandoned, then rebuild.
          if (/\.lock'?: File exists/i.test(String(e?.message))) {
            await clearGitLeftovers({ tookOver: true, minAgeMs: 5_000 }).catch(() => {});
            if (!(await inTree('HEAD', p)) && (await lock?.held()) && (await files.readText(p).catch(() => null)) === text) {
              await git(['reset', '-q', '--', p], { allowFail: true });
              await unlinkRel(p);
            }
            throw new ConflictError(`git was busy (${e.message}); rebuilding`);
          }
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
        if (canPush) {
          currentWrite = p;
          currentStale = isStale ?? null;
          try {
            await pushWithRebase();
          } finally {
            currentWrite = null;
            currentStale = null;
          }
          madeHere.delete(p); // published: no longer this process's unpublished work
          // What was published must hold exactly this record (a writer paused long
          // enough to lose its lock could otherwise push a HEAD without it).
          const out = await git(['cat-file', 'blob', `${CHECKED}:${p}`], { allowFail: true, raw: true });
          if (!out.ok || out.stdout !== text) throw new ConflictError(`${p} is not what was published; rebuilding`);
        }
        return true;
      });
    },

    /** Store a blob; a file left untracked by a crash is staged again. */
    writeBlob(p, bytes) {
      return serial(async () => {
        refuseOffline();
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

    /**
     * Is exactly this record (byte for byte, when `text` is given) committed
     * and, when pushing, on the remote branch? Publishes pending work first.
     * False means the caller must reload and rebuild: the record may have
     * been withdrawn, and another writer may hold its path.
     */
    ensurePublished(p, text) {
      return serial(async () => {
        refuseOffline(); // an offline store can't confirm anything is on the remote, and must not change the checkout
        const same = async (ref) => {
          const out = await git(['cat-file', 'blob', `${ref}:${p}`], { allowFail: true, raw: true });
          return out.ok && (text === undefined || out.stdout === text);
        };
        if (!(await revParse('HEAD')) || !(await same('HEAD'))) {
          await removeUncommittedRecords();
          return false;
        }
        if (canPush) await checkBranch();
        await commitPendingBlobs();
        if (!canPush) return true;
        if ((await aheadCount()) > 0) await pushWithRebase();
        await assertNoRefusedIncoming();
        return same(CHECKED);
      });
    },

    /** Replace the list of reviewed and accepted commits (see acceptHistory in anchors.js). */
    acceptCommits: (list) => setAcceptedCommits(list),

    /** Add to the accepted records, [{ stream, seq }] (see acceptHistory); entries are never removed while the backend is open. */
    acceptDuplicates: (list) => {
      if (!Array.isArray(list) || list.some((d) => !d || typeof d.stream !== 'string' || !Number.isInteger(d.seq) || d.seq < 0)) throw new ValidationError('acceptDuplicates must be [{stream, seq}]');
      for (const d of list) acceptedDuplicates.add(`${d.stream}#${d.seq}`);
    },

    /** How many fetches this backend has made, and the remote tip the last one saw (checked or not). */
    lastFetch: () => ({ count: fetchCount, tip: fetchedTip }),

    /**
     * The heads ({ stream: { seq, fingerprint } }) of the records at commit
     * `tip`: for each stream, the last of the records present from #0 with no
     * gap, read from the commit itself (it need not have passed the checks).
     * A stream whose last such record doesn't verify is left out.
     */
    async headsAt(tip) {
      if (typeof tip !== 'string' || !SHA_RE.test(tip)) throw new ValidationError('headsAt needs a full commit id');
      const have = new Set();
      const streams = new Set();
      for (const f of await gitLines(['ls-tree', '-r', '--name-only', tip, '--', 'streams'])) {
        const m = RECORD_PATH_RE.exec(f);
        if (!m) continue;
        have.add(f);
        streams.add(m[1]);
      }
      const last = new Map();
      for (const st of streams) {
        let q = -1;
        while (have.has(recordPath(st, q + 1))) q++;
        if (q >= 0) last.set(st, q);
      }
      const specs = [...last].map(([st, q]) => `${tip}:${recordPath(st, q)}`);
      const objs = await catBatch(specs);
      const heads = {};
      for (const [st, q] of last) {
        const buf = objs.get(`${tip}:${recordPath(st, q)}`);
        try {
          const rec = parseStrict(buf.toString('utf8'));
          verifyRecord(rec);
          if (rec.stream === st && rec.seq === q) heads[st] = { seq: q, fingerprint: rec.fingerprint };
        } catch {
          // left out: nothing of this stream counts as seen
        }
      }
      return heads;
    },

    /** Where to read the current operation's deadline (a performance.now() time, or null). */
    deadlineSource: (fn) => {
      deadlineSources.push(fn);
    },

    /** Number of local commits not yet on the remote (0 when not pushing). */
    unpublished: () => serial(aheadCount),

    flush: () =>
      serial(async () => {
        if (!offline) await checkBranch();
        await commitPendingBlobs();
        if (canPush && (await aheadCount()) > 0) await pushWithRebase();
      }),

    sync: () =>
      serial(async () => {
        if (offline) return; // read the checkout exactly as it is
        await clearGitLeftovers({ tookOver: false });
        await removeUncommittedRecords();
        await restoreCommittedFiles();
        const remoteHasBranch = await fetchChecked();
        await checkBranch();
        if (canPush) {
          await dropForeignRecordCommits();
          poisoned = false; // whatever a failed write left is gone now
        }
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
