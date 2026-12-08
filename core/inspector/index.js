// core/inspector/index.js: the Data Inspector (docs/INTERFACES.md section 3).
//
// Saves what an observed source served, when, with fingerprints; keeps the
// reference capture both arms cite; and answers what a value was at a moment
// and whether a forecast's cited values match what was saved.

import { canonicalize, toIso, isIsoUtc, systemClock, zonedDate, formatNy, ValidationError, RejectedError } from '../shared/index.js';
import { STREAM, OBSERVATION, CAPTURE, STATUSES, CAPTURE_ID_RE, SUBJECT_RE, LIMITS, registerInspectorFormats } from './formats.js';
import { REQUEST_ID_RE } from '../shared/envelope.js';
import { parseResponse, locate, valuesMatch, sameNumber, show } from './values.js';

export { STREAM, OBSERVATION, CAPTURE } from './formats.js';
export { parseResponse, locate, valuesMatch, sameNumber, parsePath } from './values.js';
export { urlSource, folderSource } from './sources.js';

registerInspectorFormats();

export const ANSWERS = ['VERIFIED', 'ABSENT', 'UNKNOWN', 'CONFLICT', 'LIVE', 'NOT_RECORDED'];
const DEFAULT_FRESHNESS = { quote: 60, chain: 1200, daily_bar: 86400 };
const DEFAULT_WRITER = { kind: 'observer', id: 'observer' };

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** Text safe to store: lone surrogates replaced (canonical JSON refuses them). */
const cleanText = (s) => String(s ?? '').replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
/** At most n UTF-16 units, never cutting a character in half. */
const clip = (s, n) => {
  let t = cleanText(s);
  if (t.length <= n) return t;
  t = t.slice(0, n - 3);
  if (/[\uD800-\uDBFF]$/.test(t)) t = t.slice(0, -1);
  return `${t}...`;
};
const MAX_ATTEMPTS = 5;
/** A time a source gave, as UTC ISO; null when it isn't a time with a zone. */
function isoOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  try {
    return toIso(v);
  } catch {
    return null;
  }
}
const argsKey = (a) => {
  try {
    return canonicalize(isObj(a) ? a : {});
  } catch {
    return null;
  }
};
const safeJson = (v) => {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
};
/** Runner tool names carry a source prefix (mingstreet__get_stock); observations use the bare name. */
const bareTool = (t) => String(t ?? '').replace(/^(?:[a-z0-9-]+__)+/i, '');

