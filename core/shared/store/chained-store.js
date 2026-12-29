// The add-only store. Records live in named streams; each record is one file
// written once, at a path fixed by its stream and sequence number, and carries
// the fingerprint of the record before it. A second write to the same path is
// refused by the backend, which is what makes concurrent writers safe:
// whoever loses the race reloads and tries the next sequence number, rerunning
// its rules against the fresh state.
//
// Backend primitives (see backends.js):
//   readText(path) -> string | null          readBytes(path) -> Buffer | null
//   createExclusive(path, text) -> bool      createExclusiveBytes(path, bytes) -> bool
//   list(dir) -> string[]                    names in dir ([] if missing), temp files excluded
// Optional, for backends that publish (git):
//   writeRecord(path, text, message, { isStale }) -> bool  create + commit + publish as one step; may throw ConflictError
//   writeBlob(path, bytes) -> bool            create and queue for the next commit
//   ensurePublished(path) -> bool             is this record committed and on the remote?
//   flush(), sync(), verifyHistory()

import { gzipSync, gunzipSync } from 'node:zlib';
import { AsyncLocalStorage } from 'node:async_hooks';
import { canonicalize, parseStrict } from '../canonical-json.js';
import { isFingerprint, sha256Hex } from '../fingerprint.js';
import { sealRecord, verifyRecord, validateBody, validateWriter, STREAM_RE, REQUEST_ID_RE, isRegisteredFormat } from '../envelope.js';
import { systemClock, toIso, toDate } from '../time.js';
import { ConflictError, IntegrityError, IntegrityViolation, RejectedError, ValidationError } from '../errors.js';

const SHARD_SIZE = 1000;
const MAX_ATTEMPTS = 25;
/** How far clocks may disagree before a record is flagged (as a warning) in the chain check. */
export const CLOCK_TOLERANCE_MS = 120_000;
/** A record not published within this long of its written_at is withdrawn and rebuilt with a fresh time. */
export const PUBLISH_DEADLINE_MS = 120_000;
/** Largest blob the store will unpack (the git backend uses the same limit). */
export const MAX_BLOB_BYTES = 256 * 1024 * 1024;
/** Largest stored (compressed) blob file: gzip can make incompressible data a little larger. */
export const MAX_BLOB_GZ_BYTES = MAX_BLOB_BYTES + 1024 * 1024;

/**
 * A stored blob file is one plain gzip member, as putBlobBytes writes it: no optional header
 * fields, a trailer that matches the content's length, and never much larger than what it
 * unpacks to (deflate adds a few bytes per 16 KiB). So a few hundred KB pushed can't become
 * gigabytes on disk that unpack to almost nothing. `n` is the unpacked length.
 */
export function gzipShapeOk(gz, n) {
  return gz.length >= 18 && gz[0] === 0x1f && gz[1] === 0x8b && gz[2] === 8 && gz[3] === 0 && gz.length <= n + (n >> 10) + 1024 && gz.readUInt32LE(gz.length - 4) === n % 2 ** 32;
}
/** Largest record file (its canonical bytes). Big data goes in blobs; a record only points to it. */
export const MAX_RECORD_BYTES = 256 * 1024;

export function recordPath(stream, seq) {
  const shard = String(Math.floor(seq / SHARD_SIZE)).padStart(5, '0');
  return `streams/${stream}/${shard}/${String(seq).padStart(8, '0')}.json`;
}

export function blobPath(fp) {
  const hex = fp.slice('sha256:'.length);
  return `blobs/sha256/${hex.slice(0, 2)}/${hex}.gz`;
}

const RECORD_FILE = /^(\d{8})\.json$/;
const SHARD_DIR = /^\d{5}$/;
const BLOB_DIR = /^[0-9a-f]{2}$/;
const BLOB_FILE = /^([0-9a-f]{64})\.gz$/;
/** Files operating systems drop into folders (Finder, Explorer). Ignored by reads, reported by checks. */
const OS_JUNK = /^(\.DS_Store|Thumbs\.db|desktop\.ini|\._.*)$/;

/** Text of a record file: canonical JSON plus a newline. */
export function serializeRecord(record) {
  return `${canonicalize(record)}\n`;
}

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

/**
 * A view of one stream at a moment: the records in seq order, plus lookups.
 * Passed to append() builders so rules run against the freshest state.
 * byRequestId maps each request_id to the FIRST record that used it.
 */
export class StreamView {
  constructor(stream, records, byRequestId) {
    this.stream = stream;
    // A snapshot: callers can't disturb the store's cached state.
    this.records = Object.freeze(records.slice());
    this.byRequestId = byRequestId ? new Map(byRequestId) : indexByRequestId(records);
  }
  get head() {
    return this.records.length ? this.records[this.records.length - 1] : null;
  }
  get length() {
    return this.records.length;
  }
  find(pred) {
    return this.records.find(pred);
  }
  filter(pred) {
    return this.records.filter(pred);
  }
  ofFormat(format) {
    return this.records.filter((r) => r.format === format);
  }
}

function indexByRequestId(records) {
  const m = new Map();
  for (const r of records) if (!m.has(r.request_id)) m.set(r.request_id, r);
  return m;
}

