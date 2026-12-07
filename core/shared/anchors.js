// Anchor custody. An anchor is the head ({seq, fingerprint}) of each stream,
// kept OUTSIDE the store, so that removing or re-sealing the newest records
// can be detected later. The CLI keeps them in a local file (for example
// ~/.integrity/<project>.anchors.json); scheduled runs print them to their
// run summary and pass the previous run's anchors back in.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parseStrict, canonicalize } from './canonical-json.js';
import { isFingerprint } from './fingerprint.js';
import { ValidationError } from './errors.js';
import { STREAM_RE } from './envelope.js';

export function validateAnchors(a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) throw new ValidationError('anchors must be an object');
  for (const [s, h] of Object.entries(a)) {
    if (!STREAM_RE.test(s)) throw new ValidationError(`anchors: bad stream name ${s}`);
    if (!h || !Number.isInteger(h.seq) || h.seq < 0 || !isFingerprint(h.fingerprint)) throw new ValidationError(`anchors.${s} must be {seq, fingerprint}`);
  }
  return a;
}

/** Read an anchors file; {} if it doesn't exist. */
export async function loadAnchors(file) {
  try {
    return validateAnchors(parseStrict(await fs.readFile(file, 'utf8')));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
}

/**
 * Check the store against the anchors in `file`, and only if everything is
 * intact, move the anchors forward to the current heads. Never moves an
 * anchor backwards and never overwrites anchors after a failed check.
 * @returns {Promise<{ok, check, anchors}>} check is store.verifyAll's result
 */
export async function checkAndAdvanceAnchors(store, file) {
  const previous = await loadAnchors(file);
  const check = await store.verifyAll({ anchors: previous });
  if (!check.ok) return { ok: false, check, anchors: previous };
  const next = { ...previous };
  for (const [s, h] of Object.entries(await store.anchors())) {
    if (!previous[s] || h.seq >= previous[s].seq) next[s] = h;
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await fs.writeFile(tmp, `${canonicalize(next)}\n`);
  await fs.rename(tmp, file);
  return { ok: true, check, anchors: next };
}
