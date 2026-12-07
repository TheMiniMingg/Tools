// core/inspector/index.js: the Data Inspector (docs/INTERFACES.md section 3).
//
// Saves what an observed source served, when, with fingerprints; keeps the
// reference capture both arms cite; and answers what a value was at a moment
// and whether a forecast's cited values match what was saved.

import { canonicalize, toIso, isIsoUtc, systemClock, zonedDate, formatNy, ValidationError, RejectedError } from '../shared/index.js';
import { STREAM, OBSERVATION, CAPTURE, STATUSES, CAPTURE_ID_RE, SUBJECT_RE, LIMITS, registerInspectorFormats } from './formats.js';
import { parseResponse, locate, valuesMatch, show } from './values.js';

export { STREAM, OBSERVATION, CAPTURE } from './formats.js';
export { parseResponse, locate, valuesMatch, parsePath } from './values.js';
export { urlSource, folderSource } from './sources.js';

registerInspectorFormats();

export const ANSWERS = ['VERIFIED', 'ABSENT', 'UNKNOWN', 'CONFLICT', 'LIVE', 'NOT_RECORDED'];
const DEFAULT_FRESHNESS = { quote: 60, chain: 1200, daily_bar: 86400 };
const DEFAULT_WRITER = { kind: 'observer', id: 'observer' };

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clip = (s, n) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n - 3)}...` : t;
};
/** A time a source gave, as UTC ISO; null when it isn't a time with a zone. */
function isoOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  try {
    return toIso(v);
  } catch {
    return null;
  }
}
const argsKey = (a) => canonicalize(isObj(a) ? a : {});
/** Runner tool names carry a source prefix (mingstreet__get_stock); observations use the bare name. */
const bareTool = (t) => String(t ?? '').replace(/^[a-z0-9-]+__/i, '');

export function createInspector({ store, clock = systemClock, config = {}, liveTools = [], timezone } = {}) {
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

  async function observe({ source, targets, runId, writer = DEFAULT_WRITER, slot = null } = {}) {
    if (!source || typeof source.call !== 'function' || typeof source.name !== 'string' || !source.name) throw new ValidationError('observe needs a source with a name and call(target)');
    if (!Array.isArray(targets)) throw new ValidationError('observe needs a list of targets');
    if (typeof runId !== 'string' || !runId || runId.length > LIMITS.runId || /\s/.test(runId)) throw new ValidationError(`runId must be text of 1 to ${LIMITS.runId} characters without spaces`);
    if (slot !== null && (typeof slot !== 'string' || slot.length > 40)) throw new ValidationError('slot must be text of at most 40 characters, or null');
    targets.forEach((t, i) => {
      if (!isObj(t) || typeof t.tool !== 'string' || !t.tool) throw new ValidationError(`targets[${i}] needs a tool`);
      if (t.subject !== undefined && t.subject !== null && !SUBJECT_RE.test(String(t.subject))) throw new ValidationError(`targets[${i}].subject is not a symbol`);
    });
    const view = await store.view(STREAM);
    const out = [];
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      const requestId = `${runId}:${i}`;
      const prior = view.byRequestId.get(requestId);
      let res;
      if (prior) {
        // Already saved by an earlier attempt of this run: nothing new is called or written
        // (append publishes a copy this checkout holds but never pushed).
        res = await store.append(STREAM, () => ({ format: prior.format, version: prior.version, body: prior.body, writer: prior.writer }), { requestId });
      } else {
        const body = await observeOne(source, target, { runId, index: i, slot });
        res = await store.append(STREAM, () => ({ format: OBSERVATION, version: 1, body, writer }), { requestId });
      }
      const b = res.record.body;
      out.push({ index: i, tool: b.tool, subject: b.subject, status: b.status, error: b.error, seq: res.record.seq, fingerprint: res.record.fingerprint, created: res.created, foreign: res.foreign });
    }
    const count = (s) => out.filter((o) => o.status === s).length;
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
    if (typeof r.text === 'string' && r.text.length) {
      try {
        blob = await store.putBlobBytes(r.text);
        size = Buffer.byteLength(r.text);
      } catch (err) {
        warnings.push(clip(`the response was not kept: ${err?.message || err}`, LIMITS.warning));
      }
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
    for (const w of Array.isArray(d.warnings) ? d.warnings : []) if (warnings.length < LIMITS.warnings) warnings.push(clip(typeof w === 'string' ? w : JSON.stringify(w), LIMITS.warning));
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
    let args = isObj(target.args) ? target.args : {};
    try {
      if (Buffer.byteLength(canonicalize(args)) > LIMITS.argsBytes) throw new Error('too large');
    } catch {
      throw new ValidationError(`targets[${index}].args must be plain JSON of at most ${LIMITS.argsBytes} bytes`);
    }
    const error = status === 'failed' ? clip(r.error?.code ? `${r.error.code}: ${r.error.message ?? ''}` : r.error?.message ?? r.error ?? 'failed with no reason given', LIMITS.error) : r.error ? clip(r.error?.message ?? r.error, LIMITS.error) : null;
    return {
      run_id: runId,
      index,
      slot,
      source: clip(r.source ?? source.name, LIMITS.source),
      tool: clip(target.tool, LIMITS.tool),
      args,
      subject: target.subject ?? null,
      kind: typeof target.kind === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(target.kind) ? target.kind : null,
      status,
      error,
      ms: Number.isFinite(r.ms) && r.ms >= 0 ? r.ms : null,
      observed_at: observedAt,
      response_blob: blob,
      response_bytes: size,
      as_of: isoOrNull(d.as_of),
      generated_at: isoOrNull(d.generated_at),
      source_time: isoOrNull(d.source_time),
      warnings,
      missing,
      slim,
    };
  }

  /** One observation with its saved response parsed: { observation, json, complete, note }; null if seq is not an observation. */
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
  async function captureAt({ seq, fingerprint }, opts = {}) {
    const r = await store.get(STREAM, seq).catch(() => null);
    if (!r || r.format !== CAPTURE || r.fingerprint !== fingerprint) return null;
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
    if (parsed.json === null) return { found: false, complete: false, note: parsed.note };
    const hit = locate(parsed.json, path, { subject });
    return { ...hit, complete: parsed.complete && b.status === 'ok' && from === 'response', from, note: parsed.note };
  }

  function times(iso) {
    return iso ? { utc: iso, new_york: formatNy(iso) } : null;
  }

  /**
   * What the source showed for tool(args) at `path` at time `at`: the latest
   * observation at or before `at` (a later correction never changes an
   * earlier answer), with how old the value was.
   */
  async function valueAt({ tool, args = {}, path, at, subject, kind } = {}) {
    if (typeof tool !== 'string' || !tool) throw new ValidationError('valueAt needs a tool');
    if (typeof path !== 'string' || !path) throw new ValidationError('valueAt needs a path');
    const atIso = toIso(at ?? clock());
    const atMs = Date.parse(atIso);
    const key = argsKey(args);
    const name = bareTool(tool);
    const obs = (await records())
      .filter((r) => r.format === OBSERVATION && r.body.tool === name && argsKey(r.body.args) === key)
      .sort((a, b) => Date.parse(a.body.observed_at) - Date.parse(b.body.observed_at) || a.seq - b.seq);
    const before = obs.filter((r) => Date.parse(r.body.observed_at) <= atMs);
    const later = obs.length - before.length;
    const base = { tool: name, args, path, at: times(atIso) };
    if (!before.length) {
      const out = { ...base, answer: 'UNKNOWN', value: null, observation: null, reason: obs.length ? `before observing started (the first observation is at ${obs[0].body.observed_at})` : 'this was never observed' };
      // A provider's own timestamp can support a separate answer, labeled as such.
      for (const r of obs) {
        const stamp = r.body.source_time ?? r.body.as_of;
        if (r.body.status === 'failed' || !stamp || Date.parse(stamp) > atMs) continue;
        const v = await readValue(r, path, subject ?? r.body.subject);
        if (v.found && !v.ambiguous) {
          out.provider = { label: 'from the provider\'s own timestamp, not from an observation at the time', value: v.value, provider_time: stamp, observation: { seq: r.seq, fingerprint: r.fingerprint, observed_at: r.body.observed_at } };
        }
        break;
      }
      return out;
    }
    const r = before[before.length - 1];
    const b = r.body;
    const observation = { seq: r.seq, fingerprint: r.fingerprint, observed_at: b.observed_at, as_of: b.as_of, generated_at: b.generated_at, source_time: b.source_time, status: b.status, response_blob: b.response_blob };
    const whyNot = later ? [`${later} later observation${later > 1 ? 's' : ''} came after the chosen time`] : [];
    if (before.length > 1) whyNot.push(`${before.length - 1} earlier observation${before.length > 2 ? 's were' : ' was'} replaced by this one`);
    if (b.status === 'failed') return { ...base, answer: 'UNKNOWN', value: null, observation, reason: `the latest observation at or before that time failed (${b.error})`, why_not: whyNot };
    const v = await readValue(r, path, subject ?? b.subject);
    const stamp = b.source_time ?? b.as_of;
    const k = kind ?? b.kind;
    const age = stamp ? Math.round((atMs - Date.parse(stamp)) / 1000) : null;
    const limit = k && Number.isFinite(freshness[k]) ? freshness[k] : null;
    const fresh = { age_seconds: age, limit_seconds: limit, stale: age !== null && limit !== null ? age > limit : null };
    if (v.found && !v.ambiguous) return { ...base, answer: 'VERIFIED', value: v.value, observation, ...fresh, reason: v.from === 'slim copy' ? 'read from the slim copy (the full response was not kept)' : null, why_not: whyNot };
    if (v.ambiguous) return { ...base, answer: 'UNKNOWN', value: null, observation, ...fresh, reason: 'the field matches more than one value in the response', candidates: v.candidates, why_not: whyNot };
    if (v.complete) return { ...base, answer: 'ABSENT', value: null, observation, ...fresh, reason: 'the response was complete and has no value there', why_not: whyNot };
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
    for (const [i, e] of used.entries()) {
      if (!isObj(e)) continue;
      const cited = Array.isArray(e.cited) ? e.cited : [];
      if (e.kind === 'web') {
        for (const c of cited) answers.push({ entry: i, kind: 'web', ref: e.url ?? e.query ?? null, path: c.path, cited: c.value, answer: 'NOT_RECORDED', reason: 'web pages are not saved; only the address and the time read are' });
        continue;
      }
      if (e.kind !== 'tool') continue;
      const tool = bareTool(e.tool);
      const isLive = e.live === true || live.has(tool);
      const fp = e.response_fingerprint ?? null;
      if (!cited.length) {
        if (!fp && !e.error) answers.push({ entry: i, tool: e.tool, ref: e.ref ?? null, answer: 'NOT_RECORDED', reason: 'the response to this call was not saved' });
        continue;
      }
      let parsed = null;
      let missingWhy = null;
      if (!fp) missingWhy = e.error ? `the call failed (${clip(e.error, 200)}), so there is no response` : 'the response to this call was not saved';
      else {
        const text = await store.getBlobText(fp).catch(() => null);
        if (text === null) missingWhy = `the saved response ${fp} is missing from the store`;
        else parsed = parseResponse(text);
      }
      for (const c of cited) {
        const a = { entry: i, tool: e.tool, ref: e.ref ?? null, path: c?.path ?? null, cited: c?.value, response_fingerprint: fp };
        let own = null;
        if (parsed?.json != null && typeof c?.path === 'string') own = locate(parsed.json, c.path, { subject: f.subject });
        if (isLive) {
          // A live value can't be checked against an independent observation of that moment.
          answers.push({ ...a, answer: 'LIVE', reason: 'a live value: the run\'s own copy is the only record of it', own_copy: own?.found && !own.ambiguous ? (valuesMatch(c.value, own.value) ? 'matches' : `differs (${show(own.value)})`) : 'not found' });
          continue;
        }
        if (missingWhy) {
          answers.push({ ...a, answer: 'NOT_RECORDED', reason: missingWhy });
          continue;
        }
        let out;
        if (parsed.json === null) out = { answer: 'UNKNOWN', reason: parsed.note };
        else if (!own.found) out = parsed.complete ? { answer: 'ABSENT', reason: `the saved response has no value at ${c.path}` } : { answer: 'UNKNOWN', reason: `${parsed.note}; the value may have been in the part not saved` };
        else if (own.ambiguous) out = { answer: 'UNKNOWN', reason: `${c.path} matches more than one value in the saved response`, candidates: own.candidates };
        else if (valuesMatch(c.value, own.value)) out = { answer: 'VERIFIED', stored: own.value, stored_path: own.path };
        else out = { answer: 'CONFLICT', stored: own.value, stored_path: own.path, reason: `the forecast says ${show(c.value)}; the saved response (${fp}) shows ${show(own.value)} at ${own.path}` };
        // The nearest routine observation, for context; it never changes the answer.
        const when = e.observed_at ?? savedAt;
        if (when && isIsoUtc(when) && typeof c.path === 'string') {
          const o = await valueAt({ tool, args: e.args ?? {}, path: c.path, at: when, subject: f.subject }).catch(() => null);
          if (o?.observation) out.observed = { answer: o.answer, value: o.value, seq: o.observation.seq, observed_at: o.observation.observed_at, agrees: o.answer === 'VERIFIED' ? valuesMatch(c.value, o.value) : null };
        }
        answers.push({ ...a, ...out });
      }
    }
    // The reference price both arms cite comes from the reference capture.
    const capRef = f.market?.reference_capture ?? null;
    const capId = capRef?.id ?? f.market?.reference_capture_id ?? null;
    const threshold = f.settle?.threshold;
    if (capId && typeof threshold === 'number') {
      const cap = capRef && Number.isSafeInteger(capRef.seq) ? await captureAt(capRef) : await getCapture(capId);
      const a = { kind: 'capture', ref: capId, path: 'reference_price', cited: threshold };
      const item = cap?.items.find((x) => x.subject === f.subject);
      if (!cap) answers.push({ ...a, answer: 'NOT_RECORDED', reason: capRef ? `capture ${capId} (inspector#${capRef.seq}, ${capRef.fingerprint}) is not in the store` : `capture ${capId} is not in the store` });
      else if (!item || item.price === null) answers.push({ ...a, answer: 'ABSENT', reason: `capture ${capId} (inspector#${cap.seq}) has no price for ${f.subject}`, capture: { seq: cap.seq, fingerprint: cap.fingerprint } });
      else if (valuesMatch(threshold, item.price)) answers.push({ ...a, answer: 'VERIFIED', stored: item.price, capture: { seq: cap.seq, fingerprint: cap.fingerprint } });
      else answers.push({ ...a, answer: 'CONFLICT', stored: item.price, capture: { seq: cap.seq, fingerprint: cap.fingerprint }, reason: `the forecast uses ${threshold} as ${f.subject}'s reference price; capture ${capId} (inspector#${cap.seq}) shows ${item.price}` });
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
      const run = runs.get(o.run_id) || { run_id: o.run_id, slot: o.slot, first_observed_at: o.observed_at, total: 0, ok: 0, partial: 0, failed: 0, failures: [] };
      run.total += 1;
      run[o.status] += 1;
      if (o.observed_at < run.first_observed_at) run.first_observed_at = o.observed_at;
      if (o.status !== 'ok' && run.failures.length < 20) run.failures.push({ seq: o.seq, tool: o.tool, subject: o.subject, status: o.status, error: o.error, missing: o.missing.slice(0, 5) });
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

  return { observe, readObservation, saveCapture, getCapture, captureAt, latestCapture, listCaptures, listObservations, valueAt, checkForecast, coverage };
}
