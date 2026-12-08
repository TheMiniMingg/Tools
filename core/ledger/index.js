// core/ledger/index.js: the Decision Ledger (roadmap r3 sections 04-09).
//
// Every write is one add-only record in the `ledger` stream; every rule that
// depends on what is already saved (a stale amendment, a second dispute, the
// run's own arm) is checked inside the store's builder, so it is checked again
// against the fresh state after a lost race. Everything a reader sees (status,
// labels, scores) is derived from the records each time, never stored.
//
// The contract is docs/INTERFACES.md section 2.

import { randomUUID } from 'node:crypto';
import {
  canonicalize,
  fingerprint,
  sha256Hex,
  toIso,
  isIsoUtc,
  systemClock,
  plainCalendar,
  resolveConfig,
  defaultConfig,
  normalizeTools,
  toolsFingerprint,
  instructionsFingerprint,
  toolMatches,
  ValidationError,
  RejectedError,
} from '../shared/index.js';
import { STREAM, F, CALLS, OPS, REVIEW_KINDS, SUBJECT_RE, DATE_RE, registerLedgerFormats } from './formats.js';
import { brier, moveError, actualMovePct, optionResult, clustered, pairsNeeded } from './score.js';

export { clustered, tQuantile, brier, moveError, optionResult, pairsNeeded } from './score.js';
export { STREAM, F as FORMATS } from './formats.js';
export { openDashboardBackend, settingProblem } from './backend.js';
export { buildSnapshot, DASHBOARD_SETTING_KEYS, PLAN_SETTING_KEYS, coreSettingKey, dashboardSettings } from './snapshot.js';

registerLedgerFormats();

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const r4 = (x) => (isNum(x) ? Math.round(x * 10000) / 10000 : null);
const reject = (code, message, details) => {
  throw new RejectedError(code, message, details);
};
const short = (s) => sha256Hex(s).slice(0, 12);
const sameNumber = (a, b) => isNum(a) && isNum(b) && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
const meanOf = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const plain = (v) => (v === undefined ? null : JSON.parse(canonicalize(v)));

export const ANSWERS_WAITING_NORMAL = ['NOT_FINAL', 'NO_BAR_YET', 'CLOSED_DAY'];
export const LABELS = ['LATE', 'ARM_CONTAMINATED', 'AMENDED', 'AMENDED_LATE', 'REVISED'];
export const AMENDABLE = ['p', 'question', 'reasoning', 'call', 'predicted_move_pct'];
const FORECAST_INPUT = ['subject', 'p', 'reference_time', 'horizon_trading_days', 'horizon_end', 'question', 'settle', 'market', 'reasoning', 'data_used', 'arm'];
const MARKET_INPUT = ['call', 'predicted_move_pct', 'reference_capture_id', 'reference_capture', 'reference_price', 'option'];

/** y for a close against a threshold. */
export function outcomeY(settle, close) {
  if (!settle || settle.type !== 'threshold' || !isNum(close)) return null;
  const t = settle.threshold;
  return (settle.op === '>' ? close > t : settle.op === '>=' ? close >= t : settle.op === '<' ? close < t : close <= t) ? 1 : 0;
}

/** Records grouped for reading. */
function buildState(records) {
  const st = {
    head: records.length ? records[records.length - 1] : null,
    runs: new Map(),
    runEnds: new Map(),
    forecasts: new Map(),
    settlements: [],
    setByOutcome: new Map(),
    setByForecast: new Map(),
    disputes: new Map(),
    resolutions: new Map(),
    closures: new Map(),
    reviews: [],
    plans: [],
    settings: [],
    byFingerprint: new Map(),
  };
  const push = (m, k, v) => {
    const a = m.get(k);
    if (a) a.push(v);
    else m.set(k, [v]);
  };
  for (const r of records) {
    st.byFingerprint.set(r.fingerprint, r);
    const b = r.body;
    switch (r.format) {
      case F.RUN:
        if (!st.runs.has(b.run_id)) st.runs.set(b.run_id, r);
        break;
      case F.RUN_END:
        if (!st.runEnds.has(b.run_id)) st.runEnds.set(b.run_id, r);
        break;
      case F.FORECAST:
        push(st.forecasts, b.forecast_id, r);
        break;
      case F.SETTLEMENT:
        st.settlements.push(r);
        if (b.outcome_id) push(st.setByOutcome, b.outcome_id, r);
        else push(st.setByForecast, b.forecast_id, r);
        break;
      case F.DISPUTE:
        if (!st.disputes.has(b.dispute_id)) st.disputes.set(b.dispute_id, r);
        break;
      case F.RESOLUTION:
        if (!st.resolutions.has(b.dispute_id)) st.resolutions.set(b.dispute_id, r);
        break;
      case F.CLOSURE:
        if (!st.closures.has(b.forecast_id)) st.closures.set(b.forecast_id, r);
        break;
      case F.REVIEW:
        st.reviews.push(r);
        break;
      case F.PLAN:
        st.plans.push(r);
        break;
      case F.SETTINGS:
        st.settings.push(r);
        break;
      default:
    }
  }
  // Versions in order; a stray duplicate version (only a hand-pushed record could make one) is ignored.
  for (const [k, list] of st.forecasts) {
    const seen = new Set();
    st.forecasts.set(k, list.filter((r) => !seen.has(r.body.version) && seen.add(r.body.version)).sort((a, b) => a.body.version - b.body.version));
  }
  return st;
}

/** Set a dotted path in a copy of obj. */
const BAD_KEY_PARTS = new Set(['__proto__', 'constructor', 'prototype']);
function setPath(obj, path, value) {
  const keys = path.split('.');
  if (keys.some((k) => BAD_KEY_PARTS.has(k))) throw new ValidationError(`${path} is not a setting`);
  const out = structuredClone(obj);
  let o = out;
  for (let i = 0; i < keys.length - 1; i++) {
    if (!Object.hasOwn(o, keys[i]) || !isObj(o[keys[i]])) o[keys[i]] = {};
    o = o[keys[i]];
  }
  o[keys[keys.length - 1]] = value;
  return out;
}
const getPath = (obj, path) => path.split('.').reduce((o, k) => (isObj(o) && Object.hasOwn(o, k) ? o[k] : undefined), obj);

/**
 * createLedger({ store, calendar, config, clock, captures, writer })
 * captures: optional Inspector (getCapture) used to fill each market
 * forecast's reference capture and price.
 */
