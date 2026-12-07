// SHA-256 fingerprints over canonical JSON.
import { createHash } from 'node:crypto';
import { canonicalize } from './canonical-json.js';

export const FINGERPRINT_PREFIX = 'sha256:';
const FP_RE = /^sha256:[0-9a-f]{64}$/;

/** Hex SHA-256 of a string or bytes. */
export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** 'sha256:<hex>' of the canonical JSON of a value. */
export function fingerprint(value) {
  return FINGERPRINT_PREFIX + sha256Hex(canonicalize(value));
}

/** 'sha256:<hex>' of raw text or bytes (for instructions, prompts, files). */
export function fingerprintText(data) {
  return FINGERPRINT_PREFIX + sha256Hex(data);
}

export function isFingerprint(s) {
  return typeof s === 'string' && FP_RE.test(s);
}
