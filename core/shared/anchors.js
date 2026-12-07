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
import { toIso } from './time.js';

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export function validateAnchors(a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) throw new ValidationError('anchors must be an object');
  for (const [s, h] of Object.entries(a)) {
    if (!STREAM_RE.test(s)) throw new ValidationError(`anchors: bad stream name ${s}`);
    if (!h || !Number.isInteger(h.seq) || h.seq < 0 || !isFingerprint(h.fingerprint)) throw new ValidationError(`anchors.${s} must be {seq, fingerprint}`);
  }
  return a;
}

/**
 * The anchors file: {"custody": 1, "started_at": iso, "newest_at": iso, "heads": {stream: {seq, fingerprint}}}.
 * `custody` marks that custody has started (so an empty `heads` on a new
 * deployment is valid, while a missing, blank or emptied file is not).
 * `started_at` is when custody started (never changes) and `newest_at` the
 * written_at of the newest record ever anchored (from the records, not this
 * machine's clock): a stream missing from `heads` whose first record is
 * older than that existed at an earlier check, so its anchor was dropped,
 * not newly started. It survives an emptied `heads`. (A stream whose
 * only records are within the clock tolerance of the newest anchored one
 * cannot be told apart from a new stream; any older stream still stops the
 * check.)
 * A bare {stream: head} object from earlier versions is still read.
 * @returns {Promise<{started: boolean, startedAt: string|null, newestAt: string|null, heads: object}>}
 */
export async function loadAnchorFile(file) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { started: false, startedAt: null, newestAt: null, heads: {} };
    throw e;
  }
  if (!text.trim()) return { started: false, startedAt: null, newestAt: null, heads: {} };
  const v = parseStrict(text);
  if (v && typeof v === 'object' && !Array.isArray(v) && 'custody' in v) {
    if (v.custody !== 1 || Object.keys(v).some((k) => !['custody', 'started_at', 'newest_at', 'heads'].includes(k))) throw new ValidationError('anchors file: unknown format');
    for (const k of ['started_at', 'newest_at']) {
      if (v[k] !== undefined && (typeof v[k] !== 'string' || !ISO_RE.test(v[k]) || Number.isNaN(Date.parse(v[k])))) throw new ValidationError(`anchors file: ${k} must be an ISO time`);
    }
    return { started: true, startedAt: v.started_at ?? null, newestAt: v.newest_at ?? null, heads: validateAnchors(v.heads) };
  }
  const heads = validateAnchors(v);
  return { started: Object.keys(heads).length > 0, startedAt: null, newestAt: null, heads };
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
 *   the newest anchored record (also kept as `newest_at` in the file, so
 *   emptying `heads` does not hide it) (UNANCHORED_STREAM): that is what losing
 *   anchors looks like. `acknowledgeStreams: [name]` accepts named
 *   unanchored streams after a person has looked at them. `initialize: true`
 *   starts custody from the current state on purpose; never pass it
 *   automatically. A new deployment that starts custody on an empty store
 *   needs no `initialize` later.
 * - Clock warnings on records newer than the anchors hold that stream's
 *   anchor just before the first flagged record until someone looks and
 *   passes it in `acknowledge` ([{ stream, seq }]); the result lists them in
 *   `held`, and `partial` is true. Older, already-anchored warnings never
 *   block anything.
 * - Records not yet on the remote are never anchored (UNPUBLISHED).
 * - The file is only written while its lock is still held (LOCK_LOST otherwise).
 * Never moves an anchor backwards and never overwrites anchors after a refusal.
 *
 * @param {object} store
 * @param {string} file
 * @param {{initialize?: boolean, acknowledge?: Array<{stream: string, seq: number}>, acknowledgeStreams?: string[]}} [opts]
 * @returns {Promise<{ok, reason?, detail?, check, anchors, held, partial}>} check is store.verifyAll's result
 */
export async function checkAndAdvanceAnchors(store, file, { initialize = false, acknowledge = [], acknowledgeStreams = [] } = {}) {
  if (!Array.isArray(acknowledge) || acknowledge.some((a) => !a || !STREAM_RE.test(a.stream) || !Number.isInteger(a.seq) || a.seq < 0)) throw new ValidationError('acknowledge must be [{stream, seq}]');
  if (!Array.isArray(acknowledgeStreams) || acknowledgeStreams.some((x) => typeof x !== 'string' || !STREAM_RE.test(x))) throw new ValidationError('acknowledgeStreams must be a list of stream names');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const lock = await acquireLock(`${file}.lock`, { timeoutMs: 90_000 });
  try {
    return await store.exclusive(() => checkAndAdvanceLocked(store, file, lock, { initialize, acknowledge, acknowledgeStreams }));
  } finally {
    await lock.release();
  }
}

