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
import { CLOCK_TOLERANCE_MS, PUBLISH_DEADLINE_MS, recordPath } from './store/chained-store.js';

/**
 * How long after the last record of a batch (say, a run's commit window) a
 * check must start for late publication of that batch to be caught: clock
 * tolerance + the publish deadline + git's network timeout (default). A check
 * that starts this long after a record's `written_at` sees every honest copy
 * of it, so anything dated that early that shows up later is `late_publish`.
 */
export const SETTLE_MS = CLOCK_TOLERANCE_MS + PUBLISH_DEADLINE_MS + 120_000;

/** The longest settle time a check accepts (a day): longer would quietly switch off late detection. */
const MAX_SETTLE_MS = 24 * 3600_000;

/** SETTLE_MS for writers that use a different git `networkTimeoutMs`. */
export function settleMs({ networkTimeoutMs = 120_000 } = {}) {
  if (!Number.isFinite(networkTimeoutMs) || networkTimeoutMs <= 0) throw new ValidationError('networkTimeoutMs must be a positive number');
  const ms = CLOCK_TOLERANCE_MS + PUBLISH_DEADLINE_MS + networkTimeoutMs;
  // A check refuses a settle time past a day, so say so here, where the timeout is chosen.
  if (ms > MAX_SETTLE_MS) throw new ValidationError(`networkTimeoutMs ${networkTimeoutMs} gives a settle time over a day, which checks refuse; use a shorter timeout`);
  return ms;
}
import { toIso, toDate } from './time.js';

/** obj[key] only when it is obj's own (a stream named like an Object property must not read one). */
const own = (o, k) => (o && Object.hasOwn(o, k) ? o[k] : undefined);
/** Record-controlled text kept in the custody file is cut short, so records can't bloat it. */
const clip = (x) => (String(x ?? '').length > 500 ? `${String(x).slice(0, 500)}...` : String(x ?? ''));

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
 * The anchors file (one per project, kept outside the store):
 *
 *   {
 *     "custody": 1,
 *     "started_at": iso,        when custody started; never changes
 *     "checked_at": iso,        the checker's clock at the last successful check
 *     "newest_at": iso,         written_at of the newest record ever anchored
 *     "generation": n,          counts every write of the file (a run notes it; an older copy is then refused)
 *     "attempts": [ { at, heads } ],   refused checks since the last successful one that fetched: when, and the heads they saw
 *     "history_verified": sha,  (git) the commit whose history the last passing check verified; later checks scan only what came after it
 *     "heads": { stream: { seq, fingerprint } },
 *     "unreviewed": [ { stream, seq, kind, detail } ],   clock and late-publication warnings nobody has looked at yet
 *     "accepted_commits": [ { commit, reason, accepted_at } ],   history problems a person reviewed and accepted
 *     "accepted_duplicates": [ { stream, seq, reason, accepted_at } ]   reused request IDs a person reviewed and accepted
 *   }
 *
 * `custody` marks that custody has started (so an empty `heads` on a new
 * deployment is valid, while a missing, blank or emptied file is not).
 * `newest_at` comes from the records, not a clock, and survives an emptied
 * `heads`: a stream missing from `heads` whose first record is older than
 * it existed at an earlier check, so its anchor was dropped. (A stream whose
 * only records are within the clock tolerance of the newest anchored one
 * cannot be told apart from a new stream; any older stream still stops the
 * check.) Older files without the optional fields are still read, and so is
 * a bare {stream: head} object from the first version.
 * @returns {Promise<{started, startedAt, checkedAt, newestAt, generation, attempts, historyVerified, heads, unreviewed, acceptedCommits, acceptedDuplicates}>}
 */
