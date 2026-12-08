// Export and restore of a whole store: every record of every stream, as exact copies with their
// fingerprints, and every blob. The export is one text file of canonical JSON lines:
//
//   {"blobs":n,"exported_at":...,"format":"integrity.export","streams":{name:{count,head}},"type":"header","version":1}
//   {"record":{...},"type":"record"}          every record, stream by stream, in seq order
//   {"base64":"...","fingerprint":"sha256:...","type":"blob"}
//   {"lines":N,"sha256":"...","type":"end"}   N lines before it, and the sha256 of their exact text
// (canonical JSON: keys sorted)
//
// The file is written and read line by line, so its size is not limited by memory for blobs.
// Restoring checks the whole file first (the end line, every fingerprint and chain link, the heads
// the header names, every blob, every record's format and body, request IDs, and the heads of an
// anchors file when given), then writes blobs and records with beginRestore, checking each line
// again as it is written. The sha256 and fingerprints catch damage; only anchors kept outside the
// store catch a forged file whose hashes were all recomputed.

import { createReadStream } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { canonicalize, parseStrict } from './canonical-json.js';
import { sha256Hex } from './fingerprint.js';
import { verifyRecord, STREAM_RE, isRegisteredFormat, validateBody } from './envelope.js';
import { ValidationError, RejectedError, IntegrityViolation, ConflictError } from './errors.js';
import { toIso, isIsoUtc } from './time.js';
import { serializeRecord, MAX_RECORD_BYTES, MAX_BLOB_BYTES } from './store/index.js';

export const EXPORT_FORMAT = 'integrity.export';
export const EXPORT_VERSION = 1;

const bad = (why) => {
  throw new ValidationError(`export file: ${why}`);
};
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// The longest line a valid export can hold: one blob in base64, plus its keys.
const MAX_LINE_BYTES = Math.ceil(MAX_BLOB_BYTES / 3) * 4 + 4096;
// Every other line is parsed as JSON, so it is held to what a valid line of its kind can be before
// parsing: a record line wraps one record (at most MAX_RECORD_BYTES), the header names the streams.
const MAX_RECORD_LINE_BYTES = MAX_RECORD_BYTES + 1024;
const MAX_OTHER_LINE_BYTES = 4 * 1024 * 1024;
// A blob line in its exact canonical form, checked without the JSON parser (it can be 341 MiB).
const BLOB_LINE_RE = /^\{"base64":"([A-Za-z0-9+/]*={0,2})","fingerprint":"(sha256:[0-9a-f]{64})","type":"blob"\}$/;

const FP_RE = /^sha256:[0-9a-f]{64}$/;
/**
 * Fingerprints a record names as blobs: any `..._blob` field holding a fingerprint or (nested) lists
 * of them, at any depth (walked with a stack, so canonical JSON's 512 levels are no problem).
 */
export function blobRefs(value, out = new Set()) {
  const stack = [[value, false]];
  while (stack.length) {
    const [v, inBlobList] = stack.pop();
    if (typeof v === 'string') {
      if (inBlobList && FP_RE.test(v)) out.add(v);
    } else if (Array.isArray(v)) {
      for (const x of v) stack.push([x, inBlobList]);
    } else if (v !== null && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (k.endsWith('_blob') && typeof x === 'string') {
          if (FP_RE.test(x)) out.add(x);
        } else stack.push([x, k.endsWith('_blob') && Array.isArray(x)]);
      }
    }
  }
  return out;
}

// A person may confirm that a free-form `..._blob` field (in evidence or arguments) is not a link to
// a blob: such fingerprints are then not required, on export or when checking.
const checkMissingOk = (list) => {
  if (list === undefined || list === null) return new Set();
  if (!Array.isArray(list) || list.some((x) => typeof x !== 'string' || !FP_RE.test(x))) throw new ValidationError('missingBlobsOk must be a list of blob fingerprints');
  return new Set(list);
};

