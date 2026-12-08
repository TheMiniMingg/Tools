// Export and restore of a whole store: every record of every stream, as exact copies with their
// fingerprints, and every blob. The export is one text file of canonical JSON lines:
//
//   {"type":"header","format":"integrity.export","version":1,"exported_at":...,"streams":{name:{count,head}},"blobs":n}
//   {"type":"record","record":{...}}          every record, stream by stream, in seq order
//   {"type":"blob","fingerprint":"sha256:...","base64":"..."}
//   {"type":"end","lines":N,"sha256":"..."}   N lines before it, and the sha256 of their exact text
//
// Restoring checks the whole file first (the end line, every fingerprint, every chain link, the
// heads the header names, every blob against its name), then writes blobs and records into the
// store with beginRestore. Restoring into an empty store gives the same records byte for byte, so
// every score computed from them is the same. Restoring the same export again changes nothing.

import { readFile, writeFile, rename, open } from 'node:fs/promises';
import { canonicalize, parseStrict } from './canonical-json.js';
import { sha256Hex } from './fingerprint.js';
import { verifyRecord } from './envelope.js';
import { ValidationError, RejectedError } from './errors.js';
import { toIso } from './time.js';

export const EXPORT_FORMAT = 'integrity.export';
export const EXPORT_VERSION = 1;

const bad = (why) => {
  throw new ValidationError(`export file: ${why}`);
};

/**
 * Every record and blob in the store, as export lines (strings without newlines). The records are
 * read through the store, so a store whose chain can't be read refuses to export (export a healthy
 * copy, or restore one first).
 */
export async function exportLines(store, { now = new Date(), streams: only = null } = {}) {
  const streams = (await store.streams()).filter((s) => !only || only.includes(s));
  const recordLines = [];
  const heads = {};
  for (const s of streams) {
    const records = await store.read(s);
    heads[s] = { count: records.length, head: records.length ? { seq: records[records.length - 1].seq, fingerprint: records[records.length - 1].fingerprint } : null };
    for (const r of records) recordLines.push(canonicalize({ type: 'record', record: r }));
  }
  const blobLines = [];
  for (const fp of await store.listBlobs()) {
    const bytes = await store.getBlobBytes(fp, { strict: false });
    if (bytes === null) continue;
    blobLines.push(canonicalize({ type: 'blob', fingerprint: fp, base64: Buffer.from(bytes).toString('base64') }));
  }
  const header = canonicalize({ type: 'header', format: EXPORT_FORMAT, version: EXPORT_VERSION, exported_at: toIso(now), streams: heads, blobs: blobLines.length });
  const body = [header, ...recordLines, ...blobLines];
  const end = canonicalize({ type: 'end', lines: body.length, sha256: sha256Hex(`${body.join('\n')}\n`) });
  return [...body, end];
}

/** Writes the export to `file` (through a temporary file, then a rename). Returns the counts. */
export async function writeExport(store, file, opts = {}) {
  const lines = await exportLines(store, opts);
  const text = `${lines.join('\n')}\n`;
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, text, { flag: 'wx' });
  const fh = await open(tmp, 'r+');
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, file);
  const header = parseStrict(lines[0]);
  return { file, records: Object.values(header.streams).reduce((n, s) => n + s.count, 0), streams: header.streams, blobs: header.blobs, sha256: parseStrict(lines[lines.length - 1]).sha256, bytes: Buffer.byteLength(text) };
}

/**
 * Reads and checks an export without touching any store: the end line's count and sha256, the
 * header, each record's fingerprint and chain link from #0, the heads the header names, and each
 * blob against its fingerprint. Returns { header, records: { stream: [record] }, blobs: [{ fingerprint, bytes }] }.
 */