export class ChainedStore {
  /**
   * @param {object} backend  storage primitives
   * @param {object} [opts]
   * @param {() => Date} [opts.clock]  source of written_at. Defaults to the system
   *   clock; injecting another clock is for tests only.
   * @param {boolean} [opts.strictFormats=true]  require registered body formats
   * @param {number} [opts.writeTimeoutMs=300000]  an append stops retrying after this long
   *   (REMOTE_UNAVAILABLE), so a run against a dead remote fails fast instead of hanging
   */
  constructor(backend, { clock = systemClock, strictFormats = true, name, writeTimeoutMs = 5 * 60_000 } = {}) {
    this.backend = backend;
    this.writeTimeoutMs = writeTimeoutMs;
    // The time budget of the append in progress, per async call chain (see backend.deadlineSource):
    // { ms, t0 }, where t0 is set by the first network step.
    this.deadlines = new AsyncLocalStorage();
    backend.deadlineSource?.(() => {
      const b = this.deadlines.getStore();
      if (!b) return null;
      if (b.t0 === null) b.t0 = performance.now();
      return b.t0 + b.ms;
    });
    this.clock = clock;
    this.strictFormats = strictFormats;
    this.name = name ?? backend.describe?.() ?? 'store';
    this.cache = new Map(); // stream -> { records, byRid }
    this.locks = new Map();
    // Backends that several processes may share (git) provide exclusive();
    // reads, checks and each write attempt run inside it.
    this.exclusive = backend.exclusive ?? ((fn) => fn());
  }

  // ---------- reading ----------

  /**
   * Record files of a stream. A record's path is fixed by its seq, so any
   * file that is not exactly where its name says it belongs is a stray:
   * a second copy of a seq in another shard, a record in the wrong shard,
   * or any other entry. Strays are reported, never read as records.
   * `fromShard` skips earlier shards (used when the cache already holds them).
   */
  async listSeqFiles(stream, { fromShard = 0 } = {}) {
    const files = [];
    const strays = [];
    const junk = [];
    for (const shard of await this.backend.list(`streams/${stream}`)) {
      if (OS_JUNK.test(shard)) {
        junk.push(`streams/${stream}/${shard}`);
        continue;
      }
      if (!SHARD_DIR.test(shard) || !(await this.backend.isDir(`streams/${stream}/${shard}`))) {
        strays.push({ path: `streams/${stream}/${shard}`, detail: 'unexpected entry in stream folder' });
        continue;
      }
      if (Number(shard) < fromShard) continue;
      for (const name of await this.backend.list(`streams/${stream}/${shard}`)) {
        const p = `streams/${stream}/${shard}/${name}`;
        const m = RECORD_FILE.exec(name);
        if (!m && OS_JUNK.test(name)) {
          junk.push(p);
          continue;
        }
        if (!m) {
          strays.push({ path: p, detail: 'unexpected file' });
          continue;
        }
        const seq = Number(m[1]);
        if (recordPath(stream, seq) !== p) strays.push({ path: p, seq, detail: `seq ${seq} belongs at ${recordPath(stream, seq)}` });
        else files.push({ seq, path: p });
      }
    }
    files.sort((a, b) => a.seq - b.seq);
    return { files, strays, junk };
  }

  /** Parse and verify one record file; it must be in canonical form. */
  async readRecordFile(path) {
    let bytes;
    try {
      bytes = await this.backend.readBytes(path, { maxBytes: MAX_RECORD_BYTES });
    } catch (e) {
      if (e.details?.reason === 'TOO_LARGE') throw new IntegrityViolation(`record file ${path} is larger than ${MAX_RECORD_BYTES} bytes, the most a record can be`, { reason: 'TOO_LARGE' });
      throw e;
    }
    if (bytes === null) return null;
    const text = bytes.toString('utf8');
    let record;
    try {
      record = parseStrict(text);
      verifyRecord(record);
    } catch (e) {
      if (e instanceof IntegrityViolation) {
        // A record whose fingerprint doesn't match its content was changed after sealing.
        const reason = e.details?.expected ? 'RECORD_MODIFIED' : 'UNREADABLE';
        throw new IntegrityViolation(`record file ${path}: ${e.message}`, { ...(e.details ?? {}), reason });
      }
      throw new IntegrityViolation(`record file ${path} is damaged: ${e.message}`, { reason: 'UNREADABLE' });
    }
    if (!Buffer.from(serializeRecord(record), 'utf8').equals(bytes)) {
      // The usual honest cause: a git clone made with line-ending conversion on (Git for Windows' default).
      const crlf = bytes.includes('\r\n') && Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n'), 'utf8').equals(Buffer.from(serializeRecord(record), 'utf8'));
      throw new IntegrityViolation(`record file ${path} is not in canonical form${crlf ? ': it has Windows line endings, so the checkout was cloned with line-ending conversion on; fix it with: git config core.autocrlf false && git rm -r -q --cached . && git reset -q --hard' : ''}`, { reason: 'NON_CANONICAL', ...(crlf ? { crlf: true } : {}) });
    }
    return record;
  }

  /** Names of all valid streams in the store. */
  async streams() {
    return (await this.backend.list('streams')).filter((s) => STREAM_RE.test(s)).sort();
  }

  /**
   * All records of a stream in seq order. Records are verified (fingerprint,
   * shape, canonical form, chain link) as they are read and cached; the cache
   * is only reused if the newest cached record is still on disk unchanged.
   * Throws IntegrityViolation on any problem; verifyChain() reports instead.
   */
  async read(stream, opts = {}) {
    return Object.freeze((await this.load(stream, opts)).records.slice());
  }

  load(stream, opts = {}) {
    return this.exclusive(() => this.loadUnlocked(stream, opts));
  }

