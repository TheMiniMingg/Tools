// The record envelope. Every stored record has this shape:
//
// {
//   format:     'ledger.forecast'        kind of record, '<area>.<kind>'
//   version:    1                        format version; formats only add versions
//   stream:     'ledger'                 the chain this record belongs to
//   seq:        12                       position in the stream, from 0, no gaps
//   prev:       'sha256:...' | null      fingerprint of record seq-1 (null for seq 0)
//   request_id: 'run-...:SPY'            idempotency key; a retry returns the saved record
//   written_at: '2026-12-07T15:15:02.123Z'  the store's clock when written (UTC)
//   writer:     { kind, id, ... }        who wrote it (run, owner, observer, system)
//   body:       { ... }                  format-specific content
//   fingerprint:'sha256:...'             SHA-256 of the canonical JSON of all fields above
// }

import { fingerprint, isFingerprint } from './fingerprint.js';
import { isIsoUtc } from './time.js';
import { ValidationError, IntegrityViolation } from './errors.js';

export const ENVELOPE_FIELDS = ['format', 'version', 'stream', 'seq', 'prev', 'request_id', 'written_at', 'writer', 'body'];
// Lower-case letters, digits and '-'; never a name Windows reserves for devices (a checkout
// there could not hold the folder) or an Object property name.
export const STREAM_RE = /^(?!(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|constructor)$)[a-z][a-z0-9-]{0,62}$/;
export const FORMAT_RE = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9_-]*$/;
/** Longest format name registerFormat takes (so no format can bloat files that quote it); stored records are read whatever their length. */
export const MAX_FORMAT_LENGTH = 100;
export const REQUEST_ID_RE = /^[\x21-\x7e]{1,200}$/;
export const WRITER_KINDS = ['run', 'owner', 'observer', 'system', 'restore'];

/** Fingerprint of a record: canonical JSON of every envelope field except `fingerprint`. */
export function recordFingerprint(record) {
  const unsigned = {};
  for (const k of ENVELOPE_FIELDS) unsigned[k] = record[k];
  return fingerprint(unsigned);
}

/** Build a complete record (adds the fingerprint). */
export function sealRecord(fields) {
  const record = {};
  for (const k of ENVELOPE_FIELDS) record[k] = fields[k];
  validateEnvelopeShape(record);
  record.fingerprint = recordFingerprint(record);
  return record;
}

export function validateWriter(writer) {
  if (!writer || typeof writer !== 'object' || Array.isArray(writer)) throw new ValidationError('writer must be an object');
  if (!WRITER_KINDS.includes(writer.kind)) throw new ValidationError(`writer.kind must be one of ${WRITER_KINDS.join(', ')}`);
  if (typeof writer.id !== 'string' || !writer.id) throw new ValidationError('writer.id must be a non-empty string');
}

/** Check envelope fields (not the body, not the fingerprint). Throws ValidationError. */
export function validateEnvelopeShape(r) {
  if (!r || typeof r !== 'object') throw new ValidationError('record must be an object');
  if (typeof r.format !== 'string' || !FORMAT_RE.test(r.format)) throw new ValidationError(`bad format name: ${r.format}`);
  if (!Number.isSafeInteger(r.version) || r.version < 1) throw new ValidationError('version must be a positive integer');
  if (typeof r.stream !== 'string' || !STREAM_RE.test(r.stream)) throw new ValidationError(`bad stream name: ${r.stream}`);
  if (!Number.isSafeInteger(r.seq) || r.seq < 0) throw new ValidationError('seq must be a non-negative integer');
  if (r.seq === 0 ? r.prev !== null : !isFingerprint(r.prev)) throw new ValidationError('prev must be null for seq 0, else a fingerprint');
  if (typeof r.request_id !== 'string' || !REQUEST_ID_RE.test(r.request_id)) throw new ValidationError('request_id must be 1-200 printable ASCII characters');
  if (!isIsoUtc(r.written_at)) throw new ValidationError('written_at must be an ISO UTC time');
  validateWriter(r.writer);
  if (!r.body || typeof r.body !== 'object' || Array.isArray(r.body)) throw new ValidationError('body must be an object');
}

/** Full check of a stored record: shape plus fingerprint. Throws IntegrityViolation. */
export function verifyRecord(record) {
  try {
    validateEnvelopeShape(record);
  } catch (e) {
    throw new IntegrityViolation(`malformed record: ${e.message}`);
  }
  const extra = Object.keys(record).filter((k) => k !== 'fingerprint' && !ENVELOPE_FIELDS.includes(k));
  if (extra.length) throw new IntegrityViolation(`unexpected envelope fields: ${extra.join(', ')}`);
  const fp = recordFingerprint(record);
  if (fp !== record.fingerprint) throw new IntegrityViolation(`fingerprint mismatch at ${record.stream}#${record.seq}`, { expected: fp, stored: record.fingerprint });
  return true;
}

// ---- format registry: body validators per format and version ----

const formats = new Map();

/**
 * Register a body validator for a format version. validate(body) throws
 * ValidationError on bad input. Old versions stay registered forever so old
 * records stay readable. Every stored record is checked against its
 * validator on every fetch and every verifyAll, so a validator for a version
 * that has records may only ever be loosened: tightening it would make
 * honest history fail (bad_body). Put a stricter rule in a new version.
 */
export function registerFormat(format, version, validate, options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) throw new ValidationError('registerFormat options must be an object');
  const { replace = false } = options;
  if (typeof replace !== 'boolean') throw new ValidationError('registerFormat replace must be true or false');
  if (typeof format !== 'string' || !FORMAT_RE.test(format) || format.length > MAX_FORMAT_LENGTH) throw new ValidationError(`bad format name ${format} (lower-case name.kind, at most ${MAX_FORMAT_LENGTH} characters)`);
  if (!Number.isSafeInteger(version) || version < 1) throw new ValidationError(`bad format version ${version}`);
  if (typeof validate !== 'function') throw new ValidationError(`registerFormat(${format}, ${version}) needs a validator function`);
  // A second, different validator for the same version would silently change what records
  // pass (only ever loosen one, on purpose: replace: true).
  const key = `${format}@${version}`;
  if (formats.has(key) && formats.get(key) !== validate && !replace) throw new ValidationError(`${format} v${version} is already registered with another validator (pass { replace: true } to loosen it on purpose)`);
  formats.set(key, validate);
}

export function isRegisteredFormat(format, version) {
  return formats.has(`${format}@${version}`);
}

export function validateBody(format, version, body) {
  const v = formats.get(`${format}@${version}`);
  if (!v) throw new ValidationError(`unknown format ${format} v${version}`);
  v(body);
}