const keysAre = (o, keys) => Object.keys(o).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));

// ---- export ---------------------------------------------------------------------------

/** Every line of the export in order, the end line last (an async generator). */
async function* exportGen(store, { now = new Date(), streams: only = null, missingBlobsOk } = {}) {
  const missingOk = checkMissingOk(missingBlobsOk);
  // Records not yet on the remote may still be withdrawn: never export a history the store never had.
  await store.flush?.();
  if (typeof store.unpublished === 'function' && (await store.unpublished()) > 0) throw new ConflictError('this checkout has records that are not published yet; sync it (or wait for the push) and export again');
  const all = await store.streams();
  if (only !== null && only !== undefined) {
    if (!Array.isArray(only) || only.some((s) => typeof s !== 'string')) throw new ValidationError('streams: a list of stream names');
    const missing = only.filter((s) => !all.includes(s));
    if (missing.length) throw new ValidationError(`streams: ${missing.join(', ')} not in this store (it has ${all.join(', ') || 'none'})`);
  }
  const streams = only ? all.filter((s) => only.includes(s)) : all;
  // Read fresh from the files, so a write in progress in this process can't show a half-updated cache.
  const lists = [];
  const heads = {};
  for (const s of streams) {
    const records = await store.read(s, { fresh: true });
    lists.push(records);
    const last = records[records.length - 1] ?? null;
    heads[s] = { count: records.length, head: last ? { seq: last.seq, fingerprint: last.fingerprint } : null };
  }
  // A record another process committed while these were read, and not yet pushed, could still be withdrawn.
  if (typeof store.unpublished === 'function' && (await store.unpublished()) > 0) throw new ConflictError('records were written while exporting and are not published yet; sync and export again');
  // ...or written and withdrawn again (a failed push): every head read must still be there.
  for (const s of streams) {
    const again = await store.read(s, { fresh: true });
    const h = heads[s].head;
    if (h && again[h.seq]?.fingerprint !== h.fingerprint) throw new ConflictError(`${s} changed while exporting; export again`);
  }
  const blobs = await store.listBlobs();
  // Evidence a record points to must travel with it: a missing blob is found now, not after a restore.
  const have = new Set(blobs);
  for (const records of lists) for (const r of records) for (const fp of blobRefs(r.body)) if (!have.has(fp) && !missingOk.has(fp)) throw new IntegrityViolation(`${r.stream}#${r.seq} names blob ${fp}, which is missing from this store; restore that blob (or export from a copy that has it) first. If a person confirms that field is not a link to a blob, pass its fingerprint in missingBlobsOk`);
  const hash = createHash('sha256');
  let n = 0;
  const line = (v) => {
    const l = canonicalize(v);
    hash.update(`${l}\n`);
    n++;
    return l;
  };
  const headerLine = canonicalize({ type: 'header', format: EXPORT_FORMAT, version: EXPORT_VERSION, exported_at: toIso(now), streams: heads, blobs: blobs.length });
  if (Buffer.byteLength(headerLine) > MAX_OTHER_LINE_BYTES) throw new ValidationError('too many streams for one export header (over 4 MiB); export in parts with a streams list');
  yield line({ type: 'header', format: EXPORT_FORMAT, version: EXPORT_VERSION, exported_at: toIso(now), streams: heads, blobs: blobs.length });
  for (const records of lists) for (const r of records) yield line({ type: 'record', record: r });
  for (const fp of blobs) {
    const bytes = await store.getBlobBytes(fp);
    if (bytes === null) throw new IntegrityViolation(`blob ${fp} disappeared while exporting; export again`);
    yield line({ type: 'blob', fingerprint: fp, base64: Buffer.from(bytes).toString('base64') });
  }
  yield canonicalize({ type: 'end', lines: n, sha256: hash.digest('hex') });
}