  async loadUnlocked(stream, { fresh = false } = {}) {
    if (!STREAM_RE.test(stream)) throw new ValidationError(`bad stream name: ${stream}`);
    let cached = fresh ? null : this.cache.get(stream) ?? null;
    // Records at the end of the cache that are no longer on disk as cached (a
    // withdrawn unpublished record, replaced after a lost race) are dropped,
    // walking back a little way; anything deeper reloads from scratch.
    const sameOnDisk = async (r) => {
      try {
        return (await this.readRecordFile(recordPath(stream, r.seq)))?.fingerprint === r.fingerprint;
      } catch {
        return false;
      }
    };
    for (let dropped = 0; cached?.records.length; dropped++) {
      const last = cached.records[cached.records.length - 1];
      if (await sameOnDisk(last)) break;
      if (dropped >= 50) {
        cached = null;
        break;
      }
      cached.records.pop();
      if (cached.byRid.get(last.request_id) === last) {
        cached.byRid.delete(last.request_id);
        // an earlier record with the same request ID (only in a damaged stream) takes its place again
        const earlier = cached.records.find((x) => x.request_id === last.request_id);
        if (earlier) cached.byRid.set(last.request_id, earlier);
      }
    }
    const have = cached?.records.length ?? 0;
    const fromShard = Math.floor(have / SHARD_SIZE);
    const { files, strays } = await this.listSeqFiles(stream, { fromShard });
    if (strays.length) throw new IntegrityViolation(`stray files in ${stream}: ${strays.map((x) => x.path).join(', ')}`, { stream, strays, reason: 'STRAY' });
    if (cached && files.filter((f) => f.seq < have).length !== have - fromShard * SHARD_SIZE) {
      // Records we had cached are gone from the newest shard: reload from scratch.
      return this.loadUnlocked(stream, { fresh: true });
    }
    // Reuse the cached arrays (records are immutable; views are read-only by
    // contract), so an append costs the same at record 20,000 as at record 20.
    const records = cached ? cached.records : [];
    const byRid = cached ? cached.byRid : new Map();
    for (const f of files.filter((x) => x.seq >= have)) {
      if (f.seq !== records.length) throw new IntegrityViolation(`chain gap in ${stream}: expected seq ${records.length}, found ${f.seq}`, { stream, missing: records.length, reason: 'GAP' });
      const r = await this.readRecordFile(f.path);
      if (!r) throw new IntegrityViolation(`record vanished: ${f.path}`, { reason: 'GAP' });
      if (r.stream !== stream || r.seq !== f.seq) throw new IntegrityViolation(`record at ${f.path} claims ${r.stream}#${r.seq}`, { reason: 'MISPLACED' });
      const prev = records.length ? records[records.length - 1].fingerprint : null;
      if (r.prev !== prev) throw new IntegrityViolation(`chain break in ${stream} at seq ${r.seq}: prev does not match`, { stream, seq: r.seq, reason: 'BAD_PREV' });
      records.push(deepFreeze(r));
      if (!byRid.has(r.request_id)) byRid.set(r.request_id, r);
    }
    const entry = { records, byRid };
    this.cache.set(stream, entry);
    return entry;
  }

  async view(stream, opts) {
    const { records, byRid } = await this.load(stream, opts);
    return new StreamView(stream, records, byRid);
  }

  async get(stream, seq) {
    return (await this.load(stream)).records[seq] ?? null;
  }

  async head(stream) {
    const { records } = await this.load(stream);
    const h = records[records.length - 1];
    return h ? { seq: h.seq, fingerprint: h.fingerprint } : null;
  }

  /**
   * Check a stream's chain from scratch and report every problem instead of
   * throwing. `expectHead` ({seq, fingerprint}, an anchor kept outside the
   * store) also catches records removed or re-sealed at the end.
   * @returns {{ok, stream, count, head, problems: Array<{seq, kind, detail}>}}
   */
  verifyChain(stream, opts = {}) {
    return this.exclusive(() => this.verifyChainUnlocked(stream, opts));
  }