export function createLedger({ store, calendar, config = {}, clock = systemClock, captures = null, writer = { kind: 'owner', id: 'owner' } } = {}) {
  if (!store || typeof store.append !== 'function') throw new ValidationError('createLedger needs a store');
  const fileConfig = config && config.config_version ? config : resolveConfig(config || {});
  const cal = calendar || plainCalendar({ timezone: fileConfig.timezone });
  const nowIso = (now) => toIso(now ?? clock());

  let cache = { key: undefined, st: null };
  async function state() {
    const view = await store.view(STREAM);
    const key = view.head?.fingerprint ?? null;
    if (cache.key !== key || !cache.st) cache = { key, st: Object.assign(buildState(view.records), { rev: revOfView(view) }) };
    return cache.st;
  }
  // On a retry (this request ID is already saved) the rules are checked against the state that
  // record joined, so an honest retry builds the same body and gets mismatch: false.
  const stateFor = (view, requestId) => {
    const saved = view.byRequestId.get(requestId);
    return saved ? buildState(view.records.slice(0, saved.seq)) : buildState(view.records);
  };

  // ---- settings -----------------------------------------------------------------

  function settingsFrom(st) {
    let s = structuredClone(fileConfig);
    const touched = new Set();
    for (const r of st.settings) {
      for (const [k, v] of Object.entries(r.body.changes)) {
        s = setPath(s, k, v);
        touched.add(k);
      }
    }
    return { settings: s, touched };
  }

  async function effectiveSettings() {
    const st = await state();
    const { settings, touched } = settingsFrom(st);
    const drift = [];
    for (const k of touched) {
      const file = getPath(fileConfig, k);
      const records = getPath(settings, k);
      if (canonicalize(file ?? null) !== canonicalize(records ?? null)) drift.push({ key: k, file: file ?? null, records: records ?? null });
    }
    // A pause whose end time has passed is over.
    if (settings.paused?.until && Date.parse(settings.paused.until) <= Date.parse(nowIso())) settings.paused = null;
    return { settings, drift, source: st.settings.length ? 'records' : 'file' };
  }

  // ---- derived facts --------------------------------------------------------------

  const armForbidden = (settings, arm) => settings.arms?.[arm]?.forbidden_tools || [];
  // The settings in force when a record was written (settings records before it), so a later
  // change never relabels what was already saved.
  const atCache = new WeakMap();
  function settingsAt(st, seq) {
    let m = atCache.get(st);
    if (!m) atCache.set(st, (m = new Map()));
    const n = st.settings.filter((r) => r.seq < seq).length;
    if (!m.has(n)) {
      let s = structuredClone(fileConfig);
      for (const r of st.settings.slice(0, n)) for (const [k, v] of Object.entries(r.body.changes)) s = setPath(s, k, v);
      m.set(n, s);
    }
    return m.get(n);
  }
  const runContaminated = (st, run) => !!run && contaminated(run, settingsAt(st, run.seq));
  function contaminated(run, settings) {
    if (!run || !run.body.arm) return false;
    const pats = run.body.rules ? run.body.rules.forbidden_tools : armForbidden(settings, run.body.arm);
    return pats.length > 0 && run.body.tools.some((t) => toolMatches(t, pats));
  }

  function runStatus(st, id) {
    const end = st.runEnds.get(id);
    if (!end) return 'running';
    return end.body.status === 'failed' || end.body.status === 'error' ? 'failed' : 'finished';
  }

  function outcomeIdOf(b) {
    return b.settle.type === 'threshold' ? `${b.subject}@${b.horizon_date}` : null;
  }

  function disputesOf(st, fid, oid) {
    const out = [];
    for (const d of st.disputes.values()) {
      if (d.body.forecast_id === fid || (oid && d.body.outcome_id === oid)) {
        const res = st.resolutions.get(d.body.dispute_id) || null;
        out.push({ dispute_id: d.body.dispute_id, forecast_id: d.body.forecast_id, outcome_id: d.body.outcome_id, reason: d.body.reason, evidence: d.body.evidence, proposed_close: d.body.proposed_close, settlement: d.body.settlement, at: d.written_at, by: d.writer, seq: d.seq, fingerprint: d.fingerprint, open: !res, resolution: res ? { outcome: res.body.outcome, reason: res.body.reason, evidence: res.body.evidence, settlement: res.body.settlement, at: res.written_at, by: res.writer, seq: res.seq, fingerprint: res.fingerprint } : null });
      }
    }
    return out;
  }

  function settlementSummary(r, i, list, b) {
    const s = r.body;
    const y = s.outcome_id ? outcomeY(b.settle, s.value) : s.y;
    const ref = b.market?.reference_price ?? (b.settle.type === 'threshold' ? b.settle.threshold : null);
    return { settlement_id: s.settlement_id, outcome_id: s.outcome_id, value: s.value, close: s.value, y, actual_move: s.value !== null ? r4(actualMovePct(ref, s.value)) : null, automatic: s.automatic, source: s.source, source_time: s.source_time, adjusted: s.adjusted, evidence: s.evidence, evidence_blob: s.evidence_blob, note: s.note, written_at: r.written_at, settled_at: r.written_at, by: r.writer, seq: r.seq, fingerprint: r.fingerprint, replaces: s.replaces, revised: i > 0, current: i === list.length - 1 };
  }

  function scoresOf(b, current, st) {
    if (!current || current.y === null) return null;
    const ref = b.market?.reference_price ?? (b.settle.type === 'threshold' ? b.settle.threshold : null);
    const actual = current.value !== null ? actualMovePct(ref, current.value) : null;
    const pred = b.market?.predicted_move_pct ?? null;
    const me = moveError(pred, actual);
    let option = null;
    const o = b.market?.option;
    if (o && isNum(o.entry_price)) {
      let under = null;
      if (o.expiry === b.horizon_date && isNum(current.value)) under = current.value;
      else {
        const sets = st.setByOutcome.get(`${b.subject}@${o.expiry}`);
        if (sets?.length) under = sets[sets.length - 1].body.value;
      }
      const res = isNum(under) ? optionResult({ right: o.right, strike: o.strike, entryPrice: o.entry_price, underlyingAtExpiry: under, multiplier: o.multiplier ?? 100 }) : null;
      option = res ? { ...res, underlying_at_expiry: under, spread: isNum(o.bid) && isNum(o.ask) ? r4(o.ask - o.bid) : null } : { pending: true };
    }
    // Brier is kept unrounded, so (p - y)^2 holds exactly for every reader; front ends round.
    return { brier: brier(b.p, current.y), y: current.y, actual_move: r4(actual), move_error: r4(me), abs_move_error: me === null ? null : r4(Math.abs(me)), option_result: option };
  }

  /** The reader's view of one forecast, at `now`. */
  function viewOf(st, fid, settings, now) {
    const versions = st.forecasts.get(fid);
    if (!versions?.length) return null;
    const original = versions[0];
    const latest = versions[versions.length - 1];
    const b = original.body;
    const oid = outcomeIdOf(b);
    const setRecs = (oid ? st.setByOutcome.get(oid) : st.setByForecast.get(fid)) || [];
    const settlements = setRecs.map((r, i) => settlementSummary(r, i, setRecs, b));
    const settlement = settlements.length ? settlements[settlements.length - 1] : null;
    const disputes = disputesOf(st, fid, oid);
    const open = disputes.find((d) => d.open) || null;
    const closureRec = st.closures.get(fid) || null;
    const closure = closureRec ? { reason: closureRec.body.reason, at: closureRec.written_at, by: closureRec.writer, seq: closureRec.seq, fingerprint: closureRec.fingerprint } : null;
    const nowMs = Date.parse(nowIso(now));
    const due = Date.parse(b.horizon_end) <= nowMs;
    const status = closure ? 'closed' : open ? 'disputed' : settlement ? 'settled' : due ? 'waiting' : 'open';
    const run = b.run_id ? st.runs.get(b.run_id) || null : null;
    const windowEnd = Date.parse(b.reference_time) + (b.commit_window_minutes ?? settingsAt(st, original.seq).commit_window_minutes) * 60_000;
    const labels = [];
    if (Date.parse(original.written_at) > windowEnd) labels.push('LATE');
    if (runContaminated(st, run)) labels.push('ARM_CONTAMINATED');
    if (versions.length > 1) labels.push('AMENDED');
    if (versions.slice(1).some((v) => Date.parse(v.written_at) > windowEnd)) labels.push('AMENDED_LATE');
    // An option scored at a later expiry close counts as revised when that close was corrected too.
    const exp = b.market?.option?.expiry;
    const expSets = exp && (exp !== b.horizon_date || b.settle.type !== 'threshold') ? st.setByOutcome.get(`${b.subject}@${exp}`) || [] : [];
    if (new Set(settlements.map((x) => (x.value ?? `y${x.y}`))).size > 1 || new Set(expSets.map((r) => r.body.value)).size > 1) labels.push('REVISED');
    const sc = scoresOf(b, settlement, st);
    const counted = status === 'settled' && !!sc;
    const scores = sc ? { ...sc, counted } : null;
    const waiting_reason = status !== 'waiting' ? null : b.settle.type === 'manual' ? 'a manual result is needed (settle it with evidence)' : 'no closing price has been recorded yet; the settle job reports why';
    return {
      forecast_id: fid,
      subject: b.subject,
      arm: b.arm,
      run: run ? { run_id: b.run_id, arm: run.body.arm, model: run.body.model, status: runStatus(st, b.run_id), contaminated: runContaminated(st, run) } : b.run_id ? { run_id: b.run_id, arm: b.arm, missing: true } : null,
      run_id: b.run_id,
      author: original.writer,
      reference_time: b.reference_time,
      reference_date: cal.sessionDate(b.reference_time),
      horizon_date: b.horizon_date,
      horizon_end: b.horizon_end,
      window_end: new Date(windowEnd).toISOString(),
      outcome_id: oid,
      original,
      latest,
      versions,
      status,
      waiting_reason,
      labels,
      settlement,
      settlements,
      disputes,
      dispute: open,
      closure,
      scores,
      held_score: open && sc ? sc : null,
      counted,
    };
  }

  async function views({ now } = {}) {
    const st = await state();
    const { settings } = settingsFrom(st);
    return { st, settings, list: [...st.forecasts.keys()].map((id) => viewOf(st, id, settings, now)) };
  }

  // ---- forecast input -------------------------------------------------------------

  async function referenceFrom(captureId, subject, referenceTime) {
    if (!captures || typeof captures.getCapture !== 'function') return null;
    const cap = await captures.getCapture(captureId);
    if (!cap) reject('CAPTURE_NOT_FOUND', `reference capture ${captureId} is not in the store`);
    if (Date.parse(cap.reference_time) !== Date.parse(referenceTime)) throw new ValidationError(`reference capture ${captureId} is for ${cap.reference_time}, not ${referenceTime}`);
    const item = cap.items.find((x) => x.subject.toUpperCase() === subject.toUpperCase());
    if (!item) throw new ValidationError(`reference capture ${captureId} has no entry for ${subject}`);
    if (!isNum(item.price)) throw new ValidationError(`reference capture ${captureId} has no price for ${subject}`);
    return { capture: { id: cap.capture_id, seq: cap.seq, fingerprint: cap.fingerprint }, price: item.price };
  }

  /** The body of version 1 from a forecast input (checked; the store's validator checks it again). */
  async function forecastBody(input, { arm = null, runId = null, requestId }) {
    if (!isObj(input)) throw new ValidationError('a forecast must be an object');
    for (const k of Object.keys(input)) if (!FORECAST_INPUT.includes(k)) throw new ValidationError(`forecast: unknown field ${k}`);
    if (typeof input.subject !== 'string' || !SUBJECT_RE.test(input.subject)) throw new ValidationError('subject: a symbol: letters, digits and . ^ = _ -, at most 32');
    const subject = input.subject.toUpperCase();
    const referenceTime = toIso(input.reference_time);
    const refDate = cal.sessionDate(referenceTime);
    let horizonDate, horizonEnd, days;
    if (input.horizon_end !== undefined && input.horizon_end !== null) {
      horizonEnd = toIso(input.horizon_end);
      horizonDate = cal.sessionDate(horizonEnd);
      const between = cal.tradingDaysBetween(refDate, horizonDate);
      if (input.horizon_trading_days !== undefined && input.horizon_trading_days !== null && input.horizon_trading_days !== between) throw new ValidationError(`horizon_trading_days ${input.horizon_trading_days} does not match horizon_end (${between} trading days after ${refDate})`);
      days = between;
    } else {
      days = input.horizon_trading_days ?? settingsFrom(await state()).settings.horizon_trading_days;
      if (!Number.isInteger(days) || days < 1) throw new ValidationError('horizon_trading_days: a whole number from 1');
      const h = cal.horizonEnd(referenceTime, days);
      horizonDate = h.date;
      horizonEnd = toIso(h.end);
    }
    let market = null;
    if (input.market !== undefined && input.market !== null) {
      const m = input.market;
      if (!isObj(m)) throw new ValidationError('market must be an object');
      for (const k of Object.keys(m)) if (!MARKET_INPUT.includes(k)) throw new ValidationError(`market: unknown field ${k}`);
      const option = isObj(m.option) && typeof m.option.chain_as_of === 'string' ? { ...m.option, chain_as_of: toIsoOrNull(m.option.chain_as_of) ?? m.option.chain_as_of } : m.option ?? null;
      market = { call: m.call, predicted_move_pct: m.predicted_move_pct ?? null, reference_capture_id: m.reference_capture_id ?? m.reference_capture?.id ?? null, reference_capture: null, reference_price: null, option };
      if (market.reference_capture_id) {
        const ref = await referenceFrom(market.reference_capture_id, input.subject, referenceTime);
        if (ref) {
          market.reference_capture = ref.capture;
          market.reference_price = ref.price;
          if (m.reference_capture && (m.reference_capture.seq !== ref.capture.seq || m.reference_capture.fingerprint !== ref.capture.fingerprint)) throw new ValidationError(`market.reference_capture names inspector#${m.reference_capture.seq}, but capture ${market.reference_capture_id} is inspector#${ref.capture.seq}`);
        } else if (isObj(m.reference_capture)) market.reference_capture = { id: market.reference_capture_id, seq: m.reference_capture.seq, fingerprint: m.reference_capture.fingerprint };
      }
      if (market.reference_price === null && m.reference_price !== undefined && m.reference_price !== null) market.reference_price = m.reference_price;
    }
    let settle = input.settle ?? null;
    if (settle && isObj(settle) && settle.type === 'threshold' && settle.source === undefined) settle = { source: 'close', ...settle };
    if (settle && isObj(settle) && settle.type === 'threshold' && settle.op === undefined) settle = { ...settle, op: '>' };
    if (!settle) {
      if (market?.reference_price === null || market?.reference_price === undefined) throw new ValidationError('settle is required (or a market forecast with a reference capture or reference price)');
      settle = { type: 'threshold', source: 'close', op: '>', threshold: market.reference_price };
    } else if (market && isNum(market.reference_price) && settle.type === 'threshold' && !sameNumber(settle.threshold, market.reference_price)) {
      throw new ValidationError(`settle.threshold ${settle.threshold} is not the reference price ${market.reference_price}: the system sets it`);
    }
    // A close-based question settles on a session close: its horizon must be one.
    if (settle.type === 'threshold' && input.horizon_end !== undefined && input.horizon_end !== null) {
      if (!cal.isTradingDay(horizonDate)) throw new ValidationError(`horizon_end falls on ${horizonDate}, which is not a trading day`);
      const close = toIso(cal.closeTime(horizonDate));
      if (horizonEnd !== close) throw new ValidationError(`horizon_end must be the close of ${horizonDate} (${close})`);
    }
    // An option is scored at its expiry close, so the expiry must be a trading day on or after the reference date.
    const exp = market?.option?.expiry;
    if (typeof exp === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(exp)) {
      let ok = false;
      try { ok = cal.isTradingDay(exp); } catch { ok = false; }
      if (!ok) throw new ValidationError(`market.option.expiry ${exp} is not a trading day`);
      if (exp < refDate) throw new ValidationError(`market.option.expiry ${exp} is before the reference date ${refDate}`);
    }
    const question = input.question ?? (settle.type === 'threshold' ? `${subject} closes ${settle.op} ${settle.threshold} on ${horizonDate}` : null);
    return {
      forecast_id: `f-${short(`${STREAM}\u0000${requestId}`)}`,
      version: 1,
      replaces: null,
      arm,
      run_id: runId,
      subject,
      p: input.p,
      reference_time: referenceTime,
      horizon_trading_days: days,
      horizon_date: horizonDate,
      horizon_end: horizonEnd,
      question,
      settle,
      market,
      reasoning: input.reasoning ?? null,
      data_used: Array.isArray(input.data_used) ? input.data_used.map(utcTimes) : input.data_used ?? [],
      change_reason: null,
    };
  }

  // ---- writes ---------------------------------------------------------------------

  const rid = (ctx, prefix) => {
    const r = ctx?.requestId ?? ctx?.request_id;
    if (r === undefined || r === null) return `${prefix}:${randomUUID()}`;
    if (typeof r !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(r)) throw new ValidationError('requestId: printable ASCII without spaces, at most 200 characters');
    return r;
  };
  const authorOf = (ctx) => ctx?.author ?? writer;

  // expectRev (optional): the page's view of the records ("<seq>-<last 16 of fingerprint>"). Checked
  // inside the write, so two saves from pages showing the same records can't both land.
  async function write(requestId, author, build, expectRev) {
    return store.append(STREAM, async (view) => {
      if (expectRev !== undefined && expectRev !== null && !view.byRequestId.has(requestId) && revOfView(view) !== expectRev) reject('STALE_PAGE', 'the records changed since this page was loaded; reload and try again');
      return { ...(await build(stateFor(view, requestId))), writer: author };
    }, { requestId });
  }

  // Each write: a builder (state -> { format, version, body }) used by both the preview and the write.
  const builders = {
    startRun: async (input) => {
      const { runId, arm = null, model = null, instructions = null, tools = [], capUsd = 0, trigger = null, details = null, settingsSha256 = null } = input || {};
      const normTools = normalizeTools(tools);
      const body = { run_id: runId, arm, model, instructions_sha256: instructions === null ? null : instructionsFingerprint(instructions), tools: normTools, tools_sha256: toolsFingerprint(normTools), cap_usd: capUsd, trigger: plain(trigger), details: plain(details), settings_sha256: settingsSha256 };
      return (st) => {
        const prior = st.runs.get(runId);
        if (prior) reject('RUN_EXISTS', `run ${runId} was already started (ledger#${prior.seq})`, { seq: prior.seq });
        const s = settingsAt(st, Infinity);
        const rules = { commit_window_minutes: s.commit_window_minutes, forbidden_tools: arm ? [...armForbidden(s, arm)] : [], instruments: [...(s.instruments || [])], day_cap_usd: s.caps?.day_usd ?? null };
        return { format: F.RUN, version: 1, body: { ...body, rules } };
      };
    },
    finishRun: async ({ runId, status = 'ok', spendUsd = null, error = null, details = null }) => {
      const body = { run_id: runId, status, spend_usd: spendUsd, error: error === null || error === undefined || !String(error).trim() ? null : String(error).slice(0, 2000), details: plain(details) };
      return (st) => {
        if (!st.runs.has(runId)) reject('NOT_FOUND', `run ${runId} was never started`);
        const prior = st.runEnds.get(runId);
        if (prior) reject('ALREADY_FINISHED', `run ${runId} already ended (ledger#${prior.seq})`, { seq: prior.seq });
        return { format: F.RUN_END, version: 1, body };
      };
    },
    commitForecast: async (input, ctx, { runId = null } = {}) => {
      if (runId === null && input?.arm !== undefined && input.arm !== null) reject('WRONG_ARM', 'only a run saves arm forecasts; use forRun(runId).commitForecast');
      const st0 = await state();
      const run0 = runId ? st0.runs.get(runId) : null;
      if (runId && !run0) reject('NOT_FOUND', `run ${runId} was never started`);
      const arm = run0 ? run0.body.arm : null;
      if (runId && input?.arm !== undefined && input.arm !== null && input.arm !== arm) reject('WRONG_ARM', `run ${runId} is Arm ${arm}; a forecast for Arm ${input.arm} can't be saved by it`);
      const body = await forecastBody(input, { arm, runId: arm ? runId : null, requestId: ctx.requestId });
      if (runId && !arm) {
        // A run without an arm (an Owner's session) saves Owner forecasts.
        body.run_id = null;
      }
      return (st) => {
        if (runId) {
          const run = st.runs.get(runId);
          if (!run) reject('NOT_FOUND', `run ${runId} was never started`);
          if (run.body.arm !== arm) reject('WRONG_ARM', `run ${runId} is Arm ${run.body.arm}`);
        }
        if (st.forecasts.has(body.forecast_id)) reject('FORECAST_EXISTS', `forecast ${body.forecast_id} already exists under another request ID`);
        // The commit window in force now, so a later config edit never relabels this forecast.
        const commit_window_minutes = settingsAt(st, Infinity).commit_window_minutes;
        return { format: F.FORECAST, version: 1, body: { ...body, commit_window_minutes } };
      };
    },
    amendForecast: async ({ forecastId, baseFingerprint, changes, reason }) => {
      if (!isObj(changes) || !Object.keys(changes).length) throw new ValidationError('changes: an object with at least one of ' + AMENDABLE.join(', '));
      for (const k of Object.keys(changes)) if (!AMENDABLE.includes(k)) throw new ValidationError(`changes: ${k} can't be amended (only ${AMENDABLE.join(', ')}); the subject, times and settlement rule are the question itself`);
      if (typeof reason !== 'string' || !reason.trim()) reject('REASON_REQUIRED', 'an amendment needs a reason');
      return (st) => {
        const versions = st.forecasts.get(forecastId);
        if (!versions) reject('NOT_FOUND', `no forecast ${forecastId}`);
        const latest = versions[versions.length - 1];
        if (latest.fingerprint !== baseFingerprint) reject('STALE_AMENDMENT', `forecast ${forecastId} is at version ${latest.body.version} (${latest.fingerprint}); amend that version`, { latest: latest.fingerprint, version: latest.body.version });
        if (st.closures.has(forecastId)) reject('CLOSED', `forecast ${forecastId} is closed`);
        const b = structuredClone(latest.body);
        if ('p' in changes) b.p = changes.p;
        if ('question' in changes) b.question = changes.question;
        if ('reasoning' in changes) b.reasoning = changes.reasoning;
        if ('call' in changes || 'predicted_move_pct' in changes) {
          if (!b.market) throw new ValidationError('call and predicted_move_pct belong to market forecasts');
          if ('call' in changes) b.market.call = changes.call;
          if ('predicted_move_pct' in changes) b.market.predicted_move_pct = changes.predicted_move_pct;
        }
        return { format: F.FORECAST, version: 1, body: { ...b, version: latest.body.version + 1, replaces: latest.fingerprint, change_reason: reason } };
      };
    },
    dispute: async ({ forecastId, reason, evidence = null, proposed_close = null, proposedClose }, ctx) => {
      if (typeof reason !== 'string' || !reason.trim()) reject('REASON_REQUIRED', 'a dispute needs a reason');
      const close = proposedClose ?? proposed_close ?? null;
      if (close !== null && (!isNum(close) || close <= 0)) reject('BAD_VALUE', 'proposed_close must be a positive number');
      const now = nowIso(ctx?.now);
      return (st) => {
        const { settings } = settingsFrom(st);
        const v = viewOf(st, forecastId, settings, now);
        if (!v) reject('NOT_FOUND', `no forecast ${forecastId}`);
        if (v.closure) reject('CLOSED', `forecast ${forecastId} is closed`);
        if (v.dispute) reject('ALREADY_DISPUTED', `${v.outcome_id ?? forecastId} is already disputed (${v.dispute.dispute_id})`);
        if (!v.settlement) reject('NOT_SETTLED', `forecast ${forecastId} has no result to dispute`);
        return { format: F.DISPUTE, version: 1, body: { dispute_id: `d-${short(`${STREAM}\u0000${ctx.requestId}`)}`, forecast_id: forecastId, outcome_id: v.outcome_id, settlement: v.settlement.fingerprint, reason, evidence: plain(evidence), proposed_close: close } };
      };
    },
    settleManual: async ({ forecastId, value = null, close, y = null, evidence = null, note = null, sourceTime = null, source_time }, ctx) => {
      const val = close ?? value;
      const ev = typeof evidence === 'string' ? evidence.trim() : evidence;
      // Evidence is text, or an object with at least one filled-in value.
      const filled = (x, depth = 0) => (typeof x === 'string' ? !!x.trim() : isNum(x) ? true : depth < 8 && x && typeof x === 'object' ? Object.values(x).some((y) => filled(y, depth + 1)) : false);
      if (!(typeof ev === 'string' ? !!ev : isObj(ev) && filled(ev))) reject('EVIDENCE_REQUIRED', 'a manual result needs evidence (a link, a document, a screenshot reference)');
      const now = nowIso(ctx?.now);
      const st0 = Date.parse(now);
      const srcTime = sourceTime ?? source_time ?? null;
      return (st) => {
        const { settings } = settingsFrom(st);
        const v = viewOf(st, forecastId, settings, now);
        if (!v) reject('NOT_FOUND', `no forecast ${forecastId}`);
        if (v.closure) reject('CLOSED', `forecast ${forecastId} is closed`);
        if (Date.parse(v.horizon_end) > st0) reject('NOT_DUE', `forecast ${forecastId} isn't due until ${v.horizon_end}`);
        const b = v.original.body;
        const cur = v.settlement;
        // A settled result changes only through a dispute, and only the settlement that was disputed.
        if (cur && !v.dispute) reject('ALREADY_SETTLED', `${v.outcome_id ?? forecastId} is settled; dispute it first`);
        if (cur && v.dispute && cur.fingerprint !== v.dispute.settlement) reject('ALREADY_RESOLVED', `a newer result was saved for dispute ${v.dispute.dispute_id}`);
        let body;
        if (v.outcome_id) {
          if (!isNum(val) || val <= 0) reject('BAD_VALUE', 'a close must be a positive number');
          const [subject, date] = [b.subject, b.horizon_date];
          body = { settlement_id: `s-${short(`${STREAM}\u0000${ctx.requestId}`)}`, outcome_id: v.outcome_id, forecast_id: null, subject, date, value: val, y: null, automatic: false, source: 'manual', source_time: srcTime === null ? null : toIso(srcTime), adjusted: false, evidence: plain(ev), evidence_blob: null, replaces: cur?.fingerprint ?? null, note: noteOf(note) };
        } else {
          if (y !== 0 && y !== 1) reject('BAD_VALUE', 'y must be 0 or 1');
          body = { settlement_id: `s-${short(`${STREAM}\u0000${ctx.requestId}`)}`, outcome_id: null, forecast_id: forecastId, subject: null, date: null, value: null, y, automatic: false, source: 'manual', source_time: srcTime === null ? null : toIso(srcTime), adjusted: false, evidence: plain(ev), evidence_blob: null, replaces: cur?.fingerprint ?? null, note: noteOf(note) };
        }
        return { format: F.SETTLEMENT, version: 1, body, _dispute: v.dispute };
      };
    },
    close: async ({ forecastId, reason }, ctx) => {
      if (typeof reason !== 'string' || !reason.trim()) reject('REASON_REQUIRED', 'closing without a result needs a reason');
      const now = nowIso(ctx?.now);
      return (st) => {
        const { settings } = settingsFrom(st);
        const v = viewOf(st, forecastId, settings, now);
        if (!v) reject('NOT_FOUND', `no forecast ${forecastId}`);
        if (v.closure) reject('CLOSED', `forecast ${forecastId} is already closed`);
        if (Date.parse(v.horizon_end) > Date.parse(now)) reject('NOT_DUE', `forecast ${forecastId} isn't due until ${v.horizon_end}`);
        if (v.settlement) reject('ALREADY_SETTLED', v.dispute ? `forecast ${forecastId} has a disputed result: settle or reject the dispute first` : `forecast ${forecastId} already has a result; dispute it instead`);
        return { format: F.CLOSURE, version: 1, body: { forecast_id: forecastId, reason } };
      };
    },
    rejectDispute: async ({ disputeId, reason, evidence = null }) => {
      if (typeof reason !== 'string' || !reason.trim()) reject('REASON_REQUIRED', 'rejecting a dispute needs a reason');
      return (st) => {
        const d = st.disputes.get(disputeId);
        if (!d) reject('NOT_FOUND', `no dispute ${disputeId}`);
        if (st.resolutions.has(disputeId)) reject('ALREADY_RESOLVED', `dispute ${disputeId} is already resolved`);
        const sets = (d.body.outcome_id ? st.setByOutcome.get(d.body.outcome_id) : st.setByForecast.get(d.body.forecast_id)) || [];
        if (sets.length && sets[sets.length - 1].fingerprint !== d.body.settlement) reject('ALREADY_RESOLVED', `a new result was saved for dispute ${disputeId}; it ends the dispute`);
        return { format: F.RESOLUTION, version: 1, body: { dispute_id: disputeId, forecast_id: d.body.forecast_id, outcome_id: d.body.outcome_id, outcome: 'rejected', reason, evidence: plain(evidence), settlement: null } };
      };
    },
    markReviewed: async ({ target, kind, note }) => {
      if (!REVIEW_KINDS.includes(kind)) reject('BAD_KIND', `kind must be one of ${REVIEW_KINDS.join(', ')}`);
      if (typeof target !== 'string' || !target.trim() || target.length > 500) reject('BAD_TARGET', 'target: a run, forecast or outcome ID (at most 500 characters)');
      if (typeof note !== 'string' || !note.trim()) reject('NOTE_REQUIRED', 'a review needs a note');
      return (st) => {
        const prior = st.reviews.find((r) => r.body.target === target && r.body.kind === kind);
        if (prior) reject('ALREADY_REVIEWED', `${kind} on ${target} was reviewed (ledger#${prior.seq})`, { seq: prior.seq });
        return { format: F.REVIEW, version: 1, body: { target, kind, note } };
      };
    },
    savePlan: async (plan, ctx) => {
      if (!isObj(plan)) throw new ValidationError('the plan must be an object');
      // The experiment's days must be ones the calendar knows, or no stage can be worked out.
      {
        if (!DATE_RE.test(plan.start_date ?? '')) throw new ValidationError('plan.start_date: YYYY-MM-DD (the first day of the experiment)');
        for (const k of ['pilot_days', 'main_days']) if (!(Number.isInteger(plan[k]) && plan[k] >= 0 && plan[k] <= 2000)) throw new ValidationError(`plan.${k}: a whole number from 0 to 2000`);
        try {
          const first = cal.isTradingDay(plan.start_date) ? plan.start_date : cal.nextTradingDay(plan.start_date);
          cal.addTradingDays(first, Math.max(0, (plan.pilot_days ?? 0) + (plan.main_days ?? 0) - 1));
        } catch (e) {
          throw new ValidationError(`the plan's days are outside the calendar: ${e.message}`);
        }
      }
      const change = ctx?.change ?? ctx?.reason ?? null;
      return (st) => {
        const last = st.plans[st.plans.length - 1];
        if (last && canonicalize(last.body.plan) === canonicalize(plan)) reject('NO_CHANGE', 'the plan is unchanged');
        if (last && (typeof change !== 'string' || !change.trim())) reject('REASON_REQUIRED', 'a new plan version needs a note on what changed');
        return { format: F.PLAN, version: 1, body: { version: last ? last.body.version + 1 : 1, plan: plain(plan), change: last ? change : change ?? null, replaces: last ? last.fingerprint : null } };
      };
    },
    changeSettings: async ({ changes, reason = null }) => {
      if (!isObj(changes) || !Object.keys(changes).length) throw new ValidationError('changes: an object naming at least one setting');
      // Times with an offset are stored in UTC.
      const utc = (x) => (typeof x === 'string' ? toIsoOrNull(x) ?? x : x);
      if (isObj(changes.paused)) changes = { ...changes, paused: { ...changes.paused, ...('until' in changes.paused ? { until: utc(changes.paused.until) } : {}), ...('at' in changes.paused ? { at: utc(changes.paused.at) } : {}) } };
      if ('paused.until' in changes) changes = { ...changes, 'paused.until': utc(changes['paused.until']) };
      const known = Object.keys(defaultConfig());
      for (const k of Object.keys(changes)) if (!known.includes(k.split('.')[0]) || k.split('.')[0] === 'config_version' || k.split('.').some((x) => !x || BAD_KEY_PARTS.has(x))) reject('UNKNOWN_SETTING', `${k} is not a setting`);
      return (st) => {
        const { settings } = settingsFrom(st);
        let next = settings;
        for (const [k, v] of Object.entries(changes)) next = setPath(next, k, v);
        resolveConfig(next);
        if (Object.keys(changes).every((k) => canonicalize(getPath(settings, k) ?? null) === canonicalize(changes[k] ?? null))) reject('NO_CHANGE', 'nothing would change');
        return { format: F.SETTINGS, version: 1, body: { changes: plain(changes), reason } };
      };
    },
  };

  async function run(name, input, ctx, extra) {
    const requestId = rid(ctx, name);
    const author = authorOf(ctx);
    const build = await builders[name](input, { ...ctx, requestId }, extra);
    let dispute = null;
    const res = await write(requestId, author, async (st) => {
      const out = build(st);
      dispute = out._dispute ?? null;
      const { _dispute, ...spec } = out;
      return spec;
    }, ctx?.expectRev);
    return { res, dispute, requestId, author };
  }
  async function preview(name, input, ctx, extra) {
    const requestId = rid(ctx, name);
    const build = await builders[name](input, { ...ctx, requestId }, extra);
    const { _dispute, ...spec } = build(await state());
    return { body: spec.body, format: spec.format };
  }

  const noteOf = (n) => (typeof n === 'string' && n.trim() ? n.trim() : null);

  // A dispute whose settlement was already replaced by a newer result but has no resolution (the
  // second write of an earlier settleManual failed): write the missing resolution, pointing at the
  // newest result. Returns null when that is not the case. Idempotent (fixed request ID).
  async function finishDispute(disputeId, { note = null, evidence = null } = {}, author, requestId = null) {
    const rq = requestId ?? `finish:${disputeId}`;
    const st = await state();
    const d = st.disputes.get(disputeId);
    if (!d || st.resolutions.has(disputeId)) return null;
    const sets = (d.body.outcome_id ? st.setByOutcome.get(d.body.outcome_id) : st.setByForecast.get(d.body.forecast_id)) || [];
    const newest = sets[sets.length - 1];
    if (!newest || newest.fingerprint === d.body.settlement || newest.seq < d.seq) return null;
    const res = await store.append(STREAM, (view) => {
      const st2 = stateFor(view, rq);
      if (st2.resolutions.has(disputeId)) reject('ALREADY_RESOLVED', `dispute ${disputeId} is already resolved`);
      const sets2 = (d.body.outcome_id ? st2.setByOutcome.get(d.body.outcome_id) : st2.setByForecast.get(d.body.forecast_id)) || [];
      const cur = sets2[sets2.length - 1];
      return { format: F.RESOLUTION, version: 1, body: { dispute_id: disputeId, forecast_id: d.body.forecast_id, outcome_id: d.body.outcome_id, outcome: 'settled', reason: noteOf(note) ?? 'the result saved earlier for this dispute ends it', evidence: plain(typeof evidence === 'string' ? evidence.trim() || null : evidence ?? null), settlement: cur.fingerprint }, writer: author };
    }, { requestId: rq });
    return { ...res, finished_dispute: disputeId };
  }
  const disputeOfForecast = async (forecastId) => {
    const st = await state();
    for (const d of st.disputes.values()) if (!st.resolutions.has(d.body.dispute_id) && d.body.forecast_id === forecastId) return d.body.dispute_id;
    const versions = st.forecasts.get(forecastId);
    if (!versions) return null;
    const b = versions[0].body;
    if (b.settle?.type !== 'threshold') return null;
    const oid = `${b.subject}@${b.horizon_date}`;
    for (const d of st.disputes.values()) if (!st.resolutions.has(d.body.dispute_id) && d.body.outcome_id === oid) return d.body.dispute_id;
    return null;
  };

  async function settleManual(input, ctx = {}) {
    let first;
    try {
      first = await run('settleManual', input, ctx);
    } catch (err) {
      // An earlier save landed but its resolution did not: finish that instead of refusing for good.
      if (err?.code === 'ALREADY_RESOLVED') {
        const id = await disputeOfForecast(input?.forecastId);
        const done = id ? await finishDispute(id, { note: input?.note, evidence: input?.evidence }, authorOf(ctx)) : null;
        if (done) return done;
      }
      throw err;
    }
    const { res, dispute, requestId, author } = first;
    // A retry with other values or another writer: the saved one stands and nothing more is written.
    if (res.mismatch === true || res.foreign === true) return res;
    // A result for a disputed close also ends the dispute, so every dispute ends in exactly one resolution.
    if (dispute) {
      const resId = requestId.length <= 188 ? `${requestId}:resolution` : `resolution:${short(requestId)}`;
      const resolution = await store.append(STREAM, (view) => {
        const st = stateFor(view, resId);
        if (st.resolutions.has(dispute.dispute_id)) reject('ALREADY_RESOLVED', `dispute ${dispute.dispute_id} is already resolved`);
        return { format: F.RESOLUTION, version: 1, body: { dispute_id: dispute.dispute_id, forecast_id: dispute.forecast_id, outcome_id: dispute.outcome_id, outcome: 'settled', reason: noteOf(input.note), evidence: plain(typeof input.evidence === 'string' ? input.evidence.trim() : input.evidence ?? null), settlement: res.record.fingerprint }, writer: author };
      }, { requestId: resId }).catch(async (err) => {
        if (err?.code === 'ALREADY_RESOLVED' && res.created === false) return null;
        // Someone else ended the dispute meanwhile with this very result: nothing is missing.
        if (err?.code === 'ALREADY_RESOLVED') {
          const r2 = (await state()).resolutions.get(dispute.dispute_id);
          if (r2 && r2.body.settlement === res.record.fingerprint) return null;
        }
        // The settlement is saved; only the resolution is missing. A retry (or any later settle or
        // reject on this dispute) finishes it.
        if (err && typeof err === 'object') {
          err.partial = true;
          err.saved = res.record;
        }
        return Promise.reject(err);
      });
      return { ...res, resolution };
    }
    return res;
  }

  async function previewWithScores(input, ctx = {}) {
    const p = await preview('settleManual', input, ctx);
    const st = await state();
    const { settings } = settingsFrom(st);
    const now = nowIso(ctx?.now);
    const v = viewOf(st, input.forecastId, settings, now);
    const before = v.scores;
    const fake = { ...p.body };
    const y = fake.outcome_id ? outcomeY(v.original.body.settle, fake.value) : fake.y;
    const after = scoresOf(v.original.body, { value: fake.value, y }, st);
    const pick = (s) => (s ? { brier: s.brier, move_error: s.move_error, option_result: s.option_result?.per_share ?? null, counted: true } : null);
    return { ...p, current_settlement: v.settlement, scores: { before: pick(before) && { ...pick(before), counted: v.counted }, after: pick(after) } };
  }

  // ---- automatic settlement --------------------------------------------------------

  /** Evidence kept in the record: a large raw text goes to a blob. */
  async function keepEvidence(evidence) {
    if (evidence === null || evidence === undefined) return { evidence: null, evidence_blob: null };
    let ev = plain(evidence);
    let blob = null;
    if (isObj(ev) && typeof ev.text === 'string' && ev.text.length > 1024) {
      blob = await store.putBlobBytes(ev.text);
      const { text, ...rest } = ev;
      ev = { ...rest, text_blob: blob };
    }
    if (Buffer.byteLength(canonicalize(ev)) > 16 * 1024) {
      blob = await store.putBlob(ev);
      ev = { stored_as_blob: blob };
    }
    return { evidence: ev, evidence_blob: blob };
  }

  async function settleAuto({ outcomeSource, now } = {}) {
    if (!outcomeSource || typeof outcomeSource.getClose !== 'function') throw new ValidationError('settleAuto needs an outcome source with getClose(subject, date)');
    const at = nowIso(now);
    const atMs = Date.parse(at);
    const { st, settings, list } = await views({ now: at });
    const windowDays = Number.isInteger(settings.correction_window_trading_days) ? settings.correction_window_trading_days : 5;
    const outcomes = new Map();
    const badExpiry = [];
    const add = (oid, subject, date, v) => {
      const o = outcomes.get(oid) || { oid, subject, date, forecasts: [] };
      o.forecasts.push(v);
      outcomes.set(oid, o);
    };
    for (const v of list) {
      if (v.closure) continue;
      const b = v.original.body;
      // A hand-settled question still has its option scored at the expiry close from the source.
      if (b.settle.type === 'threshold' && Date.parse(b.horizon_end) <= atMs) add(v.outcome_id, b.subject, b.horizon_date, v);
      const o = b.market?.option;
      if (o && (o.expiry !== b.horizon_date || b.settle.type !== 'threshold') && DATE_RE.test(o.expiry)) {
        let close;
        try {
          close = cal.closeTime(o.expiry).getTime();
        } catch {
          // Not a trading day the calendar knows: say so rather than leave the option pending quietly.
          if (Date.parse(b.horizon_end) <= atMs) badExpiry.push({ forecast_id: v.forecast_id, outcome_id: `${b.subject}@${o.expiry}`, subject: b.subject, date: o.expiry, code: 'BAD_EXPIRY', detail: `the option expiry ${o.expiry} is not a trading day the calendar knows` });
          close = Infinity;
        }
        if (close <= atMs) add(`${b.subject}@${o.expiry}`, b.subject, o.expiry, v);
      }
    }
    const settled = [];
    const corrected = [];
    const waiting = [...badExpiry];
    const discrepancies = [];
    // A refused write: someone else settled (or closed) the outcome meanwhile. Report a different value.
    const meanwhile = async (o, ids, value) => {
      const s3 = await state();
      const list3 = s3.setByOutcome.get(o.oid) || [];
      const now3 = list3[list3.length - 1];
      if (now3 && !sameNumber(now3.body.value, value)) for (const id of ids) discrepancies.push({ forecast_id: id, outcome_id: o.oid, stored: now3.body.value, now: value, code: 'SETTLED_MEANWHILE' });
    };
    const asOfOk = (x) => x === null || x === undefined || isIsoUtc(x) || (typeof x === 'string' && toIsoOrNull(x) !== null);
    const closeOf = async (o) => {
      try {
        const r = await outcomeSource.getClose(o.subject, o.date);
        return r && typeof r === 'object' ? r : { status: 'missing', code: 'SOURCE_ERROR', reason: 'the outcome source returned nothing' };
      } catch (err) {
        return { status: 'missing', code: 'SOURCE_ERROR', reason: String(err?.message || err).slice(0, 500) };
      }
    };
    const openDispute = (s, oid) => [...s.disputes.values()].some((d) => d.body.outcome_id === oid && !s.resolutions.has(d.body.dispute_id));
    // A close stamped before that session's close is not final; one stamped in the future is junk.
    const timing = (o, r) => {
      const t = r.as_of === null || r.as_of === undefined ? null : Date.parse(toIsoOrNull(r.as_of) ?? '');
      if (t === null) return null;
      if (!Number.isFinite(t)) return 'BAD_BAR';
      let closeMs = -Infinity;
      try {
        closeMs = cal.closeTime(o.date).getTime();
      } catch {}
      if (t < closeMs) return 'NOT_FINAL';
      if (t > atMs + 10 * 60_000) return 'BAD_BAR';
      return null;
    };
    const handle = async (o) => {
      const sets = st.setByOutcome.get(o.oid) || [];
      const ids = o.forecasts.map((v) => v.forecast_id);
      const disputed = openDispute(st, o.oid);
      if (!sets.length) {
        const r = await closeOf(o);
        const late = r.status === 'ok' ? timing(o, r) : null;
        if (r.status !== 'ok' || !isNum(r.value) || r.value <= 0 || !asOfOk(r.as_of) || late) {
          const code = late ? late : r.status === 'ok' ? 'BAD_BAR' : typeof r.code === 'string' && /^[A-Z][A-Z0-9_]{0,39}$/.test(r.code) ? r.code : 'UNKNOWN';
          for (const id of ids) waiting.push({ forecast_id: id, outcome_id: o.oid, subject: o.subject, date: o.date, code, detail: String(r.reason ?? r.detail ?? (late === 'NOT_FINAL' ? `the close is stamped ${r.as_of}, before the session closed` : r.status === 'ok' ? (asOfOk(r.as_of) && !late ? `not a usable close: ${JSON.stringify(r.value)}` : 'the close has an unreadable or future as_of time') : '')).slice(0, 500) });
          return;
        }
        const kept = await keepEvidence(r.evidence);
        const body = { settlement_id: `s-${short(`${STREAM}\u0000settle:${o.oid}`)}`, outcome_id: o.oid, forecast_id: null, subject: o.subject, date: o.date, value: r.value, y: null, automatic: true, source: String(outcomeSource.name || 'outcome source').slice(0, 200), source_time: isIsoUtc(r.as_of) ? r.as_of : r.as_of ? toIsoOrNull(r.as_of) : null, adjusted: r.adjusted === true, ...kept, replaces: null, note: null };
        const res = await store.append(STREAM, (view) => {
          const s2 = stateFor(view, `settle:${o.oid}`);
          if ((s2.setByOutcome.get(o.oid) || []).length) reject('ALREADY_SETTLED', `${o.oid} was settled meanwhile`);
          if (openDispute(s2, o.oid)) reject('ALREADY_SETTLED', `${o.oid} was disputed meanwhile`);
          if (ids.every((id) => s2.closures.has(id))) reject('ALREADY_SETTLED', `${o.oid} was closed meanwhile`);
          return { format: F.SETTLEMENT, version: 1, body, writer };
        }, { requestId: `settle:${o.oid}` }).catch((err) => (err?.code === 'ALREADY_SETTLED' ? null : Promise.reject(err)));
        if (!res) return meanwhile(o, ids, r.value);
        if (res && res.created !== false) settled.push({ ...res, outcome_id: o.oid, forecast_ids: ids });
        else if (res && !sameNumber(res.record.body.value, r.value)) for (const id of ids) discrepancies.push({ forecast_id: id, outcome_id: o.oid, stored: res.record.body.value, now: r.value, code: 'SETTLED_MEANWHILE' });
        return;
      }
      const cur = sets[sets.length - 1];
      if (disputed) return;
      const decided = [...st.disputes.values()].some((d) => d.body.outcome_id === o.oid && st.resolutions.has(d.body.dispute_id));
      let deadline;
      try {
        deadline = cal.closeTime(cal.addTradingDays(o.date, windowDays)).getTime();
      } catch {
        deadline = -Infinity;
      }
      let lookUntil;
      try {
        lookUntil = cal.closeTime(cal.addTradingDays(o.date, windowDays * 2)).getTime();
      } catch {
        lookUntil = -Infinity;
      }
      if (atMs > lookUntil) return;
      const r = await closeOf(o);
      if (r.status !== 'ok' || !isNum(r.value) || r.value <= 0 || !asOfOk(r.as_of) || timing(o, r) || sameNumber(r.value, cur.body.value)) return;
      // A correction must not be older than the close it replaces.
      if (cur.body.source_time && (!r.as_of || Date.parse(toIsoOrNull(r.as_of) ?? '') < Date.parse(cur.body.source_time))) return;
      if (r.adjusted === true && !cur.body.adjusted) return;
      // A hand-entered result is never overwritten; a different source value is reported.
      if (atMs > deadline || decided || !cur.body.automatic) {
        for (const id of ids) discrepancies.push({ forecast_id: id, outcome_id: o.oid, stored: cur.body.value, now: r.value, code: decided ? 'AFTER_DISPUTE' : !cur.body.automatic ? 'MANUAL_DIFFERS' : 'AFTER_CORRECTION_WINDOW' });
        return;
      }
      const kept = await keepEvidence(r.evidence);
      const n = sets.length;
      const body = { settlement_id: `s-${short(`${STREAM}\u0000settle:${o.oid}:r${n}`)}`, outcome_id: o.oid, forecast_id: null, subject: o.subject, date: o.date, value: r.value, y: null, automatic: true, source: String(outcomeSource.name || 'outcome source').slice(0, 200), source_time: isIsoUtc(r.as_of) ? r.as_of : toIsoOrNull(r.as_of), adjusted: r.adjusted === true, ...kept, replaces: cur.fingerprint, note: `corrected from ${cur.body.value}` };
      const res = await store.append(STREAM, (view) => {
        const s2 = stateFor(view, `settle:${o.oid}:r${n}`);
        const list2 = s2.setByOutcome.get(o.oid) || [];
        if (list2.length !== n) reject('ALREADY_SETTLED', `${o.oid} changed meanwhile`);
        if ([...s2.disputes.values()].some((d) => d.body.outcome_id === o.oid && s2.resolutions.has(d.body.dispute_id))) reject('DECIDED_MEANWHILE', `a dispute on ${o.oid} was decided meanwhile`);
        if (openDispute(s2, o.oid)) reject('ALREADY_SETTLED', `${o.oid} was disputed meanwhile`);
        return { format: F.SETTLEMENT, version: 1, body, writer };
      }, { requestId: `settle:${o.oid}:r${n}` }).catch((err) => {
        if (err?.code === 'DECIDED_MEANWHILE') {
          for (const id of ids) discrepancies.push({ forecast_id: id, outcome_id: o.oid, stored: cur.body.value, now: r.value, code: 'AFTER_DISPUTE' });
          return 'decided';
        }
        return err?.code === 'ALREADY_SETTLED' ? null : Promise.reject(err);
      });
      if (res === 'decided') return;
      if (!res) return meanwhile(o, ids, r.value);
      if (res && res.created !== false) corrected.push({ ...res, outcome_id: o.oid, forecast_ids: ids, previous: cur.body.value });
    };
    // One outcome's bad answer (evidence that can't be stored, a refused record) leaves that
    // outcome waiting and never stops the others.
    for (const o of [...outcomes.values()].sort((a, b) => (a.oid < b.oid ? -1 : 1))) {
      try {
        await handle(o);
      } catch (err) {
        if (!err || !['VALIDATION', 'ALREADY_SETTLED', 'NOT_FOUND'].includes(err.code)) throw err;
        for (const v of o.forecasts) waiting.push({ forecast_id: v.forecast_id, outcome_id: o.oid, subject: o.subject, date: o.date, code: 'SOURCE_ERROR', detail: String(err.message || err).slice(0, 500) });
      }
    }
    return { settled, corrected, waiting, discrepancies };
  }

  // ---- reading ----------------------------------------------------------------------

  async function getForecast(forecastId, { now } = {}) {
    const st = await state();
    const { settings } = settingsFrom(st);
    return viewOf(st, forecastId, settings, now);
  }

  async function listForecasts({ arm, subject, status, referenceDate, from, to, now } = {}) {
    const { list } = await views({ now });
    return list.filter((v) => (arm === undefined || v.arm === arm) && (subject === undefined || v.subject === subject) && (status === undefined || v.status === status) && (referenceDate === undefined || v.reference_date === referenceDate) && (from === undefined || v.reference_date >= from) && (to === undefined || v.reference_date <= to));
  }

  async function dueList(now) {
    const at = nowIso(now);
    const { list } = await views({ now: at });
    return list.filter((v) => v.status === 'waiting');
  }

  async function runs({ from, to } = {}) {
    const st = await state();
    const { settings } = settingsFrom(st);
    const out = [];
    for (const [id, r] of st.runs) {
      const date = cal.sessionDate(r.written_at);
      if ((from !== undefined && date < from) || (to !== undefined && date > to)) continue;
      const end = st.runEnds.get(id);
      const fs = [...st.forecasts.values()].filter((v) => v[0].body.run_id === id);
      out.push({ run_id: id, arm: r.body.arm, date, trigger: r.body.trigger, model: r.body.model, cap_usd: r.body.cap_usd, tools: r.body.tools, tools_sha256: r.body.tools_sha256, instructions_sha256: r.body.instructions_sha256, started_at: r.written_at, ended_at: end ? end.written_at : null, status: runStatus(st, id), end_status: end ? end.body.status : null, spend_usd: end ? end.body.spend_usd : null, error: end ? end.body.error : null, details_start: r.body.details, details_end: end ? end.body.details : null, forecast_count: fs.length, contaminated: runContaminated(st, r), expected: (r.body.rules?.instruments ?? settingsAt(st, r.seq).instruments ?? []).length, day_cap_usd: r.body.rules ? r.body.rules.day_cap_usd : settingsAt(st, r.seq).caps?.day_usd ?? null, seq: r.seq, fingerprint: r.fingerprint });
    }
    return out.sort((a, b) => (a.started_at < b.started_at ? -1 : a.started_at > b.started_at ? 1 : 0));
  }

  async function currentPlan() {
    const st = await state();
    const last = st.plans[st.plans.length - 1];
    return last ? { ...last.body.plan, version: last.body.version, change: last.body.change, saved_at: last.written_at, saved_by: last.writer, fingerprint: last.fingerprint, seq: last.seq, versions: st.plans.map((p) => ({ version: p.body.version, saved_at: p.written_at, saved_by: p.writer, change: p.body.change, fingerprint: p.fingerprint })) } : null;
  }

  /** Stage of a reference date under the plan: 'pilot', 'main', 'after' or null. */
  function stageOf(plan, date) {
    if (!plan || !DATE_RE.test(plan.start_date ?? '')) return null;
    if (date < plan.start_date) return 'before';
    const pilot = Number.isInteger(plan.pilot_days) ? plan.pilot_days : 0;
    const main = Number.isInteger(plan.main_days) ? plan.main_days : null;
    let n;
    try {
      n = Math.max(1, (cal.isTradingDay(plan.start_date) ? 1 : 0) + cal.tradingDaysBetween(plan.start_date, date));
    } catch {
      return null;
    }
    if (n <= pilot) return 'pilot';
    if (main === null || n <= pilot + main) return 'main';
    return 'after';
  }

  const RULES = {
    main: { late: false, contaminated: false },
    with_late: { late: true, contaminated: false },
    with_contaminated: { late: false, contaminated: true },
    all: { late: true, contaminated: true },
  };

  /** Matched pairs: Arm A and Arm B on the same outcome, both settled and counted under the rule. */
  function pairsFrom(list, plan, rule = 'main', stage = null, { from, to } = {}) {
    const r = RULES[rule];
    if (!r) throw new ValidationError(`rule must be one of ${Object.keys(RULES).join(', ')}`);
    const ok = (v) => v.counted && (r.late || !v.labels.includes('LATE')) && (r.contaminated || !v.labels.includes('ARM_CONTAMINATED'));
    const byKey = new Map();
    // Each arm's first forecast on a (day, outcome) is the one that counts; a later duplicate never
    // stands in for one that is excluded.
    for (const v of list) {
      if ((v.arm !== 'A' && v.arm !== 'B') || !v.outcome_id) continue;
      if ((from && v.reference_date < from) || (to && v.reference_date > to)) continue;
      if (stage && stageOf(plan, v.reference_date) !== stage) continue;
      const key = `${v.reference_date}|${v.outcome_id}`;
      const e = byKey.get(key) || {};
      if (!e[v.arm] || e[v.arm].original.seq > v.original.seq) e[v.arm] = v;
      byKey.set(key, e);
    }
    const pairs = [];
    for (const [key, e] of byKey) {
      if (!e.A || !e.B || !ok(e.A) || !ok(e.B)) continue;
      // Both arms must have asked the same question about that close.
      if (canonicalize(e.A.original.body.settle) !== canonicalize(e.B.original.body.settle)) continue;
      const a = e.A.scores.brier, b = e.B.scores.brier;
      pairs.push({ date: key.split('|')[0], subject: e.A.subject, outcome_id: e.A.outcome_id, fa: flat(e.A, plan), fb: flat(e.B, plan), a, b, diff: a - b });
    }
    return pairs.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : x.subject < y.subject ? -1 : 1));
  }

  async function pairsFor(rule = 'main', stage = null, opts = {}) {
    const { list } = await views({ now: opts.now });
    return pairsFrom(list, await currentPlan(), rule, stage, opts);
  }

  /** A forecast flattened for the dashboard and the explore views. */
  function flat(v, plan) {
    const b = v.original.body;
    const s = v.settlement;
    return {
      id: v.forecast_id,
      version: v.latest.body.version,
      arm: v.arm,
      subject: v.subject,
      date: v.reference_date,
      stage: stageOf(plan, v.reference_date),
      call: b.market?.call ?? null,
      p: b.p,
      move: b.market?.predicted_move_pct ?? null,
      ref_time: b.reference_time,
      ref_price: b.market?.reference_price ?? (b.settle.type === 'threshold' ? b.settle.threshold : null),
      capture_id: b.market?.reference_capture_id ?? null,
      horizon_end: b.horizon_end,
      horizon_date: b.horizon_date,
      window_end: v.window_end,
      saved_at: v.original.written_at,
      run_id: b.run_id,
      outcome_id: v.outcome_id,
      status: v.status,
      labels: v.labels,
      settlement: s ? { id: s.settlement_id, close: s.value, y: s.y, actual_move: s.actual_move, settled_at: s.written_at, source: s.source, automatic: s.automatic } : null,
      scores: v.scores,
      held_score: v.held_score,
      data_used: b.data_used.map((d) => ({ tool: d.tool ?? null, kind: d.kind, url: d.url ?? null, fingerprint: d.response_fingerprint ?? null, served: d.cited?.[0]?.value ?? null })),
      fingerprint: v.original.fingerprint,
    };
  }

  async function summary({ from, to, now, stage = undefined } = {}) {
    const at = nowIso(now);
    const { st, settings, list } = await views({ now: at });
    const plan = await currentPlan();
    const inRange = list.filter((v) => (!from || v.reference_date >= from) && (!to || v.reference_date <= to));
    const useStage = stage === undefined ? (plan && DATE_RE.test(plan.start_date ?? '') ? 'main' : null) : stage;
    const pairs = pairsFrom(list, plan, 'main', useStage, { from, to });
    const diff = { ...clustered(pairs, { minDays: 2 }), needed: plan?.sample_size ?? null, stage: useStage };
    const byArm = {};
    for (const arm of ['A', 'B']) {
      const c = inRange.filter((v) => v.arm === arm && v.counted && !v.labels.includes('LATE') && !v.labels.includes('ARM_CONTAMINATED'));
      byArm[arm] = { n: c.length, brier: r4(meanOf(c.map((v) => v.scores.brier))), abs_move_err: r4(meanOf(c.map((v) => v.scores.abs_move_error).filter(isNum))) };
    }
    const due = inRange.filter((v) => Date.parse(v.horizon_end) <= Date.parse(at));
    const counts = {
      total: inRange.length,
      due: due.length,
      open: inRange.filter((v) => v.status === 'open').length,
      settled: inRange.filter((v) => v.status === 'settled').length,
      waiting: inRange.filter((v) => v.status === 'waiting').length,
      disputed: inRange.filter((v) => v.status === 'disputed').length,
      closed: inRange.filter((v) => v.status === 'closed').length,
      late: inRange.filter((v) => v.labels.includes('LATE')).length,
      contaminated: inRange.filter((v) => v.labels.includes('ARM_CONTAMINATED')).length,
      revised: inRange.filter((v) => v.labels.includes('REVISED')).length,
    };
    const warnings = [];
    const missing = due.length - due.filter((v) => v.status === 'settled').length;
    const dueN = (st0) => due.filter((v) => v.status === st0).length;
    if (missing > 0) warnings.push({ code: 'MISSING_RESULTS', message: `${due.length - missing} of ${due.length} forecasts past their horizon are settled; ${missing} (${[dueN('waiting') && `${dueN('waiting')} waiting`, dueN('disputed') && `${dueN('disputed')} disputed`, dueN('closed') && `${dueN('closed')} closed without a result`].filter(Boolean).join(', ')}) have no counted result, and missing results could skew the comparison` });
    if (counts.revised) warnings.push({ code: 'REVISED', message: `${counts.revised} forecast(s) were settled again after a correction; these numbers use the corrected results` });
    return { diff, byArm, counts, warnings, attention: attentionFrom(st, settings, list, at) };
  }

  function attentionFrom(st, settings, list, at) {
    const reviewed = new Map(st.reviews.map((r) => [`${r.body.target}\u0000${r.body.kind}`, { note: r.body.note, at: r.written_at, author: r.writer }]));
    const out = [];
    const item = (o) => out.push({ ...o, reviewed: o.reviewable ? reviewed.get(`${o.target}\u0000${o.review_kind}`) ?? null : null });
    for (const [id, r] of st.runs) {
      if (runStatus(st, id) === 'failed') {
        const end = st.runEnds.get(id);
        item({ key: `run_failed:${id}`, kind: 'run_failed', level: 'bad', title: `Run ${id}${r.body.arm ? ` (Arm ${r.body.arm})` : ''} failed`, detail: end.body.error ?? 'no error message was saved', target: id, date: cal.sessionDate(r.written_at), at: end.written_at, review_kind: 'run_failed', reviewable: true, href: `#/runs/${encodeURIComponent(id)}`, records: [{ label: 'run end', stream: STREAM, seq: end.seq }] });
      }
      if (runContaminated(st, r)) item({ key: `contaminated:${id}`, kind: 'contaminated', level: 'bad', title: `Run ${id} (Arm ${r.body.arm}) had a tool its arm forbids`, detail: 'Its forecasts are labeled ARM_CONTAMINATED and left out of the matched pairs.', target: id, date: cal.sessionDate(r.written_at), at: r.written_at, review_kind: 'contaminated', reviewable: true, href: `#/runs/${encodeURIComponent(id)}`, records: [{ label: 'run start', stream: STREAM, seq: r.seq }] });
    }
    for (const v of list) {
      if (v.labels.includes('LATE')) item({ key: `late:${v.forecast_id}`, kind: 'late', level: 'warn', title: `${v.subject} forecast saved after its commit window`, detail: `Saved ${v.original.written_at}; the window closed ${v.window_end}. It is left out of the matched pairs.`, target: v.forecast_id, date: v.reference_date, at: v.original.written_at, review_kind: 'late', reviewable: true, href: `#/forecasts/${encodeURIComponent(v.forecast_id)}`, records: [{ label: 'forecast', stream: STREAM, seq: v.original.seq }] });
      if (v.status === 'disputed') item({ key: `disputed:${v.outcome_id ?? v.forecast_id}`, kind: 'disputed', level: 'warn', title: `${v.outcome_id ?? v.forecast_id} is disputed`, detail: v.dispute.reason, target: v.outcome_id ?? v.forecast_id, date: v.horizon_date, at: v.dispute.at, review_kind: null, reviewable: false, href: `#/forecasts/${encodeURIComponent(v.forecast_id)}`, records: [{ label: 'dispute', stream: STREAM, seq: v.dispute.seq }] });
    }
    // One item per disputed outcome, not one per forecast on it.
    const seen = new Set();
    return out.filter((a) => !seen.has(a.key) && seen.add(a.key));
  }

  async function buildReportData({ from, to, now, benchmarks, week } = {}) {
    const { buildSnapshot } = await import('./snapshot.js');
    let fmt;
    try {
      fmt = await import('./report-format.js');
    } catch (err) {
      throw new ValidationError(`buildReportData needs core/ledger/report-format.js (${err?.message || err})`);
    }
    const snap = await buildSnapshot(api, { now, benchmarks });
    return fmt.reportDataFromSnapshot(snap, { from, to, week: week ?? null });
  }

  // ---- the public object ----------------------------------------------------------------

  const api = {
    config: fileConfig,
    clock,
    calendar: cal,
    store,
    captures,
    effectiveSettings,
    startRun: (input, ctx = {}) => run('startRun', input, { ...ctx, requestId: ctx.requestId ?? `run:${input?.runId}` }).then((x) => x.res),
    finishRun: (runId, input = {}, ctx = {}) => run('finishRun', { ...input, runId }, { ...ctx, requestId: ctx.requestId ?? `run-end:${runId}` }).then((x) => x.res),
    forRun: (runId) => ({
      commitForecast: async (input, ctx = {}) => {
        const r = (await state()).runs.get(runId);
        return run('commitForecast', input, { ...ctx, author: ctx.author ?? r?.writer ?? undefined }, { runId }).then((x) => x.res);
      },
    }),
    commitForecast: (input, ctx = {}) => run('commitForecast', input, ctx).then((x) => x.res),
    amendForecast: (input, ctx = {}) => run('amendForecast', input, ctx).then((x) => x.res),
    dispute: (input, ctx = {}) => run('dispute', input, ctx).then((x) => x.res),
    settleManual,
    close: (input, ctx = {}) => run('close', input, ctx).then((x) => x.res),
    // Ends a dispute whose settlement was already replaced but has no resolution (see settleManual).
    finishDispute: (disputeId, { note = null, evidence = null } = {}, ctx = {}) => finishDispute(disputeId, { note, evidence }, authorOf(ctx), ctx?.requestId ?? null),
    rejectDispute: (input, ctx = {}) =>
      run('rejectDispute', input, ctx).then(
        (x) => x.res,
        async (err) => {
          // A newer result was saved for this dispute but its resolution was not: finish it.
          if (err?.code === 'ALREADY_RESOLVED' && input?.disputeId) {
            const done = await finishDispute(input.disputeId, { note: input.reason, evidence: input.evidence }, authorOf(ctx));
            if (done) return done;
          }
          throw err;
        },
      ),
    markReviewed: (input, ctx = {}) => run('markReviewed', input, ctx).then((x) => x.res),
    savePlan: (plan, ctx = {}) => run('savePlan', plan, ctx).then((x) => x.res),
    changeSettings: (input, ctx = {}) => run('changeSettings', input, ctx).then((x) => x.res),
    settleAuto,
    saveBlob: (text) => store.putBlobBytes(text),
    prepare: {
      startRun: (input, ctx = {}) => preview('startRun', input, ctx),
      finishRun: (runId, input = {}, ctx = {}) => preview('finishRun', { ...input, runId }, ctx),
      commitForecast: (input, ctx = {}) => preview('commitForecast', input, ctx),
      forRun: (runId) => ({ commitForecast: (input, ctx = {}) => preview('commitForecast', input, ctx, { runId }) }),
      amendForecast: (input, ctx = {}) => preview('amendForecast', input, ctx),
      dispute: (input, ctx = {}) => preview('dispute', input, ctx),
      settleManual: previewWithScores,
      close: (input, ctx = {}) => preview('close', input, ctx),
      rejectDispute: (input, ctx = {}) => preview('rejectDispute', input, ctx),
      markReviewed: (input, ctx = {}) => preview('markReviewed', input, ctx),
      savePlan: (plan, ctx = {}) => preview('savePlan', plan, ctx),
      changeSettings: (input, ctx = {}) => preview('changeSettings', input, ctx),
    },
    getForecast,
    listForecasts,
    dueList,
    runs,
    currentPlan,
    stageOf: async (date) => stageOf(await currentPlan(), date),
    pairsFor,
    summary,
    buildReportData,
    buildSnapshot: async (opts = {}) => (await import('./snapshot.js')).buildSnapshot(api, opts),
    // For the snapshot module: everything at once, from one read.
    _all: async ({ now } = {}) => {
      const at = nowIso(now);
      const { st, settings, list } = await views({ now: at });
      const plan = await currentPlan();
      return { st, settings, list, plan, at, rev: st.rev, flat: (v) => flat(v, plan), pairs: (rule, stage, opts) => pairsFrom(list, plan, rule, stage, opts), stageOf: (d) => stageOf(plan, d), attention: () => attentionFrom(st, settings, list, at) };
    },
  };
  return api;
}