/** Every line of the export (strings without newlines). For small stores and tests; use writeExport for files. */
export async function exportLines(store, opts = {}) {
  const out = [];
  for await (const l of exportGen(store, opts)) out.push(l);
  return out;
}

/** Writes the export to `file` line by line (through a temporary file, synced, then renamed). */
export async function writeExport(store, file, opts = {}) {
  const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`;
  const fh = await open(tmp, 'wx', 0o600);
  let header = null;
  let end = null;
  let bytes = 0;
  try {
    for await (const l of exportGen(store, opts)) {
      if (!header) header = parseStrict(l);
      else if (l.startsWith('{"lines":')) end = parseStrict(l);
      const buf = Buffer.from(`${l}\n`);
      await fh.write(buf);
      bytes += buf.length;
    }
    await fh.sync();
    await fh.close();
    await rename(tmp, file);
    // The rename itself is durable only once the folder is synced.
    const dh = await open(dirname(file), 'r').catch(() => null);
    if (dh) await dh.sync().catch(() => {}).finally(() => dh.close().catch(() => {}));
  } catch (e) {
    await fh.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw e;
  }
  return { file, records: Object.values(header.streams).reduce((k, s) => k + s.count, 0), streams: header.streams, blobs: header.blobs, sha256: end.sha256, bytes };
}

// ---- checking -------------------------------------------------------------------------

/**
 * Checks export lines one at a time. Keeps the records (small) and only the fingerprints of blobs.
 * Line endings are forgiving: a byte order mark, CRLF and blank lines after the end line are
 * dropped (the sha256 covers the LF text, so the content is still checked exactly).
 */
class Checker {
  constructor({ acceptedDuplicates = [], anchors = null, missingBlobsOk } = {}, { keep = true } = {}) {
    this.missingOk = checkMissingOk(missingBlobsOk);
    if (!Array.isArray(acceptedDuplicates) || acceptedDuplicates.some((d) => !isObj(d) || typeof d.stream !== 'string' || !STREAM_RE.test(d.stream) || !Number.isSafeInteger(d.seq) || d.seq < 0)) throw new ValidationError('acceptedDuplicates must be a list of { stream, seq } (the anchors file\'s accepted_duplicates)');
    if (anchors !== null && anchors !== undefined) {
      if (isObj(anchors) && !Object.keys(anchors).length) throw new ValidationError('anchors is empty (a missing or mistyped anchors file, or custody with no heads yet): pass anchors: null on purpose when loadAnchorFile shows custody has not started or has no heads');
      if (!isObj(anchors) || Object.getPrototypeOf(anchors) !== Object.prototype) throw new ValidationError('anchors must be the anchors file\'s heads: { stream: { seq, fingerprint } } (from loadAnchors)');
      for (const [st, a] of Object.entries(anchors)) if (!STREAM_RE.test(st) || !isObj(a) || !Number.isSafeInteger(a.seq) || a.seq < 0 || typeof a.fingerprint !== 'string') throw new ValidationError(`anchors: the entry for ${st} is not { seq, fingerprint } (pass loadAnchors(file), not the whole file)`);
    }
    this.refs = new Map();
    this.hash = createHash('sha256');
    this.n = 0;
    this.header = null;
    this.end = null;
    this.records = {};
    this.order = [];
    this.blobs = [];
    this.blobSet = new Set();
    this.okDup = new Set((acceptedDuplicates || []).map((d) => `${d.stream}#${d.seq}`));
    this.rids = new Map();
    this.unregistered = new Set();
    // An empty anchors object is refused above: a missing or mistyped anchors file must not quietly
    // turn the forgery check off. Pass null on purpose when custody has not started.
    this.anchors = anchors ?? null;
    // The second reading of a restore only needs the chain, not the records again.
    this.keep = keep;
  }

  line(raw) {
    let l = raw;
    if (this.n === 0 && !this.header && l.charCodeAt(0) === 0xfeff) l = l.slice(1);
    if (this.n === 0 && !this.header && (l.charCodeAt(0) === 0xfffd || l.includes('\u0000'))) bad('it is not UTF-8 text (saved as UTF-16 or "Unicode"?); save it as UTF-8 and try again');
    if (l.endsWith('\r')) l = l.slice(0, -1);
    if (this.end) {
      if (l === '') return;
      bad('there is text after the end line');
    }
    if (l.startsWith('{"base64":')) {
      if (this.n === 0) bad('the first line is not an export header');
      if (l.length > MAX_LINE_BYTES) bad(`line ${this.n + 1} is longer than any valid export line; this is not an export file`);
      const m = BLOB_LINE_RE.exec(l);
      if (!m) bad(`line ${this.n + 1}: a blob line is not in its exact form`);
      this.hash.update(`${l}\n`);
      this.n++;
      return this.blobLine({ type: 'blob', fingerprint: m[2], base64: m[1] }, `line ${this.n}`);
    }
    const len = Buffer.byteLength(l);
    if (len > (l.startsWith('{"record":') ? MAX_RECORD_LINE_BYTES : MAX_OTHER_LINE_BYTES)) bad(`line ${this.n + 1} is longer than any valid line of its kind; this is not an export file`);
    let v;
    try {
      v = parseStrict(l);
    } catch (e) {
      bad(`line ${this.n + 1} is not JSON (${e.message})${this.header ? '; the file may be cut short or damaged' : ''}`);
    }
    if (!isObj(v)) bad(`line ${this.n + 1} is not an object`);
    if (v.type === 'end') {
      if (canonicalize(v) !== l || !keysAre(v, ['type', 'lines', 'sha256'])) bad('the end line is not in its exact form');
      this.end = v;
      return;
    }
    let canon;
    try {
      canon = canonicalize(v);
    } catch (e) {
      bad(`line ${this.n + 1} can't be stored (${e.message})`);
    }
    if (canon !== l) bad(`line ${this.n + 1} is not in canonical form`);
    this.hash.update(`${l}\n`);
    this.n++;
    const at = `line ${this.n}`;
    if (this.n === 1) return this.headerLine(v);
    if (v.type === 'record') return this.recordLine(v, at);
    if (v.type === 'blob') bad(`${at}: a blob line is not in its exact form`);
    bad(`${at}: unknown line type ${JSON.stringify(v.type)}`);
  }

  headerLine(h) {
    if (h.type !== 'header' || h.format !== EXPORT_FORMAT) bad('the first line is not an export header');
    if (!keysAre(h, ['type', 'format', 'version', 'exported_at', 'streams', 'blobs'])) bad('the header has missing or unknown fields');
    if (h.version !== EXPORT_VERSION) bad(`version ${JSON.stringify(h.version)} is not supported (this tool reads version ${EXPORT_VERSION})`);
    if (!isIsoUtc(h.exported_at)) bad('the header exported_at is not a UTC time');
    if (!isObj(h.streams)) bad('the header streams is not an object');
    for (const [s, e] of Object.entries(h.streams)) {
      if (!STREAM_RE.test(s)) bad(`the header names a bad stream ${JSON.stringify(s)}`);
      if (!isObj(e) || !keysAre(e, ['count', 'head']) || !Number.isSafeInteger(e.count) || e.count < 0) bad(`the header entry for ${s} is not { count, head }`);
      if (e.count === 0 ? e.head !== null : !isObj(e.head) || !keysAre(e.head, ['seq', 'fingerprint']) || e.head.seq !== e.count - 1 || typeof e.head.fingerprint !== 'string') bad(`the header head for ${s} does not match its count`);
    }
    if (!Number.isSafeInteger(h.blobs) || h.blobs < 0) bad('the header blobs is not a count');
    this.header = h;
  }

  recordLine(v, at) {
    if (!keysAre(v, ['type', 'record'])) bad(`${at}: a record line has only type and record`);
    if (this.blobs.length) bad(`${at}: a record after the blobs`);
    const r = v.record;
    try {
      verifyRecord(r);
    } catch (e) {
      bad(`${at}: ${e.message}`);
    }
    if (Buffer.byteLength(serializeRecord(r)) > MAX_RECORD_BYTES) bad(`${at}: ${r.stream}#${r.seq} is larger than a record may be (${MAX_RECORD_BYTES} bytes)`);
    if (!(r.stream in this.header.streams)) bad(`${at}: stream ${r.stream} is not in the header`);
    let list = this.records[r.stream];
    if (!list) {
      list = this.records[r.stream] = [];
      this.order.push(r.stream);
    } else if (this.order[this.order.length - 1] !== r.stream) bad(`${at}: the records of ${r.stream} are not together`);
    const prev = list[list.length - 1] ?? null;
    if (r.seq !== list.length) bad(`${at}: ${r.stream}#${r.seq} is out of order (expected #${list.length})`);
    if (r.prev !== (prev ? prev.fingerprint : null)) bad(`${at}: ${r.stream}#${r.seq} does not chain to the record before it`);
    // What the store will refuse, found now, before anything is written.
    const key = `${r.stream}#${r.seq}`;
    if (!isRegisteredFormat(r.format, r.version)) this.unregistered.add(`${r.format} v${r.version}`);
    else if (!this.okDup.has(key)) {
      try {
        validateBody(r.format, r.version, r.body);
      } catch (e) {
        bad(`${at}: ${key} has a body its format refuses (${e.message}); if a person accepted it, pass the anchors file's accepted_duplicates`);
      }
    }
    const rids = this.rids.get(r.stream) ?? new Set();
    this.rids.set(r.stream, rids);
    if (rids.has(r.request_id) && !this.okDup.has(key)) bad(`${at}: ${key} reuses a request ID; if a person accepted it, pass the anchors file's accepted_duplicates`);
    rids.add(r.request_id);
    for (const fp of blobRefs(r.body)) if (!this.refs.has(fp)) this.refs.set(fp, `${r.stream}#${r.seq}`);
    list.push(this.keep ? r : { seq: r.seq, fingerprint: r.fingerprint });
  }

  blobLine(v, at) {
    if (!keysAre(v, ['type', 'fingerprint', 'base64']) || typeof v.fingerprint !== 'string' || typeof v.base64 !== 'string') bad(`${at}: a blob line is { type, fingerprint, base64 }`);
    if (v.base64.length > Math.ceil(MAX_BLOB_BYTES / 3) * 4) bad(`${at}: blob ${v.fingerprint} is larger than a blob may be (${MAX_BLOB_BYTES} bytes)`);
    const bytes = Buffer.from(v.base64, 'base64');
    if (bytes.length > MAX_BLOB_BYTES) bad(`${at}: blob ${v.fingerprint} is larger than a blob may be (${MAX_BLOB_BYTES} bytes)`);
    if (bytes.toString('base64') !== v.base64) bad(`${at}: the blob is not plain base64`);
    if (`sha256:${sha256Hex(bytes)}` !== v.fingerprint) bad(`${at}: blob ${v.fingerprint} does not match its content`);
    if (this.blobSet.has(v.fingerprint)) bad(`${at}: blob ${v.fingerprint} is listed twice`);
    this.blobSet.add(v.fingerprint);
    this.blobs.push(v.fingerprint);
    return bytes;
  }

  finish() {
    if (!this.header) bad('it is empty');
    if (!this.end) bad('there is no end line; the file may be cut short');
    if (this.end.lines !== this.n) bad(`the end line counts ${this.end.lines} lines, the file has ${this.n}`);
    if (this.end.sha256 !== this.hash.digest('hex')) bad('the sha256 in the end line does not match the file: it was changed or damaged');
    for (const [s, h] of Object.entries(this.header.streams)) {
      const list = this.records[s] || [];
      if (list.length !== h.count) bad(`the header says ${s} has ${h.count} records, the file has ${list.length}`);
      const last = list[list.length - 1] ?? null;
      if (canonicalize(h.head) !== canonicalize(last ? { seq: last.seq, fingerprint: last.fingerprint } : null)) bad(`the head of ${s} does not match the header`);
    }
    if (this.header.blobs !== this.blobs.length) bad(`the header says ${this.header.blobs} blobs, the file has ${this.blobs.length}`);
    for (const [fp, who] of this.refs) if (!this.blobSet.has(fp) && !this.missingOk.has(fp)) bad(`${who} names blob ${fp}, which is not in this export: the evidence it points to would be lost`);
    if (this.unregistered.size) bad(`it holds formats this process doesn't know (${[...this.unregistered].join(', ')}); load the modules that register them (core/ledger, core/inspector) before restoring`);
    // Anchors kept outside the store: every anchored record must be in the export, unchanged.
    if (this.anchors) {
      for (const [s, a] of Object.entries(this.anchors)) {
        const list = this.records[s];
        if (!list) bad(`this export has no ${s} stream, which the anchors file names (an export made with a streams list?): export the whole store`);
        const r = list[a.seq];
        if (!r) bad(`this export's ${s} ends at #${list.length - 1}, but the anchors file was checked at #${a.seq}: this copy is older than the checked history; export from an up-to-date copy`);
        if (r.fingerprint !== a.fingerprint) bad(`${s}#${a.seq} does not match the anchors file: this export is not the history that was checked (changed or forged); do not restore it`);
      }
    }
    return { header: this.header, records: this.records, blobs: this.blobs };
  }
}