  async verifyChainUnlocked(stream, { expectHead, clockToleranceMs = CLOCK_TOLERANCE_MS, now = this.clock() } = {}) {
    const problems = [];
    let listing;
    try {
      listing = await this.listSeqFiles(stream);
    } catch (e) {
      return { ok: false, stream, count: 0, head: null, problems: [{ seq: null, kind: e.code === 'SYMLINK' ? 'symlink' : 'unreadable', detail: e.message }], warnings: [] };
    }
    const warnings = [];
    const { files, strays, junk } = listing;
    for (const j of junk) warnings.push({ seq: null, kind: 'os_junk', detail: `${j}: a file the operating system added; safe to delete` });
    for (const st of strays) problems.push({ seq: st.seq ?? null, kind: st.seq === undefined ? 'unexpected_file' : 'misplaced', detail: `${st.path}: ${st.detail}` });
    const bySeq = new Map();
    for (const f of files) {
      try {
        const r = await this.readRecordFile(f.path);
        if (r.stream !== stream || r.seq !== f.seq) problems.push({ seq: f.seq, kind: 'misplaced', detail: `file holds ${r.stream}#${r.seq}` });
        else {
          // The body is checked here and then let go: only the fields the chain checks need are
          // kept, so a long stream of large records never has to fit in memory at once.
          if (isRegisteredFormat(r.format, r.version)) {
            try {
              validateBody(r.format, r.version, r.body);
            } catch (e) {
              problems.push({ seq: r.seq, kind: 'bad_body', detail: `${r.format} v${r.version} refuses this body: ${e.message}` });
            }
          }
          bySeq.set(f.seq, { seq: r.seq, prev: r.prev, fingerprint: r.fingerprint, written_at: r.written_at, request_id: r.request_id, format: r.format, version: r.version });
        }
      } catch (e) {
        const kind = e.code === 'SYMLINK' ? 'symlink' : e.details?.reason === 'NON_CANONICAL' ? 'non_canonical' : e instanceof IntegrityViolation && /fingerprint/.test(e.message) ? 'bad_fingerprint' : 'unreadable';
        problems.push({ seq: f.seq, kind, detail: e.message });
      }
    }
    const maxSeq = files.length ? files[files.length - 1].seq : -1;
    const fileSeqs = new Set(files.map((f) => f.seq));
    // One problem per run of missing records (a stray file at a huge seq must not cost millions of entries).
    const present = [...fileSeqs].sort((a, b) => a - b);
    let expect = 0;
    for (const q of present) {
      if (q > expect) problems.push({ seq: expect, kind: 'gap', detail: q - 1 === expect ? `record ${stream}#${expect} is missing` : `records ${stream}#${expect} to #${q - 1} are missing (${q - expect})` });
      expect = q + 1;
    }
    const nowMs = toDate(now).getTime();
    // Compared with the record before it and, once per excursion, with the
    // latest time seen so far: backdating in small steps that each stay
    // within the tolerance is caught, while one record from a clock far
    // ahead does not flag every honest record after it.
    // Each record is compared with the record before it and with two
    // reference points: the latest time so far, and (while records sit behind
    // that) the latest time within that run. A run behind a reference is
    // flagged where it starts and again each time it sinks a further
    // tolerance lower, so backdating in small steps is caught, even after a
    // record from a clock far ahead, while one such record does not flag
    // every honest record after it. Records dated in the future (by `now`)
    // never become the reference.
    const secs = (ms) => `${Math.round(ms / 1000)}s`;
    const tracker = () => ({ ref: null, reportedFor: null, floor: null });
    const top = tracker();
    let inner = tracker();
    const sink = (tr, t) => {
      if (!tr.ref || t >= Date.parse(tr.ref.written_at) - clockToleranceMs) return null;
      const fresh = tr.reportedFor !== tr.ref.seq;
      if (!fresh && t >= tr.floor - clockToleranceMs) return null;
      tr.floor = fresh ? t : Math.min(tr.floor, t);
      tr.reportedFor = tr.ref.seq;
      return tr.ref;
    };
    for (const [s, r] of [...bySeq].sort((a, b) => a[0] - b[0])) {
      const p = bySeq.get(s - 1);
      if (s > 0 && p && r.prev !== p.fingerprint) problems.push({ seq: s, kind: 'bad_prev', detail: `prev of #${s} does not match the fingerprint of #${s - 1}` });
      if (s === 0 && r.prev !== null) problems.push({ seq: 0, kind: 'bad_prev', detail: 'first record must have prev null' });
      const t = Date.parse(r.written_at);
      const behindTop = top.ref && t < Date.parse(top.ref.written_at) - clockToleranceMs;
      const hitTop = sink(top, t);
      const hitInner = behindTop ? sink(inner, t) : null;
      const behindPrev = p && t < Date.parse(p.written_at) - clockToleranceMs;
      const ref = hitTop ?? hitInner ?? (behindPrev ? p : null);
      if (ref) {
        warnings.push({ seq: s, kind: 'time_backwards', detail: `#${s} is dated ${r.written_at}, ${secs(Date.parse(ref.written_at) - t)} earlier than #${ref.seq} (${ref.written_at}); tolerance ${clockToleranceMs / 1000}s: one of the writers' clocks was wrong, or a record was backdated` });
      }
      const future = t > nowMs + clockToleranceMs;
      if (!future) {
        if (!top.ref || t > Date.parse(top.ref.written_at)) {
          top.ref = r;
          inner = tracker(); // a new high: no run behind it yet
        } else if (behindTop && (!inner.ref || t > Date.parse(inner.ref.written_at))) {
          inner.ref = r;
        }
      }
      if (Date.parse(r.written_at) > nowMs + clockToleranceMs) {
        warnings.push({ seq: s, kind: 'time_future', detail: `#${s} is dated ${r.written_at}, later than now (${toIso(nowMs)})` });
      }
    }
    const seen = new Map();
    for (const r of [...bySeq.values()].sort((a, b) => a.seq - b.seq)) {
      if (seen.has(r.request_id)) problems.push({ seq: r.seq, kind: 'duplicate_request', detail: `request_id also used by #${seen.get(r.request_id)}` });
      else seen.set(r.request_id, r.seq);
      // The format's own rules were applied as each record was read (formats this process doesn't know are skipped).
      if (!isRegisteredFormat(r.format, r.version) && this.strictFormats) {
        // The tools write only registered formats, so this record came in by hand (or this
        // checker didn't load the project's format modules): a person should look.
        warnings.push({ seq: r.seq, kind: 'unregistered_format', detail: `${r.format} v${r.version} is not a registered format, so its body was not checked; the tools never write one (or this checker did not load the project's formats)` });
      }
    }
    const headRec = bySeq.get(maxSeq);
    const head = headRec ? { seq: headRec.seq, fingerprint: headRec.fingerprint } : null;
    if (expectHead) {
      const at = bySeq.get(expectHead.seq);
      if (!at) problems.push({ seq: expectHead.seq, kind: 'truncated', detail: `anchored record #${expectHead.seq} is missing (stream ends at ${maxSeq})` });
      else if (at.fingerprint !== expectHead.fingerprint) problems.push({ seq: expectHead.seq, kind: 'head_mismatch', detail: 'record differs from the anchored head' });
    }
    const order = (a, b) => (a.seq ?? -1) - (b.seq ?? -1) || a.kind.localeCompare(b.kind);
    problems.sort(order);
    warnings.sort(order);
    return { ok: problems.length === 0, stream, count: files.length, head, problems, warnings };
  }

  /** Heads of every stream, to keep OUTSIDE the store as anchors. */
  async anchors() {
    const out = {};
    for (const s of await this.streams()) {
      const h = await this.head(s);
      if (h) out[s] = h;
    }
    return out;
  }

  /**
   * Full integrity check: every stream's chain against anchors kept outside
   * the store, stray entries in streams/ and blobs/, and the backend's own
   * history check (git: every stored file added once and never changed,
   * no merge commits, complete checkout). Never throws for a finding.
   * `historyFrom` (git): a commit an earlier passing check verified; history
   * up to it is not scanned again (it must still be in this history), and
   * `history.head` is the commit now verified (null if anything is wrong).
   * @returns {Promise<{ok, streams, history, problems, warnings}>}
   */
  verifyAll(opts = {}) {
    return this.exclusive(() => this.verifyAllUnlocked(opts));
  }

