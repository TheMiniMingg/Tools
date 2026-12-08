// core/inspector/formats.js: the Inspector's record formats.
//
//   inspector.observation v1  one call to an observed source, failures included
//   inspector.capture v1      the reference capture both arms cite
//
// Validators only ever loosen for a version that has records (see
// registerFormat in docs/INTERFACES.md); a stricter rule needs a new version.

import { registerFormat, ValidationError, isIsoUtc, isFingerprint, canonicalize } from '../shared/index.js';

export const STREAM = 'inspector';
export const OBSERVATION = 'inspector.observation';
export const CAPTURE = 'inspector.capture';
export const STATUSES = ['ok', 'partial', 'failed'];
export const CAPTURE_ID_RE = /^[A-Za-z0-9:._-]{1,128}$/;
export const SUBJECT_RE = /^[A-Za-z0-9.^=_-]{1,32}$/;
const KIND_RE = /^[a-z][a-z0-9_]{0,39}$/;

export const LIMITS = {
  tool: 100,
  error: 500,
  warning: 500,
  warnings: 50,
  missing: 100,
  field: 200,
  argsBytes: 8 * 1024,
  slimBytes: 16 * 1024,
  items: 500,
  source: 100,
  runId: 200,
};

const bad = (what, why) => {
  throw new ValidationError(`${what}: ${why}`);
};
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isoOrNull = (v, what) => {
  if (v !== null && !isIsoUtc(v)) bad(what, 'must be a UTC ISO time or null');
};
const fpOrNull = (v, what) => {
  if (v !== null && !isFingerprint(v)) bad(what, 'must be a sha256:<hex> fingerprint or null');
};
const strOrNull = (v, max, what) => {
  if (v !== null && (typeof v !== 'string' || v.length > max)) bad(what, `must be text of at most ${max} characters, or null`);
};
const bytes = (v) => Buffer.byteLength(canonicalize(v));
const onlyKeys = (o, keys, what) => {
  for (const k of Object.keys(o)) if (!keys.includes(k)) bad(what, `unknown field ${k}`);
};
const stringList = (v, maxItems, maxLen, what) => {
  if (!Array.isArray(v) || v.length > maxItems) bad(what, `must be a list of at most ${maxItems}`);
  for (const s of v) if (typeof s !== 'string' || s.length > maxLen) bad(what, `entries must be text of at most ${maxLen} characters`);
};

const OBS_KEYS = ['run_id', 'index', 'slot', 'source', 'tool', 'args', 'subject', 'kind', 'status', 'error', 'ms', 'observed_at', 'response_blob', 'response_bytes', 'as_of', 'generated_at', 'source_time', 'subject_times', 'warnings', 'missing', 'slim'];

export function validateObservation(b) {
  if (!isObj(b)) bad('observation', 'body must be an object');
  onlyKeys(b, OBS_KEYS, 'observation');
  if (typeof b.run_id !== 'string' || !b.run_id || b.run_id.length > LIMITS.runId) bad('run_id', `text of 1 to ${LIMITS.runId} characters`);
  if (!Number.isSafeInteger(b.index) || b.index < 0) bad('index', 'a whole number from 0');
  strOrNull(b.slot, 40, 'slot');
  if (typeof b.source !== 'string' || !b.source || b.source.length > LIMITS.source) bad('source', `text of 1 to ${LIMITS.source} characters`);
  if (typeof b.tool !== 'string' || !b.tool || b.tool.length > LIMITS.tool) bad('tool', `text of 1 to ${LIMITS.tool} characters`);
  if (!isObj(b.args) || bytes(b.args) > LIMITS.argsBytes) bad('args', `an object of at most ${LIMITS.argsBytes} bytes`);
  if (b.subject !== null && (typeof b.subject !== 'string' || !SUBJECT_RE.test(b.subject))) bad('subject', 'a symbol or null');
  if (b.kind !== null && (typeof b.kind !== 'string' || !KIND_RE.test(b.kind))) bad('kind', 'a lower-case kind name or null');
  if (!STATUSES.includes(b.status)) bad('status', STATUSES.join(', '));
  strOrNull(b.error, LIMITS.error, 'error');
  if (b.status === 'failed' && !b.error) bad('error', 'a failed call says why');
  if (b.ms !== null && !(Number.isFinite(b.ms) && b.ms >= 0)) bad('ms', 'a non-negative number or null');
  if (!isIsoUtc(b.observed_at)) bad('observed_at', 'a UTC ISO time');
  fpOrNull(b.response_blob, 'response_blob');
  if (b.response_bytes !== null && !(Number.isSafeInteger(b.response_bytes) && b.response_bytes >= 0)) bad('response_bytes', 'a whole number or null');
  isoOrNull(b.as_of, 'as_of');
  isoOrNull(b.generated_at, 'generated_at');
  isoOrNull(b.source_time, 'source_time');
  // Optional: each subject's own time in a batch response (null where the source gave none).
  if (b.subject_times !== undefined && b.subject_times !== null) {
    if (!isObj(b.subject_times) || Object.keys(b.subject_times).length > LIMITS.missing) bad('subject_times', `an object of at most ${LIMITS.missing} subjects, or null`);
    for (const [k, v] of Object.entries(b.subject_times)) {
      if (!SUBJECT_RE.test(k)) bad('subject_times', `${JSON.stringify(k).slice(0, 40)} is not a symbol`);
      isoOrNull(v, `subject_times.${k}`);
    }
  }
  stringList(b.warnings, LIMITS.warnings, LIMITS.warning, 'warnings');
  stringList(b.missing, LIMITS.missing, LIMITS.field, 'missing');
  if (b.slim !== null && bytes(b.slim) > LIMITS.slimBytes) bad('slim', `at most ${LIMITS.slimBytes} bytes`);
}