async function checkAndAdvanceLocked(store, file, lock, { initialize, acknowledge, acknowledgeStreams }) {
  const { started, startedAt, newestAt, heads: previous } = await loadAnchorFile(file);
  // Publish first, so the check sees (and anchors) only what is on the remote.
  let flushError = null;
  try {
    await store.flush();
  } catch (e) {
    flushError = e;
  }
  if (flushError || (await store.unpublished()) > 0) {
    return { ok: false, reason: 'UNPUBLISHED', detail: `the checkout has work not yet on the remote; anchors were not moved${flushError ? ` (${flushError.message})` : ''}`, check: null, anchors: previous, held: [], partial: false };
  }
  const check = await store.verifyAll({ anchors: previous });
  const refuse = (reason, detail) => ({ ok: false, reason, detail, check, anchors: previous, held: [], partial: false });
  const checked = Object.fromEntries(check.streams.filter((v) => v.head).map((v) => [v.stream, v.head]));
  if (!initialize && !started && Object.keys(checked).length) {
    return refuse('NO_ANCHORS_FILE', `no anchors in ${file}, but the store has records; restore the file, or pass initialize: true to start custody from the current state`);
  }
  if (!check.ok) return refuse('CHECK_FAILED');
  const acked = new Set(acknowledge.map((a) => `${a.stream}#${a.seq}`));
  const held = [];
  for (const w of check.warnings) {
    if (!TIME_KINDS.includes(w.kind) || !w.stream || !Number.isInteger(w.seq)) continue;
    if (initialize || (previous[w.stream] && w.seq <= previous[w.stream].seq) || acked.has(`${w.stream}#${w.seq}`)) continue;
    held.push({ stream: w.stream, seq: w.seq, kind: w.kind, detail: w.detail });
  }
  if (!initialize) {
    let newest = 0;
    for (const [s, h] of Object.entries(previous)) {
      const r = await store.get(s, h.seq);
      if (r) newest = Math.max(newest, Date.parse(r.written_at));
    }
    const since = newestAt ? Date.parse(newestAt) : 0;
    for (const s of Object.keys(checked)) {
      // A stream whose first record is held for a clock warning was left out on purpose.
      if (previous[s] || acknowledgeStreams.includes(s) || held.some((h) => h.stream === s && h.seq === 0)) continue;
      const first = await store.get(s, 0);
      const t = Date.parse(first.written_at);
      if (t < Math.max(newest, since) - CLOCK_TOLERANCE_MS) {
        return refuse('UNANCHORED_STREAM', `stream ${s} is not in the anchors but its first record (${first.written_at}) is older than the newest anchored record (${toIso(Math.max(newest, since))}); its anchor was lost. Restore the anchors file; or, after checking the stream, pass acknowledgeStreams: ['${s}']`);
      }
    }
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
  const reread = await loadAnchorFile(file);
  const latest = reread.heads;
  const next = { ...latest };
  for (const [s, h] of Object.entries(current)) if (!latest[s] || h.seq >= latest[s].seq) next[s] = h;
  // Custody's start time is kept once set; files from before it existed get it now.
  const started_at = reread.startedAt ?? startedAt ?? toIso(typeof store.clock === 'function' ? store.clock() : Date.now());
  let newestMs = reread.newestAt ? Date.parse(reread.newestAt) : 0;
  for (const [s, h] of Object.entries(next)) {
    const r = await store.get(s, h.seq);
    if (r) newestMs = Math.max(newestMs, Date.parse(r.written_at));
  }
  const newest_at = newestMs ? toIso(newestMs) : undefined;
  if (!(await lock.held())) return refuse('LOCK_LOST', `lost the lock on ${file}.lock while checking (the run was paused too long); anchors were not moved`);
  await writeDurably(file, `${canonicalize({ custody: 1, started_at, ...(newest_at ? { newest_at } : {}), heads: next })}\n`);
  return { ok: true, check, anchors: next, held, partial: held.length > 0 };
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