export async function loadAnchorFile(file) {
  const empty = { started: false, startedAt: null, checkedAt: null, newestAt: null, generation: 0, attempts: [], historyVerified: null, heads: {}, unreviewed: [], acceptedCommits: [], acceptedDuplicates: [] };
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return empty;
    throw e;
  }
  if (!text.trim()) return empty;
  const v = parseStrict(text);
  if (v && typeof v === 'object' && !Array.isArray(v) && 'custody' in v) {
    const KEYS = ['custody', 'started_at', 'checked_at', 'newest_at', 'generation', 'attempts', 'history_verified', 'heads', 'unreviewed', 'accepted_commits', 'accepted_duplicates'];
    if (v.custody !== 1 || Object.keys(v).some((k) => !KEYS.includes(k))) throw new ValidationError('anchors file: unknown format');
    for (const k of ['started_at', 'checked_at', 'newest_at']) {
      if (v[k] !== undefined && !isIso(v[k])) throw new ValidationError(`anchors file: ${k} must be an ISO time`);
    }
    if (v.generation !== undefined && (!Number.isSafeInteger(v.generation) || v.generation < 0)) throw new ValidationError('anchors file: generation must be a whole number');
    const attempts = v.attempts ?? [];
    if (!Array.isArray(attempts) || attempts.some((a) => !a || typeof a !== 'object' || !isIso(a.at) || Object.keys(a).some((k) => !['at', 'heads', 'partial'].includes(k)) || (a.partial !== undefined && typeof a.partial !== 'string'))) throw new ValidationError('anchors file: attempts must be [{ at, heads, partial? }]');
    for (const a of attempts) validateAnchors(a.heads ?? {});
    if (v.history_verified !== undefined && (typeof v.history_verified !== 'string' || !SHA_RE.test(v.history_verified))) throw new ValidationError('anchors file: history_verified must be a full commit id');
    const unreviewed = v.unreviewed ?? [];
    if (!Array.isArray(unreviewed) || unreviewed.some((u) => !u || typeof u.stream !== 'string' || !STREAM_RE.test(u.stream) || (u.detail !== undefined && (typeof u.detail !== 'string' || u.detail.length > 2000)) || (u.count !== undefined && (!Number.isSafeInteger(u.count) || u.count < 1)) || !Number.isInteger(u.seq) || u.seq < 0 || typeof u.kind !== 'string' || (u.through !== undefined && (!Number.isInteger(u.through) || u.through < u.seq)))) throw new ValidationError('anchors file: unreviewed must be [{stream, seq, kind, detail, through?, count?}]');
    const acceptedCommits = v.accepted_commits ?? [];
    if (!Array.isArray(acceptedCommits) || acceptedCommits.some((c) => !c || typeof c.commit !== 'string' || !SHA_RE.test(c.commit) || typeof c.reason !== 'string')) throw new ValidationError('anchors file: accepted_commits must be [{commit, reason, accepted_at}]');
    const acceptedDuplicates = v.accepted_duplicates ?? [];
    if (!Array.isArray(acceptedDuplicates) || acceptedDuplicates.some((d) => !d || typeof d.stream !== 'string' || !STREAM_RE.test(d.stream) || !Number.isInteger(d.seq) || d.seq < 0 || typeof d.reason !== 'string')) throw new ValidationError('anchors file: accepted_duplicates must be [{stream, seq, reason, accepted_at}]');
    return { started: true, startedAt: v.started_at ?? null, checkedAt: v.checked_at ?? null, newestAt: v.newest_at ?? null, generation: v.generation ?? 0, attempts: attempts.map((a) => ({ at: a.at, heads: a.heads ?? {}, ...(a.partial !== undefined ? { partial: a.partial } : {}) })), historyVerified: v.history_verified ?? null, heads: validateAnchors(v.heads ?? {}), unreviewed, acceptedCommits, acceptedDuplicates };
  }
  const heads = validateAnchors(v);
  return { ...empty, started: Object.keys(heads).length > 0, heads };
}

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** The file form of a loaded anchors file (loadAnchorFile's shape back to JSON). */
function fileOf(cur) {
  return {
    custody: 1,
    ...(cur.startedAt ? { started_at: cur.startedAt } : {}),
    ...(cur.checkedAt ? { checked_at: cur.checkedAt } : {}),
    ...(cur.newestAt ? { newest_at: cur.newestAt } : {}),
    generation: cur.generation ?? 0,
    ...(cur.attempts?.length ? { attempts: cur.attempts } : {}),
    ...(cur.historyVerified ? { history_verified: cur.historyVerified } : {}),
    heads: cur.heads,
    unreviewed: cur.unreviewed,
    accepted_commits: cur.acceptedCommits,
    accepted_duplicates: cur.acceptedDuplicates,
  };
}
const isIso = (x) => typeof x === 'string' && ISO_RE.test(x) && !Number.isNaN(Date.parse(x));

/** The anchored heads from an anchors file ({} if there is none). */
export async function loadAnchors(file) {
  return (await loadAnchorFile(file)).heads;
}

/** The records a person accepted ([{ stream, seq }]), in the form the git store takes as `acceptDuplicates`. */
export async function loadAcceptedDuplicates(file) {
  return (await loadAnchorFile(file)).acceptedDuplicates.map((d) => ({ stream: d.stream, seq: d.seq }));
}

/**
 * The commits a person accepted, in the form the git store takes:
 * `openStore({ type: 'git', ..., acceptCommits: await loadAcceptedCommits(file) })`.
 * Open the store with them, or a checkout that already fetched an accepted
 * commit refuses to sync before the anchor check can pass them on.
 */
export async function loadAcceptedCommits(file) {
  return (await loadAnchorFile(file)).acceptedCommits.map((c) => c.commit);
}

// Record warnings that go to a person (unreviewed) when they are on records past the anchors.
const TIME_KINDS = ['time_backwards', 'time_future', 'unregistered_format'];

/**
 * Check the store against the anchors in `file` and, only if nothing is
 * wrong, move the anchors forward to exactly the heads that were checked.
 * Everything runs while the store is locked (git: the checkout's lock) and
 * the anchors file's own lock is held, and pending work is published first,
 * so what is anchored is exactly what was checked and is on the remote.
 *
 * - Problems stop everything (reason CHECK_FAILED).
 * - Anchors that were never started, or whose file is missing, blank or
 *   emptied, are refused when the store has records (NO_ANCHORS_FILE), and
 *   so is a stream the anchors don't know whose first record is older than
 *   the newest anchored record or `newest_at` (UNANCHORED_STREAM): that is
 *   what losing anchors looks like. `acknowledgeStreams: [name]` accepts
 *   named unanchored streams after a person has looked at them.
 *   `initialize: true` starts custody from the current state on purpose;
 *   never pass it automatically. A new deployment that starts custody on an
 *   empty store needs no `initialize` later.
 * - Anchors always move to what was checked: anchoring freezes records, it
 *   doesn't approve them. Clock warnings on records newer than the anchors,
 *   and records published late (dated before the previous check but not
 *   seen by it: `late_publish`), are added to `unreviewed` in the file and
 *   returned in the result until a person looks and passes them in
 *   `acknowledge` ([{ stream, seq }] or [{ stream, through: seq }]).
 *   Warnings already behind the anchors are never added again.
 * - Commits and reused request IDs a person reviewed (`acceptHistory`) turn
 *   their problems into `accepted_history` / `accepted_duplicate` warnings.
 * - The store is fetched (synced) inside the lock before the check, and
 *   `checked_at` is the time just before that fetch (SYNC_FAILED if it fails).
 * - Records not yet on the remote are never anchored (UNPUBLISHED).
 * - The file is only written while its lock is still held (LOCK_LOST otherwise).
 * - A refused check that fetched (at any step: the flush, the sync, or the
 *   check itself) adds { at, heads } to `attempts` in the file, so records
 *   dated well before it that it did not see are still flagged late; the
 *   result then has `file_written: true`, and the file must be saved like
 *   after a successful check.
 * - `settleMs` (default SETTLE_MS): use settleMs({ networkTimeoutMs }) when
 *   the writers use a longer git network timeout.
 * Never moves an anchor backwards and never overwrites anchors after a refusal.
 *
 * @param {object} store
 * @param {string} file
 * - Heads a refused check saw must still be on the chain, exactly (`attempt_head_lost`
 *   otherwise: records were removed or rewritten after it). `dropAttempts: true`
 *   (a person, after review) clears the refused checks instead.
 * @param {{initialize?: boolean, acknowledge?: Array<{stream: string, seq?: number, through?: number}>, acknowledgeStreams?: string[], resetCheckTime?: boolean, dropAttempts?: boolean, minGeneration?: number, settleMs?: number}} [opts]
 * @returns {Promise<{ok, reason?, detail?, check, anchors, unreviewed, generation, file_written, covered_through?, checked_at?}>} check is store.verifyAll's result; reason also CUSTODY_ROLLED_BACK, SYNC_FAILED, UNPUBLISHED, LOCK_LOST
 */
export async function checkAndAdvanceAnchors(store, file, { initialize = false, acknowledge = [], acknowledgeStreams = [], resetCheckTime = false, dropAttempts = false, minGeneration, settleMs: settle = SETTLE_MS } = {}) {
  if (!Number.isFinite(settle) || settle < CLOCK_TOLERANCE_MS || settle > MAX_SETTLE_MS) throw new ValidationError(`settleMs must be a number of milliseconds from ${CLOCK_TOLERANCE_MS} to ${MAX_SETTLE_MS} (use settleMs({ networkTimeoutMs }) for the writers' setting)`);
  if (minGeneration !== undefined && (!Number.isSafeInteger(minGeneration) || minGeneration < 0)) throw new ValidationError('minGeneration must be a whole number');
  const okAck = (a) => a && STREAM_RE.test(a.stream) && ((Number.isInteger(a.seq) && a.seq >= 0 && a.through === undefined) || (Number.isInteger(a.through) && a.through >= 0 && a.seq === undefined));
  if (!Array.isArray(acknowledge) || !acknowledge.every(okAck)) throw new ValidationError('acknowledge must be [{stream, seq}] or [{stream, through}]');
  if (!Array.isArray(acknowledgeStreams) || acknowledgeStreams.some((x) => typeof x !== 'string' || !STREAM_RE.test(x))) throw new ValidationError('acknowledgeStreams must be a list of stream names');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const lock = await acquireLock(`${file}.lock`, { timeoutMs: 90_000 });
  try {
    return await store.exclusive(() => checkAndAdvanceLocked(store, file, lock, { initialize, acknowledge, acknowledgeStreams, resetCheckTime, dropAttempts, minGeneration, settle }));
  } finally {
    await lock.release();
  }
}

/** At most this many refused checks are kept, each with at most this many stream heads (bounds the file). */
const MAX_ATTEMPTS = 20;
/** Past this many, unreviewed entries are kept as one range per stream and kind. */
const MAX_UNREVIEWED = 1000;

/**
 * Records can't bloat the file: past MAX_UNREVIEWED entries, each stream and kind becomes one
 * entry { stream, seq (the first), through (the last), count, kind, detail }, which a person
 * clears with acknowledge: [{ stream, through }].
 */
function compactUnreviewed(list) {
  if (list.length <= MAX_UNREVIEWED) return list;
  const groups = new Map();
  for (const u of list) {
    const k = `${u.stream}\0${u.kind}`;
    const last = u.through ?? u.seq;
    const g = groups.get(k);
    if (!g) groups.set(k, { stream: u.stream, kind: u.kind, seq: u.seq, through: last, count: u.count ?? 1, first: u, members: 1 });
    else {
      g.members++;
      if (u.seq < g.seq) {
        g.seq = u.seq;
        g.first = u;
      }
      g.through = Math.max(g.through, last);
      g.count += u.count ?? 1;
    }
  }
  // A group of one entry (a single record, or a range already) is kept as it is.
  return [...groups.values()].map((g) => (g.members === 1 ? g.first : { stream: g.stream, seq: g.seq, through: g.through, count: g.count, kind: g.kind, detail: clip(`${g.count} records from #${g.seq} to #${g.through}; the first: ${g.first.detail ?? ''}`) }));
}
const MAX_ATTEMPT_HEADS = 200;

/**
 * Attempts list with `entry` added: identical heads keep only the latest time.
 * Past MAX_ATTEMPTS the two oldest are merged into one that claims less: the
 * later time, and per stream the lower head (a stream only one saw is left
 * out). Claiming less only adds late warnings; it gives up the removal check
 * on what only the dropped heads saw, for the oldest refusals only.
 */
function addAttempt(list, entry) {
  const same = (a, b) => canonicalize(a) === canonicalize(b);
  const at = Date.parse(entry.at);
  // In the order given (the caller puts anchored streams first, so new streams can't crowd them out).
  const all = Object.keys(entry.heads);
  const names = all.slice(0, MAX_ATTEMPT_HEADS);
  const partial = [entry.partial, all.length > names.length ? `saw ${all.length} streams; only ${MAX_ATTEMPT_HEADS} are kept` : null].filter(Boolean).join('; ');
  entry = { at: entry.at, heads: Object.fromEntries(names.map((st) => [st, entry.heads[st]])), ...(partial ? { partial: clip(partial) } : {}) };
  let keep = list;
  const twin = keep.find((a) => same(a.heads, entry.heads) && !a.partial && !entry.partial);
  if (twin && Date.parse(twin.at) >= at) return keep;
  keep = keep.filter((a) => a !== twin);
  keep = [...keep, entry].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  while (keep.length > MAX_ATTEMPTS) {
    const [a, b] = keep;
    const heads = {};
    let lowered = 0;
    for (const st of Object.keys(a.heads)) {
      const x = a.heads[st];
      const y = own(b.heads, st);
      if (!y) continue;
      heads[st] = y.seq < x.seq ? y : x;
      if (y.seq !== x.seq || y.fingerprint !== x.fingerprint) lowered++;
    }
    // Claiming less gives up the removal check on what only the dropped or higher heads saw,
    // so the merged entry is partial: a person looks before it is dropped.
    const lost = [...new Set([...Object.keys(a.heads), ...Object.keys(b.heads)])].filter((st) => !own(heads, st));
    const p = [a.partial, b.partial, lost.length || lowered ? `merged with another attempt; ${lost.length} stream(s) only one of them saw were left out and ${lowered} kept at the lower head` : null].filter(Boolean).join('; ');
    keep = [{ at: Date.parse(a.at) > Date.parse(b.at) ? a.at : b.at, heads, ...(p ? { partial: clip(p) } : {}) }, ...keep.slice(2)];
  }
  return keep;
}

async function checkAndAdvanceLocked(store, file, lock, { initialize, acknowledge, acknowledgeStreams, resetCheckTime, dropAttempts, minGeneration, settle }) {
  const prev = await loadAnchorFile(file);
  // Only a record's time and fingerprint are needed here, so each is read alone and only that
  // is kept (loading whole streams would hold every body: a flood of large records can't make
  // the check hold them all).
  const summaries = new Map();
  const getRec = async (st, q) => {
    const k = `${st}#${q}`;
    if (!summaries.has(k)) {
      if (summaries.size >= 1_000_000) summaries.clear();
      const r = await store.readRecordFile(recordPath(st, q));
      summaries.set(k, r && r.stream === st && r.seq === q ? { seq: q, fingerprint: r.fingerprint, written_at: r.written_at } : null);
    }
    return summaries.get(k);
  };
  // An older copy of the file than one a run already saw (restored from a fallback, or
  // committed back by hand): it can't show removals made since, so nothing is checked or written.
  if (minGeneration !== undefined && prev.generation < minGeneration) {
    return { ok: false, reason: 'CUSTODY_ROLLED_BACK', detail: `${file} is at generation ${prev.generation}, but a run already saw generation ${minGeneration}: this is an older copy of the custody file; find the current one`, check: null, anchors: prev.heads, unreviewed: prev.unreviewed, generation: prev.generation, file_written: false };
  }
  const previous = prev.heads;
  store.backend?.acceptCommits?.(prev.acceptedCommits.map((c) => c.commit));
  store.backend?.acceptDuplicates?.(prev.acceptedDuplicates);
  const clockMs = () => toDate(typeof store.clock === 'function' ? store.clock() : Date.now()).getTime();
  const fetches = () => store.backend?.lastFetch?.() ?? null;
  const fetchMark = fetches()?.count ?? 0;
  const fetchedSinceStart = () => (fetches()?.count ?? 0) > fetchMark;
  // A refused check that fetched still saw what was published by the time it started:
  // that is kept in the file (`attempts`), so a check someone made fail on purpose
  // can't open a window for late records (see the late-publication rule below).
  // The file is written only while its lock is held, and only once custody has started.
  const recordAttempt = async (atMs, heads, partial = null) => {
    if (!prev.started || !(await lock.held())) return null;
    const cur = await loadAnchorFile(file);
    // Heads equal to the anchors add nothing (anchored records are checked anyway), so only the rest are kept.
    const sameAsAnchor = (st, h) => own(cur.heads, st)?.seq === h.seq && own(cur.heads, st)?.fingerprint === h.fingerprint;
    // Anchored streams first: past MAX_ATTEMPT_HEADS, streams the anchors don't know are the ones left out.
    const kept = Object.fromEntries(
      Object.entries(heads)
        .filter(([st, h]) => !sameAsAnchor(st, h))
        .sort(([a], [b]) => (own(cur.heads, a) ? 0 : 1) - (own(cur.heads, b) ? 0 : 1) || (a < b ? -1 : a > b ? 1 : 0)),
    );
    const attempts = addAttempt(cur.attempts, { at: toIso(atMs), heads: kept, ...(partial ? { partial } : {}) });
    const generation = (cur.generation ?? 0) + 1;
    await writeDurably(file, `${canonicalize({ ...fileOf(cur), generation, attempts })}\n`);
    return generation;
  };
  // Heads the last fetch saw, read from the fetched commit itself (it was refused, so
  // not checked out); an empty remote saw nothing.
  // An attempt that could not read everything it saw is kept as `partial`: later checks fail
  // until a person reviews (a record it saw might be removed without anyone noticing).
  const fetchedHeads = async () => {
    const tip = fetches()?.tip;
    if (!tip || !store.backend?.headsAt) return { heads: {}, partial: null };
    try {
      const r = await store.backend.headsAt(tip, { from: prev.heads, base: prev.historyVerified });
      return { heads: r.heads, partial: r.complete ? null : r.detail || 'incomplete' };
    } catch (e) {
      return { heads: {}, partial: `what it saw could not be read: ${e.message}` };
    }
  };
  const refused = async (atMs, result) => {
    const seen = fetchedSinceStart() ? await fetchedHeads() : null;
    const generation = seen ? await recordAttempt(atMs, seen.heads, seen.partial) : null;
    return { ...result, generation: generation ?? prev.generation, file_written: generation !== null };
  };
  // Publish first, so the check sees (and anchors) only what is on the remote.
  const flushMs = clockMs();
  let flushError = null;
  try {
    await store.flush();
  } catch (e) {
    flushError = e;
  }
  if (flushError?.code === 'INTEGRITY') {
    // The fetch inside the flush refused incoming commits: a history problem, with the commits to review.
    return refused(flushMs, { ok: false, reason: 'CHECK_FAILED', detail: flushError.message, commits: flushError.details?.commits ?? [], check: null, anchors: previous, unreviewed: prev.unreviewed });
  }
  if (flushError || (await store.unpublished()) > 0) {
    return refused(flushMs, { ok: false, reason: 'UNPUBLISHED', detail: `the checkout has work not yet on the remote; anchors were not moved${flushError ? ` (${flushError.message})` : ''}`, check: null, anchors: previous, unreviewed: prev.unreviewed });
  }
  // Then fetch, so the check sees everything published before it started:
  // `checked_at` is taken before the fetch, so nothing published by then is missed.
  const nowMs = clockMs();
  const fetched = !store.backend?.offline;
  try {
    await store.sync();
  } catch (e) {
    if (e?.code === 'INTEGRITY') return refused(nowMs, { ok: false, reason: 'CHECK_FAILED', detail: e.message, commits: e.details?.commits ?? [], check: null, anchors: previous, unreviewed: prev.unreviewed });
    return refused(nowMs, { ok: false, reason: 'SYNC_FAILED', detail: `could not fetch the latest records, so anchors were not moved: ${e.message}`, check: null, anchors: previous, unreviewed: prev.unreviewed });
  }
  let rawCheck;
  try {
    rawCheck = await store.verifyAll({ anchors: previous, historyFrom: prev.historyVerified });
  } catch (e) {
    // Whatever stopped the check, what the fetch saw is still kept.
    return refused(nowMs, { ok: false, reason: 'CHECK_FAILED', detail: `the check could not finish: ${e.message}`, commits: e.details?.commits ?? [], check: null, anchors: previous, unreviewed: prev.unreviewed });
  }
  // Records a person accepted (a reused request ID, or a body its format refuses) become warnings.
  const dupOk = (p) => ['duplicate_request', 'bad_body'].includes(p.kind) && prev.acceptedDuplicates.some((d) => d.stream === p.stream && d.seq === p.seq);
  const check = rawCheck.problems.some(dupOk)
    ? (() => {
        const problems = rawCheck.problems.filter((p) => !dupOk(p));
        const warnings = [...rawCheck.warnings, ...rawCheck.problems.filter(dupOk).map((p) => ({ ...p, kind: p.kind === 'bad_body' ? 'accepted_bad_body' : 'accepted_duplicate' }))];
        return { ...rawCheck, ok: problems.length === 0, problems, warnings };
      })()
    : rawCheck;
  const checked = Object.fromEntries(check.streams.filter((v) => v.head).map((v) => [v.stream, v.head]));
  // A refused check saw records up to a head only where the stream checked out whole
  // (a stream with a gap or another problem counts as unseen: more warnings, never fewer).
  const seenWhole = Object.fromEntries(check.streams.filter((v) => v.head && v.ok).map((v) => [v.stream, v.head]));
  // Heads a refused check saw are soft anchors: a record it saw must still be there,
  // exactly, or someone removed or rewrote it after the refusal (rewound the branch).
  // (Only on a checkout that just fetched: an offline one may simply not have them yet.)
  if (!dropAttempts && fetched) {
    const lost = new Map();
    for (const a of prev.attempts) {
      for (const [st, h] of Object.entries(a.heads)) {
        const r = await getRec(st, h.seq).catch(() => null);
        if (r?.fingerprint === h.fingerprint) continue;
        const k = `${st}#${h.seq}#${h.fingerprint}`;
        if (!lost.has(k)) lost.set(k, { stream: st, seq: h.seq, kind: 'attempt_head_lost', detail: `a refused check at ${a.at} saw ${st}#${h.seq} (${h.fingerprint}), which is ${r ? 'now a different record' : 'gone'}: records were removed or rewritten after that check. After review, a person passes dropAttempts: true` });
      }
    }
    for (const a of prev.attempts) {
      if (a.partial) lost.set(`partial#${a.at}`, { kind: 'attempt_partial', detail: `a refused check at ${a.at} could not record everything it saw (${a.partial}), so records it saw may have been removed since without being noticed. After review, a person passes dropAttempts: true` });
    }
    if (lost.size) {
      for (const x of lost.values()) check.problems.push(x);
      check.ok = false;
    }
  }
  // Refused after the fetch passed: what it saw is what the fetch brought. On git that is read
  // from the fetched commit (each stream up to its first damaged record, so one bad record
  // can't hide the ones before it); elsewhere, the streams that checked out whole.
  const refuse = async (reason, detail) => {
    const seen = store.backend?.headsAt && fetches() ? await fetchedHeads() : { heads: seenWhole, partial: null };
    const generation = fetched ? await recordAttempt(nowMs, seen.heads, seen.partial) : null;
    return { ok: false, reason, detail, check, anchors: previous, unreviewed: prev.unreviewed, generation: generation ?? prev.generation, file_written: generation !== null };
  };
  if (!initialize && !prev.started && Object.keys(checked).length) {
    return refuse('NO_ANCHORS_FILE', `no anchors in ${file}, but the store has records; restore the file, or pass initialize: true to start custody from the current state`);
  }
  if (!check.ok) return refuse('CHECK_FAILED');
  // On git, which records of streams new to the anchors were already there at the last verified
  // commit (so the last passing check saw them). A stream whose first record was not is new since
  // then, whatever its dates say: it is judged as new, never taken for a stream whose anchor was lost.
  const presentBefore = new Map(); // stream -> Set of seqs present at history_verified
  if (prev.historyVerified && store.backend?.recordsAt) {
    for (const st of Object.keys(checked)) {
      if (own(previous, st)) continue;
      try {
        presentBefore.set(st, await store.backend.recordsAt(prev.historyVerified, st));
      } catch {
        // unknown: judged by dates alone, as on other backends
      }
    }
  }
  const newSinceVerified = (st) => presentBefore.has(st) && !presentBefore.get(st).has(0);
  if (!initialize) {
    let newest = prev.newestAt ? Date.parse(prev.newestAt) : 0;
    for (const [s, h] of Object.entries(previous)) {
      const r = await getRec(s, h.seq);
      const t = r ? Date.parse(r.written_at) : 0;
      // A record dated in the future doesn't count (see newest_at).
      if (t <= nowMs + CLOCK_TOLERANCE_MS) newest = Math.max(newest, t);
    }
    for (const s of Object.keys(checked)) {
      if (own(previous, s) || acknowledgeStreams.includes(s) || newSinceVerified(s)) continue;
      const first = await getRec(s, 0);
      // An honest first record can land up to settle after its time, from a clock up to the tolerance off.
      if (Date.parse(first.written_at) < newest - settle - CLOCK_TOLERANCE_MS) {
        return refuse('UNANCHORED_STREAM', `stream ${s} is not in the anchors but its first record (${first.written_at}) is older than the newest anchored record (${toIso(newest)}): its anchor was lost, or its records were backdated. Restore the anchors file; or, after checking the stream and its records' dates, pass acknowledgeStreams: ['${s}']`);
      }
    }
  }
  // Warnings for a person to look at: earlier unreviewed ones, plus new ones on records past the anchors.
  // A range entry is cleared only by a `through` that covers all of it.
  const isAcked = (u) => acknowledge.some((a) => a.stream === u.stream && (u.through !== undefined ? a.through !== undefined && u.through <= a.through : a.seq === u.seq || (a.through !== undefined && u.seq <= a.through)));
  const key = (u) => `${u.stream}#${u.seq}#${u.kind}${u.through !== undefined ? `#${u.through}` : ''}`;
  const review = new Map();
  for (const u of prev.unreviewed) if (!isAcked(u)) review.set(key(u), u);
  // Once custody has started, warnings are computed even with `initialize` (it re-adopts streams, it doesn't wave records through).
  if (prev.started) {
    const beyond = (st, seq) => !own(previous, st) || seq > own(previous, st).seq;
    // A stream re-adopted with `initialize`, or one a person accepted with acknowledgeStreams,
    // is judged only on records newer than the newest anchored time (a person vetted the older
    // ones). Every other stream new to the anchors is judged on all its records.
    const vetted = (st) => initialize || acknowledgeStreams.includes(st);
    // (On git, only for records already there at the last verified commit: one published since
    // is judged whatever a person accepted, and so is every record of a stream new since then.)
    const exemptAt = (st, q) => !presentBefore.has(st) || presentBefore.get(st).has(q);
    const floorOf = (st, q) => (own(previous, st) || !vetted(st) || !prev.newestAt || !exemptAt(st, q) ? -Infinity : Date.parse(prev.newestAt));
    for (const w of check.warnings) {
      if (!TIME_KINDS.includes(w.kind) || !w.stream || !Number.isInteger(w.seq) || !beyond(w.stream, w.seq)) continue;
      if (!own(previous, w.stream)) {
        const r = await getRec(w.stream, w.seq);
        if (r && Date.parse(r.written_at) <= floorOf(w.stream, w.seq)) continue;
      }
      const u = { stream: w.stream, seq: w.seq, kind: w.kind, detail: clip(w.detail) };
      // New warnings are kept even if `acknowledge` covers them: nobody has seen them yet.
      if (!review.has(key(u))) review.set(key(u), u);
    }
    // Published late: dated before the last check, but that check did not see it.
    const ahead = (iso) => Date.parse(iso) > nowMs + CLOCK_TOLERANCE_MS;
    const futureAttempts = prev.attempts.filter((a) => ahead(a.at));
    const futureCheck = Boolean((prev.checkedAt && ahead(prev.checkedAt)) || futureAttempts.length);
    if (futureCheck) {
      // Either the last checker's clock ran ahead or this one's is behind: judging records
      // against that time would flag every honest record, so say so and skip it this time.
      if (prev.checkedAt && ahead(prev.checkedAt)) check.warnings.push({ kind: 'checked_at_future', detail: `${file} says the last check ran at ${prev.checkedAt}, later than this checker's clock (${toIso(nowMs)}); late publication can't be judged until the clocks agree. Check both machines' clocks, then pass resetCheckTime: true once` });
      for (const a of futureAttempts) check.warnings.push({ kind: 'attempt_future', detail: `${file} records a refused check at ${a.at}, later than this checker's clock (${toIso(nowMs)}); late publication can't be judged until the clocks agree. Check both machines' clocks, then pass resetCheckTime: true once` });
      // Every new record goes to a person instead, so nothing is anchored unjudged in silence.
      for (const [st, h] of Object.entries(checked)) {
        for (let q = own(previous, st) ? own(previous, st).seq + 1 : 0; q <= h.seq; q++) {
          const r = await getRec(st, q);
          if (!r || Date.parse(r.written_at) <= floorOf(st, q)) continue;
          const u = { stream: st, seq: q, kind: 'late_unjudged', detail: `${st}#${q} (dated ${r.written_at}) arrived while an earlier check time in ${file} was ahead of this checker's clock (${toIso(nowMs)}), so whether it was published late could not be judged` };
          if (!review.has(key(u))) review.set(key(u), u);
        }
      }
    }
    const lastCheck = prev.checkedAt ? Date.parse(prev.checkedAt) : -Infinity;
    const attempts = prev.attempts.filter((a) => Date.parse(a.at) > lastCheck);
    if ((prev.checkedAt || attempts.length) && !futureCheck) {
      // Honest copies land up to settleMs after their written_at, so only records dated
      // more than that before a fetch that did not see them were published late.
      const fpCache = new Map();
      const fingerprintAt = async (st, q) => {
        const k = `${st}#${q}`;
        if (!fpCache.has(k)) fpCache.set(k, (await getRec(st, q))?.fingerprint ?? null);
        return fpCache.get(k);
      };
      // An attempt saw record q if its head for the stream is at or past q on this same chain.
      const saw = async (a, st, q) => {
        const h = own(a.heads, st);
        return Boolean(h && q <= h.seq && (await fingerprintAt(st, h.seq)) === h.fingerprint);
      };
      for (const [st, h] of Object.entries(checked)) {

        for (let q = own(previous, st) ? own(previous, st).seq + 1 : 0; q <= h.seq; q++) {
          const r = await getRec(st, q);
          if (!r) continue;
          const t = Date.parse(r.written_at);
          // Seen by neither the last successful check nor every later refused one that fetched.
          // (A vetted stream's records at or before newest_at are exempt from the first rule only:
          // a refused check that did not see a record is evidence a person can't have reviewed.)
          let missedBy = t > floorOf(st, q) && t < lastCheck - settle ? prev.checkedAt : null;
          for (const a of attempts) {
            if (missedBy) break;
            if (t < Date.parse(a.at) - settle && !(await saw(a, st, q))) missedBy = a.at;
          }
          if (missedBy) {
            const u = { stream: st, seq: q, kind: 'late_publish', detail: `${st}#${q} is dated ${r.written_at}, well before a check (${missedBy}) that did not see it: it was published late, or its writer's clock was behind` };
            if (!review.has(key(u))) review.set(key(u), u);
          }
        }
      }
    }
  }
  if (prev.started && !prev.checkedAt && !initialize) {
    check.warnings.push({ kind: 'no_check_time', detail: `${file} has no checked_at, so records published late since the last check can't be flagged; carry the whole anchors file between runs, not just the heads` });
  }
  const unreviewed = compactUnreviewed([...review.values()]).sort((a, b) => (a.stream < b.stream ? -1 : a.stream > b.stream ? 1 : a.seq - b.seq));
  // Re-read and only ever move each anchor forward.
  const reread = await loadAnchorFile(file);
  const latest = reread.heads;
  const next = { ...latest };
  for (const [s, h] of Object.entries(checked)) if (!own(latest, s) || h.seq >= own(latest, s).seq) next[s] = h;
  let newestMs = reread.newestAt ? Date.parse(reread.newestAt) : 0;
  for (const [s, h] of Object.entries(next)) {
    const r = await getRec(s, h.seq);
    const t = r ? Date.parse(r.written_at) : 0;
    // A record dated in the future (a writer's clock ahead) doesn't count: it would make honest new streams look old.
    if (t <= nowMs + CLOCK_TOLERANCE_MS) newestMs = Math.max(newestMs, t);
  }
  // A store opened offline fetched nothing, so this check saw no more than the last one did.
  // Never moved back (a slow clock on this run must not widen the window for late records).
  // resetCheckTime (a person, after fixing a clock) is the one way to move it back.
  const checkedAtOut = fetched ? toIso(resetCheckTime ? nowMs : Math.max(nowMs, reread.checkedAt ? Date.parse(reread.checkedAt) : 0)) : reread.checkedAt;
  // Refused checks newer than the stored check time still count (an offline check moves
  // nothing, and one dated ahead of this clock stays until clocks agree); resetCheckTime
  // (a person, after fixing a clock) drops the ones ahead of this clock.
  const keptAttempts = dropAttempts ? [] : reread.attempts.filter((a) => (!resetCheckTime || Date.parse(a.at) <= nowMs + CLOCK_TOLERANCE_MS) && (!checkedAtOut || Date.parse(a.at) > Date.parse(checkedAtOut)));
  const out = {
    custody: 1,
    started_at: reread.startedAt ?? prev.startedAt ?? toIso(nowMs),
    ...(checkedAtOut ? { checked_at: checkedAtOut } : {}),
    // Counts every write, so a run can note it and an older copy of the file can be recognised.
    generation: (reread.generation ?? 0) + 1,
    ...(newestMs ? { newest_at: toIso(newestMs) } : {}),
    ...(keptAttempts.length ? { attempts: keptAttempts } : {}),
    // The commit whose history is now verified: later checks scan only what came after it.
    // (Only from a check that fetched: an offline checkout may hold commits the remote never gets.)
    ...((fetched && check.history?.head) || reread.historyVerified ? { history_verified: (fetched && check.history?.head) || reread.historyVerified } : {}),
    heads: next,
    unreviewed,
    accepted_commits: reread.acceptedCommits,
    accepted_duplicates: reread.acceptedDuplicates,
  };
  if (!(await lock.held())) return refuse('LOCK_LOST', `lost the lock on ${file}.lock while checking (the run was paused too long); anchors were not moved`);
  await writeDurably(file, `${canonicalize(out)}\n`);
  // Records dated before this time that show up later will be flagged late_publish
  // (none while the stored check time is ahead of this checker's clock).
  const clocksAgree = out.checked_at && Date.parse(out.checked_at) <= nowMs + CLOCK_TOLERANCE_MS && keptAttempts.every((a) => Date.parse(a.at) <= nowMs + CLOCK_TOLERANCE_MS);
  // From the earlier of the stored check time and this run's own fetch time, so it never claims more than this run saw.
  const coveredThrough = clocksAgree ? toIso(Math.min(Date.parse(out.checked_at), fetched ? nowMs : Infinity) - settle) : null;
  // checked_at: every record this check anchored was on the remote by then (null offline: nothing was fetched).
  return { ok: true, check, anchors: next, unreviewed, covered_through: coveredThrough, checked_at: fetched ? toIso(nowMs) : null, generation: out.generation, file_written: true };
}

/**
 * Record that a person reviewed and accepts:
 * - `commits`: commits that break the history rules (for example an edit in
 *   the GitHub web editor that was then reverted). Syncs then pass them and
 *   checks report them as `accepted_history` warnings instead of stopping.
 *   Their content is still checked at the tip.
 * - `duplicates`: records ([{ stream, seq }]) that reuse a request ID
 *   already used earlier in their stream (pushed by hand, or by a bug).
 *   They can't be removed without breaking the chain, so once accepted they
 *   are reported as `accepted_duplicate` warnings; the earlier record keeps
 *   the request ID.
 * Run by a person (CLI), never automatically. Custody must have started,
 * except on a new deployment whose very first check already fails: then
 * pass `startCustody: true`, which starts custody with no anchors (the
 * next check anchors every stream, as `initialize` would).
 * @param {string} file the anchors file
 * @param {{ commits?: string[], duplicates?: Array<{stream: string, seq: number}>, reason: string, now?: Date }} opts
 */
export async function acceptHistory(file, { commits = [], duplicates = [], reason, startCustody = false, now = new Date() }) {
  if (!Array.isArray(commits) || commits.some((c) => typeof c !== 'string' || !SHA_RE.test(c))) throw new ValidationError('commits must be full commit ids (as the error that refused them lists)');
  if (!Array.isArray(duplicates) || duplicates.some((d) => !d || !STREAM_RE.test(d.stream) || !Number.isInteger(d.seq) || d.seq < 0)) throw new ValidationError('duplicates must be [{stream, seq}]');
  if (!commits.length && !duplicates.length) throw new ValidationError('nothing to accept: give commits or duplicates');
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 1000) throw new ValidationError('a reason (up to 1000 characters) is required');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const lock = await acquireLock(`${file}.lock`, { timeoutMs: 90_000 });
  try {
    const cur = await loadAnchorFile(file);
    if (!cur.started && !startCustody) throw new ValidationError(`custody has not started in ${file}; on a new deployment whose first check fails, pass startCustody: true`);
    if (!cur.started && Object.keys(cur.heads).length) throw new ValidationError(`${file} holds anchors in an old format; run a check first`);
    const at = toIso(now);
    const haveC = new Set(cur.acceptedCommits.map((c) => c.commit));
    const haveD = new Set(cur.acceptedDuplicates.map((d) => `${d.stream}#${d.seq}`));
    const out = {
      custody: 1,
      started_at: cur.startedAt ?? at,
      ...(cur.checkedAt ? { checked_at: cur.checkedAt } : {}),
      ...(cur.newestAt ? { newest_at: cur.newestAt } : {}),
      generation: (cur.generation ?? 0) + 1,
      ...(cur.attempts.length ? { attempts: cur.attempts } : {}),
      ...(cur.historyVerified ? { history_verified: cur.historyVerified } : {}),
      heads: cur.heads,
      unreviewed: cur.unreviewed,
      accepted_commits: [...cur.acceptedCommits, ...[...new Set(commits)].filter((c) => !haveC.has(c)).map((commit) => ({ commit, reason: reason.trim(), accepted_at: at }))],
      accepted_duplicates: [...cur.acceptedDuplicates, ...duplicates.filter((d) => !haveD.has(`${d.stream}#${d.seq}`)).map((d) => ({ stream: d.stream, seq: d.seq, reason: reason.trim(), accepted_at: at }))],
    };
    if (!(await lock.held())) throw new ValidationError('lost the anchors file lock; nothing was written');
    await writeDurably(file, `${canonicalize(out)}\n`);
    return { accepted_commits: out.accepted_commits, accepted_duplicates: out.accepted_duplicates };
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
