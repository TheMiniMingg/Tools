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
import { acquireLock } from './lockfile.js';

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
 * Check the store against the anchors in `file`, and only if nothing is
 * wrong, move the anchors forward to the current, published heads.
 * Warnings (clock flags, OS junk, new streams) are reported but don't stop
 * the anchors moving. Never moves an anchor backwards and never overwrites
 * anchors after a failed check.
 *
 * A missing anchors file is refused when the store already has records,
 * unless `initialize: true` is passed (first use, or a deliberate restart
 * of custody): otherwise losing the file would silently accept whatever the
 * store holds now.
 *
 * @param {object} store
 * @param {string} file
 * @param {{initialize?: boolean}} [opts]
 * @returns {Promise<{ok, reason?, check, anchors}>} check is store.verifyAll's result
 */
export async function checkAndAdvanceAnchors(store, file, { initialize = false } = {}) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const lock = await acquireLock(`${file}.lock`, { timeoutMs: 30_000 });
  try {
    const exists = await fs.access(file).then(() => true, () => false);
    const previous = await loadAnchors(file);
    const check = await store.verifyAll({ anchors: previous });
    if (!exists && !initialize && (await store.streams()).length) {
      return { ok: false, reason: 'NO_ANCHORS_FILE', detail: `no anchors file at ${file}, but the store has records; restore the file, or pass initialize: true to start custody from the current state`, check, anchors: previous };
    }
    if (!check.ok) return { ok: false, reason: 'CHECK_FAILED', check, anchors: previous };
    // Anchor only what is published: a record that is still local could yet be withdrawn.
    await store.flush();
    if ((await store.unpublished()) > 0) return { ok: false, reason: 'UNPUBLISHED', detail: 'the checkout has records not yet on the remote; anchors were not moved', check, anchors: previous };
    const current = await store.anchors();
    // Re-read under the lock and only ever move each anchor forward.
    const latest = await loadAnchors(file);
    const next = { ...latest };
    for (const [s, h] of Object.entries(current)) if (!latest[s] || h.seq >= latest[s].seq) next[s] = h;
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmp, `${canonicalize(next)}\n`);
    await fs.rename(tmp, file);
    return { ok: true, check, anchors: next };
  } finally {
    await lock.release();
  }
}
