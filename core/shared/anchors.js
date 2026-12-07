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
import { CLOCK_TOLERANCE_MS } from './store/chained-store.js';

export function validateAnchors(a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) throw new ValidationError('anchors must be an object');
  for (const [s, h] of Object.entries(a)) {
    if (!STREAM_RE.test(s)) throw new ValidationError(`anchors: bad stream name ${s}`);
    if (!h || !Number.isInteger(h.seq) || h.seq < 0 || !isFingerprint(h.fingerprint)) throw new ValidationError(`anchors.${s} must be {seq, fingerprint}`);
  }
  return a;
}

/**
 * The anchors file: {"custody": 1, "heads": {stream: {seq, fingerprint}}}.
 * `custody` marks that custody has started (so an empty `heads` on a new
 * deployment is valid, while a missing, blank or emptied file is not).
 * A bare {stream: head} object from earlier versions is still read.
 * @returns {Promise<{started: boolean, heads: object}>}
 */
export async function loadAnchorFile(file) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { started: false, heads: {} };
    throw e;
  }
  if (!text.trim()) return { started: false, heads: {} };
  const v = parseStrict(text);
  if (v && typeof v === 'object' && !Array.isArray(v) && 'custody' in v) {
    if (v.custody !== 1 || Object.keys(v).some((k) => !['custody', 'heads'].includes(k))) throw new ValidationError('anchors file: unknown format');
    return { started: true, heads: validateAnchors(v.heads) };
  }
  const heads = validateAnchors(v);
  return { started: Object.keys(heads).length > 0, heads };
}

/** The anchored heads from an anchors file ({} if there is none). */
export async function loadAnchors(file) {
  return (await loadAnchorFile(file)).heads;
}

const TIME_KINDS = ['time_backwards', 'time_future'];

/**
 * Check the store against the anchors in `file`, and only if nothing is
 * wrong, move the anchors forward to the heads that were just checked.
 * Everything runs while the store is locked (git: the checkout's lock), and
 * pending work is published first, so what is anchored is exactly what was
 * checked and is on the remote.
 *
 * - Problems stop everything (reason CHECK_FAILED).
 * - Anchors that were never started, or whose file is missing, blank or
 *   emptied, are refused when the store has records (NO_ANCHORS_FILE), and
 *   so is a stream the anchors don't know whose first record is older than
 *   the newest anchored record (UNANCHORED_STREAM): that is what losing
 *   anchors looks like. `initialize: true` starts custody from the current
 *   state on purpose; never pass it automatically. A new deployment that
 *   starts custody on an empty store needs no `initialize` later.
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
  const lock = await acquireLock(`${file}.lock`, { timeoutMs: 90_000 });
  try {
    return await store.exclusive(() => checkAndAdvanceLocked(store, file, { initialize, acknowledge }));
  } finally {
    await lock.release();
  }
}

async function checkAndAdvanceLocked(store, file, { initialize, acknowledge }) {
  const { started, heads: previous } = await loadAnchorFile(file);
  // Publish first, so the check sees (and anchors) only what is on the remote.
  let flushError = null;
  try {
    await store.flush();
  } catch (e) {
    flushError = e;
  }
  if (flushError || (await store.unpublished()) > 0) {
    return { ok: false, reason: 'UNPUBLISHED', detail: `the checkout has work not yet on the remote; anchors were not moved${flushError ? ` (${flushError.message})` : ''}`, check: null, anchors: previous, held: [] };
  }
  const check = await store.verifyAll({ anchors: previous });
  const refuse = (reason, detail) => ({ ok: false, reason, detail, check, anchors: previous, held: [] });
  const checked = Object.fromEntries(check.streams.filter((v) => v.head).map((v) => [v.stream, v.head]));
  if (!initialize && !started && Object.keys(checked).length) {
    return refuse('NO_ANCHORS_FILE', `no anchors in ${file}, but the store has records; restore the file, or pass initialize: true to start custody from the current state`);
  }
  if (!check.ok) return refuse('CHECK_FAILED');
  if (!initialize) {
    let newest = 0;
    for (const [s, h] of Object.entries(previous)) {
      const r = await store.get(s, h.seq);
      if (r) newest = Math.max(newest, Date.parse(r.written_at));
    }
    for (const s of Object.keys(checked)) {
      if (previous[s]) continue;
      const first = await store.get(s, 0);
      if (Date.parse(first.written_at) < newest - CLOCK_TOLERANCE_MS) {
        return refuse('UNANCHORED_STREAM', `stream ${s} is not in the anchors but its first record (${first.written_at}) is older than the newest anchored record; its anchor was lost. Restore the anchors file, or pass initialize: true`);
      }
    }
  }
  const acked = new Set(acknowledge.map((a) => `${a.stream}#${a.seq}`));
  const held = [];
  for (const w of check.warnings) {
    if (!TIME_KINDS.includes(w.kind) || !w.stream || !Number.isInteger(w.seq)) continue;
    if (initialize || (previous[w.stream] && w.seq <= previous[w.stream].seq) || acked.has(`${w.stream}#${w.seq}`)) continue;
    held.push({ stream: w.stream, seq: w.seq, kind: w.kind, detail: w.detail });
  }
  const current = { ...checked };
  for (const [s, h] of Object.entries(current)) {
    const firstHeld = Math.min(...held.filter((x) => x.stream === s).map((x) => x.seq));
    if (Number.isFinite(firstHeld) && h.seq >= firstHeld) {
      const before = firstHeld > 0 ? await store.get(s, firstHeld - 1) : null;
      if (before) current[s] = { seq: before.seq, fingerprint: before.fingerprint };
      else delete current[s];
    }
  }
  // Re-read and only ever move each anchor forward.
  const latest = (await loadAnchorFile(file)).heads;
  const next = { ...latest };
  for (const [s, h] of Object.entries(current)) if (!latest[s] || h.seq >= latest[s].seq) next[s] = h;
  await writeDurably(file, `${canonicalize({ custody: 1, heads: next })}\n`);
  return { ok: true, check, anchors: next, held };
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
