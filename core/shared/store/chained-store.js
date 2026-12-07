// The add-only store. Records live in named streams; each record is one file
// written once, at a path fixed by its stream and sequence number, and carries
// the fingerprint of the record before it. A second write to the same path is
// refused by the backend, which is what makes concurrent writers safe:
// whoever loses the race reloads and tries the next sequence number, rerunning
// its rules against the fresh state.
//
// Backends provide a handful of primitives (see ./backends.md):
//   readText(path) -> string | null
//   createExclusive(path, text) -> true if created, false if it already existed
//   list(dir) -> string[] (names in dir, [] if missing)
//   readBytes(path) / createExclusiveBytes(path, bytes)   (blobs)
//   commit?(paths, message)   persist a write (git); may throw ConflictError
//   sync?()                   pull outside changes (git)
//   flush?()                  make sure earlier commits are published (git)

import { gzipSync, gunzipSync } from 'node:zlib';
import { canonicalize, parseStrict } from '../canonical-json.js';
import { fingerprintText, isFingerprint, sha256Hex } from '../fingerprint.js';
import { sealRecord, verifyRecord, validateBody, validateWriter, STREAM_RE, REQUEST_ID_RE, isRegisteredFormat } from '../envelope.js';
import { systemClock, toIso } from '../time.js';
import { ConflictError, IntegrityViolation, RejectedError, ValidationError } from '../errors.js';

const SHARD_SIZE = 1000;
const MAX_ATTEMPTS = 25;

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
 */