/** The page's name for the state of the records: "<seq>-<last 16 characters of the head fingerprint>". */
export function revOfView(view) {
  const h = view.records[view.records.length - 1];
  return h ? `${h.seq}-${String(h.fingerprint).slice(-16)}` : '0';
}

/** Times in a data entry as UTC ISO (an offset time is the same instant). */
function utcTimes(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return e;
  const out = { ...e };
  for (const k of ['observed_at', 'read_at', 'retrieved_at']) if (typeof out[k] === 'string') out[k] = toIsoOrNull(out[k]) ?? out[k];
  return out;
}

function toIsoOrNull(v) {
  try {
    return toIso(v);
  } catch {
    return null;
  }
}

/**
 * fileOutcomeSource(path): closes from a CSV (subject,date,close) or JSON
 * ([{ subject, date, close }]) file, for projects without an adapter.
 */
export async function fileOutcomeSource(path) {
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(path, 'utf8');
  let rows;
  if (/^\s*[[{]/.test(text)) {
    const j = JSON.parse(text);
    rows = Array.isArray(j) ? j : j.closes;
  } else {
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    const head = lines[0].split(',').map((s) => s.trim().toLowerCase());
    const hasHead = head.includes('subject') && head.includes('close');
    const cols = hasHead ? head : ['subject', 'date', 'close'];
    rows = (hasHead ? lines.slice(1) : lines).map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v.trim()])));
  }
  const map = new Map();
  for (const r of rows || []) {
    const v = Number(r.close);
    if (typeof r.subject === 'string' && DATE_RE.test(r.date) && Number.isFinite(v) && v > 0) map.set(`${r.subject.toUpperCase()}@${r.date}`, v);
  }
  return {
    name: `file:${path.split(/[\\/]/).pop()}`,
    async getClose(subject, date) {
      const v = map.get(`${String(subject).toUpperCase()}@${date}`);
      return v === undefined ? { status: 'missing', code: 'NO_BAR_YET', reason: `no close for ${subject} on ${date} in the file` } : { status: 'ok', value: v, as_of: null, evidence: { source: 'file', file: path.split(/[\\/]/).pop(), subject, date } };
    },
  };
}
