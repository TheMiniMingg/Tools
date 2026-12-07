// Storage backends for ChainedStore.
//
//   createMemoryBackend()            tests
//   createFileBackend({dir})         local files (the built-in default)
//   createGitBackend({dir, ...})     a git checkout (the private data repository):
//                                    each write is a commit, pushed before append returns

import { promises as fs, createReadStream } from 'node:fs';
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
import { verifyRecord, isRegisteredFormat, validateBody, STREAM_RE } from '../envelope.js';
import { recordPath, serializeRecord, gzipShapeOk, MAX_BLOB_BYTES, MAX_BLOB_GZ_BYTES, MAX_RECORD_BYTES } from './chained-store.js';

const execFileP = promisify(execFile);

function checkRel(p) {
  if (typeof p !== 'string' || !p || p.startsWith('/') || p.split('/').some((s) => s === '..' || s === '' || s === '.')) {
    throw new ValidationError(`unsafe store path: ${p}`);
  }
}

const tooLarge = (p, maxBytes) => new IntegrityViolation(`${p} is larger than ${maxBytes} bytes`, { reason: 'TOO_LARGE' });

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
    async readBytes(p, { maxBytes = Infinity } = {}) {
      checkRel(p);
      const v = files.get(p);
      if (v !== undefined && v.length > maxBytes) throw tooLarge(p, maxBytes);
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
  if (typeof dir !== 'string' || !dir || dir.includes('\0')) throw new ValidationError('file backend needs dir (a path)');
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
    async readBytes(p, { maxBytes = Infinity } = {}) {
      try {
        await noLinks(p);
        if (maxBytes !== Infinity) {
          // Size first, from the open file itself, so a huge file is never read.
          const fh = await fs.open(abs(p), 'r');
          try {
            const { size } = await fh.stat();
            if (size > maxBytes) throw tooLarge(p, maxBytes);
            const buf = Buffer.alloc(size);
            let off = 0;
            while (off < size) {
              const { bytesRead } = await fh.read(buf, off, size - off, off);
              if (!bytesRead) break;
              off += bytesRead;
            }
            return buf.subarray(0, off);
          } finally {
            await fh.close();
          }
        }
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
const MAX_JUNK_FILES = 1000;
/** Largest operating-system file the store keeps (a .DS_Store is a few KiB). */
const MAX_JUNK_BYTES = 1024 * 1024;
/** Most bytes of new records one check takes in (an honest run adds a few KiB). */
const MAX_ADDED_RECORD_BYTES = 64 * 1024 * 1024;
/** Most bytes of files outside streams/ and blobs/ one fetch may add or change (as they are at its tip). */
const MAX_ADDED_OTHER_BYTES = 256 * 1024 * 1024;
/** Most unpacked blob bytes one check reads from added blobs. */
const MAX_ADDED_BLOB_BYTES = 1024 * 1024 * 1024;
/** A `--name-status` line that deletes or edits a stray (never a record or blob): allowed. */
const strayChange = (line) => (line.startsWith('D\t') || line.startsWith('M\t')) && isStrayPath(line.slice(2));
const okJunk = (f) => OS_JUNK_PATH.test(f) && JUNK_PARENT_RE.test(f.split('/').slice(0, -1).join('/'));

/** A path under streams/ or blobs/ that is neither a record nor a blob. */
function isStrayPath(f) {
  return (f === 'streams' || f === 'blobs' || f.startsWith('streams/') || f.startsWith('blobs/')) && !RECORD_PATH_RE.test(f) && !BLOB_PATH_RE.test(f);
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
  // Anywhere in the repository: a name no common disk can hold stops every checkout and every sync.
  if (Buffer.byteLength(raw) > 4000 || raw.split('/').some((part) => Buffer.byteLength(part) > 255)) return 'has a name too long to check out (over 255 bytes in one part, or 4000 in all)';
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
/** No honest history scan lists more than this many paths (it grows with the store: about 2 per record). */
export const MAX_SCAN_PATHS = 5_000_000;
/** Most commits one check lists (an honest store makes one per record). */
const MAX_COMMITS = 2_000_000;
/** Most bytes of `git log` output one scan reads, and keeps (each kept line also costs ~64 bytes). */
const MAX_LOG_OUTPUT_BYTES = 1024 * 1024 * 1024;
const MAX_LOG_KEPT_BYTES = 256 * 1024 * 1024;
/** Most lines of a listing of the whole tip (filtered as it streams, so only what is kept is held). */
const MAX_TIP_PATHS = 50_000_000;
/** Most items of one kind a report lists (the rest are counted). */
const MAX_LISTED = 200;
/** Most commits one refusal names in details.commits (for acceptHistory in one go). */
const MAX_NAMED = 10_000;


/**
 * Gate's blob check within a decompression budget: { ok, size } or { over: true }
 * when the blob would take the budget past its end.
 */
function blobCheck(f, gz, left) {
  const m = BLOB_PATH_RE.exec(f);
  if (!m || m[2].slice(0, 2) !== m[1]) return { ok: false, size: 0 };
  if (left <= 0) return { over: true };
  const limit = Math.min(MAX_BLOB_BYTES, left);
  let bytes;
  try {
    bytes = gunzipSync(gz, { maxOutputLength: Math.max(limit, 0) });
  } catch (e) {
    if (e.code === 'ERR_BUFFER_TOO_LARGE' && limit < MAX_BLOB_BYTES) return { over: true };
    return { ok: false, size: 0 };
  }
  return { ok: gzipShapeOk(gz, bytes.length) && sha256Hex(bytes) === m[2], size: bytes.length };
}

function blobBytesOk(f, gz) {
  const m = BLOB_PATH_RE.exec(f);
  if (!m || m[2].slice(0, 2) !== m[1]) return false;
  try {
    const bytes = gunzipSync(gz, { maxOutputLength: MAX_BLOB_BYTES });
    return gzipShapeOk(gz, bytes.length) && sha256Hex(bytes) === m[2];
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
  if (typeof dir !== 'string' || !dir || dir.includes('\0')) throw new ValidationError('git backend needs dir (a path)');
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
  if (!Number.isSafeInteger(maxPushAttempts) || maxPushAttempts < 1 || maxPushAttempts > 100) throw new ValidationError('maxPushAttempts must be a whole number from 1 to 100');
  if (!Array.isArray(acceptDuplicates) || acceptDuplicates.some((d) => !d || typeof d !== 'object' || typeof d.stream !== 'string' || !STREAM_RE.test(d.stream) || !Number.isInteger(d.seq) || d.seq < 0)) throw new ValidationError('acceptDuplicates must be [{stream, seq}] (the anchors file\'s accepted_duplicates)');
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
      const tooBig = e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      const stderr = tooBig ? `git ${args[0]} gave more output than can be read (over 256 MiB)` : e.killed && timeout ? `Operation timed out: git ${args[0]} took longer than ${timeout / 1000}s` : e.killed ? `git ${args[0]} was stopped (${e.signal ?? 'killed'})` : (e.stderr ?? '').trim();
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
    // Linking changes a tracked file's ctime and link count. Some git versions then call
    // the unchanged file "not uptodate" and refuse the reset that follows, so re-read
    // the stat data now. Contents are compared, so a real change still counts.
    await git(['update-index', '-q', '--refresh'], { allowFail: true });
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

  /**
   * Output lines of a local git command, read as a stream. Past `cap` lines git
   * is stopped and TOO_MANY_PATHS thrown (so a listing can't exhaust memory or time).
   */
  async function gitLines(args, { allowFail = false, cap = MAX_SCAN_PATHS, keep } = {}) {
    try {
      return (await logByCommit(args, keep, null, { raw: true, cap })).map((x) => x.line);
    } catch (e) {
      // Too much output is never "no output": it is reported, whatever the caller allows.
      if (allowFail && e.details?.reason !== 'TOO_MANY_PATHS') return [];
      throw e;
    }
  }

  /**
   * `git log` output with `commit <sha>` lines turned into [{ commit, line }].
   * Read as a stream (no output size limit, so a push of very many files
   * can't make every check fail), keeping only entries `keep` passes.
   */
  function logByCommit(args, keep = () => true, stdin = null, { raw = false, cap = Infinity } = {}) {
    return new Promise((resolve, reject) => {
      const out = [];
      let commit = null;
      let n = 0;
      let over = false;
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
        if (!line || over) return;
        // Headers start with a NUL, which no path can contain (paths with control characters are quoted).
        if (!raw && line.startsWith('\0')) commit = line.slice(1);
        else {
          if (++n > cap) {
            over = true;
            child.kill('SIGKILL');
            return;
          }
          if (keep(commit, line)) out.push({ commit, line });
        }
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        if (over) return;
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
        if (over) reject(new IntegrityViolation(`git ${full[0]} ${full.slice(1, 4).join(' ')} lists more than ${cap} lines, more than an honest store holds`, { reason: 'TOO_MANY_PATHS' }));
        else if (code === 0) resolve(out);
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
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => (outText += d));
      child.stderr.on('data', (d) => {
        if (stderr.length < 65536) stderr += d;
      });
      child.stdin.on('error', () => {}); // reported through the exit code below
      child.on('error', reject);
      child.on('close', (code) => {
        const res = outText.split('\n');
        // One answer per path, or the answer can't be trusted (a missing path must never read as present, or the reverse).
        if (code !== 0 || res.length < paths.length + 1) return reject(new IntegrityError('GIT', `git cat-file --batch-check failed: ${stderr.trim() || `exit code ${code}, ${res.length - 1} of ${paths.length} answers`}`));
        paths.forEach((p, i) => {
          if (!/ missing$| ambiguous$/.test(res[i])) found.add(p);
        });
        resolve(found);
      });
      child.stdin.end(paths.map((p) => `${tree}:${p}\n`).join(''));
    });
  }

  /**
   * One long-lived `git cat-file --batch` for many small reads (spawning git per
   * read would cost more than the reads). `get(specs)` -> Map spec -> Buffer | null;
   * an object over `maxObjectBytes` rejects with TOO_LARGE and closes the reader.
   */
  function catFileReader({ maxObjectBytes = 64 * 1024 * 1024 } = {}) {
    let child = null;
    let chunks = [];
    let have = 0;
    let job = null;
    let dead = null;
    let stderr = '';
    const fail = (err) => {
      dead = dead ?? err;
      if (job) {
        const j = job;
        job = null;
        j.reject(dead);
      }
      child?.kill('SIGKILL');
    };
    const take = (n) => {
      const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, have);
      const rest = all.subarray(n);
      chunks = rest.length ? [rest] : [];
      have = rest.length;
      return all.subarray(0, n);
    };
    const newline = () => {
      let off = 0;
      for (const c of chunks) {
        const i = c.indexOf(10);
        if (i >= 0) return off + i;
        off += c.length;
      }
      return -1;
    };
    const pump = () => {
      while (job && job.i < job.specs.length) {
        const spec = job.specs[job.i];
        if (job.size === null) {
          const nl = newline();
          if (nl < 0) return;
          const header = take(nl + 1).toString('utf8').slice(0, -1);
          if (header.endsWith(' missing') || header.endsWith(' ambiguous')) {
            job.out.set(spec, null);
            job.i++;
            continue;
          }
          const n = Number(header.split(' ')[2]);
          if (!Number.isSafeInteger(n) || n < 0) return fail(new IntegrityError('GIT', `git cat-file gave a bad answer for ${spec}`));
          if (n > maxObjectBytes) return fail(new IntegrityViolation(`object ${spec} is ${n} bytes`, { reason: 'TOO_LARGE' }));
          job.total += n;
          if (job.total > job.maxTotal) return fail(new IntegrityViolation(`objects read at once pass ${job.maxTotal} bytes`, { reason: 'TOO_LARGE', total: job.total }));
          job.size = n;
        }
        if (have < job.size + 1) return;
        job.out.set(spec, Buffer.from(take(job.size + 1).subarray(0, job.size)));
        job.size = null;
        job.i++;
      }
      if (job) {
        const j = job;
        job = null;
        j.resolve(j.out);
      }
    };
    const start = () => {
      child = spawn('git', ['-C', root, ...GIT_SAFE, 'cat-file', '--batch'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdin.on('error', () => {});
      child.stdout.on('data', (d) => {
        chunks.push(d);
        have += d.length;
        pump();
      });
      child.stderr.on('data', (d) => {
        if (stderr.length < 65536) stderr += d;
      });
      child.on('error', (e) => fail(e));
      child.on('close', (code) => fail(new IntegrityError('GIT', `git cat-file stopped: ${stderr.trim() || `exit code ${code}`}`)));
    };
    return {
      get(specs, { maxTotal = Infinity } = {}) {
        if (dead) return Promise.reject(dead);
        if (job) return Promise.reject(new Error('catFileReader: one read at a time'));
        if (!specs.length) return Promise.resolve(new Map());
        if (!child) start();
        return new Promise((resolve, reject) => {
          job = { specs, i: 0, size: null, total: 0, maxTotal, out: new Map(), resolve, reject };
          child.stdin.write(`${specs.join('\n')}\n`);
          pump();
        });
      },
      close() {
        if (child && !dead) {
          dead = new Error('closed');
          child.stdin.end();
        }
      },
    };
  }

  /**
   * How many paths each commit changes, against each parent (summed; a root
   * commit against nothing), anywhere in the tree, counted from the tree
   * objects before git is asked to diff it: git collects a commit's whole
   * diff in memory before printing any of it, so a tiny push describing a
   * billion paths must never reach git log or diff-tree. Identical subtrees
   * are skipped and repeated ones counted once (times how often they
   * occur), so the count costs what a commit really changes, and stops
   * past MAX_COMMIT_PATHS (or after reading 64 MiB of trees for one commit).
   * Memory is one commit's trees at a time, plus one number per commit
   * and per whole added subtree. Commits not `isAccepted` share a reading
   * budget (64 MiB + 256 KiB per commit); once it is spent the rest are
   * `null` (not counted, never remembered), and `cost` says how many bytes
   * each counted commit took, so the heaviest can be named.
   * @returns {Promise<Map<string, number|null>>} commit -> count (at most MAX_COMMIT_PATHS + 1) or null
   */
  const pathCountMemo = new Map();
  const subtreeMemo = new Map();
  let hashBytes = null;
  async function changedPathCounts(commits, { isAccepted = () => false, cost = new Map() } = {}) {
    if (!hashBytes) hashBytes = (await git(['rev-parse', '--show-object-format'], { allowFail: true })).stdout === 'sha256' ? 32 : 20;
    if (pathCountMemo.size > 1_000_000) pathCountMemo.clear();
    if (subtreeMemo.size > 200_000) subtreeMemo.clear();
    const OVER = MAX_COMMIT_PATHS + 1;
    const MAX_READ_BYTES = 64 * 1024 * 1024;
    const out = new Map();
    let reader = catFileReader();
    const readObjs = async (ids, opts) => {
      try {
        return await reader.get(ids, opts);
      } catch (e) {
        reader = catFileReader(); // the next read starts afresh
        throw e;
      }
    };
    const todo = commits.filter((c) => {
      if (!pathCountMemo.has(c)) return true;
      out.set(c, pathCountMemo.get(c));
      return false;
    });
    // Tree entries are read straight from the raw tree object ("<mode> <name>\0<id>"), so an
    // entry that is the same on both sides costs one byte comparison and no allocation.
    const entryAt = (buf, p) => {
      if (!buf || p >= buf.length) return null;
      const sp = buf.indexOf(0x20, p);
      const nul = sp < 0 ? -1 : buf.indexOf(0, sp + 1);
      if (nul < 0 || nul + 1 + hashBytes > buf.length) return null;
      const mode = buf.toString('latin1', p, sp);
      // Read the way git reads it: any octal mode whose type bits say folder (such as '40755')
      // is a folder, so it is walked like one (a mode that is not octal can't be counted, and a
      // changed entry with one makes the commit count as too many paths).
      const ok = /^[0-7]{1,7}$/.test(mode);
      return { p, sp, nul, end: nul + 1 + hashBytes, tree: ok && (parseInt(mode, 8) & 0o170000) === 0o040000, odd: !ok };
    };
    const counted = (x) => {
      if (x.odd) throw new Error('a changed tree entry has a mode git does not write');
      return x;
    };
    const idOf = (buf, x) => buf.toString('hex', x.nul + 1, x.end);
    // git's tree order: names compared byte by byte, a folder's name as if it ended in '/'.
    const cmpNames = (A, x, B, y) => {
      const la = x.nul - x.sp - 1;
      const lb = y.nul - y.sp - 1;
      const len = Math.min(la, lb);
      const c = A.compare(B, y.sp + 1, y.sp + 1 + len, x.sp + 1, x.sp + 1 + len);
      if (c) return c;
      const ca = la > len ? A[x.sp + 1 + len] : x.tree ? 0x2f : 0;
      const cb = lb > len ? B[y.sp + 1 + len] : y.tree ? 0x2f : 0;
      return ca - cb;
    };
    const commitInfo = (buf) => {
      if (!buf) return null;
      const head = buf.toString('latin1');
      const end = head.indexOf('\n\n');
      const hdr = (end < 0 ? head : head.slice(0, end)).split('\n');
      return { tree: hdr.find((l) => l.startsWith('tree '))?.slice(5) ?? null, parents: hdr.filter((l) => l.startsWith('parent ')).map((l) => l.slice(7)) };
    };
    // Commit objects are read only when small (an honest one is a few hundred bytes); a larger
    // one, or one with more parents than any honest merge, counts as too many paths (named, so a
    // person can accept it) instead of failing the whole check.
    const MAX_COMMIT_BYTES = 64 * 1024;
    const MAX_PARENTS = 16;
    const readCommits = async (ids) => {
      const sizes = await objectInfo(ids);
      const ok = ids.filter((c) => sizes.get(c)?.type === 'commit' && sizes.get(c).size <= MAX_COMMIT_BYTES);
      const got = await readObjs(ok);
      return new Map(ids.map((c) => [c, ok.includes(c) ? commitInfo(got.get(c)) : null]));
    };
    // All work is bounded: per commit (MAX_READ_BYTES) and per call (a little per commit),
    // past which the remaining commits count as too many paths.
    const budget = 64 * 1024 * 1024 + 256 * 1024 * todo.length;
    let totalRead = 0;
    // Trees compared, cached ones included: a push that makes many commits compare the same
    // two large trees costs nothing to read but a lot to walk, so walking is bounded too.
    const walkBudget = 1024 * 1024 * 1024 + 256 * 1024 * todo.length;
    let totalWalked = 0;
    const cache = new Map(); // tree objects shared by consecutive commits
    let cacheBytes = 0;
    try {
      await countAll();
    } finally {
      reader.close();
    }
    return out;

    async function countAll() {
    for (let i = 0; i < todo.length; i += 500) {
      const chunk = todo.slice(i, i + 500);
      const info = await readCommits(chunk);
      const parents = [...new Set(chunk.flatMap((c) => (info.get(c)?.parents.length <= MAX_PARENTS ? info.get(c).parents : [])))].filter((p) => !info.has(p));
      for (let j = 0; j < parents.length; j += 500) {
        for (const [p, v] of await readCommits(parents.slice(j, j + 500))) info.set(p, v);
      }
      for (const c of chunk) {
        let n = 0;
        let read = 0;
        const charged = !isAccepted(c);
        if (charged && (totalRead > budget || totalWalked > walkBudget)) {
          out.set(c, null); // not counted, never remembered: the heavier commits are named instead
          continue;
        }
        const readBefore = totalRead;
        let budgetHit = false;
        let asked = 0; // bytes a refused read wanted (counted in the cost, never in the budget)
        try {
          const ci = info.get(c);
          if (!ci || ci.parents.length > MAX_PARENTS) throw new Error('commit too large');
          const { tree, parents: ps } = ci;
          const trees = new Map(); // the trees this commit uses
          const readTrees = async (ids) => {
            const need = [...new Set(ids)].filter((t) => t && !trees.has(t));
            if (!need.length) return;
            const fetch = need.filter((t) => !cache.has(t));
            let got = new Map();
            if (fetch.length) {
              // Never more at once than this commit, or the shared budget, still allows.
              const left = Math.min(MAX_READ_BYTES - read, charged ? budget - totalRead : Infinity);
              try {
                got = await readObjs(fetch, { maxTotal: Math.max(0, left) });
              } catch (e) {
                if (e.details?.reason === 'TOO_LARGE' && charged && budget - totalRead < MAX_READ_BYTES - read) {
                  budgetHit = true;
                  // Charged what it asked for, so the commit that needed the reading is the one named.
                  asked = e.details?.total ?? left;
                }
                throw e;
              }
            }
            // Straight into this commit's map (the shared cache may be cleared at any time);
            // a tree that can't be read is never taken as empty: the commit counts as too many paths.
            for (const t of need) {
              const buf = got.get(t) ?? cache.get(t);
              if (buf == null) throw new Error(`tree ${t} could not be read`);
              if (got.has(t) && charged) totalRead += buf.length;
              read += buf.length;
              if (charged) totalWalked += buf.length;
              trees.set(t, buf);
            }
            for (const t of fetch) {
              const buf = got.get(t);
              if (cacheBytes + buf.length > 64 * 1024 * 1024) {
                cache.clear();
                cacheBytes = 0;
              }
              cache.set(t, buf);
              cacheBytes += buf.length;
            }
            if (read > MAX_READ_BYTES) throw new Error('too much to read');
            if (charged && (totalRead > budget || totalWalked > walkBudget)) {
              budgetHit = true;
              throw new Error('reading budget used up');
            }
          };
          // Paths under a whole subtree (memoized by object id: only a number is kept).
          const sizeOf = async (root) => {
            const stack = [[root, false]];
            let visits = 0;
            while (stack.length) {
              const [t, done] = stack.pop();
              if (subtreeMemo.has(t)) continue;
              const buf = trees.get(t);
              if (done) {
                let k = 0;
                for (let x = entryAt(buf, 0); x && k <= MAX_COMMIT_PATHS; x = entryAt(buf, x.end)) k += counted(x).tree ? (subtreeMemo.get(idOf(buf, x)) ?? OVER) : 1;
                subtreeMemo.set(t, Math.min(k, OVER));
                continue;
              }
              if (++visits > MAX_COMMIT_PATHS) throw new Error('too much to read');
              await readTrees([t]);
              stack.push([t, true]);
              const tb = trees.get(t);
              for (let x = entryAt(tb, 0); x; x = entryAt(tb, x.end)) {
                if (!counted(x).tree) continue;
                const id = idOf(tb, x);
                if (!subtreeMemo.has(id)) stack.push([id, false]);
              }
            }
            return subtreeMemo.get(root);
          };
          // A parent that can't be read is compared as if empty (counts more, never less).
          const pairs = ps.length ? ps.map((p) => [info.get(p)?.tree ?? null, tree]) : [[null, tree]];
          let level = new Map();
          const add = (map, a, b, mult) => {
            if (a === b) return;
            const k = `${a} ${b}`;
            const it = map.get(k);
            if (it) it.mult += mult;
            else map.set(k, { a, b, mult });
          };
          for (const [a, b] of pairs) add(level, a, b, 1);
          const one = async (buf, x) => (x.tree ? await sizeOf(idOf(buf, x)) : 1);
          while (level.size && n <= MAX_COMMIT_PATHS) {
            await readTrees([...level.values()].flatMap((it) => [it.a, it.b]));
            const next = new Map();
            for (const it of level.values()) {
              if (n > MAX_COMMIT_PATHS) break;
              if (!it.a || !it.b) {
                n += it.mult * (await sizeOf(it.a ?? it.b));
                continue;
              }
              // Both entry lists are in git's order: walk them side by side.
              const A = trees.get(it.a);
              const B = trees.get(it.b);
              let x = entryAt(A, 0);
              let y = entryAt(B, 0);
              while ((x || y) && n <= MAX_COMMIT_PATHS) {
                if (x && y && x.end - x.p === y.end - y.p && A.compare(B, y.p, y.end, x.p, x.end) === 0) {
                  x = entryAt(A, x.end);
                  y = entryAt(B, y.end);
                  continue;
                }
                if (x) counted(x);
                if (y) counted(y);
                const c = !x ? 1 : !y ? -1 : cmpNames(A, x, B, y);
                if (c < 0) {
                  n += it.mult * (await one(A, x));
                  x = entryAt(A, x.end);
                } else if (c > 0) {
                  n += it.mult * (await one(B, y));
                  y = entryAt(B, y.end);
                } else {
                  if (x.tree && y.tree) add(next, idOf(A, x), idOf(B, y), it.mult);
                  else if (!x.tree && !y.tree) n += it.mult; // one file changed: one path, as git lists it
                  else n += it.mult * ((await one(A, x)) + (await one(B, y)));
                  x = entryAt(A, x.end);
                  y = entryAt(B, y.end);
                }
              }
            }
            level = next;
          }
        } catch (e) {
          if (e instanceof IntegrityError && e.code !== 'INTEGRITY') throw e; // git itself failed
          n = OVER; // more than can be read in bounded time and memory: counts as too many
        }
        // What the commit made the check read or walk (or asked for, when refused), so the heaviest are named.
        if (charged) cost.set(c, Math.max(totalRead - readBefore, read) + asked);
        if (budgetHit) {
          out.set(c, null);
          continue;
        }
        n = Math.min(n, OVER);
        pathCountMemo.set(c, n);
        out.set(c, n);
      }
    }
    }
  }

  /**
   * `git log` over the commits of `range` (pathspec after `--`), with bounded
   * work, so no push can make a check slow or memory-hungry without being named:
   * - each commit's changed paths are counted first (changedPathCounts); a
   *   commit past MAX_COMMIT_PATHS never reaches git: if a person accepted it
   *   (`isAccepted`) it is left out and `onSkip(c)` is told, otherwise
   *   TOO_MANY_PATHS names it;
   * - non-accepted commits changing more than MAX_SCAN_PATHS paths in all
   *   stop the scan with TOO_MANY_PATHS naming the largest (accept them to go on);
   * - git's output is read as a stream, and stopped if it passes either limit anyway.
   * Returns [{ commit, line }] that `keep` passes, in commit order.
   */
  async function scanLog(range, args, pathspec = [], keep = () => true, { reverse = false, isAccepted = () => false, onSkip = () => {}, only = null } = {}) {
    const ps = pathspec.length ? ['--', ...pathspec] : [];
    const all = (await gitLines(['rev-list', ...(reverse ? ['--reverse'] : []), range], { cap: MAX_COMMITS })).filter((c) => !only || only(c));
    const cost = new Map();
    const counts = await changedPathCounts(all, { isAccepted, cost });
    if (all.some((c) => counts.get(c) === null)) {
      // More reading than any honest push needs: the heaviest commits are named, for a person to review.
      // (Commits that cost a small share of the heaviest one are left out: they are not the cause.)
      const sorted = [...cost].sort((x, y) => y[1] - x[1]);
      const top = sorted[0]?.[1] ?? 0;
      const heavy = sorted.filter(([, b]) => b * 20 >= top).slice(0, 20);
      // The commits never counted (the budget ran out first) are named too, so one review can clear them all.
      const starved = all.filter((c) => counts.get(c) === null && !heavy.some(([h]) => h === c)).slice(0, MAX_NAMED);
      const texts = [...heavy.map(([, b]) => `${Math.round(b / 1024)} KiB of folder listings`), ...starved.map(() => 'not counted: the budget ran out first')];
      throw new IntegrityViolation(`the commits being checked need more reading than any honest push (their folder listings pass the check's budget); the heaviest:\n${heavy.map(([c], i) => `${c} ${texts[i]}`).join('\n')}${starved.length ? `\n...and ${starved.length} more commits not counted (all in details.commits)` : ''}\n(if a person has reviewed these commits, they can accept them with acceptHistory, using the full commit ids above)`, { reason: 'TOO_MANY_PATHS', commits: [...heavy.map(([c]) => c), ...starved], texts });
    }
    const huge = all.filter((c) => counts.get(c) > MAX_COMMIT_PATHS);
    const refused = huge.filter((c) => !isAccepted(c));
    if (refused.length) throw new IntegrityViolation(`commits change more than ${MAX_COMMIT_PATHS} paths each, more than an honest commit holds:\n${refused.slice(0, 200).map((c) => `${c} ${MAX_COMMIT_PATHS}+ paths`).join('\n')}\n(if a person has reviewed these commits, they can accept them with acceptHistory, using the full commit ids above)`, { reason: 'TOO_MANY_PATHS', commits: refused.slice(0, MAX_NAMED) });
    for (const c of huge) onSkip(c);
    const list = all.filter((c) => counts.get(c) <= MAX_COMMIT_PATHS);
    const total = list.reduce((t, c) => t + (isAccepted(c) ? 0 : counts.get(c)), 0);
    const tooMuch = (sizes) => {
      // The largest, as many as it takes to bring the total under the limit (many small commits are all named).
      const sorted = [...sizes].filter(([c]) => !isAccepted(c)).sort((x, y) => y[1] - x[1]);
      let left = sorted.reduce((t, [, n]) => t + n, 0);
      const big = [];
      for (const x of sorted) {
        if (left <= MAX_SCAN_PATHS || big.length >= MAX_NAMED) break;
        big.push(x);
        left -= x[1];
      }
      return new IntegrityViolation(`commits change more than ${MAX_SCAN_PATHS} paths in all, more than an honest history holds:\n${big.slice(0, MAX_LISTED).map(([c, n]) => `${c} ${n} paths`).join('\n')}${big.length > MAX_LISTED ? `\n...and ${big.length - MAX_LISTED} more (all in details.commits)` : ''}\n(if a person has reviewed these commits, they can accept them with acceptHistory, using the full commit ids above)`, { reason: 'TOO_MANY_PATHS', commits: big.map(([c]) => c) });
    };
    if (total > MAX_SCAN_PATHS) throw tooMuch(list.map((c) => [c, counts.get(c)]));
    if (!list.length) return [];
    let seen = 0;
    const r = await boundedLog(['--no-walk=unsorted', ...args, '--stdin', ...ps], `${list.join('\n')}\n`, keep, (c, n) => {
      if (!isAccepted(c)) seen++;
      return n > MAX_COMMIT_PATHS || seen > MAX_SCAN_PATHS ? 'over' : null;
    });
    if (r.stopped === 'bytes') {
      // Long paths: more output than any honest check reads. The commits with the most are named.
      const heavy = [...r.bytesBy].filter(([c]) => !isAccepted(c)).sort((x, y) => y[1] - x[1]).slice(0, 20);
      const texts = heavy.map(([, b]) => `${Math.round(b / 1024)} KiB of path listings`);
      throw new IntegrityViolation(`the commits being checked list more path bytes than any honest push (${MAX_LOG_OUTPUT_BYTES} read or ${MAX_LOG_KEPT_BYTES} kept); the heaviest:\n${heavy.map(([c], i) => `${c} ${texts[i]}`).join('\n')}\n(if a person has reviewed these commits, they can accept them with acceptHistory, using the full commit ids above)`, { reason: 'TOO_MANY_PATHS', commits: heavy.map(([c]) => c), texts });
    }
    // Counted below the limits, yet git printed more: never expected; refused all the same.
    if (r.stopped) throw new IntegrityViolation(`commit ${r.commit} lists more paths than were counted for it`, { reason: 'TOO_MANY_PATHS', commits: isAccepted(r.commit) ? [] : [r.commit] });
    return r.entries;
  }

  /**
   * Run `git log` (args, stdin) as a stream. `step(commit, linesSoFar)` is called
   * for every output line of a commit; a non-null answer stops git at once.
   * @returns {{ entries, stopped: null|'commit'|'scan', commit }} entries of the
   *   stopping commit are left out (its output was cut off).
   */
  function boundedLog(args, stdin, keep, step) {
    return new Promise((resolve, reject) => {
      const entries = [];
      let commit = null;
      let count = 0;
      let rest = '';
      let stderr = '';
      let stopped = null;
      const child = spawn('git', ['-C', root, ...GIT_SAFE, 'log', '--full-history', '--format=%x00%H', ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdin.on('error', () => {});
      child.stdin.end(stdin);
      const counts = new Map();
      // Bytes are bounded too, not just lines: a path can be 4000 bytes long.
      const bytesBy = new Map(); // commit -> output bytes read (kept lines count again)
      let outBytes = 0;
      let keptBytes = 0;
      const take = (line) => {
        if (stopped || !line) return;
        if (line.startsWith('\0')) {
          commit = line.slice(1);
          count = counts.get(commit) ?? 0;
          return;
        }
        count++;
        counts.set(commit, count);
        outBytes += line.length + 1;
        bytesBy.set(commit, (bytesBy.get(commit) ?? 0) + line.length + 1);
        stopped = step(commit, count);
        if (!stopped && outBytes > MAX_LOG_OUTPUT_BYTES) stopped = 'bytes';
        if (stopped) {
          child.kill('SIGKILL');
          return;
        }
        if (keep(commit, line)) {
          // A copy (a slice of the chunk would keep the whole chunk alive), counted in bytes.
          line = Buffer.from(line, 'utf8').toString('utf8');
          const cost = Buffer.byteLength(line) * (/^[\x00-\x7f]*$/.test(line) ? 1 : 2) + 64;
          keptBytes += cost;
          bytesBy.set(commit, bytesBy.get(commit) + cost);
          if (keptBytes > MAX_LOG_KEPT_BYTES) {
            stopped = 'bytes';
            child.kill('SIGKILL');
            return;
          }
          entries.push({ commit, line });
        }
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        if (stopped) return;
        const parts = (rest + d).split('\n');
        rest = parts.pop();
        for (const l of parts) take(l);
      });
      child.stderr.on('data', (d) => {
        if (stderr.length < 65536) stderr += d;
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (stopped) return resolve({ entries: entries.filter((e) => e.commit !== commit), stopped, commit, bytesBy });
        take(rest);
        if (stopped) return resolve({ entries: entries.filter((e) => e.commit !== commit), stopped, commit, bytesBy });
        if (code === 0) resolve({ entries, stopped: null, commit: null });
        else reject(new IntegrityError('GIT', `git log failed: ${stderr.trim() || `exit code ${code}`}`));
      });
    });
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
  async function mergesTouchingStore(range, only = () => true) {
    const out = [];
    const merges = (await gitLines(['rev-list', '--merges', '--parents', range], { cap: MAX_COMMITS })).map((l) => l.split(' ')).filter(([sha]) => only(sha));
    // git diff-tree holds a whole diff in memory: a merge that changes too much is never handed to it.
    const counts = await changedPathCounts(merges.map(([sha]) => sha));
    for (const [sha, ...parents] of merges) {
      if (counts.get(sha) === null || counts.get(sha) > MAX_COMMIT_PATHS) {
        out.push(sha); // more paths than any merge of honest work brings: treated as touching the store
        continue;
      }
      let bad = false;
      let addedToAll = null;
      for (const p of parents) {
        let d;
        try {
          d = await gitLines(['diff-tree', '-r', '--no-renames', '--name-status', '--no-commit-id', p, sha, '--', 'streams', 'blobs'], { cap: MAX_COMMIT_PATHS });
        } catch (e) {
          if (e.details?.reason !== 'TOO_MANY_PATHS') throw e;
          bad = true; // more stored paths than any merge of honest work brings: treated as touching the store
          break;
        }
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
      const shown = items.slice(0, MAX_LISTED).map((x) => `${x.commit ?? ''} ${String(x.text).slice(0, 4200)}`.trim());
      if (items.length > MAX_LISTED) shown.push(`...and ${items.length - MAX_LISTED} more`);
      throw new IntegrityViolation(`${msg}:\n${shown.join('\n')}\n(${advice})`, { reason, commits: commits.slice(0, MAX_NAMED), local: what === 'local' });
    };
    // Accepted commits are left out (a person reviewed them; their content is still checked at
    // the tip). Every listing is bounded: a commit that lists more paths than any honest one
    // (a tiny push can describe a billion) stops the check at once with TOO_MANY_PATHS.
    const scan = async (args, pathspec, keep, opts = {}) => {
      try {
        return await scanLog(range, args, pathspec, keep, { ...opts, only: (c) => !ok(c) });
      } catch (e) {
        if (e.details?.reason === 'TOO_MANY_PATHS') {
          const head = e.details.texts ? `checking ${what} commits: ${e.message.split('\n')[0].replace(/:$/, '')}` : `${what} commits change more paths than any honest commit (${MAX_COMMIT_PATHS} per commit, ${MAX_SCAN_PATHS} in all)`;
          fail(head, 'TOO_MANY_PATHS', (e.details.commits ?? []).map((c, i) => ({ commit: c, text: e.details.texts?.[i] ?? 'too many paths' })));
        }
        throw e;
      }
    };
    // Any path, in any letter case, that a case-insensitive checkout would treat as stored or as an attribute file.
    // (Only the first few of each kind are kept: one is enough to refuse, and they are listed.)
    // A few per commit, so every commit involved is named (and so can be accepted).
    const upTo = (test) => {
      const per = new Map();
      return (c, line) => {
        if ((per.get(c) ?? 0) >= 3 || !test(line)) return false;
        per.set(c, (per.get(c) ?? 0) + 1);
        return true;
      };
    };
    // First, so a person deciding whether to accept a commit sees what it did to stored records.
    // Removing or editing a stray (never a record or blob, such as .DS_Store) is allowed.
    const d = (await scan(['-m', '--no-renames', '--name-status', '--diff-filter=MDTUXB'], ['streams', 'blobs'], upTo((line) => !strayChange(line))))
      .filter((x) => !ok(x.commit));
    if (d.length) fail(`${what} commits change or delete stored records`, 'RECORD_MODIFIED', d.map((x) => ({ commit: x.commit, text: x.line.replace('\t', ' ') })));
    const cvPaths = await scan(['-m', '--no-renames', '--name-only'], [], upTo(caseVariantProblem));
    const cv = cvPaths.map((x) => ({ commit: x.commit, text: `${x.line} (${caseVariantProblem(x.line)})` }));
    if (cv.length) fail(`${what} commits add paths that a checkout can't hold safely (they would slip past the checks on a case-insensitive disk, or are too long to check out)`, 'CASE_VARIANT', cv);
    // Everything added under streams/ and blobs/ must be a plain file (no links, submodule entries or executables).
    const modes = (await scan(['-m', '--no-renames', '--raw', '--no-abbrev', '--diff-filter=A'], ['streams', 'blobs'], upTo((line) => !/^:\d{6} 100644 /.test(line))))
      .filter((x) => !ok(x.commit))
      .map((x) => ({ commit: x.commit, m: /^:\d{6} (\d{6}) [0-9a-f]+ [0-9a-f]+ A\t(.*)$/.exec(x.line) }))
      .filter((x) => x.m && x.m[1] !== '100644');
    if (modes.length) fail(`${what} commits add entries under streams/ or blobs/ that are not plain files (a link, a submodule entry or an executable)`, 'BAD_ADDITION', modes.map((x) => ({ commit: x.commit, text: `${x.m[2]} (mode ${x.m[1]})` })));
    const addedBy = await scan(['--no-renames', '--name-only', '--diff-filter=A'], ['streams', 'blobs'], undefined, { reverse: true });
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
    // Files outside the store are free-form (a README, reports), but a fetch may not put more
    // than MAX_ADDED_OTHER_BYTES of them on disk: one large file at many paths is a small push.
    if (what !== 'local') {
      const others = await scan(['-m', '--no-renames', '--raw', '--no-abbrev', '--diff-filter=AMT'], [':(exclude)streams', ':(exclude)blobs']);
      const byPath = new Map(); // path -> commit that last wrote it (newest first)
      for (const x of others) {
        const tab = x.line.indexOf('\t');
        const f = x.line.slice(tab + 1);
        if (tab > 0 && !byPath.has(f)) byPath.set(f, x.commit);
      }
      if (byPath.size) {
        const perCommit = new Map();
        let total = 0;
        for (const line of await gitLines(['ls-tree', '-r', '-l', newTip], { cap: MAX_TIP_PATHS, keep: (c, l) => byPath.has(l.slice(l.indexOf('\t') + 1)) })) {
          const tab = line.indexOf('\t');
          const b = Number(line.slice(0, tab).split(/ +/)[3]) || 0;
          const c = byPath.get(line.slice(tab + 1));
          total += b;
          perCommit.set(c, (perCommit.get(c) ?? 0) + b);
        }
        if (total > MAX_ADDED_OTHER_BYTES) {
          const heavy = [...perCommit].sort((x, y) => y[1] - x[1]).slice(0, MAX_LISTED);
          fail(`${what} commits put ${total} bytes of files outside the store into the checkout, more than ${MAX_ADDED_OTHER_BYTES} in one go`, 'BAD_ADDITION', heavy.map(([c, b]) => ({ commit: c, text: `${b} bytes of files outside streams/ and blobs/` })));
        }
      }
    }
    const merges = await mergesTouchingStore(range, (c) => !ok(c));
    if (merges.length) fail(`${what} merge commits touch stored records (the store never merges)`, 'MERGE_COMMIT', merges.map((c) => ({ commit: c, text: 'merge' })));
    const meta = await scan(['-m', '--name-only'], GIT_META);
    if (meta.length) fail(`${what} commits add or change git attribute files, which can alter stored files`, 'GIT_ATTRIBUTES', meta.map((x) => ({ commit: x.commit, text: x.line })));
  }

  /**
   * Read many objects through one `git cat-file --batch`. @returns Map spec -> Buffer | null
   * Past `maxBytes` of output git is stopped and TOO_LARGE thrown.
   */
  function catBatch(specs, { maxBytes = 256 * 1024 * 1024 } = {}) {
    return new Promise((resolve, reject) => {
      const out = new Map();
      if (!specs.length) return resolve(out);
      const child = spawn('git', ['-C', root, ...GIT_SAFE, 'cat-file', '--batch'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      const chunks = [];
      let size = 0;
      let over = false;
      let stderr = '';
      child.stdout.on('data', (d) => {
        if (over) return;
        size += d.length;
        if (size > maxBytes) {
          over = true;
          child.kill('SIGKILL');
          return;
        }
        chunks.push(d);
      });
      child.stderr.on('data', (d) => {
        if (stderr.length < 65536) stderr += d;
      });
      child.stdin.on('error', () => {}); // reported through the exit code below
      child.on('error', reject);
      child.on('close', (code) => {
        if (over) return reject(new IntegrityViolation(`git cat-file output passes ${maxBytes} bytes`, { reason: 'TOO_LARGE' }));
        if (code !== 0) return reject(new IntegrityError('GIT', `git cat-file --batch failed: ${stderr.trim() || `exit code ${code}`}`));
        let buf;
        try {
          buf = Buffer.concat(chunks);
        } catch (e) {
          return reject(new IntegrityViolation(`git cat-file output could not be held: ${e.message}`, { reason: 'TOO_LARGE' }));
        }
        let pos = 0;
        for (const spec of specs) {
          const nl = buf.indexOf(10, pos);
          if (nl < 0) return reject(new IntegrityError('GIT', `git cat-file --batch gave no answer for ${spec}`));
          const header = buf.subarray(pos, nl).toString('utf8');
          pos = nl + 1;
          if (header.endsWith(' missing') || header.endsWith(' ambiguous')) {
            out.set(spec, null);
            continue;
          }
          const n = Number(header.split(' ')[2]);
          if (!Number.isSafeInteger(n) || n < 0 || pos + n > buf.length) return reject(new IntegrityError('GIT', `git cat-file --batch gave a short answer for ${spec}`));
          out.set(spec, buf.subarray(pos, pos + n));
          pos += n + 1;
        }
        resolve(out);
      });
      child.stdin.end(`${specs.join('\n')}\n`);
    });
  }

  /**
   * Type, size and object id of each spec, without reading contents
   * (`git cat-file --batch-check`, in chunks). @returns Map spec -> { oid, type, size } | null
   */
  async function objectInfo(specs) {
    const out = new Map();
    for (let i = 0; i < specs.length; i += 10_000) {
      const chunk = specs.slice(i, i + 10_000);
      const res = await new Promise((resolve, reject) => {
        const child = spawn('git', ['-C', root, ...GIT_SAFE, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
        let text = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (d) => (text += d));
        child.stderr.on('data', (d) => {
          if (stderr.length < 65536) stderr += d;
        });
        child.stdin.on('error', () => {});
        child.on('error', reject);
        child.on('close', (code) => {
          const ls = text.split('\n');
          if (code !== 0 || ls.length < chunk.length + 1) return reject(new IntegrityError('GIT', `git cat-file --batch-check failed: ${stderr.trim() || `exit code ${code}`}`));
          resolve(ls);
        });
        child.stdin.end(`${chunk.join('\n')}\n`);
      });
      chunk.forEach((spec, j) => {
        const [oid, type, size] = res[j].split(' ');
        out.set(spec, / missing$| ambiguous$/.test(res[j]) || !type ? null : { oid, type, size: Number(size) });
      });
    }
    return out;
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
    // Sizes and types first, from one listing of the tip's stored files (no contents, and no
    // per-path lookups, which git does by scanning each folder), so nothing over the limits is read.
    const paths = new Set();
    for (const f of added) {
      paths.add(f);
      const m = RECORD_PATH_RE.exec(f);
      if (m && Number(m[3]) > 0) paths.add(recordPath(m[1], Number(m[3]) - 1));
    }
    const info = new Map(); // `${tip}:${path}` -> { oid, type, size }
    for (const line of await gitLines(['ls-tree', '-r', '-l', tip, '--', 'streams', 'blobs'], { cap: MAX_TIP_PATHS, keep: (c, l) => paths.has(l.slice(l.indexOf('\t') + 1)) })) {
      const tab = line.indexOf('\t');
      const [, type, oid, size] = line.slice(0, tab).split(/ +/);
      info.set(`${tip}:${line.slice(tab + 1)}`, { oid, type, size: Number(size) });
    }
    const records = [];
    const blobs = [];
    for (const f of added) {
      const o = info.get(`${tip}:${f}`);
      if (RECORD_PATH_RE.test(f)) {
        if (!o) bad(f, 'is missing at the tip');
        if (o.type !== 'blob') bad(f, `is a ${o.type}, not a file`);
        if (o.size > MAX_RECORD_BYTES) bad(f, `is ${o.size} bytes, more than a record can be (${MAX_RECORD_BYTES})`);
        records.push(f);
      } else if (BLOB_PATH_RE.test(f)) {
        if (!o || o.type !== 'blob') bad(f, 'does not hold the content its name says');
        if (o.size > MAX_BLOB_GZ_BYTES) bad(f, `is ${o.size} bytes, more than a stored blob can be`);
        blobs.push(f);
      } else if (o && !okJunk(f)) {
        bad(f, 'is neither a record nor a blob (delete it again to clear this)');
      } else if (o && o.size > MAX_JUNK_BYTES) {
        bad(f, `is ${o.size} bytes, too large for an operating-system file (delete it again to clear this)`);
      }
    }
    // A flood of large valid records would make every later check hold them all: past this in one
    // check, the commits are named for a person to review.
    const recordBytes = new Map(); // commit -> bytes of distinct record objects it adds
    const seenOid = new Set();
    let totalRecordBytes = 0;
    for (const f of records) {
      const o = info.get(`${tip}:${f}`);
      if (seenOid.has(o.oid)) continue;
      seenOid.add(o.oid);
      totalRecordBytes += o.size;
      recordBytes.set(commitOf.get(f), (recordBytes.get(commitOf.get(f)) ?? 0) + o.size);
    }
    // (Only for fetched commits: this checkout's own writes are records it built itself.)
    if (what !== 'local' && totalRecordBytes > MAX_ADDED_RECORD_BYTES) {
      const heavy = [...recordBytes].sort((x, y) => y[1] - x[1]).slice(0, 20);
      fail(`${what} commits add ${totalRecordBytes} bytes of records, more than ${MAX_ADDED_RECORD_BYTES} in one go`, 'BAD_ADDITION', heavy.map(([c, b]) => ({ commit: c, text: `${b} bytes of records` })));
    }
    // Operating-system junk may stay, but never pile up (every sync and check reads the whole tip).
    const junkKept = added.filter((f) => isStrayPath(f) && okJunk(f) && info.get(`${tip}:${f}`));
    if (junkKept.length) {
      let n = 0;
      try {
        n = (await gitLines(['ls-tree', '-r', '--name-only', tip, '--', 'streams', 'blobs'], { keep: (c, l) => okJunk(l), cap: MAX_SCAN_PATHS })).length;
      } catch (e) {
        if (e.details?.reason !== 'TOO_MANY_PATHS') throw e;
        n = Infinity;
      }
      if (n > MAX_JUNK_FILES) bad(junkKept[0], `leaves ${n === Infinity ? 'too many' : n} operating-system files (such as .DS_Store) in the store, more than ${MAX_JUNK_FILES}; delete them`);
    }
    // Blobs one at a time, each distinct object once (the same content at many paths is read once).
    // Decompressed bytes are capped per check: a few hundred KB of zeros can unpack to 256 MiB.
    const blobOkById = new Map();
    const blobReader = catFileReader({ maxObjectBytes: MAX_BLOB_GZ_BYTES });
    let unzipLeft = what === 'local' ? Infinity : MAX_ADDED_BLOB_BYTES;
    try {
      for (const f of blobs) {
        const o = info.get(`${tip}:${f}`);
        if (!blobOkById.has(o.oid)) {
          const bytes = (await blobReader.get([o.oid])).get(o.oid);
          const r = bytes ? blobCheck(f, bytes, unzipLeft) : { ok: false, size: 0 };
          if (r.over) {
            bad(f, `takes the blobs added in one check past ${MAX_ADDED_BLOB_BYTES} bytes once unpacked; add large data over several pushes`);
            break;
          }
          unzipLeft -= r.size;
          blobOkById.set(o.oid, r.ok);
        }
        if (!blobOkById.get(o.oid)) bad(f, 'does not hold the content its name says, or is not a plain gzip of it (extra header fields, a second member, or padding)');
      }
    } finally {
      blobReader.close();
    }
    // Records in chunks (each at most MAX_RECORD_BYTES); only what the later checks need is kept.
    const newRecords = new Map(); // stream -> [{ f, rec: { stream, seq, request_id } }]
    const reader = catFileReader({ maxObjectBytes: MAX_RECORD_BYTES });
    try {
      for (let i = 0; i < records.length; i += 500) {
        const chunk = records.slice(i, i + 500);
        const want = new Set();
        for (const f of chunk) {
          want.add(info.get(`${tip}:${f}`).oid);
          const m = RECORD_PATH_RE.exec(f);
          const pq = Number(m[3]) - 1;
          if (pq >= 0) {
            const po = info.get(`${tip}:${recordPath(m[1], pq)}`);
            if (po && po.type === 'blob' && po.size <= MAX_RECORD_BYTES) want.add(po.oid);
          }
        }
        const byOid = await reader.get([...want]);
        const objs = { get: (spec) => (info.has(spec) ? (byOid.get(info.get(spec).oid) ?? null) : null) };
        for (const f of chunk) {
          const bytes = objs.get(`${tip}:${f}`) ?? null;
          const m = RECORD_PATH_RE.exec(f);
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
          newRecords.get(rec.stream).push({ f, rec: { stream: rec.stream, seq: rec.seq, request_id: rec.request_id } });
        }
      }
    } finally {
      reader.close();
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
          return parseStrict((await catBatch([spec], { maxBytes: MAX_RECORD_BYTES + 1024 })).get(spec)?.toString('utf8') ?? 'null')?.request_id === rid;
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
        return parseStrict((await catBatch([spec], { maxBytes: MAX_RECORD_BYTES + 1024 })).get(spec)?.toString('utf8') ?? 'null')?.fingerprint ?? null;
      } catch {
        return null;
      }
    };
    // An index past `upto` (records withdrawn and rebuilt, or checked again) can't be cut back safely: rebuilt (rare).
    if (e && e.n > upto) e = null;
    if (e && e.n > 0 && (e.lastFp === null || (await fpAt(e.n - 1)) !== e.lastFp)) e = null;
    if (!e) e = { n: 0, lastFp: null, ids: new Map() };
    if (e.n < upto) {
      // In chunks, each record at most MAX_RECORD_BYTES, keeping only request IDs: a long stream
      // of large records never has to fit in memory at once.
      const reader = catFileReader({ maxObjectBytes: MAX_RECORD_BYTES });
      try {
        let stop = false;
        for (let from = e.n; from < upto && !stop; from += 500) {
          const specs = [];
          for (let q = from; q < Math.min(upto, from + 500); q++) specs.push(`${tip}:${recordPath(stream, q)}`);
          let got;
          try {
            got = await reader.get(specs);
          } catch {
            break; // an oversized older record: verifyChain reports it; don't index past it
          }
          for (let q = from; q < Math.min(upto, from + 500); q++) {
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
              stop = true;
              break;
            }
            if (!e.ids.has(o.request_id)) e.ids.set(o.request_id, o.seq);
            e.n = q + 1;
            e.lastFp = o.fingerprint;
          }
        }
      } finally {
        reader.close();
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
      if (recs.length && !recs.every((f) => madeHere.has(f))) for (const f of recs) foreign.push(f);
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
    const flagged = (await gitLines(['ls-files', '-v', '--', 'streams', 'blobs']))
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
        // Hashed as a stream, so a file of any size (a large operating-system file) costs no memory.
        const h = createHash(oid.length === 64 ? 'sha256' : 'sha1');
        h.update(`blob ${st.size}\0`);
        try {
          let got = 0n;
          const full = path.join(root, ...file.split('/'));
          // Small files (every record) in one read; larger ones as a stream.
          for await (const chunk of st.size <= 1024n * 1024n ? [await fs.readFile(full)] : createReadStream(full)) {
            got += BigInt(chunk.length);
            h.update(chunk);
          }
          if (got !== st.size) {
            modified.push(file); // changed while being read
            continue;
          }
        } catch (e) {
          // Gone since the lstat, or there but unreadable: only the first is "missing".
          (e.code === 'ENOENT' || e.code === 'ENOTDIR' ? deleted : modified).push(file);
          continue;
        }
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
  async function verifyHistory({ from = null } = {}) {
    if (from !== null && (typeof from !== 'string' || !SHA_RE.test(from))) throw new ValidationError('from must be a full commit id');
    // Each kind lists at most MAX_LISTED items (the rest are counted, then summed up at the end),
    // so a flood of bad or accepted paths can't make the result itself unbounded.
    const problems = [];
    const warnings = [];
    const tally = new Map();
    const add = (list, item) => {
      const k = `${list === problems ? 'p' : 'w'}:${item.kind}`;
      const n = (tally.get(k) ?? 0) + 1;
      tally.set(k, n);
      if (n <= MAX_LISTED) list.push(item);
    };
    const P = (item) => add(problems, item);
    const Wn = (item) => add(warnings, item);
    const sumUp = () => {
      for (const [k, n] of tally) {
        if (n <= MAX_LISTED) continue;
        const item = { kind: k.slice(2), detail: `...and ${n - MAX_LISTED} more of this kind, not listed` };
        (k.startsWith('p') ? problems : warnings).push(item);
      }
    };
    const shallow = await git(['rev-parse', '--is-shallow-repository'], { allowFail: true });
    if (shallow.stdout === 'true') P({ kind: 'shallow_clone', detail: 'the checkout is shallow, so older history cannot be checked; check out with full history (fetch-depth: 0)' });
    const infoAttr = await fs.readFile(path.join(root, '.git', 'info', 'attributes'), 'utf8').catch(() => '');
    if (infoAttr.trim()) P({ kind: 'git_attributes', detail: '.git/info/attributes is set in this checkout; it can change how stored files are written' });
    for (const f of lines((await git(['ls-files', '--cached', '--others', '--', ...GIT_META], { allowFail: true })).stdout)) {
      P({ kind: 'git_attributes', detail: `${f} is present; it can change how stored files are written` });
    }
    if (!(await revParse('HEAD'))) return { ok: problems.length === 0, problems, warnings };
    // A problem in a commit a person has accepted becomes a warning.
    const report = (commit, kind, detail) => {
      if (commit && accepted.has(commit)) Wn({ kind: 'accepted_history', detail: `${detail} (${kind}; commit ${commit.slice(0, 12)} was reviewed and accepted)` });
      else P({ kind, detail });
    };
    // History already verified by an earlier passing check (`from`, kept in the custody file) is
    // not scanned again: only that it is still part of this history. So each check's work grows
    // with what is new, and a flood of commits a person accepted costs once.
    let range = 'HEAD';
    if (from) {
      const anc = await git(['merge-base', '--is-ancestor', from, 'HEAD'], { allowFail: true });
      if (!anc.ok) {
        const here = (await git(['cat-file', '-e', `${from}^{commit}`], { allowFail: true })).ok;
        if (anc.code === 1 && here) P({ kind: 'history_rewritten', detail: `commit ${from.slice(0, 12)}, verified by an earlier check, is not in this history: it was rewritten` });
        else P({ kind: 'history_rewritten', detail: `commit ${from.slice(0, 12)}, verified by an earlier check, is not in this checkout (an older, shallow or partial checkout, or the history was rewritten); fetch the full history and check again${anc.code !== 1 && anc.stderr ? ` (${anc.stderr.slice(0, 200)})` : ''}` });
        return { ok: false, problems, warnings, head: null };
      }
      range = `${from}..HEAD`;
    }
    // Commits a person reviewed and accepted are not listed again (as in the push gate): each gives
    // one warning. Their content is still checked at the tip.
    // What they did to stored files is still listed (a few lines each), so a removal or
    // rewrite a person accepted stays visible in every check.
    const acceptedHere = [];
    if (accepted.size) {
      try {
        for (const c of await gitLines(['rev-list', range], { cap: MAX_COMMITS, keep: (x, line) => accepted.has(line) })) acceptedHere.push(c);
      } catch (e) {
        if (e.details?.reason !== 'TOO_MANY_PATHS') throw e;
        P({ kind: 'too_many_paths', detail: e.message.slice(0, 500) });
      }
    }
    for (const c of acceptedHere) Wn({ kind: 'accepted_history', detail: `commit ${c.slice(0, 12)} was reviewed and accepted; it is not checked path by path` });
    if (acceptedHere.length) {
      const perCommit = new Map();
      const keep = (c, line) => {
        if (strayChange(line)) return false;
        const n = perCommit.get(c) ?? 0;
        perCommit.set(c, n + 1);
        return n < 20;
      };
      try {
        for (const x of await scanLog(range, ['-m', '--no-renames', '--name-status', '--diff-filter=MDTUXB'], ['streams', 'blobs'], keep, { only: (c) => accepted.has(c) })) {
          Wn({ kind: 'accepted_history', detail: `commit ${x.commit.slice(0, 12)} (accepted) changed a stored file: ${x.line.replace('\t', ' ')}` });
        }
        for (const [c, n] of perCommit) if (n > 20) Wn({ kind: 'accepted_history', detail: `commit ${c.slice(0, 12)} (accepted) changed ${n} stored files in all` });
      } catch (e) {
        if (e.details?.reason !== 'TOO_MANY_PATHS') throw e;
        for (const c of e.details.commits ?? []) Wn({ kind: 'accepted_history', detail: `commit ${c.slice(0, 12)} (accepted) changes too many paths to list what it did to stored files` });
      }
    }
    const opts = (o = {}) => ({ isAccepted: (c) => accepted.has(c), only: (c) => !accepted.has(c), onSkip: (c) => report(c, 'too_many_paths', `commit ${c.slice(0, 12)} changes more than ${MAX_COMMIT_PATHS} paths, so its changes were not listed path by path`), ...o });
    const run = async (f) => {
      try {
        await f();
        return true;
      } catch (e) {
        if (e.details?.reason !== 'TOO_MANY_PATHS') throw e;
        for (const c of e.details.commits ?? []) report(c, 'too_many_paths', `commit ${c.slice(0, 12)} changes more paths than any honest commit (${MAX_COMMIT_PATHS} per commit, ${MAX_SCAN_PATHS} in all); review it, then accept it with acceptHistory`);
        if (!(e.details.commits ?? []).length) P({ kind: 'too_many_paths', detail: e.message });
        return false;
      }
    };
    const scanned = await run(async () => {
      // A stray removed is allowed; every other change is kept (each kind's report is capped).
      for (const x of await scanLog(range, ['-m', '--no-renames', '--name-status', '--diff-filter=MDTUXB'], ['streams', 'blobs'], (c, line) => !strayChange(line), opts())) {
        report(x.commit, 'history_changed', `commit ${x.commit?.slice(0, 12)}: ${x.line.replace('\t', ' ')}`);
      }
      for (const sha of await mergesTouchingStore(range, (c) => !accepted.has(c))) report(sha, 'merge_commit', `merge commit ${sha.slice(0, 12)} touches stored records; the store never merges`);
      for (const x of await scanLog(range, ['-m', '--name-only'], GIT_META, undefined, opts())) report(x.commit, 'git_attributes', `${x.line} appears in commit ${x.commit.slice(0, 12)}; git attribute files can change how stored files are written`);
      for (const x of await scanLog(range, ['-m', '--no-renames', '--name-only'], [], (c, line) => caseVariantProblem(line), opts())) {
        report(x.commit, 'case_variant', `${x.line} in commit ${x.commit.slice(0, 12)} ${caseVariantProblem(x.line)}; a case-insensitive checkout would treat it as stored`);
      }
      const added = await scanLog(range, ['--no-renames', '--diff-filter=A', '--name-only'], ['streams', 'blobs'], (c, line) => !isStrayPath(line), opts({ reverse: true }));
      // A stored file can never be added twice: not within the range, nor again after `from`.
      const before = from ? await existsIn(from, [...new Set(added.map((x) => x.line))]) : new Set();
      const seen = new Set();
      for (const x of added) {
        if (seen.has(x.line) || before.has(x.line)) report(x.commit, 'added_twice', `${x.line} (again in commit ${x.commit.slice(0, 12)})`);
        seen.add(x.line);
      }
      // The same volume bounds as the push gate, for what is new since the last verified commit
      // (a fresh clone never ran the gate): a flood is named here instead of silently anchored.
      if (from && added.length) {
        const want = new Set(added.map((x) => x.line));
        const size = new Map();
        for (const line of await gitLines(['ls-tree', '-r', '-l', 'HEAD', '--', 'streams', 'blobs'], { cap: MAX_TIP_PATHS, keep: (c, l) => want.has(l.slice(l.indexOf('\t') + 1)) })) {
          const tab = line.indexOf('\t');
          size.set(line.slice(tab + 1), Number(line.slice(0, tab).split(/ +/)[3]) || 0);
        }
        for (const [kind, test, limit] of [['records', (f) => RECORD_PATH_RE.test(f), MAX_ADDED_RECORD_BYTES], ['blobs', (f) => BLOB_PATH_RE.test(f), MAX_ADDED_BLOB_BYTES]]) {
          const by = new Map();
          let total = 0;
          for (const x of added) {
            if (!test(x.line)) continue;
            const b = size.get(x.line) ?? 0;
            total += b;
            by.set(x.commit, (by.get(x.commit) ?? 0) + b);
          }
          if (total <= limit) continue;
          for (const [c, b] of [...by].sort((a, b2) => b2[1] - a[1]).slice(0, 20)) report(c, 'too_much_added', `commit ${c.slice(0, 12)} adds ${b} bytes of ${kind}; since the last verified check ${total} bytes of ${kind} were added, more than ${limit} (review, then accept the commits with acceptHistory)`);
        }
      }
    });
    // At the tip, whatever history was accepted: no path a case-insensitive disk would read as stored or as attributes.
    await run(async () => {
      let cvAtTip = 0;
      const cvKeep = (c, line) => Boolean(caseVariantProblem(line)) && ++cvAtTip <= MAX_LISTED + 1;
      for (const f of await gitLines(['ls-tree', '-r', '--name-only', 'HEAD'], { cap: MAX_TIP_PATHS, keep: cvKeep })) P({ kind: 'case_variant', detail: `${f} is in the checkout and ${caseVariantProblem(f)}` });
    });
    let tipFiles = [];
    await run(async () => {
      let odd = 0;
      tipFiles = await gitLines(['ls-tree', '-r', 'HEAD', '--', 'streams', 'blobs'], { allowFail: true, cap: MAX_TIP_PATHS, keep: (c, line) => (!line.startsWith('100644 ') || /(^|\/)\.tmp-[^/]*$/.test(line)) && ++odd <= 3 * MAX_LISTED });
    });
    let lookups = 0;
    for (const line of tipFiles) {
      const file = line.split('\t')[1];
      if (line.startsWith('120000')) P({ kind: 'symlink', detail: file });
      else if (!line.startsWith('100644')) {
        // The commit is looked up for the first 100 only (each lookup walks the history).
        const by = lookups++ < 100 ? (await git(['log', '-1', '--format=%H', '--', file], { allowFail: true })).stdout || null : null;
        report(by, 'bad_mode', `${file} is committed as mode ${line.slice(0, 6)}, not a plain file, by commit ${by ?? '?'}; after checking its content, accept that commit with acceptHistory (never delete a record: later records chain to it)`);
      }
      if (/(^|\/)\.tmp-[^/]*$/.test(file)) P({ kind: 'unexpected_file', detail: `${file} (a committed temp file)` });
    }
    for (const line of lines((await git(['status', '--porcelain', '--ignored', '--untracked-files=all', '--', 'streams', 'blobs'])).stdout)) {
      const file = line.slice(3);
      const untracked = line.startsWith('?? ') || line.startsWith('!! ');
      if (untracked && /(^|\/)\.tmp-[^/]*$/.test(file)) continue; // an in-flight write
      if (untracked && /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|\._[^/]*)$/.test(file)) Wn({ kind: 'os_junk', detail: `${file}: a file the operating system added; safe to delete` });
      else if ((untracked || line.startsWith('A  ')) && BLOB_PATH_RE.test(file) && (await blobOk(file))) Wn({ kind: 'pending_blob', detail: `${file}: saved, not yet committed (it goes out with the next record)` });
      else if (!line.startsWith(' M ') && !line.startsWith(' D ')) P({ kind: 'uncommitted', detail: line });
      // ' M' and ' D' are reported once, from the byte-for-byte comparison below.
    }
    // Committed files compared byte for byte (git's own status can be told to look away),
    // always rehashed here: the speed-up cache is for syncs only and is not trusted by checks.
    const wt = await workingTreeState({ useCache: false });
    for (const f of wt.flagged) P({ kind: 'index_flags', detail: `${f} is marked assume-unchanged or skip-worktree, which hides local edits from git` });
    if (wt.modified.length && (await onlyLineEndings(wt.modified))) P({ kind: 'uncommitted', detail: crlfAdvice(wt.modified), crlf: true });
    else for (const f of wt.modified) P({ kind: 'uncommitted', detail: `${f} differs from its committed copy` });
    for (const f of wt.deleted) P({ kind: 'uncommitted', detail: `${f} is committed but missing from the working tree` });
    // The commit whose history is now verified (a later check may start from it), only when nothing is wrong.
    // Only a commit that is on the remote: a local commit (blobs adopted by a sync, work not yet
    // pushed) may never reach it, and a later check from it would report a rewrite.
    let head = scanned && problems.length === 0 ? await revParse('HEAD') : null;
    if (head && !(await revParse(CHECKED))) head = null;
    if (head && !(await git(['merge-base', '--is-ancestor', head, CHECKED], { allowFail: true })).ok) {
      const mb = (await git(['merge-base', head, CHECKED], { allowFail: true })).stdout || null;
      head = mb && (!from || (await git(['merge-base', '--is-ancestor', from, mb], { allowFail: true })).ok) ? mb : null;
    }
    sumUp();
    return { ok: problems.length === 0, problems, warnings, head };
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
     * What a check that fetched `tip` saw, even if `tip` was refused:
     * { heads: { stream: { seq, fingerprint } }, complete, detail }.
     * Per stream, the last record of the run that starts just after its head
     * in `from` (the anchors; or at #0) in which every record verifies, is no
     * larger than MAX_RECORD_BYTES, sits at its own path and chains to the one
     * before. A record counts as seen if it is at `tip` or was added by any
     * commit fetched since `base` (the last verified commit): a refused push
     * that deletes, edits or damages a record can't hide that it was
     * published. Streams in `from` are read first. All work is bounded; when
     * a bound is reached, or something could not be read, `complete` is
     * false and `detail` says why (the caller must not treat the heads as
     * everything that was seen).
     */
    async headsAt(tip, { from = {}, base = null, maxRecords = 100_000 } = {}) {
      if (typeof tip !== 'string' || !SHA_RE.test(tip)) throw new ValidationError('headsAt needs a full commit id');
      if (base !== null && (typeof base !== 'string' || !SHA_RE.test(base))) throw new ValidationError('base must be a full commit id');
      if (!from || typeof from !== 'object') throw new ValidationError('from must be heads ({ stream: { seq, fingerprint } })');
      const MAX_LINES = 500_000;
      const MAX_STREAMS = 1000;
      const STEP = 64;
      const why = [];
      const note = (w) => {
        if (!why.includes(w)) why.push(w);
      };
      const anchorOf = (st) => {
        const a = Object.hasOwn(from, st) ? from[st] : null;
        return a && Number.isSafeInteger(a.seq) && a.seq >= 0 && typeof a.fingerprint === 'string' ? a : null;
      };
      // Record versions added by the fetched commits (not just what the tip still holds).
      const added = new Map(); // `${stream}#${seq}` -> [spec]
      const names = new Set(Object.keys(from).filter((st) => STREAM_RE.test(st)).sort());
      const firstNew = new Set();
      // Commits too large to list (or past the reading budget) are read whole instead: every
      // record a commit added is in its own tree, so its tree is read like a second tip.
      const MAX_UNLISTED = 20;
      let wholeTips = [];
      try {
        const range = base && (await git(['cat-file', '-e', `${base}^{commit}`], { allowFail: true })).ok ? `${base}..${tip}` : tip;
        const all = await gitLines(['rev-list', range], { cap: MAX_COMMITS });
        const counts = await changedPathCounts(all, { isAccepted: (c) => accepted.has(c) });
        const list = all.filter((c) => counts.get(c) !== null && counts.get(c) <= MAX_COMMIT_PATHS);
        // A commit that could not be listed may have published a record: the reading is incomplete.
        const unlisted = all.filter((c) => !(counts.get(c) !== null && counts.get(c) <= MAX_COMMIT_PATHS));
        if (unlisted.length > MAX_UNLISTED) note(`${unlisted.length} fetched commits were too large to list (${unlisted.slice(0, 5).map((c) => c.slice(0, 12)).join(', ')}), more than the ${MAX_UNLISTED} that are read whole`);
        wholeTips = unlisted.slice(0, MAX_UNLISTED);
        if (list.length) {
          let lines = 0;
          const keep = (c, line) => {
            const m = RECORD_PATH_RE.exec(line);
            if (!m) return false;
            const a = anchorOf(m[1]);
            return !a || Number(m[3]) > a.seq;
          };
          const r = await boundedLog(['--no-walk=unsorted', '-m', '--no-renames', '--diff-filter=A', '--name-only', '--stdin', '--', 'streams'], `${list.join('\n')}\n`, keep, () => (++lines > MAX_LINES ? 'over' : null));
          if (r.stopped) note(`the fetched commits add more than ${MAX_LINES} paths under streams/`);
          for (const x of r.entries) {
            const m = RECORD_PATH_RE.exec(x.line);
            const k = `${m[1]}#${Number(m[3])}`;
            if (!added.has(k)) added.set(k, []);
            const l = added.get(k);
            if (l.length < 8) l.push(`${x.commit}:${x.line}`);
            else note('a record path was added more than 8 times');
            if (!names.has(m[1])) firstNew.add(m[1]);
          }
        }
      } catch (e) {
        if (e instanceof ValidationError) throw e;
        note(`the fetched history could not be read (${e.message.slice(0, 200)})`);
      }
      // Streams at the tip, and in each commit read whole (one level only).
      for (const t of [tip, ...wholeTips]) {
        try {
          for (const st of await gitLines(['ls-tree', '--name-only', `${t}:streams`], { allowFail: true, cap: MAX_STREAMS })) if (STREAM_RE.test(st)) firstNew.add(st);
        } catch (e) {
          note(`more than ${MAX_STREAMS} names under streams/`);
        }
      }
      const order = [...names, ...[...firstNew].filter((st) => !names.has(st)).sort()];
      if (order.length > MAX_STREAMS) note(`more than ${MAX_STREAMS} streams`);
      let budget = maxRecords;
      const heads = {};
      const reader = catFileReader({ maxObjectBytes: MAX_RECORD_BYTES });
      try {
        for (const st of order.slice(0, MAX_STREAMS)) {
          const a = anchorOf(st);
          let q = a ? a.seq : -1;
          let fp = a ? a.fingerprint : null;
          let open = true;
          while (open) {
            if (budget <= 0) {
              note(`more than ${maxRecords} records to read`);
              break;
            }
            // The next STEP seqs: the tip's copy and every added copy of each.
            const steps = [];
            for (let k = q + 1; k <= q + STEP; k++) steps.push([k, [...new Set([...[tip, ...wholeTips].map((t) => `${t}:${recordPath(st, k)}`), ...(added.get(`${st}#${k}`) ?? [])])]]);
            const info = await objectInfo(steps.flatMap(([, specs]) => specs));
            // Each distinct object is read (and counted) once, however many copies point at it.
            const ok = (sp) => info.get(sp)?.type === 'blob' && info.get(sp).size <= MAX_RECORD_BYTES;
            const want = [...new Set(steps.flatMap(([, specs]) => specs).filter(ok).map((sp) => info.get(sp).oid))];
            budget -= want.length;
            const objs = await reader.get(want);
            for (const [k, specs] of steps) {
              let next = null;
              const versions = new Set();
              for (const sp of specs) {
                const buf = ok(sp) ? objs.get(info.get(sp).oid) : null;
                if (!buf) continue;
                try {
                  const rec = parseStrict(buf.toString('utf8'));
                  verifyRecord(rec);
                  if (rec.stream === st && rec.seq === k && rec.prev === (k === 0 ? null : fp)) {
                    versions.add(rec.fingerprint);
                    next = next ?? rec;
                  }
                } catch {
                  // not this copy
                }
              }
              // Two valid versions of one record were published: one was rewritten. What follows
              // can't be pinned to a single chain, so the reading is incomplete (a person looks).
              if (versions.size > 1) note(`${st}#${k} was published in ${versions.size} different versions`);
              if (!next) {
                open = false;
                break;
              }
              q = k;
              fp = next.fingerprint;
            }
          }
          if (q >= 0 && (!a || q > a.seq)) heads[st] = { seq: q, fingerprint: fp };
          else if (a) heads[st] = { seq: a.seq, fingerprint: a.fingerprint };
        }
      } catch (e) {
        note(`records could not be read (${e.message.slice(0, 200)})`);
      } finally {
        reader.close();
      }
      return { heads, complete: why.length === 0, detail: why.join('; ') || null };
    },

    /** The seqs of `stream`'s records present at `commit` (a Set). */
    /**
     * Of these blob paths, the ones whose file here is byte-for-byte what `commit` holds
     * (so a check that verified `commit` need not unpack them again).
     */
    async blobsSameAs(commit, paths) {
      if (typeof commit !== 'string' || !SHA_RE.test(commit)) throw new ValidationError('blobsSameAs needs a full commit id');
      const want = new Set(paths);
      const out = new Set();
      if (!want.size) return out;
      const at = new Map();
      const dirs = [...new Set([...want].map((f) => f.slice(0, f.lastIndexOf('/'))))].filter((d) => d.startsWith('blobs/'));
      if (!dirs.length) return out;
      for (const line of await gitLines(['ls-tree', '-r', '-l', commit, '--', ...dirs], { keep: (c, l) => want.has(l.slice(l.indexOf('\t') + 1)) })) {
        const tab = line.indexOf('\t');
        const [mode, type, oid, size] = line.slice(0, tab).split(/ +/);
        if (mode === '100644' && type === 'blob') at.set(line.slice(tab + 1), { oid, size: Number(size) });
      }
      for (const [f, o] of at) {
        let bytes;
        try {
          bytes = await files.readBytes(f, { maxBytes: o.size });
        } catch {
          continue; // not provably the same (a link, too large, unreadable): verified in full
        }
        if (!bytes || bytes.length !== o.size) continue;
        const h = createHash(o.oid.length === 64 ? 'sha256' : 'sha1');
        h.update(`blob ${bytes.length}\0`);
        h.update(bytes);
        if (h.digest('hex') === o.oid) out.add(f);
      }
      return out;
    },

    async recordsAt(commit, stream) {
      if (typeof commit !== 'string' || !SHA_RE.test(commit)) throw new ValidationError('recordsAt needs a full commit id');
      if (!STREAM_RE.test(stream)) throw new ValidationError(`bad stream name: ${stream}`);
      const out = new Set();
      for (const f of await gitLines(['ls-tree', '-r', '--name-only', commit, '--', `streams/${stream}`], { keep: (c, l) => RECORD_PATH_RE.test(l) })) {
        const m = RECORD_PATH_RE.exec(f);
        if (m[1] === stream) out.add(Number(m[3]));
      }
      return out;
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

    verifyHistory: (opts) => serial(() => verifyHistory(opts)),
    exclusive,
  };
  return b;
}