export function createInspector({ store, clock = systemClock, config = {}, liveTools = [], timezone, describe } = {}) {
  if (!store || typeof store.append !== 'function') throw new ValidationError('createInspector needs a store');
  const freshness = { ...DEFAULT_FRESHNESS, ...(isObj(config?.freshness_seconds) ? config.freshness_seconds : {}) };
  const tz = timezone || config?.timezone || 'America/New_York';
  const live = new Set([...liveTools].map(bareTool));
  const now = () => toIso(clock());

  async function records() {
    return (await store.view(STREAM)).records;
  }
  const summary = (r) => ({ seq: r.seq, fingerprint: r.fingerprint, written_at: r.written_at, ...r.body });

  // ---- observe -------------------------------------------------------------

  /**
   * `retryFailed`: a target whose last saved observation for this run failed is called
   * again, saved under `runId:index:rN` (the failed one stays), up to 5 attempts per run.
   * `retryFailed: 'partial'` also calls again a target whose last observation was partial.
   */
  async function observe({ source, targets, runId, writer = DEFAULT_WRITER, slot = null, retryFailed = false } = {}) {
    if (!source || typeof source.call !== 'function' || typeof source.name !== 'string' || !source.name) throw new ValidationError('observe needs a source with a name and call(target)');
    if (!Array.isArray(targets)) throw new ValidationError('observe needs a list of targets');
    if (typeof runId !== 'string' || !runId || runId.length > LIMITS.runId || !REQUEST_ID_RE.test(`${runId}:${targets.length}:r${MAX_ATTEMPTS}`)) throw new ValidationError(`runId must be printable ASCII without spaces and short enough for request IDs (with ${targets.length} targets, at most ${Math.min(LIMITS.runId, 200 - `:${targets.length}:r${MAX_ATTEMPTS}`.length)} characters)`);
    if (slot !== null && (typeof slot !== 'string' || slot.length > 40)) throw new ValidationError('slot must be text of at most 40 characters, or null');
    // Every target is checked before anything is called, so a bad one can't stop a run halfway.
    targets.forEach((t, i) => {
      if (!isObj(t) || typeof t.tool !== 'string' || !t.tool || t.tool.length > LIMITS.tool) throw new ValidationError(`targets[${i}] needs a tool (at most ${LIMITS.tool} characters)`);
      if (t.subject !== undefined && t.subject !== null && (typeof t.subject !== 'string' || !SUBJECT_RE.test(t.subject))) throw new ValidationError(`targets[${i}].subject is not a symbol`);
      if (t.args !== undefined && !isObj(t.args)) throw new ValidationError(`targets[${i}].args must be an object`);
      let size;
      try {
        size = Buffer.byteLength(canonicalize(t.args ?? {}));
      } catch (err) {
        throw new ValidationError(`targets[${i}].args must be plain JSON (${err.message})`);
      }
      if (size > LIMITS.argsBytes) throw new ValidationError(`targets[${i}].args is ${size} bytes; at most ${LIMITS.argsBytes}`);
    });
    const view = await store.view(STREAM);
    const attemptsOf = (i) => {
      const out = [];
      for (let n = 0; n < MAX_ATTEMPTS; n++) {
        const r = view.byRequestId.get(n ? `${runId}:${i}:r${n}` : `${runId}:${i}`);
        if (!r) break;
        out.push(r);
      }
      return out;
    };
    // A run ID reused for different targets would return old records for new questions.
    targets.forEach((t, i) => {
      for (const r of attemptsOf(i)) {
        const b = r.body;
        if (r.format !== OBSERVATION || b.tool !== t.tool || argsKey(b.args) !== argsKey(t.args) || (b.subject ?? null) !== (t.subject ?? null)) {
          throw new RejectedError('RUN_ID_REUSED', `run ${runId} already saved target ${i} as ${b?.tool ?? r.format} ${b?.subject ?? ''} (inspector#${r.seq}); use a new run ID for different targets`, { seq: r.seq });
        }
      }
    });
    const out = [];
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      const prior = attemptsOf(i);
      const last = prior[prior.length - 1];
      let res;
      const retryable = last && prior.length < MAX_ATTEMPTS && (last.body.status === 'failed' ? !!retryFailed : last.body.status === 'partial' && retryFailed === 'partial');
      if (last && !retryable) {
        // Already saved by an earlier attempt of this run: nothing new is called or written
        // (append publishes a copy this checkout holds but never pushed).
        res = await store.append(STREAM, () => ({ format: last.format, version: last.version, body: last.body, writer: last.writer }), { requestId: last.request_id });
        // The record is compared with itself above, so whether another writer saved it is judged here.
        if (!res.foreign && (last.writer?.kind !== writer.kind || last.writer?.id !== writer.id)) res = { ...res, foreign: true };
      } else {
        const requestId = prior.length ? `${runId}:${i}:r${prior.length}` : `${runId}:${i}`;
        const body = await observeOne(source, target, { runId, index: i, slot });
        try {
          res = await store.append(STREAM, () => ({ format: OBSERVATION, version: 1, body, writer }), { requestId });
        } catch (err) {
          if (err?.code !== 'VALIDATION') throw err;
          // Whatever the source sent, the call is recorded: as failed, with why it couldn't be kept.
          const { subject_times: _drop, ...kept } = body;
          const fallback = { ...kept, status: 'failed', error: clip(`the observation could not be saved as received: ${err.message}`, LIMITS.error), warnings: [], missing: [], slim: null, as_of: null, generated_at: null, source_time: null };
          res = await store.append(STREAM, () => ({ format: OBSERVATION, version: 1, body: fallback, writer }), { requestId });
        }
      }
      const b = res.record.body;
      out.push({ index: i, run_id: b.run_id, tool: b.tool, subject: b.subject, status: b.status, error: b.error, seq: res.record.seq, fingerprint: res.record.fingerprint, created: res.created, foreign: res.foreign, attempt: prior.length + (res.created ? 1 : 0) });
    }
    const count = (st) => out.filter((o) => o.status === st).length;
    return { run_id: runId, observations: out, ok: count('ok'), partial: count('partial'), failed: count('failed') };
  }

  async function observeOne(source, target, { runId, index, slot }) {
    const warnings = [];
    let r;
    try {
      r = (await source.call(target)) || {};
    } catch (err) {
      r = { status: 'failed', error: err?.message || String(err) };
    }
    const observedAt = isoOrNull(r.observed_at ?? r.observedAt) || now();
    let status = STATUSES.includes(r.status) ? r.status : r.ok === true ? 'ok' : 'failed';
    let blob = null;
    let size = null;
    // The exact bytes received when the source has them, else its text.
    const raw = r.bytes instanceof Uint8Array && r.bytes.length ? r.bytes : typeof r.text === 'string' && r.text.length ? r.text : null;
    if (raw !== null) {
      try {
        blob = await store.putBlobBytes(raw);
        size = typeof raw === 'string' ? Buffer.byteLength(raw) : raw.length;
      } catch (err) {
        // A response that can't be kept is not evidence of anything: the call counts as failed.
        status = 'failed';
        r = { ...r, error: `the response could not be kept: ${err?.message || err}` };
      }
    } else if (status !== 'failed') {
      status = 'partial';
      warnings.push('the source returned no response text');
    }
    let d = {};
    if (status !== 'failed' && r.json !== undefined && typeof source.describe === 'function') {
      try {
        d = source.describe(target, r.json) || {};
      } catch (err) {
        warnings.push(clip(`describe failed: ${err?.message || err}`, LIMITS.warning));
      }
    }
    const missing = Array.isArray(d.missing) ? d.missing.slice(0, LIMITS.missing).map((m) => clip(m, LIMITS.field)) : [];
    if (status === 'ok' && missing.length) status = 'partial';
    if (raw === null && status !== 'failed' && !missing.includes('response')) missing.push('response');
    let slim = d.slim === undefined ? null : d.slim;
    if (slim !== null) {
      try {
        if (Buffer.byteLength(canonicalize(slim)) > LIMITS.slimBytes) {
          slim = null;
          warnings.push('the slim copy was too large to keep');
        }
      } catch {
        slim = null;
        warnings.push('the slim copy was not plain JSON');
      }
    }
    for (const w of Array.isArray(d.warnings) ? d.warnings : []) if (warnings.length < LIMITS.warnings) warnings.push(clip(typeof w === 'string' ? w : safeJson(w), LIMITS.warning));
    const args = isObj(target.args) ? target.args : {};
    const errText = (e) => (e && typeof e === 'object' ? (e.code ? `${e.code}: ${e.message ?? ''}` : e.message) : e);
    let error = r.error ? clip(errText(r.error), LIMITS.error).trim() : '';
    if (status === 'failed' && !error) error = 'failed with no reason given';
    return {
      run_id: runId,
      index,
      slot,
      source: clip((typeof r.source === "string" && r.source) || source.name, LIMITS.source),
      tool: clip(target.tool, LIMITS.tool),
      args,
      subject: target.subject ?? null,
      kind: typeof target.kind === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(target.kind) ? target.kind : null,
      status,
      error: error || null,
      ms: Number.isFinite(r.ms) && r.ms >= 0 ? r.ms : null,
      observed_at: observedAt,
      response_blob: blob,
      response_bytes: size,
      as_of: isoOrNull(d.as_of),
      generated_at: isoOrNull(d.generated_at),
      source_time: isoOrNull(d.source_time),
      ...subjectTimes(d.subject_times),
      warnings,
      missing,
      slim,
    };
  }

  /** A describe()'s subject_times kept only when every entry is a symbol with a UTC time or null. */
  function subjectTimes(t) {
    if (!isObj(t)) return {};
    const out = {};
    for (const [k, v] of Object.entries(t).slice(0, LIMITS.missing)) if (SUBJECT_RE.test(k)) out[k] = isoOrNull(v);
    return Object.keys(out).length ? { subject_times: out } : {};
  }

  /** One observation with its saved response parsed: { observation, json, complete, note }; null if seq is not an observation. */
  /** The stored record at seq in the inspector stream, or null. */
  async function captureRecord(seq) {
    const r = await store.get(STREAM, seq).catch(() => null);
    return r && r.format === CAPTURE ? r : null;
  }

  async function readObservation(seq) {
    const r = await store.get(STREAM, seq).catch(() => null);
    if (!r || r.format !== OBSERVATION) return null;
    const text = r.body.response_blob ? await store.getBlobText(r.body.response_blob).catch(() => null) : null;
    const parsed = text === null ? { json: null, complete: false, note: r.body.response_blob ? 'the saved response is missing from the store' : 'no response was saved' } : parseResponse(text);
    return { observation: summary(r), ...parsed };
  }

  // ---- captures ------------------------------------------------------------

  async function saveCapture({ captureId, referenceTime, items, observedAt = null, writer = DEFAULT_WRITER } = {}) {
    if (typeof captureId !== 'string' || !CAPTURE_ID_RE.test(captureId)) throw new ValidationError('captureId: letters, digits and : . _ - (1 to 128 characters)');
    const ref = toIso(referenceTime);
    if (!Array.isArray(items) || !items.length || items.length > LIMITS.items) throw new ValidationError(`items: a list of 1 to ${LIMITS.items}`);
    const clean = [];
    for (const [i, it] of items.entries()) {
      if (!isObj(it) || typeof it.subject !== 'string') throw new ValidationError(`items[${i}] needs a subject`);
      const price = it.price === undefined || it.price === null ? null : it.price;
      const missing = Array.isArray(it.missing) ? [...it.missing] : [];
      if (price === null && !missing.includes('price')) missing.push('price');
      const item = { subject: it.subject, price, quote_as_of: isoOrNull(it.quote_as_of), source_as_of: isoOrNull(it.source_as_of), missing };
      // Large parts go in blobs, so the record stays small.
      if (it.chain !== undefined && it.chain !== null) item.chain_blob = await store.putBlob(it.chain);
      else if (it.chain_blob !== undefined) item.chain_blob = it.chain_blob;
      if (it.bars !== undefined && it.bars !== null) item.bars_blob = await store.putBlob(it.bars);
      else if (it.bars_blob !== undefined) item.bars_blob = it.bars_blob;
      if (it.observations !== undefined) item.observations = it.observations;
      clean.push(item);
    }
    const body = { capture_id: captureId, reference_time: ref, observed_at: isoOrNull(observedAt), items: clean };
    const refMs = Date.parse(ref);
    const requestId = `capture:${captureId}`;
    const res = await store.append(
      STREAM,
      (view) => {
        // One capture per ID and per reference time: the arms find it by either. (This
        // capture's own earlier save is not a twin: a retry returns it.)
        const twin = view.records.find((r) => r.format === CAPTURE && r.request_id !== requestId && (r.body.capture_id === captureId || Date.parse(r.body.reference_time) === refMs));
        if (twin) throw new RejectedError('DUPLICATE_CAPTURE', `inspector#${twin.seq} is already the capture ${twin.body.capture_id === captureId ? `with ID ${captureId}` : `for ${ref}`}`, { seq: twin.seq, fingerprint: twin.fingerprint });
        return { format: CAPTURE, version: 1, body, writer };
      },
      { requestId },
    );
    // The same ID saved before with other content: that one stands, and this call saved nothing.
    if (!res.created && res.mismatch !== false) {
      throw new RejectedError('DUPLICATE_CAPTURE', `capture ${captureId} is already saved (inspector#${res.record.seq}) with different content; nothing was saved`, { seq: res.record.seq, fingerprint: res.record.fingerprint });
    }
    return res;
  }

  async function shapeCapture(r, { chains = false, bars = false } = {}) {
    const items = [];
    for (const it of r.body.items) {
      const x = { ...it };
      if (chains && it.chain_blob) {
        x.chain = await store.getBlob(it.chain_blob);
        if (x.chain === null) x.chain_missing = true;
      }
      if (bars && it.bars_blob) {
        x.bars = await store.getBlob(it.bars_blob);
        if (x.bars === null) x.bars_missing = true;
      }
      items.push(x);
    }
    return { capture_id: r.body.capture_id, reference_time: r.body.reference_time, observed_at: r.body.observed_at, written_at: r.written_at, seq: r.seq, fingerprint: r.fingerprint, writer: r.writer, items };
  }

  async function getCapture(id, opts = {}) {
    const all = (await records()).filter((r) => r.format === CAPTURE && r.body.capture_id === id);
    if (!all.length) return null;
    const c = await shapeCapture(all[0], opts);
    // Only a hand-pushed record could share an ID; the first one counts, and the rest are named.
    if (all.length > 1) c.duplicates = all.slice(1).map((r) => ({ seq: r.seq, fingerprint: r.fingerprint }));
    return c;
  }

  /** Exactly this record (seq and fingerprint), or null. */
  async function captureAt({ seq, fingerprint, id }, opts = {}) {
    if (!Number.isSafeInteger(seq) || seq < 0) return null;
    const r = await store.get(STREAM, seq).catch(() => null);
    if (!r || r.format !== CAPTURE || r.fingerprint !== fingerprint || (id !== undefined && r.body.capture_id !== id)) return null;
    return shapeCapture(r, opts);
  }

  async function latestCapture({ at, ...opts } = {}) {
    const atMs = Date.parse(toIso(at ?? clock()));
    let best = null;
    for (const r of await records()) {
      if (r.format !== CAPTURE) continue;
      const t = Date.parse(r.body.reference_time);
      if (t <= atMs && (!best || t > Date.parse(best.body.reference_time))) best = r;
    }
    return best ? shapeCapture(best, opts) : null;
  }

  async function listCaptures({ from, to } = {}) {
    const lo = from ? Date.parse(toIso(from)) : -Infinity;
    const hi = to ? Date.parse(toIso(to)) : Infinity;
    return (await records()).filter((r) => r.format === CAPTURE && Date.parse(r.body.reference_time) >= lo && Date.parse(r.body.reference_time) <= hi).map((r) => ({ capture_id: r.body.capture_id, reference_time: r.body.reference_time, seq: r.seq, fingerprint: r.fingerprint, written_at: r.written_at, subjects: r.body.items.map((i) => i.subject) }));
  }

  // ---- reading observations -------------------------------------------------

  async function listObservations({ tool, subject, from, to, runId, slot } = {}) {
    const lo = from ? Date.parse(toIso(from)) : -Infinity;
    const hi = to ? Date.parse(toIso(to)) : Infinity;
    return (await records())
      .filter((r) => r.format === OBSERVATION)
      .filter((r) => (tool === undefined || r.body.tool === bareTool(tool)) && (subject === undefined || r.body.subject === subject) && (runId === undefined || r.body.run_id === runId) && (slot === undefined || r.body.slot === slot))
      .filter((r) => {
        const t = Date.parse(r.body.observed_at);
        return t >= lo && t <= hi;
      })
      .map(summary);
  }

  async function readValue(r, path, subject) {
    const b = r.body;
    let text = null;
    if (b.response_blob) text = await store.getBlobText(b.response_blob).catch(() => null);
    let parsed;
    let from = 'response';
    if (text !== null) parsed = parseResponse(text);
    else if (b.slim !== null) {
      parsed = { json: b.slim, complete: false, note: 'only the slim copy was kept' };
      from = 'slim copy';
    } else return { found: false, complete: false, note: b.response_blob ? 'the saved response is missing from the store' : 'no response was saved' };
    if (parsed.json === null) return { found: false, complete: false, note: parsed.note, error: parsed.error };
    const hit = locate(parsed.json, path, { subject });
    return { ...hit, complete: parsed.complete && b.status === 'ok' && from === 'response', from, note: parsed.note };
  }

  /** An observation of a batch (args with a list, such as tickers) covers a question about part of it. */
  function covers(observed, asked) {
    if (!isObj(observed) || !isObj(asked)) return false;
    const keys = new Set([...Object.keys(observed), ...Object.keys(asked)]);
    let batch = false;
    for (const k of keys) {
      const o = observed[k];
      const a = asked[k];
      if (Array.isArray(o) && Array.isArray(a) && a.length && a.every((x) => o.some((y) => argsKey({ v: y }) === argsKey({ v: x })))) {
        batch = true;
        continue;
      }
      if (argsKey({ v: o }) !== argsKey({ v: a })) return false;
    }
    return batch;
  }

  function times(iso) {
    return iso ? { utc: iso, new_york: formatNy(iso) } : null;
  }

  /**
   * What the source showed for tool(args) at `path` at time `at`: the latest
   * observation at or before `at` (a later correction never changes an
   * earlier answer), with how old the value was.
   */
  /** How an observation answers a question: whose value, whether a position names no one, and its time. */
  function reading(r, { args, key, path, subject }) {
    const b = r.body;
    // From a batch, the question's own single ticker is the subject; positions in a batch name no one.
    const fromBatch = argsKey(b.args) !== key;
    const asked = Object.values(isObj(args) ? args : {}).find((x) => Array.isArray(x) && x.length === 1 && typeof x[0] === 'string');
    const named = /\[(?:symbol|ticker|subject)=([^\]]+)\]/i.exec(path)?.[1]?.replace(/^["']|["']$/g, '');
    const subj = subject ?? named ?? (fromBatch && asked ? asked[0] : b.subject ?? undefined);
    // A batch (asked as one or not) names no one by position.
    const many = fromBatch || Object.values(isObj(b.args) ? b.args : {}).some((x) => Array.isArray(x) && x.length > 1) || Object.keys(b.subject_times ?? {}).length > 1;
    const positional = many && !subj && /\[\d+\]/.test(path);
    // A time the source didn't give with a zone can't be judged fresh or not.
    const timeMissing = b.missing.some((m) => /as_?of|_at$|time/i.test(m) && (!m.includes('[') || (subj && m.toUpperCase().includes(`[${String(subj).toUpperCase()}]`))));
    // When the source left a time out, the response's as_of (often the call time) is not used in its place.
    const anyTimeMissing = b.missing.some((m) => /as_?of|_at$|time/i.test(m));
    // A batch that gives each subject's own time is judged by that subject's time only.
    const own = subj && isObj(b.subject_times) ? Object.entries(b.subject_times).find(([k]) => k.toUpperCase() === String(subj).toUpperCase()) : null;
    if (subj && isObj(b.subject_times)) return { subj, positional, timeMissing: timeMissing || !own?.[1], stamp: own?.[1] ?? null };
    const stamp = timeMissing ? null : b.source_time ?? (anyTimeMissing ? null : b.as_of);
    return { subj, positional, timeMissing, stamp };
  }

  async function valueAt({ tool, args = {}, path, at, subject, kind } = {}) {
    if (typeof tool !== 'string' || !tool) throw new ValidationError('valueAt needs a tool');
    if (typeof path !== 'string' || !path) throw new ValidationError('valueAt needs a path');
    const atIso = toIso(at ?? clock());
    const atMs = Date.parse(atIso);
    const key = argsKey(args);
    const name = bareTool(tool);
    const obs = (await records())
      .filter((r) => r.format === OBSERVATION && r.body.tool === name && (argsKey(r.body.args) === key || covers(r.body.args, args)))
      .sort((a, b) => Date.parse(a.body.observed_at) - Date.parse(b.body.observed_at) || a.seq - b.seq);
    const before = obs.filter((r) => Date.parse(r.body.observed_at) <= atMs);
    const later = obs.length - before.length;
    const base = { tool: name, args, path, at: times(atIso) };
    if (!before.length) {
      const out = { ...base, answer: 'UNKNOWN', value: null, observation: null, reason: obs.length ? `before observing started (the first observation is at ${obs[0].body.observed_at})` : 'this was never observed', why_not: [] };
      // A provider's own timestamp can support a separate answer, labeled as such.
      // The value with the latest provider time at or before `at`, as PI02 picks the latest observation.
      let best = null;
      for (const r of obs) {
        if (r.body.status === 'failed') continue;
        const { subj, positional, timeMissing, stamp } = reading(r, { args, key, path, subject });
        if (positional || timeMissing || !stamp || Date.parse(stamp) > atMs) continue;
        if (best && Date.parse(stamp) < Date.parse(best.provider_time)) continue;
        const v = await readValue(r, path, subj);
        if (v.found && !v.ambiguous && !v.error) best = { label: 'from the provider\'s own timestamp, not from an observation at the time', value: v.value, provider_time: stamp, observation: { seq: r.seq, fingerprint: r.fingerprint, observed_at: r.body.observed_at } };
      }
      if (best) out.provider = best;
      return out;
    }
    const r = before[before.length - 1];
    const b = r.body;
    const observation = { seq: r.seq, fingerprint: r.fingerprint, observed_at: b.observed_at, as_of: b.as_of, generated_at: b.generated_at, source_time: b.source_time, status: b.status, response_blob: b.response_blob };
    const whyNot = later ? [`${later} later observation${later > 1 ? 's' : ''} came after the chosen time`] : [];
    if (before.length > 1) whyNot.push(`${before.length - 1} earlier observation${before.length > 2 ? 's were' : ' was'} replaced by this one`);
    if (b.status === 'failed') return { ...base, answer: 'UNKNOWN', value: null, observation, reason: `the latest observation at or before that time failed (${b.error})`, why_not: whyNot };
    const { subj, positional, timeMissing, stamp } = reading(r, { args, key, path, subject });
    if (positional) return { ...base, answer: 'UNKNOWN', value: null, observation, reason: 'a position in a batch response does not say whose value it is; name the subject', why_not: whyNot };
    const v = await readValue(r, path, subj);
    if (timeMissing) return { ...base, answer: 'UNKNOWN', value: v.found && !v.ambiguous ? v.value : null, observation, reason: `the source gave no usable time for this value (missing: ${b.missing.slice(0, 5).join(', ')})`, why_not: whyNot };
    const k = kind ?? b.kind;
    const age = stamp ? Math.round((atMs - Date.parse(stamp)) / 1000) : null;
    const limit = k && Number.isFinite(freshness[k]) ? freshness[k] : null;
    const fresh = { age_seconds: age, limit_seconds: limit, stale: age !== null && limit !== null ? age > limit : null };
    if (v.error) return { ...base, answer: 'UNKNOWN', value: null, observation, reason: 'the saved response is an error', why_not: whyNot };
    // A value with a freshness limit but no time can't be judged fresh or stale.
    if (limit !== null && !stamp && v.found && !v.ambiguous) return { ...base, answer: 'UNKNOWN', value: v.value, observation, ...fresh, reason: `the source gave no time for this value, so its age against the ${limit}-second limit can't be judged`, why_not: whyNot };
    if (v.found && !v.ambiguous) return { ...base, answer: 'VERIFIED', value: v.value, observation, ...fresh, reason: v.from === 'slim copy' ? 'read from the slim copy (the full response was not kept)' : null, why_not: whyNot };
    if (v.ambiguous) return { ...base, answer: 'UNKNOWN', value: null, observation, ...fresh, reason: 'the field matches more than one value in the response', candidates: v.candidates, why_not: whyNot };
    if (v.complete && v.resolvable !== false && !v.cut) return { ...base, answer: 'ABSENT', value: null, observation, ...fresh, reason: 'the response was complete and has no value there', why_not: whyNot };
    return { ...base, answer: 'UNKNOWN', value: null, observation, ...fresh, reason: b.status === 'partial' ? `the response was partial${b.missing.length ? ` (missing: ${b.missing.slice(0, 5).join(', ')})` : ''}, so the value may have been left out` : v.note || v.reason || 'the value could not be read', why_not: whyNot };
  }

  // ---- checking a forecast ---------------------------------------------------

  async function checkForecast(fv) {
    const f = fv?.original?.body ?? fv?.body ?? fv;
    if (!isObj(f)) throw new ValidationError('checkForecast needs a forecast view');
    const savedAt = fv?.original?.written_at ?? fv?.written_at ?? null;
    const answers = [];
    const used = Array.isArray(f.data_used) ? f.data_used : [];
    if (!used.length) answers.push({ answer: 'NOT_RECORDED', reason: 'the forecast recorded no data it used' });
    // Observations by the response they saved, so a response the observer marked partial is read as partial.
    const byBlob = new Map();
    for (const r of await records()) if (r.format === OBSERVATION && r.body.response_blob && !byBlob.has(r.body.response_blob)) byBlob.set(r.body.response_blob, r.body);
    for (const [i, e] of used.entries()) {
      if (!isObj(e)) {
        answers.push({ entry: i, answer: 'UNKNOWN', reason: 'this data entry is not an object' });
        continue;
      }
      const rawCited = e.cited === undefined ? [] : Array.isArray(e.cited) ? e.cited : null;
      if (rawCited === null) answers.push({ entry: i, answer: 'UNKNOWN', reason: 'the entry\'s citations are not a list' });
      const cited = (rawCited || []).filter(isObj);
      for (const c of rawCited || []) if (!isObj(c)) answers.push({ entry: i, cited: c, answer: 'UNKNOWN', reason: 'a citation that is not { path, value }' });
      if (e.kind === 'web') {
        const why = 'web pages are not saved; only the address and the time read are';
        if (!cited.length) answers.push({ entry: i, kind: 'web', ref: e.url ?? e.query ?? null, answer: 'NOT_RECORDED', reason: why });
        for (const c of cited) answers.push({ entry: i, kind: 'web', ref: e.url ?? e.query ?? null, path: c.path ?? null, cited: c.value, answer: 'NOT_RECORDED', reason: why });
        continue;
      }
      if (e.kind !== 'tool') {
        answers.push({ entry: i, kind: e.kind ?? null, answer: 'UNKNOWN', reason: `a data entry of kind ${show(e.kind)} can't be checked` });
        continue;
      }
      const tool = bareTool(e.tool);
      const isLive = e.live === true || live.has(tool);
      const fp = e.response_fingerprint ?? null;
      // A failed call: its saved text (if any) is the error, never the data.
      const hasError = e.error !== undefined && e.error !== null && e.error !== '' && e.error !== false;
      const failed = hasError || e.ok === false;
      const errText = typeof e.error === 'string' ? e.error : hasError ? show(e.error) : '';
      const failedWhy = `the call failed${errText ? ` (${clip(errText, 200)})` : ''}, so there is no response`;
      if (!cited.length) {
        if (failed) answers.push({ entry: i, tool: e.tool, ref: e.ref ?? null, answer: 'NOT_RECORDED', reason: failedWhy });
        else if (!fp) answers.push({ entry: i, tool: e.tool, ref: e.ref ?? null, answer: 'NOT_RECORDED', reason: 'the response to this call was not saved' });
        continue;
      }
      let parsed = null;
      let missingWhy = null;
      if (failed) missingWhy = failedWhy;
      else if (!fp) missingWhy = 'the response to this call was not saved';
      else {
        const text = await store.getBlobText(fp).catch(() => null);
        if (text === null) missingWhy = `the saved response ${fp} is missing from the store`;
        else {
          parsed = parseResponse(text);
          // Partial by the observer's record of the same bytes, or by the adapter's description.
          const ob = byBlob.get(fp);
          let lacks = ob && ob.status !== 'ok' ? ob.missing : null;
          if (!lacks && parsed.json && typeof describe === 'function') {
            try {
              const d = describe({ tool, args: isObj(e.args) ? e.args : {} }, parsed.json);
              if (Array.isArray(d?.missing) && d.missing.length) lacks = d.missing;
            } catch {
              /* a description that fails says nothing */
            }
          }
          if (lacks && parsed.complete) parsed = { ...parsed, complete: false, note: `the response was partial (missing: ${lacks.slice(0, 5).join(', ') || 'unspecified'})` };
        }
      }
      // Whose value a citation is: the call's own ticker when it names one, else the forecast's subject.
      const callSubject = isObj(e.args) ? (typeof e.args.ticker === 'string' ? e.args.ticker : Array.isArray(e.args.tickers) && e.args.tickers.length === 1 ? e.args.tickers[0] : null) : null;
      for (const c of cited) {
        const a = { entry: i, tool: e.tool, ref: e.ref ?? null, path: typeof c.path === 'string' ? c.path : null, cited: c.value, response_fingerprint: fp };
        const named = typeof c.path === 'string' ? /\[(?:symbol|ticker|subject)=([^\]]+)\]/i.exec(c.path)?.[1]?.replace(/^["']|["']$/g, '') : null;
        const subj = named || callSubject || f.subject;
        // The model's own text when the run kept it, so the cited precision survives.
        const cv = c.cited_text ?? c.value;
        if (missingWhy) {
          answers.push({ ...a, answer: 'NOT_RECORDED', reason: missingWhy });
          continue;
        }
        const own = parsed?.json != null && typeof c.path === 'string' ? locate(parsed.json, c.path, { subject: subj }) : null;
        if (isLive && typeof c.path === 'string' && (Object.hasOwn(c, 'value') || c.cited_text !== undefined)) {
          // A live value can't be checked against an independent observation of that moment.
          answers.push({ ...a, answer: 'LIVE', reason: 'a live value: the run\'s own copy is the only record of it', own_copy: own?.found && !own.ambiguous ? (valuesMatch(cv, own.value) ? 'matches' : `differs (${show(own.value)})`) : 'not found' });
          continue;
        }
        let out;
        if (typeof c.path !== 'string') out = { answer: 'UNKNOWN', reason: 'the citation names no field' };
        else if (!Object.hasOwn(c, 'value') && c.cited_text === undefined) out = { answer: 'UNKNOWN', reason: 'the citation gives no value' };
        else if (parsed.json === null) out = { answer: 'UNKNOWN', reason: parsed.note };
        else if (!own.found) {
          out = parsed.complete && own.resolvable !== false && !own.cut ? { answer: 'ABSENT', reason: `the saved response has no value at ${c.path}` } : { answer: 'UNKNOWN', reason: parsed.complete ? own.reason : `${parsed.note}; the value may have been in the part not saved` };
        } else if (own.ambiguous) out = { answer: 'UNKNOWN', reason: own.reason || `${c.path} matches more than one value in the saved response`, candidates: own.candidates };
        else if (valuesMatch(c.cited_text ?? c.value, own.value)) out = { answer: 'VERIFIED', stored: own.value, stored_path: own.path };
        else out = { answer: 'CONFLICT', stored: own.value, stored_path: own.path, reason: `the forecast says ${show(cv)}; the saved response (${fp}) shows ${show(own.value)} at ${own.path}` };
        // The nearest routine observation, for context; it never changes the answer.
        const when = e.observed_at ?? savedAt;
        if (when && isIsoUtc(when) && typeof c.path === 'string') {
          const o = await valueAt({ tool, args: isObj(e.args) ? e.args : {}, path: c.path, at: when, subject: subj }).catch(() => null);
          if (o?.observation) out.observed = { answer: o.answer, value: o.value, seq: o.observation.seq, observed_at: o.observation.observed_at, agrees: o.answer === 'VERIFIED' ? valuesMatch(cv, o.value) : null };
        }
        answers.push({ ...a, ...out });
      }
    }
    // The reference price both arms cite comes from the reference capture.
    const capRef = f.market?.reference_capture ?? null;
    const capId = capRef ? capRef.id ?? null : f.market?.reference_capture_id ?? null;
    const rawThreshold = f.settle?.threshold;
    const threshold = typeof rawThreshold === 'string' && /^\s*[-+]?\d+(\.\d+)?\s*$/.test(rawThreshold) ? Number(rawThreshold) : rawThreshold;
    if (capId && rawThreshold !== undefined && rawThreshold !== null && typeof threshold !== 'number') answers.push({ kind: 'capture', ref: capId, path: 'reference_price', cited: rawThreshold, answer: 'UNKNOWN', reason: 'the threshold is not a number' });
    if (capRef && !capId && typeof threshold === 'number') answers.push({ kind: 'capture', ref: null, path: 'reference_price', cited: threshold, answer: 'UNKNOWN', reason: 'the forecast\'s reference_capture needs id, seq and fingerprint (it has no id)' });
    if (capId && typeof threshold === 'number') {
      const a = { kind: 'capture', ref: capId, path: 'reference_price', cited: threshold };
      let cap;
      const refSeq = typeof capRef?.seq === 'string' && /^\d{1,15}$/.test(capRef.seq) ? Number(capRef.seq) : capRef?.seq;
      if (capRef && !(Number.isSafeInteger(refSeq) && refSeq >= 0 && typeof capRef.fingerprint === 'string' && capRef.fingerprint)) {
        // A reference must name exactly one record; a lookup by ID alone could pick another.
        answers.push({ ...a, answer: 'UNKNOWN', reason: `the forecast's reference_capture needs id, seq and fingerprint (it has ${show({ seq: capRef.seq ?? null, fingerprint: capRef.fingerprint ?? null })})` });
      } else if (capRef) {
        cap = await captureAt({ seq: refSeq, fingerprint: capRef.fingerprint, id: capId });
        if (!cap) {
          // Something else at that place is a mismatch, not a gap.
          const there = await store.get(STREAM, refSeq).catch(() => null);
          if (there) answers.push({ ...a, answer: 'CONFLICT', reason: `the forecast cites capture ${capId} as inspector#${refSeq} (${capRef.fingerprint}); that record is ${there.format === CAPTURE ? `capture ${there.body.capture_id}` : there.format} with fingerprint ${there.fingerprint}`, capture: { seq: there.seq, fingerprint: there.fingerprint } });
          else answers.push({ ...a, answer: 'NOT_RECORDED', reason: `capture ${capId} (inspector#${refSeq}) is not in the store` });
        }
      } else {
        cap = await getCapture(capId);
        if (!cap) answers.push({ ...a, answer: 'NOT_RECORDED', reason: `capture ${capId} is not in the store` });
      }
      if (cap) {
        const item = cap.items.find((x) => typeof f.subject === 'string' && x.subject.toUpperCase() === f.subject.toUpperCase());
        const where = { seq: cap.seq, fingerprint: cap.fingerprint };
        // The threshold is a machine copy of the capture's price: it must be the same number.
        if (typeof f.subject !== 'string' || !f.subject) answers.push({ ...a, answer: 'UNKNOWN', reason: 'the forecast names no subject, so its reference price can\'t be found in the capture', capture: where });
        else if (!item) answers.push({ ...a, answer: 'ABSENT', reason: `capture ${capId} (inspector#${cap.seq}) has no entry for ${f.subject}`, capture: where });
        else if (item.price === null) answers.push({ ...a, answer: 'UNKNOWN', reason: `capture ${capId} (inspector#${cap.seq}) got no price for ${f.subject} from its source`, capture: where });
        else if (sameNumber(threshold, item.price)) answers.push({ ...a, answer: 'VERIFIED', stored: item.price, capture: where });
        else answers.push({ ...a, answer: 'CONFLICT', stored: item.price, capture: where, reason: `the forecast uses ${threshold} as ${f.subject}'s reference price; capture ${capId} (inspector#${cap.seq}) shows ${item.price}` });
      }
    }
    const counts = Object.fromEntries(ANSWERS.map((k) => [k, answers.filter((x) => x.answer === k).length]));
    return { forecast_id: fv?.forecast_id ?? null, subject: f.subject ?? null, answers, counts, conflicts: counts.CONFLICT };
  }

  // ---- coverage ---------------------------------------------------------------

  async function coverage({ from, to } = {}) {
    const obs = await listObservations({ from, to });
    const runs = new Map();
    const days = new Map();
    for (const o of obs) {
      const run = runs.get(o.run_id) || { run_id: o.run_id, slot: o.slot, first_observed_at: o.observed_at, total: 0, ok: 0, partial: 0, failed: 0, failures: [], failures_not_listed: 0 };
      run.total += 1;
      run[o.status] += 1;
      if (o.observed_at < run.first_observed_at) run.first_observed_at = o.observed_at;
      if (o.status !== 'ok' && run.failures.length >= 20) run.failures_not_listed += 1;
      else if (o.status !== 'ok') run.failures.push({ seq: o.seq, tool: o.tool, subject: o.subject, status: o.status, error: o.error, missing: o.missing.slice(0, 5) });
      runs.set(o.run_id, run);
      const date = zonedDate(o.observed_at, tz);
      const day = days.get(date) || { date, runs: new Set(), total: 0, ok: 0, partial: 0, failed: 0 };
      day.runs.add(o.run_id);
      day.total += 1;
      day[o.status] += 1;
      days.set(date, day);
    }
    return {
      runs: [...runs.values()].sort((a, b) => a.first_observed_at.localeCompare(b.first_observed_at)),
      days: [...days.values()].map((d) => ({ ...d, runs: d.runs.size })).sort((a, b) => a.date.localeCompare(b.date)),
    };
  }

  return { observe, readObservation, captureRecord, saveCapture, getCapture, captureAt, latestCapture, listCaptures, listObservations, valueAt, checkForecast, coverage };
}
