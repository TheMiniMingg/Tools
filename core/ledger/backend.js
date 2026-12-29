// openDashboardBackend: the real records behind the dashboard and the
// `integrity` command (the calls and answers are in docs/UI-DATA.md, "The backend").
//
//   snapshot(project)  the dashboard snapshot (snapshot.js); with { pull: true } the store
//                      is pulled first, for a caller that stays open (the dashboard)
//   get(path)          a saved response or a reference capture
//   post(path, body)   a write, or its preview (body.preview)
//   usage(event)       optional page-use events
//
// Every write needs body.rev, the snapshot's rev: a page showing older records
// is refused with STALE_PAGE. body.request_id makes a retry safe.

import { randomUUID } from 'node:crypto';
import { canonicalize } from '../shared/canonical-json.js';
import { zonedTimeToUtc, toIso } from '../shared/time.js';
import { STREAM } from './formats.js';
import { outcomeY } from './index.js';
import { buildSnapshot, coreSettingKey, dashboardKey, PLAN_SETTING_KEYS } from './snapshot.js';

const WRITE_PATHS = ['/api/disputes', '/api/settlements', '/api/disputes/reject', '/api/closures', '/api/reviews', '/api/pause', '/api/resume', '/api/settings', '/api/settings/reset'];
// Each path stores its request IDs under its own tag, so one request_id can't be read as a retry of another kind of save.
const PATH_TAGS = { '/api/disputes': 'dispute', '/api/settlements': 'settle', '/api/disputes/reject': 'reject', '/api/closures': 'close', '/api/reviews': 'review', '/api/pause': 'pause', '/api/resume': 'resume', '/api/settings': 'settings', '/api/settings/reset': 'reset' };
const PATH_FORMATS = {
  '/api/disputes': ['ledger.dispute'],
  '/api/settlements': ['ledger.settlement', 'ledger.dispute_resolution'],
  '/api/disputes/reject': ['ledger.dispute_resolution'],
  '/api/closures': ['ledger.closure'],
  '/api/reviews': ['ledger.review'],
  '/api/pause': ['ledger.settings'],
  '/api/resume': ['ledger.settings'],
  '/api/settings': ['ledger.settings', 'ledger.plan'],
  '/api/settings/reset': ['ledger.settings', 'ledger.plan'],
};
const STATUS = {
  NOT_FOUND: 404,
  STALE_PAGE: 409,
  NOT_SUPPORTED: 501,
};
const FINISH_REASON = 'the result saved earlier for this dispute ends it';
const MAYBE_SAVED = new Set(['REMOTE_UNAVAILABLE', 'LOCKED', 'RETRIES_EXHAUSTED', 'LOCK_LOST']);
const BAD_INPUT = new Set(['REASON_REQUIRED', 'BAD_VALUE', 'EVIDENCE_REQUIRED', 'BAD_TARGET', 'BAD_KIND', 'NOTE_REQUIRED', 'BAD_UNTIL', 'UNKNOWN_SETTING', 'UNKNOWN_SECTION', 'BAD_KEY', 'VALIDATION', 'BAD_REQUEST']);
const statusOf = (code) => STATUS[code] ?? (BAD_INPUT.has(code) ? 400 : 409);
/** The longest a pull may wait for the network: a reader is waiting, and the page asks again every minute. */
const PULL_TIMEOUT_MS = 30_000;
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const text = (x) => (typeof x === 'string' ? x.trim() : '');
const sentence = (m) => {
  const s = String(m || 'That could not be saved').trim();
  return `${s.charAt(0).toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? '' : '.'} Nothing was saved.`;
};
const fail = (code, message, extra = {}) => ({ status: statusOf(code), ok: false, code, error: sentence(message), ...extra });
class Refusal extends Error {
  constructor(code, message, extra) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}
const refuse = (code, message, extra) => {
  throw new Refusal(code, message, extra);
};

/** Defaults for each settings section ("reset"), as core keys, from the project's file config. */
function sectionDefaults(config) {
  return {
    caps: { 'caps.run_usd': config.caps.run_usd, 'caps.day_usd': config.caps.day_usd },
    freshness: Object.fromEntries(Object.entries(config.freshness_seconds || {}).map(([k, v]) => [`freshness_seconds.${k}`, v])),
    schedule: { reference_time: config.reference_time, horizon_trading_days: config.horizon_trading_days, commit_window_minutes: config.commit_window_minutes },
    instruments: { instruments: config.instruments.slice() },
    blocked: { 'arms.B.forbidden_tools': (config.arms?.B?.forbidden_tools || []).slice() },
  };
}

/** The value checks from docs/UI-DATA.md. Returns a message, or null when the value is fine. */
export function settingProblem(key, value) {
  const whole = (lo, hi) => Number.isInteger(value) && value >= lo && value <= hi;
  switch (key) {
    case 'horizon_trading_days':
      return whole(1, 20) ? null : 'The horizon is a whole number of trading days from 1 to 20';
    case 'commit_window_minutes':
      return whole(5, 60) ? null : 'The commit window is whole minutes from 5 to 60';
    case 'caps.run_usd':
    case 'caps.day_usd':
      return isNum(value) && value >= 0.1 && value <= 1000 && Math.abs(Math.round(value * 100) - value * 100) < 1e-6 ? null : 'A cap is dollars and cents from 0.10 to 1000';
    case 'reference_time':
      return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? null : 'The reference time is HH:MM';
    case 'timezone':
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: value });
        return typeof value === 'string' ? null : 'A time zone is an IANA name such as America/New_York';
      } catch {
        return 'A time zone is an IANA name such as America/New_York';
      }
    case 'instruments':
      return Array.isArray(value) && value.length >= 1 && value.length <= 200 && value.every((s) => typeof s === 'string' && /^[A-Z0-9.^=_-]{1,32}$/.test(s)) && new Set(value).size === value.length ? null : 'Instruments are a list of distinct symbols in capitals';
    case 'arms.B.forbidden_tools':
      return Array.isArray(value) && value.length <= 200 && value.every((s) => typeof s === 'string' && s.trim() && s.length <= 200) && new Set(value).size === value.length ? null : 'The block list is a list of distinct sites or tool names';
    default: {
      const m = /^freshness_seconds\.(.+)$/.exec(key);
      if (!m) return null;
      if (/bar/.test(m[1])) return Number.isInteger(value) && value % 86400 === 0 && value >= 86400 && value <= 30 * 86400 ? null : 'Bar freshness is whole trading days from 1 to 30';
      if (/chain/.test(m[1])) return Number.isInteger(value) && value % 60 === 0 && value >= 60 && value <= 1440 * 60 ? null : 'Chain freshness is whole minutes from 1 to 1,440';
      return whole(1, 86400) ? null : 'Freshness is whole seconds from 1 to 86,400';
    }
  }
}