const ITEM_KEYS = ['subject', 'price', 'quote_as_of', 'source_as_of', 'missing', 'chain_blob', 'bars_blob', 'observations'];

export function validateCaptureItem(it, i) {
  const w = `items[${i}]`;
  if (!isObj(it)) bad(w, 'must be an object');
  onlyKeys(it, ITEM_KEYS, w);
  if (typeof it.subject !== 'string' || !SUBJECT_RE.test(it.subject)) bad(`${w}.subject`, 'a symbol');
  if (it.price !== null && !(Number.isFinite(it.price) && it.price > 0)) bad(`${w}.price`, 'a positive number or null');
  isoOrNull(it.quote_as_of, `${w}.quote_as_of`);
  isoOrNull(it.source_as_of, `${w}.source_as_of`);
  stringList(it.missing, 20, 100, `${w}.missing`);
  if (it.price === null && !it.missing.includes('price')) bad(`${w}.missing`, 'a capture without a price lists price as missing');
  if (it.chain_blob !== undefined) fpOrNull(it.chain_blob, `${w}.chain_blob`);
  if (it.bars_blob !== undefined) fpOrNull(it.bars_blob, `${w}.bars_blob`);
  if (it.observations !== undefined) {
    if (!Array.isArray(it.observations) || it.observations.length > 20) bad(`${w}.observations`, 'a list of at most 20');
    for (const o of it.observations) {
      if (!isObj(o) || !Number.isSafeInteger(o.seq) || o.seq < 0 || !isFingerprint(o.fingerprint) || Object.keys(o).length !== 2) bad(`${w}.observations`, 'entries are { seq, fingerprint }');
    }
  }
}

export function validateCapture(b) {
  if (!isObj(b)) bad('capture', 'body must be an object');
  onlyKeys(b, ['capture_id', 'reference_time', 'observed_at', 'items'], 'capture');
  if (typeof b.capture_id !== 'string' || !CAPTURE_ID_RE.test(b.capture_id)) bad('capture_id', 'letters, digits and : . _ - (1 to 128)');
  if (!isIsoUtc(b.reference_time)) bad('reference_time', 'a UTC ISO time');
  isoOrNull(b.observed_at, 'observed_at');
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > LIMITS.items) bad('items', `a list of 1 to ${LIMITS.items}`);
  b.items.forEach(validateCaptureItem);
  const seen = new Set();
  for (const it of b.items) {
    if (seen.has(it.subject)) bad('items', `${it.subject} appears twice`);
    seen.add(it.subject);
  }
}

let registered = false;
export function registerInspectorFormats() {
  if (registered) return;
  registerFormat(OBSERVATION, 1, validateObservation);
  registerFormat(CAPTURE, 1, validateCapture);
  registered = true;
}
registerInspectorFormats();