export class StreamView {
  constructor(stream, records) {
    this.stream = stream;
    this.records = records;
    this.byRequestId = new Map();
    for (const r of records) this.byRequestId.set(r.request_id, r);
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

export class ChainedStore {
  /**
   * @param {object} backend  storage primitives
   * @param {object} [opts]
   * @param {() => Date} [opts.clock]  source of written_at; injected in tests
   * @param {boolean} [opts.strictFormats=true]  require registered body formats
   */
  constructor(backend, { clock = systemClock, strictFormats = true, name } = {}) {
    this.backend = backend;
    this.clock = clock;
    this.strictFormats = strictFormats;
    this.name = name ?? backend.describe?.() ?? 'store';
    this.cache = new Map(); // stream -> records[] (verified)
    this.locks = new Map(); // stream -> promise chain (in-process ordering only)
  }

  // ---------- reading ----------

  async listSeqFiles(stream) {
    const out = [];
    const shards = (await this.backend.list(`streams/${stream}`)).filter((d) => SHARD_DIR.test(d)).sort();
    for (const shard of shards) {
      for (const name of await this.backend.list(`streams/${stream}/${shard}`)) {
        const m = RECORD_FILE.exec(name);
        if (m) out.push({ seq: Number(m[1]), path: `streams/${stream}/${shard}/${name}` });
      }
    }
    out.sort((a, b) => a.seq - b.seq);
    return out;
  }

  async readRecordFile(path) {
    const text = await this.backend.readText(path);
    if (text === null) return null;
    const record = parseStrict(text);
    verifyRecord(record);
    return record;
  }

  /** Names of all streams in the store. */
  async streams() {
    return (await this.backend.list('streams')).filter((s) => STREAM_RE.test(s)).sort();
  }

  /**
   * All records of a stream in seq order. Records are verified (fingerprint,
   * shape) as they are read and cached; they are immutable, so the cache only
   * ever grows. Throws IntegrityViolation if a file is unreadable or the
   * chain is broken; use verifyChain() for a report instead of an exception.
   */
  async read(stream, { fresh = false } = {}) {
    if (!STREAM_RE.test(stream)) throw new ValidationError(`bad stream name: ${stream}`);
    let records = fresh ? [] : this.cache.get(stream) ?? [];
    const files = await this.listSeqFiles(stream);
    if (files.length < records.length) {
      // Files disappeared (outside change or a reset after a lost race).
      records = [];
    }
    const next = records.slice();
    for (const f of files.slice(next.length)) {
      if (f.seq !== next.length) throw new IntegrityViolation(`chain gap in ${stream}: expected seq ${next.length}, found ${f.seq}`, { stream, missing: next.length });
      const r = await this.readRecordFile(f.path);
      if (!r) throw new IntegrityViolation(`record vanished: ${f.path}`);
      if (r.stream !== stream || r.seq !== f.seq) throw new IntegrityViolation(`record at ${f.path} claims ${r.stream}#${r.seq}`);
      const prev = next.length ? next[next.length - 1].fingerprint : null;
      if (r.prev !== prev) throw new IntegrityViolation(`chain break in ${stream} at seq ${r.seq}: prev does not match`, { stream, seq: r.seq });
      next.push(deepFreeze(r));
    }
    this.cache.set(stream, next);
    return next;
  }

  async view(stream, opts) {
    return new StreamView(stream, await this.read(stream, opts));
  }

  async get(stream, seq) {
    const records = await this.read(stream);
    return records[seq] ?? null;
  }

  async head(stream) {
    const records = await this.read(stream);
    const h = records[records.length - 1];
    return h ? { seq: h.seq, fingerprint: h.fingerprint } : null;
  }

  /**
   * Check a stream's chain from scratch and report every problem instead of
   * throwing. `expectHead` ({seq, fingerprint}, e.g. from an export manifest
   * or an earlier report) also catches records removed from the end.
   * @returns {{ok, stream, count, head, problems: Array<{seq, kind, detail}>}}
   */
  async verifyChain(stream, { expectHead } = {}) {
    const problems = [];
    const files = await this.listSeqFiles(stream);
    const bySeq = new Map();
    for (const f of files) {
      try {
        const r = await this.readRecordFile(f.path);
        if (r.stream !== stream || r.seq !== f.seq) problems.push({ seq: f.seq, kind: 'misplaced', detail: `file holds ${r.stream}#${r.seq}` });
        else bySeq.set(f.seq, r);
      } catch (e) {
        problems.push({ seq: f.seq, kind: e instanceof IntegrityViolation && /fingerprint/.test(e.message) ? 'bad_fingerprint' : 'unreadable', detail: e.message });
      }
    }
    const maxSeq = files.length ? files[files.length - 1].seq : -1;
    const fileSeqs = new Set(files.map((f) => f.seq));
    for (let s = 0; s <= maxSeq; s++) {
      if (!fileSeqs.has(s)) problems.push({ seq: s, kind: 'gap', detail: `record ${stream}#${s} is missing` });
    }
    for (let s = 1; s <= maxSeq; s++) {
      const r = bySeq.get(s);
      const p = bySeq.get(s - 1);
      if (r && p && r.prev !== p.fingerprint) problems.push({ seq: s, kind: 'bad_prev', detail: `prev of #${s} does not match the fingerprint of #${s - 1}` });
    }
    const r0 = bySeq.get(0);
    if (r0 && r0.prev !== null) problems.push({ seq: 0, kind: 'bad_prev', detail: 'first record must have prev null' });
    const seen = new Map();
    for (const r of bySeq.values()) {
      if (seen.has(r.request_id)) problems.push({ seq: r.seq, kind: 'duplicate_request', detail: `request_id also used by #${seen.get(r.request_id)}` });
      else seen.set(r.request_id, r.seq);
    }
    const headRec = bySeq.get(maxSeq);
    const head = headRec ? { seq: headRec.seq, fingerprint: headRec.fingerprint } : null;
    if (expectHead) {
      const at = bySeq.get(expectHead.seq);
      if (!at) problems.push({ seq: expectHead.seq, kind: 'truncated', detail: `expected record #${expectHead.seq} is missing (stream ends at ${maxSeq})` });
      else if (at.fingerprint !== expectHead.fingerprint) problems.push({ seq: expectHead.seq, kind: 'head_mismatch', detail: 'record differs from the expected head' });
    }
    problems.sort((a, b) => a.seq - b.seq || a.kind.localeCompare(b.kind));
    return { ok: problems.length === 0, stream, count: files.length, head, problems };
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

  /**
   * Append one record to a stream.
   *
   * `build(view)` is called with the current StreamView and returns
   * `{ format, version, body, writer, request_id }`, or throws a
   * RejectedError/ValidationError to refuse the write. It may be called
   * more than once: after a lost race the store reloads and calls it again,
   * so every rule it checks is checked against the state the record joins.
   *
   * If a record with the same request_id already exists, nothing is written
   * and that record is returned with created=false (a retry is safe).
   * If `requestId` is given in opts, the existing-record check happens
   * before build() runs.
   *
   * @returns {Promise<{record: object, created: boolean}>}
   */
  async append(stream, build, { requestId } = {}) {
    if (!STREAM_RE.test(stream)) throw new ValidationError(`bad stream name: ${stream}`);
    if (requestId !== undefined && (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId))) throw new ValidationError('requestId must be 1-200 printable ASCII characters');
    return this.withLock(stream, async () => {
      let lastErr;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        if (attempt > 0) await this.backend.sync?.();
        const view = await this.view(stream);
        if (requestId && view.byRequestId.has(requestId)) {
          await this.backend.flush?.();
          return { record: view.byRequestId.get(requestId), created: false };
        }
        const spec = await build(view);
        const rid = spec.request_id ?? requestId;
        if (!rid) throw new ValidationError('a request_id is required');
        if (requestId && rid !== requestId) throw new ValidationError('request_id in record differs from opts.requestId');
        if (view.byRequestId.has(rid)) {
          await this.backend.flush?.();
          return { record: view.byRequestId.get(rid), created: false };
        }
        validateWriter(spec.writer);
        if (this.strictFormats || isRegisteredFormat(spec.format, spec.version)) validateBody(spec.format, spec.version, spec.body);
        const head = view.head;
        const record = sealRecord({
          format: spec.format,
          version: spec.version,
          stream,
          seq: head ? head.seq + 1 : 0,
          prev: head ? head.fingerprint : null,
          request_id: rid,
          written_at: toIso(spec.written_at ?? this.clock()),
          writer: spec.writer,
          body: spec.body,
        });
        const path = recordPath(stream, record.seq);
        const created = await this.backend.createExclusive(path, serializeRecord(record));
        if (!created) {
          lastErr = new ConflictError(`${stream}#${record.seq} was taken by another writer`);
          this.cache.delete(stream);
          await jitter(attempt);
          continue;
        }
        try {
          await this.backend.commit?.([path], `${stream}#${record.seq} ${record.format} (${rid})`);
        } catch (e) {
          if (e instanceof ConflictError) {
            lastErr = e;
            this.cache.delete(stream);
            await jitter(attempt);
            continue;
          }
          throw e;
        }
        const records = this.cache.get(stream);
        if (records && records.length === record.seq) records.push(deepFreeze(record));
        return { record, created: true };
      }
      throw new IntegrityViolation(`could not append to ${stream} after ${MAX_ATTEMPTS} attempts`, { cause: lastErr?.message });
    });
  }

  /**
   * Restore a record exactly as exported (same seq, prev, fingerprint).
   * Records must be imported in seq order. Importing a record that is
   * already present and identical is a no-op ('exists'); a different record
   * at that position is refused.
   * @returns {Promise<'created'|'exists'>}
   */
  async importRecord(record) {
    verifyRecord(record);
    return this.withLock(record.stream, async () => {
      const path = recordPath(record.stream, record.seq);
      const existingText = await this.backend.readText(path);
      if (existingText !== null) {
        const existing = parseStrict(existingText);
        if (existing.fingerprint === record.fingerprint) return 'exists';
        throw new RejectedError('IMPORT_CONFLICT', `${record.stream}#${record.seq} already holds a different record`);
      }
      const records = await this.read(record.stream);
      if (records.length !== record.seq) throw new RejectedError('IMPORT_ORDER', `${record.stream}: next seq is ${records.length}, got ${record.seq}`);
      const prev = records.length ? records[records.length - 1].fingerprint : null;
      if (record.prev !== prev) throw new RejectedError('IMPORT_CHAIN', `${record.stream}#${record.seq}: prev does not match the store`);
      const created = await this.backend.createExclusive(path, serializeRecord(record));
      if (!created) throw new ConflictError(`${record.stream}#${record.seq} appeared during import`);
      await this.backend.commit?.([path], `restore ${record.stream}#${record.seq}`);
      this.cache.get(record.stream)?.push(deepFreeze(structuredClone(record)));
      return 'created';
    });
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
    const created = await this.backend.createExclusiveBytes(path, gzipSync(bytes));
    if (created) await this.backend.stageBlob?.(path);
    return fp;
  }

  /** Save a JSON value as canonical JSON; returns fingerprint(value). */
  async putBlob(value) {
    return this.putBlobBytes(canonicalize(value));
  }

  /** Raw bytes of a blob, verified against its fingerprint; null if absent. */
  async getBlobBytes(fp) {
    if (!isFingerprint(fp)) throw new ValidationError(`bad fingerprint: ${fp}`);
    const gz = await this.backend.readBytes(blobPath(fp));
    if (gz === null) return null;
    const bytes = gunzipSync(gz);
    if (`sha256:${sha256Hex(bytes)}` !== fp) throw new IntegrityViolation(`blob ${fp} does not match its fingerprint`);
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
    return (await this.backend.readBytes(blobPath(fp))) !== null;
  }

  /** Every blob fingerprint in the store. */
  async listBlobs() {
    const out = [];
    for (const d of await this.backend.list('blobs/sha256')) {
      for (const name of await this.backend.list(`blobs/sha256/${d}`)) {
        const m = /^([0-9a-f]{64})\.gz$/.exec(name);
        if (m) out.push(`sha256:${m[1]}`);
      }
    }
    return out.sort();
  }

  /** Publish anything written but not yet pushed (git backend); no-op elsewhere. */
  async flush() {
    await this.backend.flush?.();
  }

  /** Pull outside changes (git backend); no-op elsewhere. */
  async sync() {
    await this.backend.sync?.();
    this.cache.clear();
  }
}

function jitter(attempt) {
  const ms = Math.min(2000, 20 * 2 ** Math.min(attempt, 6)) * Math.random();
  return new Promise((r) => setTimeout(r, ms));
}

export { fingerprintText };