/**
 * openDashboardBackend({ ledger, inspector, snapshotOptions, keys, usage, author })
 *
 *   ledger           createLedger(...)
 *   inspector        createInspector(...) (default: ledger.captures)
 *   snapshotOptions  passed to buildSnapshot (project, observerSlots, benchmarks, explore, ...)
 *   keys             optional { new(id), test(id), rotate(id, key) } for /api/keys/*: the command line's
 *                    keychain and Actions secrets. Without it those paths answer NOT_SUPPORTED.
 *   usage            optional (event) => void: keeps page-use events
 *   author           optional writer for saves ({ kind: 'owner', id }); default: the ledger's writer
 */
export function openDashboardBackend({ ledger, inspector = null, snapshotOptions = {}, keys = null, usage = null, author = null } = {}) {
  if (!ledger || typeof ledger._all !== 'function') throw new TypeError('openDashboardBackend needs a ledger');
  const insp = inspector ?? ledger.captures ?? null;
  const cal = ledger.calendar;
  const store = ledger.store;
  const nowOf = () => (snapshotOptions.now ? toIso(snapshotOptions.now) : undefined);

  let chainOk = snapshotOptions.chain ? snapshotOptions.chain.ok !== false : null; // from the last snapshot

  async function rev() {
    const h = await store.head(STREAM);
    return h ? `${h.seq}-${String(h.fingerprint).slice(-16)}` : '0';
  }

  // The store is read from its remote when it's opened, so the first records are from then.
  let pulledAt = toIso(nowOf() ?? new Date());
  let pulling = null;
  /**
   * Pull what others saved since the last look. Never throws: returns null, or why the records on
   * hand are the last copy ({ since, kind, message, detail? }). Calls made while one runs share it.
   */
  function pull() {
    pulling ??= pullOnce().finally(() => {
      pulling = null;
    });
    return pulling;
  }
  async function pullOnce() {
    if (typeof store.sync !== 'function') return null;
    const at = toIso(nowOf() ?? new Date());
    try {
      await store.sync({ timeoutMs: PULL_TIMEOUT_MS });
      pulledAt = at;
      return null;
    } catch (e) {
      const code = e && e.code;
      const [kind, message] = code === 'REMOTE_UNAVAILABLE' ? ['unreachable', "The data repository didn't answer."]
        : code === 'LOCKED' ? ['busy', 'Another command is using this copy of the data repository.']
        : code === 'INTEGRITY' ? ['refused', "The data repository's check refused the update, so nothing newer was taken in."]
        : ['failed', "The data repository couldn't be read again."];
      // The store's own words, on one line, without a password a remote's address may carry.
      const detail = String((e && e.message) || e).replace(/\s+/g, ' ').replace(/(\/\/)[^/@\s]+@/g, '$1').trim().slice(0, 600);
      return { since: pulledAt, kind, message, ...(kind === 'refused' || kind === 'failed' ? { detail } : {}) };
    }
  }

  async function snapshot(project, { pull: pullFirst = false } = {}) {
    if (project !== undefined && project !== null && snapshotOptions.project?.id && project !== snapshotOptions.project.id) {
      return fail('NOT_FOUND', `There is no project named ${project}`);
    }
    const stale = pullFirst ? await pull() : null;
    const snap = await buildSnapshot(ledger, { ...snapshotOptions, inspector: insp, now: nowOf() });
    chainOk = snap.chain?.ok !== false;
    // The last copy is as old as the last look at the remote, whenever it's shown.
    return stale ? { ...snap, stale, generated_at: stale.since } : snap;
  }

  async function get(path) {
    const m = /^\/api\/(responses|captures)\/([^/?#]+)$/.exec(String(path || ''));
    if (!m) return fail('NOT_FOUND', 'Nothing at that address');
    let id;
    try {
      id = decodeURIComponent(m[2]);
    } catch {
      return fail('NOT_FOUND', 'Nothing at that address');
    }
    if (m[1] === 'captures') {
      if (!insp || typeof insp.getCapture !== 'function') return fail('NOT_FOUND', 'No capture has that ID');
      const cap = await insp.getCapture(id).catch(() => null);
      if (!cap) return fail('NOT_FOUND', 'No capture has that ID');
      return { status: 200, ok: true, kind: 'capture', id: cap.capture_id, reference_time: cap.reference_time, taken_at: cap.written_at ?? null, seq: cap.seq ?? null, fingerprint: cap.fingerprint ?? null, rows: cap.items.map((x) => ({ symbol: x.subject, price: x.price ?? null })) };
    }
    // A saved response: only one a forecast cites or the observer saved, never any blob by name.
    const { list } = await ledger._all({ now: nowOf() });
    let hit = null;
    for (const v of list) {
      for (const [i, d] of (v.original.body.data_used || []).entries()) {
        const fp = d.response_fingerprint;
        if (fp && (fp === id || (id.length >= 8 && fp.replace(/^sha256:/, '').startsWith(id)))) {
          hit = { v, d, i, fp };
          break;
        }
      }
      if (hit) break;
    }
    let obs = null;
    if (!hit && insp && typeof insp.listObservations === 'function') {
      obs = (await insp.listObservations({})).find((o) => o.response_blob && (o.response_blob === id || (id.length >= 8 && o.response_blob.replace(/^sha256:/, '').startsWith(id)))) || null;
    }
    const fp = hit?.fp ?? obs?.response_blob ?? null;
    if (!fp) return fail('NOT_FOUND', 'No saved response has that fingerprint');
    let json = null;
    try {
      const t = await store.getBlobText(fp);
      try {
        json = JSON.parse(t);
      } catch {
        json = t;
      }
    } catch {
      return fail('NOT_FOUND', 'That response is named in the records but its saved copy is missing');
    }
    let answer = null;
    if (hit && insp && typeof insp.checkForecast === 'function') {
      const chk = await insp.checkForecast(hit.v).catch(() => null);
      const a = (chk?.answers || []).filter((x) => x.entry === hit.i);
      answer = ['CONFLICT', 'UNKNOWN', 'ABSENT', 'NOT_RECORDED'].find((w) => a.some((x) => x.answer === w)) || a[0]?.answer || null;
    }
    return {
      status: 200,
      ok: true,
      kind: 'response',
      fingerprint: fp,
      tool: hit?.d.tool ?? obs?.tool ?? null,
      args: hit?.d.args ?? obs?.args ?? null,
      saved_at: hit?.d.observed_at ?? obs?.observed_at ?? null,
      forecast_id: hit?.v.forecast_id ?? null,
      highlight: hit?.d.cited?.[0]?.path ?? null,
      cited: hit?.d.cited?.[0]?.value ?? null,
      answer,
      json,
    };
  }

  // ---- writes ----

  const outcomeForecasts = (list, oid) => list.filter((v) => (v.outcome_id ?? v.forecast_id) === oid).sort((a, b) => a.original.seq - b.original.seq);
  // expectRev is checked inside the first write, so two pages showing the same records can't both save.
  const ctxOf = (body, suffix = '', { first = true } = {}) => ({ requestId: body.request_id ? `ui:${body._tag}:${body.request_id}${suffix}` : undefined, author: author ?? undefined, now: nowOf(), ...(first && typeof body.rev === 'string' ? { expectRev: body.rev } : {}) });

  /** Records already saved under this request ID (a retry), oldest first. */
  async function savedFor(tag, requestId) {
    const view = await store.view(STREAM);
    const base = `ui:${tag}:${requestId}`;
    const out = [];
    for (const [k, r] of view.byRequestId) if (k === base || k.startsWith(`${base}:`)) out.push(r);
    return out.sort((a, b) => a.seq - b.seq);
  }

  async function post(path, body) {
    body = isObj(body) ? { ...body } : {};
    if (body.request_id === null) delete body.request_id;
    try {
      if (path === '/api/usage') {
        if (typeof usage === 'function') await usage(body.event ?? body);
        return { status: 200, ok: true };
      }
      if (typeof path !== 'string') return fail('NOT_FOUND', 'No such action');
      if (path.startsWith('/api/keys/')) return await keysCall(path, body);
      if (!WRITE_PATHS.includes(path)) return fail('NOT_FOUND', 'No such action');
      if (body.request_id !== undefined && (typeof body.request_id !== 'string' || !/^[\x21-\x39\x3b-\x7e]{1,150}$/.test(body.request_id))) refuse('BAD_REQUEST', 'request_id must be printable text without spaces or colons, at most 150 characters');
      for (const k of ['reason', 'evidence', 'note', 'outcome_id', 'target', 'kind', 'key', 'label', 'section', 'scope', 'until']) {
        if (body[k] !== undefined && body[k] !== null && typeof body[k] !== 'string' && !(k === 'evidence' && isObj(body[k]))) refuse('BAD_REQUEST', `${k} must be text`);
      }
      const preview = body.preview === true;
      // A retry of a save that already landed returns it (and finishes any second record it needs),
      // whatever the page's rev now is.
      body._tag = PATH_TAGS[path];
      const saved = !preview && body.request_id ? await savedFor(body._tag, body.request_id) : [];
      if (!preview && body.request_id && !saved.length) {
        for (const t of Object.values(PATH_TAGS)) if (t !== body._tag && (await savedFor(t, body.request_id)).length) refuse('REQUEST_ID_USED', 'That request_id was already used for a different save');
      }
      // A retry must be for the same thing as the save it repeats.
      if (saved.length && !sameTarget(path, body, saved)) refuse('REQUEST_ID_USED', 'That request_id was already used for a different save');
      const retry = saved.length > 0;
      if (!retry) {
        const current = await rev();
        if (typeof body.rev !== 'string' || body.rev !== current) return fail('STALE_PAGE', 'The records changed since this page was loaded. Reload and try again', { rev: current });
      }
      switch (path) {
        case '/api/disputes':
          return retry ? answer(saved[0]) : await disputeCall(body, preview);
        case '/api/settlements':
          // A retry of a save that finished an earlier result: only the resolution was written.
          if (retry && saved.every((r) => r.format === 'ledger.dispute_resolution')) return { ...answer(saved[0]), code: 'FINISHED_EARLIER_RESULT', finished_dispute: saved[0].body.dispute_id };
          return await settleCall(body, preview, retry);
        case '/api/disputes/reject':
          return retry ? answer(saved[0]) : await rejectCall(body, preview);
        case '/api/closures':
          return await closeCall(body, preview, retry);
        case '/api/reviews':
          return retry ? answer(saved[0]) : await reviewCall(body, preview);
        case '/api/pause':
          return retry ? answer(saved[0]) : await pauseCall(body, preview);
        case '/api/resume':
          return retry ? answer(saved[0]) : await resumeCall(body, preview);
        case '/api/settings':
          return retry ? await finishSettings(body, saved) : await settingsCall(body, preview);
        case '/api/settings/reset':
          return retry ? await finishSettings(body, saved) : await resetCall(body, preview);
      }
      return fail('NOT_FOUND', 'No such action');
    } catch (e) {
      if (e instanceof Refusal) return fail(e.code, e.message, e.extra);
      // The first record landed and a second did not: say so, never "Nothing was saved".
      if (e && e.partial === true) return { status: e.code === 'VALIDATION' ? 400 : 409, ok: false, code: typeof e.code === 'string' ? e.code : 'PARTIAL', partial: true, record: e.saved ?? null, error: `The result was saved, but ending the dispute was not (${e.message || e}). Try again with the same request to finish, or settle or reject the dispute again.` };
      // A store or network failure: the record may have landed. Never say nothing was saved.
      if (e && MAYBE_SAVED.has(e.code)) return { status: 503, ok: false, code: e.code, maybe_saved: true, error: `This may or may not have been saved (${String(e.message || e.code).replace(/[.\s]+$/, '')}). Try again with the same request to be sure; it is never saved twice.` };
      if (e && typeof e.code === 'string' && e.code !== 'INTEGRITY' && e.code !== 'GIT') return fail(e.code === 'VALIDATION' ? 'BAD_VALUE' : e.code, e.message);
      if (e instanceof TypeError || e instanceof RangeError) return fail('BAD_REQUEST', 'That request could not be read');
      throw e;
    }
  }

  // What a saved record is about, to compare with a retry's body.
  function sameTarget(path, body, saved) {
    const r = saved[0];
    const oid = text(body.outcome_id);
    switch (path) {
      case '/api/disputes':
        return (r.body.outcome_id ?? r.body.forecast_id) === oid && r.body.reason === text(body.reason) && same(r.body.evidence, body.evidence ?? null) && same(r.body.proposed_close, body.proposed_close ?? null);
      case '/api/disputes/reject':
        return (r.body.outcome_id ?? r.body.forecast_id) === oid && r.body.reason === text(body.reason) && same(r.body.evidence, body.evidence ?? null);
      case '/api/settlements':
        return saved.some((x) => (x.body.outcome_id ?? x.body.forecast_id) === oid || x.body.forecast_id === oid);
      case '/api/closures':
        return true; // checked against the outcome's forecasts in closeCall
      case '/api/reviews':
        return r.body.target === text(body.target) && r.body.kind === text(body.kind) && r.body.note === text(body.note);
      case '/api/pause': {
        const p = r.format === 'ledger.settings' && r.body.changes.paused;
        if (!isObj(p)) return false;
        const until = body.until === undefined || body.until === null || body.until === '' ? null : Number.isFinite(Date.parse(body.until)) ? new Date(Date.parse(body.until)).toISOString() : body.until;
        return p.reason === text(body.reason) && (p.scope ?? 'all') === (body.scope ?? 'all') && (p.until ?? null) === until;
      }
      case '/api/resume':
        return r.format === 'ledger.settings' && r.body.changes.paused === null;
      case '/api/settings': {
        const rec = saved.find((x) => x.format === 'ledger.settings');
        const key = coreSettingKey(body.key);
        return !!rec && !!key && Object.keys(rec.body.changes).length === 1 && key in rec.body.changes && same(rec.body.changes[key], body.value ?? null);
      }
      default: {
        const rec = saved.find((x) => x.format === 'ledger.settings');
        const defs = sectionDefaults(ledger.config)[body.section];
        return !!rec && !!defs && Object.entries(rec.body.changes).every(([k, v]) => k in defs && same(defs[k], v));
      }
    }
  }
  const same = (a, b) => canonicalize(a ?? null) === canonicalize(b ?? null);

  const answer = (res, extra = {}) => {
    // A retry whose values differ from the save it repeats: the saved one stands.
    if (res.mismatch === true || res.foreign === true) refuse('REQUEST_ID_USED', 'That request was saved earlier with different values; reload to see what was saved');
    const rec = res.record ?? res; // a saved record, or append's result
    const created = res.record ? res.created !== false : false;
    return { status: created ? 201 : 200, ok: true, record: rec, created, ...extra };
  };
  // The record as the page shows it: the body's fields at the top level, plus `forecasts`,
  // `changes [{ key, from, to }]` (dashboard keys) and `plan` where they apply. `body` is the exact body.
  const previewAnswer = (p, flat = {}, extra = {}) => ({ status: 200, ok: true, preview: true, record: { format: p.format, ...p.body, ...flat, body: p.body }, ...extra });

  async function needOutcome(body) {
    const oid = text(body.outcome_id);
    if (!oid) refuse('NOT_FOUND', 'Say which result (outcome_id)');
    const all = await ledger._all({ now: nowOf() });
    const fs = outcomeForecasts(all.list, oid);
    if (!fs.length) refuse('NOT_FOUND', `No result named ${oid}`);
    const open = fs.filter((v) => !v.closure);
    const rep = open.find((v) => v.settlement) ?? open[0] ?? fs[0];
    return { oid, fs, rep, all };
  }

  async function disputeCall(body, preview) {
    const { fs, rep } = await needOutcome(body);
    const input = { forecastId: rep.forecast_id, reason: text(body.reason), evidence: body.evidence ?? null, proposed_close: body.proposed_close ?? null };
    if (preview) return previewAnswer(await ledger.prepare.dispute(input, ctxOf(body)), { forecasts: fs.map((v) => v.forecast_id) });
    return answer(await ledger.dispute(input, ctxOf(body)));
  }

  // A dispute whose result was already replaced but whose resolution was never saved (an interrupted
  // settle). Settling or rejecting it can only finish it with that saved result; say so plainly.
  const unfinishedOf = (fs) => fs.map((v) => (v.dispute && v.settlement && v.settlement.fingerprint !== v.dispute.settlement ? v : null)).find(Boolean) ?? null;
  async function finishCall(v, body, preview, reason) {
    const kept = v.settlement.value ?? v.settlement.y;
    const message = `A result (${v.settlement.value !== null && v.settlement.value !== undefined ? `close ${v.settlement.value}` : `y ${v.settlement.y}`}) was already saved for this dispute, but the dispute was never closed. Saving ends the dispute with that result. Nothing you entered here is saved as a new result; dispute it again if that result is wrong.`;
    const evidence = typeof body.evidence === 'string' ? body.evidence.trim() || null : body.evidence ?? null;
    if (preview) return { status: 200, ok: true, preview: true, code: 'FINISHES_EARLIER_RESULT', finishes_dispute: v.dispute.dispute_id, kept, message, record: { format: 'ledger.dispute_resolution', dispute_id: v.dispute.dispute_id, outcome: 'settled', settlement: v.settlement.settlement_id, reason: reason ?? FINISH_REASON, evidence } };
    const res = await ledger.finishDispute(v.dispute.dispute_id, { note: reason, evidence }, ctxOf(body));
    if (!res) refuse('ALREADY_RESOLVED', 'That dispute was already closed');
    return { status: 200, ok: true, code: 'FINISHED_EARLIER_RESULT', finished_dispute: v.dispute.dispute_id, kept, message, record: res.record, created: res.created !== false };
  }

  async function settleCall(body, preview, retry) {
    const { fs, oid, rep } = await needOutcome(body);
    if (!retry) {
      const u = unfinishedOf(fs);
      if (u) return finishCall(u, body, preview, text(body.note) || null);
    }
    const isManual = !rep.outcome_id;
    // A settled result changes only through a dispute.
    if (!retry && fs.some((v) => v.settlement && !v.dispute)) refuse('ALREADY_SETTLED', `${oid} is settled. Dispute it first`);
    const note = text(body.note) || null;
    const input = isManual ? { forecastId: rep.forecast_id, y: body.y, evidence: body.evidence, note, source_time: body.source_time ?? null } : { forecastId: rep.forecast_id, close: body.close, evidence: body.evidence, note, source_time: body.source_time ?? null };
    const effects = fs.filter((v) => !v.closure).map((v) => {
      const b = v.original.body;
      const s = v.settlement;
      const y = isManual ? body.y : isNum(body.close) ? outcomeY(b.settle, body.close) : null;
      const hide = chainOk !== true; // unknown counts as on hold
      return { forecast_id: v.forecast_id, arm: v.arm, p: b.p, before: s ? { close: s.value, y: s.y, brier: hide ? null : v.scores?.brier ?? v.held_score?.brier ?? null } : null, after: { close: isManual ? null : body.close, y, brier: hide ? null : y === 0 || y === 1 ? (b.p - y) ** 2 : null } };
    });
    if (preview) {
      const p = await ledger.prepare.settleManual(input, ctxOf(body));
      const disp = fs.map((v) => v.dispute).find(Boolean) ?? null;
      return previewAnswer(p, { forecasts: fs.map((v) => v.forecast_id), dispute_id: disp?.dispute_id ?? null, resolves_dispute: disp?.dispute_id ?? null, revises: rep.settlement?.settlement_id ?? null }, { effects });
    }
    // On a retry the ledger returns the saved settlement and writes the dispute's resolution if it is missing.
    return answer(await ledger.settleManual(input, ctxOf(body)), { effects });
  }

  async function rejectCall(body, preview) {
    const { fs, oid } = await needOutcome(body);
    const open = fs.map((v) => v.dispute).find(Boolean);
    if (!open) refuse('NO_OPEN_DISPUTE', `${oid} has no open dispute`);
    const u = unfinishedOf(fs);
    if (u) return finishCall(u, body, preview, text(body.reason) || null);
    const input = { disputeId: open.dispute_id, reason: text(body.reason), evidence: body.evidence ?? null };
    if (preview) return previewAnswer(await ledger.prepare.rejectDispute(input, ctxOf(body)), { forecasts: fs.map((v) => v.forecast_id), keeps_settlement: fs.find((v) => v.settlement)?.settlement.settlement_id ?? null });
    return answer(await ledger.rejectDispute(input, ctxOf(body)));
  }

  async function closeCall(body, preview, retry) {
    const { fs, oid } = await needOutcome(body);
    const reason = text(body.reason);
    if (!reason) refuse('REASON_REQUIRED', 'Say why no result can be found');
    const base = body.request_id ? `${body.request_id}` : randomUUID();
    const ctxFor = (v, i) => ({ ...ctxOf(body, '', { first: i === 0 && !retry }), requestId: `ui:${body._tag}:${base}:${v.forecast_id}` });
    if (retry) {
      // Finish the set: each forecast has its own request ID, so the ones already closed come back as they are.
      const before = await savedFor(body._tag, body.request_id);
      if (!before.some((r) => fs.some((v) => v.forecast_id === r.body.forecast_id)) || before.some((r) => r.body.reason !== reason)) refuse('REQUEST_ID_USED', 'That request_id was already used for a different save');
      const out = [];
      // Forecasts closed some other way since are left as they are.
      for (const [i, v] of fs.entries()) {
        if (v.closure && !before.some((r) => r.body.forecast_id === v.forecast_id)) continue;
        out.push(await ledger.close({ forecastId: v.forecast_id, reason }, ctxFor(v, i)).catch((e) => (e?.code === 'CLOSED' ? null : Promise.reject(e))));
      }
      const got = out.filter(Boolean);
      const wrote = got.some((r) => r.created !== false);
      return { ...answer(got[0] ?? before[0]), ...(wrote ? { status: 201, created: true } : {}), records: got.map((r) => r.record) };
    }
    const { all } = await needOutcome(body);
    const at = Date.parse(all.at);
    if (fs.some((v) => Date.parse(v.horizon_end) > at)) refuse('NOT_DUE', `${oid} isn't due yet`);
    if (fs.every((v) => v.closure)) refuse('CLOSED', `${oid} is already closed`);
    if (fs.some((v) => v.settlement)) refuse('ALREADY_SETTLED', fs.some((v) => v.dispute) ? `${oid} has a disputed result. Settle it or reject the dispute instead` : `${oid} is settled. Dispute it instead`);
    const todo = fs.filter((v) => !v.closure);
    if (preview) {
      const ps = [];
      for (const [i, v] of todo.entries()) ps.push(await ledger.prepare.close({ forecastId: v.forecast_id, reason }, ctxFor(v, i)));
      return previewAnswer(ps[0], { outcome_id: oid, forecasts: todo.map((v) => v.forecast_id) }, { records: ps.map((p) => ({ format: p.format, body: p.body })) });
    }
    const out = [];
    for (const [i, v] of todo.entries()) {
      try {
        out.push(await ledger.close({ forecastId: v.forecast_id, reason }, ctxFor(v, i)));
      } catch (e) {
        if (!out.length) throw e;
        return { status: 409, ok: false, code: e?.code || 'PARTIAL', partial: true, records: out.map((r) => r.record), error: `${out.length} of ${todo.length} forecasts on ${oid} were closed; the rest were not (${e?.message || e}). Try again with the same request to finish, or settle it instead.` };
      }
    }
    return { ...answer(out[0]), records: out.map((r) => r.record) };
  }

  async function knownTargets() {
    const all = await ledger._all({ now: nowOf() });
    const ids = new Set();
    for (const v of all.list) {
      ids.add(v.forecast_id);
      if (v.outcome_id) ids.add(v.outcome_id);
    }
    for (const id of all.st.runs.keys()) ids.add(id);
    if (insp && typeof insp.listObservations === 'function') for (const o of await insp.listObservations({})) ids.add(o.run_id);
    return ids;
  }

  async function reviewCall(body, preview) {
    const target = text(body.target);
    if (!target) refuse('BAD_TARGET', 'Say what was reviewed');
    const ids = await knownTargets();
    if (!target.split(',').every((t) => ids.has(t.trim()))) refuse('BAD_TARGET', 'That review names something that is not in the records');
    const input = { target, kind: body.kind, note: text(body.note) };
    if (preview) return previewAnswer(await ledger.prepare.markReviewed(input, ctxOf(body)));
    return answer(await ledger.markReviewed(input, ctxOf(body)));
  }

  // ---- pause and resume ----

  const pausedNow = (settings, at) => !!settings.paused && !(settings.paused.until && Date.parse(settings.paused.until) <= Date.parse(at));

  async function pauseCall(body, preview) {
    const all = await ledger._all({ now: nowOf() });
    const { settings, plan, at } = all;
    const tz = settings.timezone;
    const today = cal.sessionDate(at);
    const endDate = plan?.start_date && plan.main_days != null ? lastPlanDay(plan) : null;
    if (endDate && (today > endDate || (today === endDate && zonedTimeToUtc(endDate, settings.reference_time, tz).toISOString() <= at))) refuse('FINISHED', 'The experiment has finished: there are no scheduled runs to pause');
    if (pausedNow(settings, at)) refuse('ALREADY_PAUSED', 'Runs are already paused');
    const reason = text(body.reason);
    if (!reason) refuse('REASON_REQUIRED', "Give a reason; it's recorded");
    const scope = body.scope === undefined || body.scope === null ? 'all' : body.scope;
    if (!['all', 'arms', 'observer'].includes(scope)) refuse('BAD_VALUE', 'scope is all, arms or observer');
    let until = null;
    if (body.until !== undefined && body.until !== null && body.until !== '') {
      // A time must say its zone (Z or an offset), so it means the same on every computer.
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(body.until)) refuse('BAD_UNTIL', 'The end time must be a date and time with its zone, such as 2026-12-10T14:00:00Z');
      const t = Date.parse(body.until);
      if (!Number.isFinite(t)) refuse('BAD_UNTIL', 'The end time must be a date and time');
      until = new Date(t).toISOString();
      if (until <= at) refuse('BAD_UNTIL', 'The end time has to be in the future');
    }
    const who = author?.id ?? author ?? snapshotOptions.user ?? 'owner';
    const paused = { by: String(who), reason, at, scope, ...(until ? { until } : {}) };
    // What the pause will cost: scheduled jobs between now and the end time.
    const slots = snapshotOptions.observerSlots || [];
    const nInstr = settings.instruments.length;
    const est = { arm_days: [], observer_runs: 0, per_day: { forecasts: scope === 'observer' ? 0 : 2 * nInstr, observer_runs: scope === 'arms' ? 0 : slots.length } };
    if (until) {
      let d = cal.isTradingDay(today) ? today : cal.nextTradingDay(today);
      if (plan?.start_date && d < plan.start_date) d = cal.isTradingDay(plan.start_date) ? plan.start_date : cal.nextTradingDay(plan.start_date);
      for (let n = 0; n < 400 && (!endDate || d <= endDate) && zonedTimeToUtc(d, '00:00', tz).toISOString() < until; n++, d = cal.nextTradingDay(d)) {
        const t = zonedTimeToUtc(d, settings.reference_time, tz).toISOString();
        if (scope !== 'observer' && t > at && t < until) est.arm_days.push(d);
        if (scope !== 'arms') for (const s of slots) {
          const u = zonedTimeToUtc(d, s, tz).toISOString();
          if (u > at && u < until) est.observer_runs++;
        }
      }
    }
    est.forecasts = est.arm_days.length * 2 * nInstr;
    est.end_date = endDate;
    est.crosses_end = !!until && !!endDate && scope !== 'observer' && zonedTimeToUtc(endDate, settings.reference_time, tz).toISOString() < until;
    const mainStart = plan?.start_date ? planDay(plan, (plan.pilot_days ?? 0) + 1) : null;
    est.crosses_main_start = !!until && !!mainStart && today < mainStart && scope !== 'observer' && zonedTimeToUtc(mainStart, settings.reference_time, tz).toISOString() < until;
    const input = { changes: { paused }, reason };
    const flat = { changes: [{ key: 'paused', from: settings.paused ?? false, to: { scope, until } }] };
    if (preview) return previewAnswer(await ledger.prepare.changeSettings(input, ctxOf(body)), flat, { estimate: est });
    return answer(await ledger.changeSettings(input, ctxOf(body)), { estimate: est });
  }

  async function resumeCall(body, preview) {
    const all = await ledger._all({ now: nowOf() });
    if (!pausedNow(all.settings, all.at)) refuse('NOT_PAUSED', "Runs aren't paused");
    const input = { changes: { paused: null }, reason: text(body.reason) || null };
    const flat = { changes: [{ key: 'paused', from: { scope: all.settings.paused.scope ?? 'all' }, to: false }] };
    if (preview) return previewAnswer(await ledger.prepare.changeSettings(input, ctxOf(body)), flat);
    return answer(await ledger.changeSettings(input, ctxOf(body)));
  }

  function planDay(plan, n) {
    const first = cal.isTradingDay(plan.start_date) ? plan.start_date : cal.nextTradingDay(plan.start_date);
    return n <= 1 ? first : cal.addTradingDays(first, n - 1);
  }
  function lastPlanDay(plan) {
    return planDay(plan, (plan.pilot_days ?? 0) + plan.main_days);
  }

  // ---- settings ----

  /** Lowering a cap: would it have stopped any of each arm's last 10 runs? */
  async function capImpact(changes, settings) {
    const run = changes['caps.run_usd'] ?? settings.caps.run_usd;
    const day = changes['caps.day_usd'] ?? settings.caps.day_usd;
    if (!(run < settings.caps.run_usd || day < settings.caps.day_usd)) return null;
    const rows = (await ledger.runs()).filter((r) => r.status !== 'running' && isNum(r.spend_usd));
    const hit = { A: 0, B: 0 };
    let of = 0;
    for (const arm of ['A', 'B']) {
      const last = rows.filter((r) => r.arm === arm).slice(-10);
      of = Math.max(of, last.length);
      hit[arm] = last.filter((r) => r.spend_usd > run).length;
    }
    const byDay = new Map();
    for (const r of rows) byDay.set(r.date, (byDay.get(r.date) || 0) + r.spend_usd);
    const days = [...byDay.entries()].slice(-10).filter(([, s]) => s > day).map(([d]) => d);
    if (!hit.A && !hit.B && !days.length) return null;
    const msg = `At these caps, ${hit.A} of Arm A's and ${hit.B} of Arm B's last ${of} runs would have stopped early${days.length ? `, and ${days.length} recent day${days.length === 1 ? '' : 's'} would have hit the day cap` : ''}. That can stop one arm more often than the other.`;
    return { A: hit.A, B: hit.B, of, days, text: msg };
  }

  // Plan settings in force whose newest change came after the newest plan version, with forecasts
  // saved before that change: the plan never recorded them.
  function planMissing(changes, settings, plan, st, list) {
    if (!plan) return null;
    const lastPlan = Math.max(-1, ...st.plans.map((x) => x.seq));
    const out = {};
    for (const k of Object.keys(changes)) {
      if (!PLAN_SETTING_KEYS.includes(k)) continue;
      const recs = st.settings.filter((x) => k in x.body.changes);
      const last = recs[recs.length - 1];
      if (!last || last.seq < lastPlan) continue;
      if (!list.some((v) => v.original.seq < last.seq)) continue;
      if (canonicalize(plan.settings?.[k] ?? null) !== canonicalize(getPath(settings, k) ?? null)) out[k] = getPath(settings, k);
    }
    return Object.keys(out).length ? out : null;
  }
  const planChangeFor = (changed, plan, list) => !!plan && list.length > 0 && Object.keys(changed).some((k) => PLAN_SETTING_KEYS.includes(k));

  async function savePlanFor(changed, settings, plan, body, label, reason) {
    const { version, change, saved_at, saved_by, fingerprint, seq, versions, ...planBody } = plan;
    const next = { ...planBody, settings: Object.fromEntries(PLAN_SETTING_KEYS.map((k) => [k, changed[k] ?? getPath(settings, k)])) };
    const what = label || Object.keys(changed).filter((k) => PLAN_SETTING_KEYS.includes(k)).map(dashboardKey).join(', ');
    try {
      return (await ledger.savePlan(next, { ...ctxOf(body, ':plan', { first: false }), change: `${what}. Reason: ${reason}` })).record;
    } catch (e) {
      if (e?.code === 'NO_CHANGE') return null;
      throw e;
    }
  }

  async function applySettings(changes, body, preview, { label = null } = {}) {
    const all = await ledger._all({ now: nowOf() });
    const { settings, plan, list } = all;
    for (const [k, v] of Object.entries(changes)) {
      const problem = settingProblem(k, v);
      if (problem) refuse('BAD_VALUE', problem);
    }
    const changed = Object.fromEntries(Object.entries(changes).filter(([k, v]) => canonicalize(getPath(settings, k) ?? null) !== canonicalize(v ?? null)));
    if (!Object.keys(changed).length) {
      // The value is in force, but an interrupted change never got its plan version: record it now.
      const missing = planMissing(changes, settings, plan, all.st, list);
      if (missing && !preview) {
        if (!body.request_id) refuse('BAD_REQUEST', 'Recording the missing plan version needs a request_id');
        const reason = text(body.reason);
        if (!reason) refuse('REASON_REQUIRED', 'This records a plan change, so a reason is required', { plan_change: true });
        const pr = await savePlanFor(missing, settings, plan, body, label, reason);
        if (pr) return { status: 201, ok: true, created: true, record: pr, plan: pr, plan_change: true, note: 'The setting was already in force; its missing plan version is now saved.' };
      }
      if (missing && preview) return { status: 200, ok: true, preview: true, plan_change: true, note: 'The setting is already in force, but the plan never recorded it. Saving records the plan version.', record: { format: 'ledger.plan', changes: Object.entries(missing).map(([key, to]) => ({ key: dashboardKey(key), core_key: key, from: plan?.settings?.[key] ?? null, to })) } };
      refuse('NO_CHANGE', "That's already the value");
    }
    const reason = text(body.reason) || null;
    const planChange = planChangeFor(changed, plan, list);
    const impact = await capImpact(changed, settings);
    const warnings = [];
    if (impact) warnings.push(impact.text);
    // A change to what counts as late or contaminated applies from the next run: saved forecasts keep their labels.
    const before = settings.arms?.B?.forbidden_tools || [];
    const after = changed['arms.B.forbidden_tools'];
    if (after && list.length) {
      const removed = before.filter((x) => !after.includes(x));
      const added = after.filter((x) => !before.includes(x));
      if (removed.length) warnings.push(`Arm B could use ${removed.join(' and ')} again from the next run.`);
      if (added.length) warnings.push(`From the next run, Arm B runs that use ${added.join(' or ')} are labelled contaminated and left out of the pairs. Forecasts already saved keep their labels.`);
    }
    const input = { changes: changed, reason };
    const p = await ledger.prepare.changeSettings(input, ctxOf(body));
    const flat = { changes: Object.entries(changed).map(([k, v]) => ({ key: dashboardKey(k), core_key: k, from: getPath(settings, k) ?? null, to: v })), plan: planChange ? { id: 'plan', from_version: plan.version, to_version: plan.version + 1 } : null };
    const extra = { plan_change: planChange, ...(warnings.length ? { warnings } : {}) };
    const shown = { format: p.format, ...p.body, ...flat, body: p.body };
    if (planChange && !reason) refuse('REASON_REQUIRED', 'This changes the pre-registered plan, so a reason is required', { record: shown, plan_change: true });
    if (warnings.length && !reason) refuse('REASON_REQUIRED', `${warnings[0]} A reason is required, and every report lists the change`, { record: shown, plan_change: planChange, warnings });
    // Two records (the setting, then a plan version): without a request_id a failed second write could not be finished.
    if (planChange && !preview && !body.request_id) refuse('BAD_REQUEST', 'A change to the plan settings needs a request_id, so it can be finished if the save is interrupted');
    if (preview) return previewAnswer(p, flat, extra);
    const res = await ledger.changeSettings(input, ctxOf(body));
    if (planChange) {
      try {
        const pr = await savePlanFor(changed, settings, plan, body, label, reason);
        if (pr) extra.plan = pr;
      } catch (e) {
        // The setting is saved; only the plan version is missing. A retry with the same request_id finishes it.
        return { status: 500, ok: false, code: e?.code || 'PLAN_NOT_SAVED', error: `The setting was saved, but the new plan version wasn't (${e?.message || e}). Try again with the same request to finish it.`, record: res.record, partial: true };
      }
    }
    return answer(res, extra);
  }

  /** A retried settings save: return it, and save the plan version if that second write never landed. */
  async function finishSettings(body, saved) {
    const rec = saved.find((r) => r.format === 'ledger.settings') ?? saved[0];
    const extra = {};
    const hasPlan = saved.some((r) => r.format === 'ledger.plan');
    if (!hasPlan && rec.format === 'ledger.settings') {
      const st = await ledger._all({ now: nowOf() });
      const changed = rec.body.changes;
      if (planChangeFor(changed, st.plan, st.list.filter((v) => v.original.seq < rec.seq))) {
        // Only a later plan version, or a later change to a plan setting, makes this plan version stale.
        const later = st.st.plans.some((x) => x.seq > rec.seq) || st.st.settings.some((x) => x.seq > rec.seq && Object.keys(x.body.changes).some((k) => PLAN_SETTING_KEYS.includes(k)));
        if (later) refuse('PLAN_SUPERSEDED', 'The setting was saved, and a later plan change has been saved since; the plan records that later change, so this one is not added');
        const label = body._tag === 'reset' ? `Reset ${body.section} to the defaults` : null;
        const pr = await savePlanFor(changed, st.settings, st.plan, body, label, rec.body.reason ?? '');
        if (pr) extra.plan = pr;
      }
    }
    const out = answer(rec, extra);
    // This retry wrote the missing plan version.
    if (extra.plan) return { ...out, status: 201, created: true };
    return out;
  }

  async function settingsCall(body, preview) {
    const key = coreSettingKey(body.key);
    if (!key) refuse('UNKNOWN_SETTING', 'There is no setting with that name');
    const { settings } = await ledger.effectiveSettings();
    if (key.startsWith('freshness_seconds.') && getPath(settings, key) === undefined) refuse('UNKNOWN_SETTING', 'There is no setting with that name');
    return applySettings({ [key]: body.value }, body, preview, { label: body.label ? body.label.slice(0, 200) : null });
  }

  async function resetCall(body, preview) {
    const all = sectionDefaults(ledger.config);
    if (typeof body.section !== 'string' || !Object.prototype.hasOwnProperty.call(all, body.section)) refuse('UNKNOWN_SECTION', 'There is no settings section with that name');
    return applySettings({ ...all[body.section] }, body, preview, { label: `Reset ${body.section} to the defaults` });
  }

  async function keysCall(path, body) {
    const what = path.slice('/api/keys/'.length);
    if (!['new', 'test', 'rotate'].includes(what)) return fail('NOT_FOUND', 'No such action');
    if (!keys || typeof keys[what] !== 'function') return fail('NOT_SUPPORTED', 'Keys are managed with `integrity keys` on this computer');
    if (typeof body.id !== 'string' || !body.id) return fail('BAD_KEY', 'Say which key');
    if (what !== 'new') {
      const current = await rev();
      if (typeof body.rev !== 'string' || body.rev !== current) return fail('STALE_PAGE', 'The records changed since this page was loaded. Reload and try again', { rev: current });
    }
    const out = await keys[what](body.id, body.key);
    return { status: 200, ok: true, ...(isObj(out) ? out : {}) };
  }

  return { snapshot, get, post, usage: async (event) => (typeof usage === 'function' ? usage(event) : undefined), rev, kind: 'ledger' };
}

function getPath(o, key) {
  return key.split('.').reduce((x, p) => (x && typeof x === 'object' && Object.prototype.hasOwnProperty.call(x, p) ? x[p] : undefined), o);
}

