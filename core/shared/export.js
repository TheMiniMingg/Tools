// Export and restore of a whole store: every record of every stream, as exact copies with their
// fingerprints, and every blob. The export is one text file of canonical JSON lines:
//
//   {"type":"header","format":"integrity.export","version":1,"exported_at":...,"streams":{name:{count,head}},"blobs":n}
//   {"type":"record","record":{...}}          every record, stream by stream, in seq order
//   {"type":"blob","fingerprint":"sha256:...","base64":"..."}
//   {"type":"end","lines":N,"sha256":"..."}   N lines before it, and the sha256 of their exact text
//
// The file is written and read line by line, so its size is not limited by memory for blobs.
// Restoring checks the whole file first (the end line, every fingerprint and chain link, the heads
// the header names, every blob, every record's format and body, request IDs, and the heads of an
// anchors file when given), then writes blobs and records with beginRestore, checking each line
// again as it is written. The sha256 and fingerprints catch damage; only anchors kept outside the
// store catch a forged file whose hashes were all recomputed.

import { createReadStream } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { canonicalize, parseStrict } from './canonical-json.js';
import { sha256Hex } from './fingerprint.js';
import { verifyRecord, STREAM_RE, isRegisteredFormat, validateBody } from './envelope.js';
import { ValidationError, RejectedError, IntegrityViolation, ConflictError } from './errors.js';
import { toIso, isIsoUtc } from './time.js';

export const EXPORT_FORMAT = 'integrity.export';
export const EXPORT_VERSION = 1;

const bad = (why) => {
  throw new ValidationError(`export file: ${why}`);
};
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const keysAre = (o, keys) => Object.keys(o).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));

// ---- export ---------------------------------------------------------------------------

/** Every line of the export in order, the end line last (an async generator). */
async function* exportGen(store, { now = new Date(), streams: only = null } = {}) {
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
  const blobs = await store.listBlobs();
  const hash = createHash('sha256');
  let n = 0;
  const line = (v) => {
    const l = canonicalize(v);
    hash.update(`${l}\n`);
    n++;
    return l;
  };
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
  const fh = await open(tmp, 'wx');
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
  constructor({ acceptedDuplicates = [], anchors = null } = {}) {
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
    this.anchors = anchors;
  }

  line(raw) {
    let l = raw;
    if (this.n === 0 && !this.header && l.charCodeAt(0) === 0xfeff) l = l.slice(1);
    if (l.endsWith('\r')) l = l.slice(0, -1);
    if (this.end) {
      if (l.trim() === '') return;
      bad('there is text after the end line');
    }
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
    if (canonicalize(v) !== l) bad(`line ${this.n + 1} is not in canonical form`);
    this.hash.update(`${l}\n`);
    this.n++;
    const at = `line ${this.n}`;
    if (this.n === 1) return this.headerLine(v);
    if (v.type === 'record') return this.recordLine(v, at);
    if (v.type === 'blob') return this.blobLine(v, at);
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
    list.push(r);
  }

  blobLine(v, at) {
    if (!keysAre(v, ['type', 'fingerprint', 'base64']) || typeof v.fingerprint !== 'string' || typeof v.base64 !== 'string') bad(`${at}: a blob line is { type, fingerprint, base64 }`);
    const bytes = Buffer.from(v.base64, 'base64');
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
    if (this.unregistered.size) bad(`it holds formats this process doesn't know (${[...this.unregistered].join(', ')}); load the modules that register them (core/ledger, core/inspector) before restoring`);
    // Anchors kept outside the store: every anchored record must be in the export, unchanged.
    if (this.anchors) {
      for (const [s, a] of Object.entries(this.anchors)) {
        if (!a) continue;
        const r = (this.records[s] || [])[a.seq];
        if (!r || r.fingerprint !== a.fingerprint) bad(`${s}#${a.seq} does not match the anchors file: this export is not the history that was checked`);
      }
    }
    return { header: this.header, records: this.records, blobs: this.blobs };
  }
}

async function* linesOfText(text) {
  if (typeof text !== 'string') bad('not text');
  const parts = text.split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  yield* parts;
}
async function* linesOfFile(file) {
  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  yield* rl;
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

async function restoreFrom(store, openLines, { acceptedDuplicates = [], anchors = null } = {}) {
  const checked = await checkLines(openLines(), { acceptedDuplicates, anchors });
  const { header, records } = checked;
  // Nothing is written unless every stream in the store is empty or holds the start of this export.
  for (const s of await store.streams()) {
    const have = await store.read(s, { fresh: true });
    if (!have.length) continue;
    if (!records[s]) throw new RejectedError('RESTORE_NONEMPTY', `the store already holds ${s}, which is not in this export; restore only into an empty store`);
    for (const r of have) {
      const want = records[s][r.seq];
      if (!want || want.fingerprint !== r.fingerprint) throw new RejectedError('RESTORE_NONEMPTY', `${s} already holds records that are not in this export (#${r.seq}); restore only into an empty store`);
    }
  }
  // Second reading: each line is checked again as it is written, against what the first reading saw.
  const c = new Checker({ acceptedDuplicates });
  const { importRecord } = await store.beginRestore({ acceptedDuplicates });
  let created = 0;
  let exists = 0;
  let blobs = 0;
  const pending = [];
  for await (const l of openLines()) {
    const before = c.blobs.length;
    const bytes = c.line(l);
    if (c.n === 1 || c.end) continue;
    if (c.blobs.length > before) {
      const fp = await store.putBlobBytes(bytes);
      if (fp !== c.blobs[c.blobs.length - 1]) throw new RejectedError('RESTORE_BLOB', `blob ${c.blobs[c.blobs.length - 1]} was stored as ${fp}`);
      blobs++;
      continue;
    }
    // Records wait until the blobs they point to are in (blobs come last in the file).
    pending.push(c.records[c.order[c.order.length - 1]].at(-1));
  }
  const again = c.finish();
  for (const s of Object.keys(records)) {
    if ((again.records[s] || []).length !== records[s].length || again.records[s].some((r, i) => r.fingerprint !== records[s][i].fingerprint)) throw new RejectedError('RESTORE_CHANGED', 'the export file changed while it was being restored; nothing more was written');
  }
  for (const r of pending) {
    const res = await importRecord(r);
    if (res === 'created') created++;
    else exists++;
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
