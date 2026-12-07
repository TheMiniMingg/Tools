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
 *
 * - Problems stop everything (reason CHECK_FAILED).
 * - A missing or empty anchors file is refused when the store has records
 *   (NO_ANCHORS_FILE), and so is a stream the anchors don't know whose first
 *   record is older than the newest anchored record (UNANCHORED_STREAM):
 *   that is what losing anchors looks like. `initialize: true` starts
 *   custody from the current state on purpose; never pass it automatically.
 * - Clock warnings on records newer than the anchors hold that stream's
 *   anchor just before the first flagged record until someone looks and
 *   passes it in `acknowledge` ([{ stream, seq }]); the result lists them in
 *   `held`. Older, already-anchored warnings never block anything.
 * - Records not yet on the remote are never anchored (UNPUBLISHED).
 * Never moves an anchor backwards and never overwrites anchors after a refusal.
 *
 * @param {object} store
 * @param {string} file
 * @param {{initialize?: boolean, acknowledge?: Array<{stream: string, seq: number}>}} [opts]
 * @returns {Promise<{ok, reason?, detail?, check, anchors, held}>} check is store.verifyAll's result
 */
export async function checkAndAdvanceAnchors(store, file, { initialize = false, acknowledge = [] } = {}) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const lock = await acquireLock(`${file}.lock`, { timeoutMs: 30_000 });
  try {
    const previous = await loadAnchors(file);
    const check = await store.verifyAll({ anchors: previous });
    const refuse = (reason, detail) => ({ ok: false, reason, detail, check, anchors: previous, held: [] });
    const streams = await store.streams();
    const withRecords = [];
    for (const s of streams) if (await store.head(s).catch(() => null)) withRecords.push(s);
    if (!initialize && withRecords.length && !Object.keys(previous).length) {
      return refuse('NO_ANCHORS_FILE', `no anchors in ${file}, but the store has records; restore the file, or pass initialize: true to start custody from the current state`);
    }
    if (!check.ok) return refuse('CHECK_FAILED');
    if (!initialize) {
      let newest = 0;
      for (const [s, h] of Object.entries(previous)) {
        const r = await store.get(s, h.seq);
        if (r) newest = Math.max(newest, Date.parse(r.written_at));
      }
      for (const s of withRecords) {
        if (previous[s]) continue;
        const first = await store.get(s, 0);
        if (Date.parse(first.written_at) <= newest) {
          return refuse('UNANCHORED_STREAM', `stream ${s} is not in the anchors but its first record (${first.written_at}) is older than the newest anchored record; its anchor was lost. Restore the anchors file, or pass initialize: true`);
        }
      }
    }
    // Anchor only what is published: a record that is still local could yet be withdrawn.
    await store.flush();
    if ((await store.unpublished()) > 0) return refuse('UNPUBLISHED', 'the checkout has records not yet on the remote; anchors were not moved');
    const current = await store.anchors();
    const acked = new Set(acknowledge.map((a) => `${a.stream}#${a.seq}`));
    const held = [];
    for (const w of check.warnings) {
      if (!['time_backwards', 'time_future'].includes(w.kind) || !w.stream || !Number.isInteger(w.seq)) continue;
      if (initialize || (previous[w.stream] && w.seq <= previous[w.stream].seq) || acked.has(`${w.stream}#${w.seq}`)) continue;
      held.push({ stream: w.stream, seq: w.seq, kind: w.kind, detail: w.detail });
    }
    for (const [s, h] of Object.entries(current)) {
      const firstHeld = Math.min(...held.filter((x) => x.stream === s).map((x) => x.seq));
      if (Number.isFinite(firstHeld) && h.seq >= firstHeld) {
        const before = firstHeld > 0 ? await store.get(s, firstHeld - 1) : null;
        if (before) current[s] = { seq: before.seq, fingerprint: before.fingerprint };
        else delete current[s];
      }
    }
    // Re-read under the lock and only ever move each anchor forward.
    const latest = await loadAnchors(file);
    const next = { ...latest };
    for (const [s, h] of Object.entries(current)) if (!latest[s] || h.seq >= latest[s].seq) next[s] = h;
    await writeDurably(file, `${canonicalize(next)}\n`);
    return { ok: true, check, anchors: next, held };
  } finally {
    await lock.release();
  }
}

async function writeDurably(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const fh = await fs.open(tmp, 'wx');
  try {
    await fh.writeFile(text);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmp, file);
  const dh = await fs.open(path.dirname(file), 'r').catch(() => null);
  if (dh) await dh.sync().catch(() => {}).finally(() => dh.close());
}