async function* linesOfText(text) {
  if (typeof text !== 'string') bad('not text');
  const parts = text.split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  for (const l of parts) {
    if (Buffer.byteLength(l) > MAX_LINE_BYTES) bad('a line is longer than any valid export line; this is not an export file');
    yield l;
  }
}
/** Lines of a file, split on LF only (as for text), never holding more than one bounded line. */
async function* linesOfFile(file) {
  let parts = [];
  let size = 0;
  let first = true;
  for await (const chunk of createReadStream(file)) {
    if (first && chunk.length >= 2 && ((chunk[0] === 0xff && chunk[1] === 0xfe) || (chunk[0] === 0xfe && chunk[1] === 0xff))) bad('it is UTF-16 text (saved as "Unicode"?); save it as UTF-8 and try again');
    first = false;
    let from = 0;
    for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, from)) {
      parts.push(chunk.subarray(from, i));
      yield Buffer.concat(parts).toString('utf8');
      parts = [];
      size = 0;
      from = i + 1;
    }
    if (from < chunk.length) {
      parts.push(chunk.subarray(from));
      size += chunk.length - from;
      if (size > MAX_LINE_BYTES) bad('a line is longer than any valid export line; this is not an export file');
    }
  }
  if (size) yield Buffer.concat(parts).toString('utf8');
}