  async verifyAllUnlocked({ anchors, now, historyFrom = null } = {}) {
    const problems = [];
    const warnings = [];
    if (!anchors || !Object.keys(anchors).length) {
      warnings.push({ kind: 'no_anchors', detail: 'no anchors given: records removed or re-sealed at the end of a stream can only be caught by the history check' });
    }
    let entries = [];
    try {
      // A file where the streams folder belongs would hide every stream from the listing.
      if ((await this.backend.exists('streams')) && !(await this.backend.isDir('streams'))) problems.push({ kind: 'unexpected_file', detail: 'streams is a file, not a folder' });
      else entries = await this.backend.list('streams');
    } catch (e) {
      problems.push({ kind: e.code === 'SYMLINK' ? 'symlink' : 'unreadable', detail: e.message });
    }
    const valid = [];
    for (const e of entries) {
      let isDir = false;
      try {
        isDir = await this.backend.isDir(`streams/${e}`);
      } catch (err) {
        problems.push({ kind: err.code === 'SYMLINK' ? 'symlink' : 'unreadable', detail: `streams/${e}: ${err.message}` });
        continue;
      }
      if (STREAM_RE.test(e) && isDir) valid.push(e);
      else if (OS_JUNK.test(e)) warnings.push({ kind: 'os_junk', detail: `streams/${e}: a file the operating system added; safe to delete` });
      else problems.push({ kind: 'unexpected_file', detail: `streams/${e}` });
    }
    if (anchors && Object.keys(anchors).length) {
      for (const e of valid) if (!Object.hasOwn(anchors, e)) warnings.push({ kind: 'new_stream', detail: `stream ${e} is not in the anchors: check it was created by the tools` });
    }
    const names = new Set([...valid, ...Object.keys(anchors ?? {})]);
    const streams = [];
    for (const s of [...names].sort()) streams.push(await this.verifyChainUnlocked(s, { expectHead: anchors && Object.hasOwn(anchors, s) ? anchors[s] : undefined, now }));
    for (const v of streams) {
      for (const p of v.problems) problems.push({ stream: v.stream, ...p });
      for (const w of v.warnings) warnings.push({ stream: v.stream, ...w });
    }
    try {
      const blobsDirOk = async (p) => {
        if (!(await this.backend.exists(p))) return false;
        if (await this.backend.isDir(p)) return true;
        problems.push({ kind: 'unexpected_file', detail: `${p} is not a folder` });
        return false;
      };
      if (await blobsDirOk('blobs')) for (const d of await this.backend.list('blobs')) {
        if (d === 'sha256') continue;
        if (OS_JUNK.test(d)) warnings.push({ kind: 'os_junk', detail: `blobs/${d}` });
        else problems.push({ kind: 'unexpected_file', detail: `blobs/${d}` });
      }
      for (const d of (await blobsDirOk('blobs/sha256')) ? await this.backend.list('blobs/sha256') : []) {
        if (OS_JUNK.test(d)) {
          warnings.push({ kind: 'os_junk', detail: `blobs/sha256/${d}` });
          continue;
        }
        if (BLOB_DIR.test(d) && !(await this.backend.isDir(`blobs/sha256/${d}`))) {
          problems.push({ kind: 'unexpected_file', detail: `blobs/sha256/${d} is not a folder` });
          continue;
        }
        if (!BLOB_DIR.test(d)) {
          problems.push({ kind: 'unexpected_file', detail: `blobs/sha256/${d}` });
          continue;
        }
        const listed = await this.backend.list(`blobs/sha256/${d}`);
        // Blobs unchanged since the last fully verified commit were unpacked and hashed then.
        const same = historyFrom && this.backend.blobsSameAs ? await this.backend.blobsSameAs(historyFrom, listed.filter((f) => BLOB_FILE.test(f)).map((f) => `blobs/sha256/${d}/${f}`)) : new Set();
        for (const f of listed) {
          const m = BLOB_FILE.exec(f);
          if (!m && OS_JUNK.test(f)) warnings.push({ kind: 'os_junk', detail: `blobs/sha256/${d}/${f}` });
          else if (!m || m[1].slice(0, 2) !== d) problems.push({ kind: 'unexpected_file', detail: `blobs/sha256/${d}/${f}` });
          else if (!same.has(`blobs/sha256/${d}/${f}`)) {
            try {
              await this.getBlobBytes(`sha256:${m[1]}`, { strict: true });
            } catch (e) {
              problems.push({ kind: 'bad_blob', detail: e.message });
            }
          }
        }
      }
    } catch (e) {
      problems.push({ kind: e.code === 'SYMLINK' ? 'symlink' : 'unreadable', detail: e.message });
    }
    const history = this.backend.verifyHistory ? await this.backend.verifyHistory({ from: historyFrom }) : null;
    // One at a time: a spread of a very long list would overflow the stack.
    for (const x of history?.problems ?? []) problems.push(x);
    for (const x of history?.warnings ?? []) warnings.push(x);
    return { ok: problems.length === 0, streams, history, problems, warnings };
  }

  // ---------- writing ----------