export function checkExport(text) {
  if (typeof text !== 'string') bad('not text');
  if (!text.endsWith('\n')) bad('it does not end with a newline (cut short?)');
  const lines = text.slice(0, -1).split('\n');
  if (lines.length < 2) bad('too short');
  let end;
  try {
    end = parseStrict(lines[lines.length - 1]);
  } catch (e) {
    bad(`the last line is not the end line (${e.message}); the file may be cut short`);
  }
  if (end?.type !== 'end') bad('the last line is not the end line; the file may be cut short');
  const body = lines.slice(0, -1);
  if (end.lines !== body.length) bad(`the end line counts ${end.lines} lines, the file has ${body.length}`);
  if (end.sha256 !== sha256Hex(`${body.join('\n')}\n`)) bad('the sha256 in the end line does not match the file: it was changed or damaged');
  const parsed = body.map((l, i) => {
    let v;
    try {
      v = parseStrict(l);
    } catch (e) {
      bad(`line ${i + 1} is not canonical JSON (${e.message})`);
    }
    if (canonicalize(v) !== l) bad(`line ${i + 1} is not in canonical form`);
    return v;
  });
  const header = parsed[0];
  if (header?.type !== 'header' || header.format !== EXPORT_FORMAT) bad('the first line is not an export header');
  if (header.version !== EXPORT_VERSION) bad(`version ${header.version} is not supported (this tool reads version ${EXPORT_VERSION})`);
  const records = {};
  const blobs = [];
  for (const [i, v] of parsed.slice(1).entries()) {
    const at = `line ${i + 2}`;
    if (v.type === 'record') {
      if (blobs.length) bad(`${at}: a record after the blobs`);
      const r = v.record;
      try {
        verifyRecord(r);
      } catch (e) {
        bad(`${at}: ${e.message}`);
      }
      const list = (records[r.stream] ||= []);
      const prev = list[list.length - 1] ?? null;
      if (r.seq !== list.length) bad(`${at}: ${r.stream}#${r.seq} is out of order (expected #${list.length})`);
      if (r.prev !== (prev ? prev.fingerprint : null)) bad(`${at}: ${r.stream}#${r.seq} does not chain to the record before it`);
      list.push(r);
    } else if (v.type === 'blob') {
      if (typeof v.fingerprint !== 'string' || typeof v.base64 !== 'string') bad(`${at}: a blob needs fingerprint and base64`);
      const bytes = Buffer.from(v.base64, 'base64');
      if (bytes.toString('base64') !== v.base64) bad(`${at}: the blob is not plain base64`);
      if (`sha256:${sha256Hex(bytes)}` !== v.fingerprint) bad(`${at}: blob ${v.fingerprint} does not match its content`);
      blobs.push({ fingerprint: v.fingerprint, bytes });
    } else bad(`${at}: unknown line type ${JSON.stringify(v.type)}`);
  }
  const named = header.streams && typeof header.streams === 'object' ? header.streams : bad('the header has no stream list');
  for (const [s, h] of Object.entries(named)) {
    const list = records[s] || [];
    if (list.length !== h.count) bad(`the header says ${s} has ${h.count} records, the file has ${list.length}`);
    const last = list[list.length - 1] ?? null;
    if (canonicalize(h.head ?? null) !== canonicalize(last ? { seq: last.seq, fingerprint: last.fingerprint } : null)) bad(`the head of ${s} does not match the header`);
  }
  for (const s of Object.keys(records)) if (!(s in named)) bad(`stream ${s} is not in the header`);
  if (header.blobs !== blobs.length) bad(`the header says ${header.blobs} blobs, the file has ${blobs.length}`);
  return { header, records, blobs };
}

/**
 * Restores a checked export into `store`: every blob, then every record in seq order. Only into an
 * empty store, or into one where a restore of this same export was interrupted (the records already
 * there must match it exactly from #0). Returns { created, exists, blobs, streams }.
 */
export async function restoreExport(store, text, { acceptedDuplicates = [] } = {}) {
  const { header, records, blobs } = checkExport(text);
  // Nothing is written unless every stream is empty or already holds the start of this export.
  for (const s of Object.keys(records)) {
    const have = (await store.streams()).includes(s) ? await store.read(s) : [];
    for (const r of have) {
      const want = records[s][r.seq];
      if (!want || want.fingerprint !== r.fingerprint) throw new RejectedError('RESTORE_NONEMPTY', `${s} already holds records that are not in this export (#${r.seq}); restore only into an empty store`);
    }
  }
  for (const b of blobs) {
    const fp = await store.putBlobBytes(b.bytes);
    if (fp !== b.fingerprint) throw new RejectedError('RESTORE_BLOB', `blob ${b.fingerprint} was stored as ${fp}`);
  }
  const { importRecord } = await store.beginRestore({ acceptedDuplicates });
  let created = 0;
  let exists = 0;
  for (const s of Object.keys(records).sort()) {
    for (const r of records[s]) {
      const res = await importRecord(r);
      if (res === 'created') created++;
      else exists++;
    }
  }
  return { created, exists, blobs: blobs.length, streams: header.streams, exported_at: header.exported_at };
}

/** Reads `file` and restores it (see restoreExport). */
export async function restoreFile(store, file, opts = {}) {
  return restoreExport(store, await readFile(file, 'utf8'), opts);
}