async function checkLines(lines, opts) {
  const c = new Checker(opts);
  for await (const l of lines) c.line(l);
  return c.finish();
}

/**
 * Checks an export without touching any store. Returns { header, records: { stream: [record] }, blobs: [fingerprint] }.
 * `anchors` ({ stream: { seq, fingerprint } }, from the anchors file) also checks it against the history that was checked.
 */
export function checkExport(text, opts = {}) {
  const c = new Checker(opts);
  const parts = typeof text === 'string' ? text.split('\n') : bad('not text');
  if (parts[parts.length - 1] === '') parts.pop();
  for (const l of parts) c.line(l);
  return c.finish();
}

/** checkExport for a file, read line by line. */
export function checkExportFile(file, opts = {}) {
  return checkLines(linesOfFile(file), opts);
}

// ---- restore --------------------------------------------------------------------------

async function restoreFrom(store, openLines, opts) {
  const { acceptedDuplicates = [], anchors = null, missingBlobsOk } = opts ?? {};
  const first = new Checker({ acceptedDuplicates, anchors, missingBlobsOk });
  for await (const l of openLines()) first.line(l);
  const { header, records, blobs: checkedBlobs } = first.finish();
  const checkedSha = first.end.sha256;
  // Nothing is written unless every stream in the store is empty or holds the start of this export.
  for (const s of await store.streams()) {
    const have = await store.read(s, { fresh: true });
    if (!have.length) continue;
    if (!records[s]) throw new RejectedError('RESTORE_NONEMPTY', `the store already holds ${s}, which is not in this export; restore only into an empty store`);
    for (const r of have) {
      const want = records[s][r.seq];
      if (!want) throw new RejectedError('RESTORE_NONEMPTY', `the store already holds ${s}#${r.seq}, past the end of this export (#${records[s].length - 1}): the export is older than the store; restore a newer export, or into an empty store`);
      if (want.fingerprint !== r.fingerprint) throw new RejectedError('RESTORE_NONEMPTY', `the store's ${s}#${r.seq} is not this export's; restore only into an empty store`);
    }
  }
  // Second reading: only blobs the first reading checked are written, and the records (from the
  // first reading) only once this reading has ended with the same sha256.
  const checked = new Set(checkedBlobs);
  const changed = (why) => new RejectedError('RESTORE_CHANGED', `the export file changed while it was being restored (${why}); no records were written, and only blobs from the checked file; restore again from a file nobody is writing`);
  const c = new Checker({ acceptedDuplicates, missingBlobsOk }, { keep: false });
  const { importRecord } = await store.beginRestore({ acceptedDuplicates });
  let blobs = 0;
  // Only what the file checker says means the file changed; a store error is reported as itself.
  const reread = (f) => {
    try {
      return f();
    } catch (e) {
      if (e?.code === 'VALIDATION') throw changed(e.message.replace(/^export file: /, ''));
      throw e;
    }
  };
  async function* lines() {
    try {
      yield* openLines();
    } catch (e) {
      if (e?.code === 'VALIDATION') throw changed(e.message.replace(/^export file: /, ''));
      if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(e?.code)) throw changed(`it ${e.code === 'ENOENT' ? 'was removed' : 'is no longer a file'}`);
      throw e;
    }
  }
  for await (const l of lines()) {
    const before = c.blobs.length;
    const bytes = reread(() => c.line(l));
    if (c.blobs.length > before) {
      const fp = c.blobs[c.blobs.length - 1];
      if (!checked.has(fp)) throw changed(`blob ${fp} was not in it`);
      const put = await store.putBlobBytes(bytes);
      if (put !== fp) throw new RejectedError('RESTORE_BLOB', `blob ${fp} was stored as ${put}`);
      blobs++;
    }
  }
  reread(() => c.finish());
  if (c.end.sha256 !== checkedSha || c.n !== first.n) throw changed('its sha256 differs');
  let created = 0;
  let exists = 0;
  for (const s of Object.keys(records).sort()) {
    for (const r of records[s]) {
      const res = await importRecord(r);
      if (res === 'created') created++;
      else exists++;
    }
  }
  return { created, exists, blobs, streams: header.streams, exported_at: header.exported_at };
}

/**
 * Restores an export (text) into `store`: only into an empty store, or into one where a restore of
 * this same export was interrupted (the records already there must match it exactly from #0).
 * Options: `acceptedDuplicates` and `anchors` from the anchors file. Returns { created, exists, blobs, streams, exported_at }.
 */
export function restoreExport(store, text, opts = {}) {
  return restoreFrom(store, () => linesOfText(text), opts);
}

/** restoreExport for a file, read line by line (twice: checked first, then written). */
export function restoreFile(store, file, opts = {}) {
  return restoreFrom(store, () => linesOfFile(file), opts);
}