  async withLock(stream, fn) {
    const prev = this.locks.get(stream) ?? Promise.resolve();
    let release;
    const mine = new Promise((r) => (release = r));
    this.locks.set(stream, prev.then(() => mine));
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(stream) === mine) this.locks.delete(stream);
    }
  }

  async isPublished(path, text) {
    return this.backend.ensurePublished ? this.backend.ensurePublished(path, text) : true;
  }

  /**
   * Append one record to a stream.
   *
   * `build(view)` gets the current StreamView and returns
   * `{ format, version, body, writer, request_id? }`, or throws a
   * RejectedError/ValidationError to refuse the write. It may run more than
   * once: after a lost race the store reloads and calls it again, so every
   * rule is checked against the state the record joins. written_at always
   * comes from the store's clock.
   *
   * If the request_id already exists, nothing is written and the saved
   * record is returned with created=false, once that exact record is
   * confirmed published. `build` is still called once more on such a retry,
   * only to compute `mismatch` and `foreign`: keep builders free of side effects.
   * `mismatch` then says whether the retry's format, version or body
   * differed from what was saved (null if the builder refused on retry);
   * `foreign` whether the saved record names a different writer (kind or id),
   * i.e. someone else took this request ID first (an alarm, not a retry).
   *
   * Clocks are not compared at write time (a writer can't know whose clock
   * is wrong); verifyChain flags records out of time order and records
   * dated in the future, permanently in the chain.
   *
   * @param {object} [opts]
   * @param {string} [opts.requestId]
   * @returns {Promise<{record: object, created: boolean, mismatch: boolean|null, foreign: boolean|null}>}
   */
  async append(stream, build, { requestId } = {}) {
    if (!STREAM_RE.test(stream)) throw new ValidationError(`bad stream name: ${stream}`);
    if (requestId !== undefined && (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId))) throw new ValidationError('requestId must be 1-200 printable ASCII characters');
    return this.withLock(stream, async () => {
      let lastErr;
      // The time limit starts with this append's first network step, so waiting
      // behind other writes in this process doesn't use it up.
      const budget = { ms: this.writeTimeoutMs, t0: null };
      // Records this call sealed: if one of them is found already saved (a push that
      // timed out but landed), it is this call's own write, not someone else's.
      const mine = new Set();
      return this.deadlines.run(budget, async () => {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        if (attempt > 0 && budget.t0 !== null && performance.now() - budget.t0 > budget.ms) {
          throw new IntegrityError('REMOTE_UNAVAILABLE', `gave up on ${stream} after ${Math.round((performance.now() - budget.t0) / 1000)}s (${attempt} attempts): ${lastErr?.message ?? 'unknown'}; retrying later with the same requestId is safe`);
        }
        if (attempt > 0) {
          // The cache stays: loading checks its newest records against the disk and drops any that were withdrawn.
          await this.backend.sync?.();
        }
        const outcome = await this.exclusive(() => this.attemptAppend(stream, build, requestId, mine));
        if (outcome.done) return outcome.result;
        lastErr = outcome.err;
        await jitter(attempt);
      }
      throw new IntegrityError('RETRIES_EXHAUSTED', `could not append to ${stream} after ${MAX_ATTEMPTS} attempts: ${lastErr?.message ?? 'unknown'}`);
      });
    });
  }

  /** One append attempt: {done, result} or {done:false, err} to retry. */
  async attemptAppend(stream, build, requestId, mine = new Set()) {
    const { records, byRid } = await this.loadUnlocked(stream);
    const view = new StreamView(stream, records, byRid);
    let spec = null;
    let existing = requestId ? view.byRequestId.get(requestId) : undefined;
    if (!existing) {
      spec = await build(view);
      const rid = spec.request_id ?? requestId;
      if (!rid) throw new ValidationError('a request_id is required');
      if (typeof rid !== 'string' || !REQUEST_ID_RE.test(rid)) throw new ValidationError('request_id must be 1-200 printable ASCII characters');
      if (requestId && rid !== requestId) throw new ValidationError('request_id in record differs from opts.requestId');
      spec = { ...spec, request_id: rid };
      existing = view.byRequestId.get(rid);
    }
    if (existing) {
      let published;
      try {
        published = await this.isPublished(recordPath(stream, existing.seq), serializeRecord(existing));
      } catch (e) {
        if (!(e instanceof ConflictError)) throw e;
        return { done: false, err: e };
      }
      if (!published) return { done: false, err: new ConflictError(`${stream}#${existing.seq} is not published yet`) };
      if (!spec) {
        try {
          spec = await build(view);
        } catch {
          spec = null;
        }
      }
      // `foreign`: the saved record claims a different writer than this call's builder,
      // so it is not this caller's earlier write (someone used its request ID first).
      // This call's own record, published by a push that timed out here but landed.
      if (mine.has(existing.fingerprint)) return { done: true, result: { record: existing, created: true, mismatch: false, foreign: false, landed_late: true } };
      return { done: true, result: { record: existing, created: false, mismatch: spec ? differs(existing, spec) : null, foreign: spec ? !sameWriter(existing.writer, spec.writer) : null } };
    }
    if ('written_at' in spec) throw new ValidationError('written_at is set by the store, not the caller');
    // Take a plain snapshot of the body and writer first, then validate and seal
    // that snapshot, so what is checked is exactly what is stored (no getters,
    // proxies or undefined values).
    let body;
    let writer;
    try {
      body = parseStrict(canonicalize(spec.body));
      writer = parseStrict(canonicalize(spec.writer));
    } catch (e) {
      throw new ValidationError(`record body is not plain JSON: ${e.message}`);
    }
    validateWriter(writer);
    if (this.strictFormats || isRegisteredFormat(spec.format, spec.version)) validateBody(spec.format, spec.version, body);
    const head = view.head;
    const now = this.clock();
    const record = sealRecord({
      format: spec.format,
      version: spec.version,
      stream,
      seq: head ? head.seq + 1 : 0,
      prev: head ? head.fingerprint : null,
      request_id: spec.request_id,
      written_at: toIso(now),
      writer,
      body,
    });
    const path = recordPath(stream, record.seq);
    // The exact bytes to be stored must read back (e.g. not nested too deep), or the stream would become unreadable.
    const text = readableText(serializeRecord(record));
    mine.add(record.fingerprint);
    let created;
    try {
      created = this.backend.writeRecord
        ? await this.backend.writeRecord(path, text, `${stream}#${record.seq} ${record.format} (${record.request_id})`, {
            // Not published within this long of its written_at: withdrawn and rebuilt with a fresh time.
            isStale: () => new Date(this.clock()).getTime() - new Date(now).getTime() > PUBLISH_DEADLINE_MS,
          })
        : await this.backend.createExclusive(path, text);
    } catch (e) {
      if (!(e instanceof ConflictError)) throw e;
      return { done: false, err: e };
    }
    if (!created) return { done: false, err: new ConflictError(`${stream}#${record.seq} was taken by another writer`) };
    const entry = this.cache.get(stream);
    if (entry && entry.records.length === record.seq) {
      entry.records.push(deepFreeze(record));
      if (!entry.byRid.has(record.request_id)) entry.byRid.set(record.request_id, record);
    }
    return { done: true, result: { record, created: true, mismatch: false, foreign: false } };
  }

  /**
   * Start a restore of exported records (exact copies, in seq order).
   * Records are created only in streams that were empty (or absent) when
   * the restore began, or in a stream whose existing records have all
   * matched the export byte for byte, in order from #0: that is how an
   * interrupted restore resumes (restore the same export again, into the
   * same store). Such a stream can be extended past its old head, so the
   * anchor check judges the new records like any others (late_publish).
   * Records must come in seq order with valid fingerprints, registered
   * formats and unique request IDs; records with clock warnings are restored
   * exactly as they are (the warnings stay). Restoring the same export again
   * changes nothing ('exists'). `acceptedDuplicates` ([{ stream, seq }],
   * from the anchors file) lets through the reused request IDs and refused
   * bodies a person accepted (the format must still be registered); the
   * earlier record keeps the request ID.
   */
  async beginRestore({ acceptedDuplicates = [] } = {}) {
    if (!Array.isArray(acceptedDuplicates) || acceptedDuplicates.some((d) => !d || !STREAM_RE.test(d.stream) || !Number.isInteger(d.seq) || d.seq < 0)) throw new ValidationError('acceptedDuplicates must be [{stream, seq}]');
    const okDup = new Set(acceptedDuplicates.map((d) => `${d.stream}#${d.seq}`));
    if (acceptedDuplicates.length) this.backend.acceptDuplicates?.(acceptedDuplicates);
    // A stream that already has records can be continued only once every one of them
    // has matched the export byte for byte, in order from #0 (resuming an interrupted restore).
    const matched = new Map();
    const emptyAtStart = new Set();
    await this.exclusive(async () => {
      for (const s of await this.streams()) if ((await this.listSeqFiles(s)).files.length === 0) emptyAtStart.add(s);
    });
    const existingAtStart = new Set(await this.streams());
    const importRecord = async (record) => {
      verifyRecord(record);
      // An accepted record skips only its body check: its format must still be one this store knows.
      if (okDup.has(`${record.stream}#${record.seq}`)) {
        if (this.strictFormats && !isRegisteredFormat(record.format, record.version)) throw new ValidationError(`${record.stream}#${record.seq}: format ${record.format}@${record.version} is not registered`);
      } else if (this.strictFormats || isRegisteredFormat(record.format, record.version)) validateBody(record.format, record.version, record.body);
      // Clock problems are restored as they are; the chain check shows them as warnings, as it did before.
      readableText(serializeRecord(record));
      return this.withLock(record.stream, () =>
        this.exclusive(async () => {
          const path = recordPath(record.stream, record.seq);
          let onDisk;
          try {
            onDisk = await this.readRecordFile(path);
          } catch (e) {
            throw new RejectedError('IMPORT_CONFLICT', `${record.stream}#${record.seq} on disk is damaged: ${e.message}`);
          }
          if (onDisk) {
            if (onDisk.fingerprint !== record.fingerprint) throw new RejectedError('IMPORT_CONFLICT', `${record.stream}#${record.seq} already holds a different record`);
            // A copy left by a failed push is not restored until it is on the remote.
            if (!(await this.isPublished(path, serializeRecord(onDisk)))) throw new ConflictError(`${record.stream}#${record.seq} is in this checkout but not yet published; run sync and restore again`);
            if ((matched.get(record.stream) ?? 0) === record.seq) matched.set(record.stream, record.seq + 1);
            return 'exists';
          }
          const resumed = matched.has(record.stream) && matched.get(record.stream) === record.seq;
          if (existingAtStart.has(record.stream) && !emptyAtStart.has(record.stream) && !resumed) {
            throw new RejectedError('RESTORE_NONEMPTY', `${record.stream} already had records when this restore began; restore only into an empty store, or resume by restoring the same export again from #0 (records already there must match it exactly)`);
          }
          // The cached stream (its newest records re-checked against the disk) plus its request-ID map,
          // so each import costs the same at record 20,000 as at record 20.
          const entry = await this.loadUnlocked(record.stream);
          const records = entry.records;
          if (records.length !== record.seq) throw new RejectedError('IMPORT_ORDER', `${record.stream}: next seq is ${records.length}, got ${record.seq}`);
          const prev = records.length ? records[records.length - 1] : null;
          if (record.prev !== (prev ? prev.fingerprint : null)) throw new RejectedError('IMPORT_CHAIN', `${record.stream}#${record.seq}: prev does not match the store`);
          if (entry.byRid.has(record.request_id) && !okDup.has(`${record.stream}#${record.seq}`)) throw new RejectedError('IMPORT_DUPLICATE_REQUEST', `${record.stream}#${record.seq}: request_id already used (if a person accepted it, pass the anchors file's accepted_duplicates to beginRestore)`);
          const text = serializeRecord(record);
          const created = this.backend.writeRecord ? await this.backend.writeRecord(path, text, `restore ${record.stream}#${record.seq}`) : await this.backend.createExclusive(path, text);
          if (!created) throw new ConflictError(`${record.stream}#${record.seq} appeared during restore`);
          emptyAtStart.add(record.stream);
          const saved = deepFreeze(parseStrict(text));
          entry.records.push(saved);
          if (!entry.byRid.has(saved.request_id)) entry.byRid.set(saved.request_id, saved);
          this.cache.set(record.stream, entry);
          return 'created';
        }),
      );
    };
    return { importRecord };
  }

  // ---------- blobs (content-addressed, not chained) ----------

  /**
   * Save raw bytes or text; returns 'sha256:<hex>' of exactly those bytes.
   * Saving the same content twice is a no-op.
   */
  async putBlobBytes(data) {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    const fp = `sha256:${sha256Hex(bytes)}`;
    const path = blobPath(fp);
    if (bytes.length > MAX_BLOB_BYTES) throw new ValidationError(`blob is ${bytes.length} bytes; the limit is ${MAX_BLOB_BYTES}`);
    const gz = gzipSync(bytes);
    if (gz.length > MAX_BLOB_GZ_BYTES) throw new ValidationError(`blob compresses to ${gz.length} bytes; the limit is ${MAX_BLOB_GZ_BYTES}`);
    gz[9] = 255; // gzip header "OS" byte: fixed, so every platform writes the same bytes
    const created = this.backend.writeBlob ? await this.backend.writeBlob(path, gz) : await this.backend.createExclusiveBytes(path, gz);
    if (!created) await this.getBlobBytes(fp); // already there: make sure it is intact (throws if not)
    return fp;
  }

  /** Save a JSON value as canonical JSON; returns fingerprint(value). */
  async putBlob(value) {
    return this.putBlobBytes(canonicalize(value));
  }

  /** Raw bytes of a blob, verified against its fingerprint; null if absent. */
  async getBlobBytes(fp, { strict = false } = {}) {
    if (!isFingerprint(fp)) throw new ValidationError(`bad fingerprint: ${fp}`);
    let gz;
    try {
      gz = await this.backend.readBytes(blobPath(fp), { maxBytes: MAX_BLOB_GZ_BYTES });
    } catch (e) {
      if (e.details?.reason === 'TOO_LARGE') throw new IntegrityViolation(`blob ${fp} is too large`);
      throw e;
    }
    if (gz === null) return null;
    let bytes;
    try {
      bytes = gunzipSync(gz, { maxOutputLength: MAX_BLOB_BYTES });
    } catch (e) {
      throw new IntegrityViolation(`blob ${fp} is damaged or too large: ${e.message}`);
    }
    if (`sha256:${sha256Hex(bytes)}` !== fp) throw new IntegrityViolation(`blob ${fp} does not match its fingerprint`);
    // (Checks also want the file itself to be plain gzip, as the push gate does.)
    if (strict && !gzipShapeOk(gz, bytes.length)) throw new IntegrityViolation(`blob ${fp} holds the right content but its file is not plain gzip (extra header fields, a second member, or padding)`);
    return bytes;
  }

  async getBlobText(fp) {
    const b = await this.getBlobBytes(fp);
    return b === null ? null : b.toString('utf8');
  }

  /** A JSON blob parsed strictly; null if absent. */
  async getBlob(fp) {
    const t = await this.getBlobText(fp);
    return t === null ? null : parseStrict(t);
  }

  async hasBlob(fp) {
    if (!isFingerprint(fp)) throw new ValidationError(`bad fingerprint: ${fp}`);
    const path = blobPath(fp);
    if (this.backend.exists && this.backend.isDir) {
      // Presence only: no need to read the bytes.
      return (await this.backend.exists(path)) && !(await this.backend.isDir(path));
    }
    try {
      // Bounded read: presence only, so an oversized file still counts as present.
      return (await this.backend.readBytes(path, { maxBytes: MAX_BLOB_GZ_BYTES })) !== null;
    } catch (e) {
      if (e.details?.reason === 'TOO_LARGE') return true;
      throw e;
    }
  }

  /** Every blob fingerprint in the store. */
  async listBlobs() {
    const out = [];
    for (const d of await this.backend.list('blobs/sha256')) {
      for (const name of await this.backend.list(`blobs/sha256/${d}`)) {
        const m = BLOB_FILE.exec(name);
        if (m) out.push(`sha256:${m[1]}`);
      }
    }
    return out.sort();
  }

  /** Number of local commits not yet published (git backend); 0 elsewhere. */
  async unpublished() {
    return this.backend.unpublished ? this.backend.unpublished() : 0;
  }

  /** Publish anything written but not yet pushed (git backend); no-op elsewhere. */
  async flush() {
    await this.backend.flush?.();
  }

  /**
   * Pull outside changes (git backend); no-op elsewhere. `timeoutMs` limits its network
   * steps together (REMOTE_UNAVAILABLE after that), for a caller that has a reader waiting.
   */
  async sync({ timeoutMs } = {}) {
    if (timeoutMs !== undefined && !(Number.isFinite(timeoutMs) && timeoutMs > 0)) throw new ValidationError('timeoutMs must be a positive number of milliseconds');
    const run = async () => this.backend.sync?.();
    await (timeoutMs === undefined ? run() : this.deadlines.run({ ms: timeoutMs, t0: null }, run));
    this.cache.clear();
  }
}

/** Refuse a record text that would not read back. */
function readableText(text) {
  const n = Buffer.byteLength(text, 'utf8');
  if (n > MAX_RECORD_BYTES) throw new ValidationError(`the record is ${n} bytes; records are at most ${MAX_RECORD_BYTES} bytes (put large data in a blob with putBlob and keep its fingerprint in the record)`);
  try {
    parseStrict(text);
  } catch (e) {
    throw new ValidationError(`the record could not be read back once stored: ${e.message}`);
  }
  return text;
}

function sameWriter(a, b) {
  return !!a && !!b && typeof b === 'object' && a.kind === b.kind && a.id === b.id;
}

function differs(record, spec) {
  return record.format !== spec.format || record.version !== spec.version || canonicalize(record.body) !== canonicalize(spec.body);
}

function jitter(attempt) {
  const ms = Math.min(2000, 20 * 2 ** Math.min(attempt, 6)) * Math.random();
  return new Promise((r) => setTimeout(r, ms));
}
