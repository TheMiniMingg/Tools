// core/ledger/formats.js: the Decision Ledger's record formats, all in the
// `ledger` stream.
//
//   ledger.run v1                  a forecasting run started (tools, model, caps)
//   ledger.run_end v1              it ended (status, spend)
//   ledger.forecast v1             a forecast, or a new version of one
//   ledger.dispute v1              a settled result disputed
//   ledger.dispute_resolution v1   a dispute closed (rejected, or settled anew)
//   ledger.settlement v1           a result: a close for an outcome, or y for a manual forecast
//   ledger.closure v1              a forecast closed without a result
//   ledger.review v1               a note on an attention item
//   ledger.plan v1                 the experiment plan, versioned
//   ledger.settings v1             a settings change
//
// Validators only ever loosen for a version that has records (see
// registerFormat in docs/INTERFACES.md); a stricter rule needs a new version.

import { registerFormat, ValidationError, isIsoUtc, isFingerprint, canonicalize } from '../shared/index.js';
import { isDateString } from '../shared/time.js';

export const STREAM = 'ledger';
export const F = {
  RUN: 'ledger.run',
  RUN_END: 'ledger.run_end',
  FORECAST: 'ledger.forecast',
  DISPUTE: 'ledger.dispute',
  RESOLUTION: 'ledger.dispute_resolution',
  SETTLEMENT: 'ledger.settlement',
  CLOSURE: 'ledger.closure',
  REVIEW: 'ledger.review',
  PLAN: 'ledger.plan',
  SETTINGS: 'ledger.settings',
};
export const CALLS = ['CALL', 'PUT', 'NO_ACTION'];
export const OPS = ['>', '>=', '<', '<='];
export const REVIEW_KINDS = ['run_failed', 'conflict', 'late', 'failed_obs', 'contaminated', 'unknown'];
export const SUBJECT_RE = /^[A-Za-z0-9.^=_-]{1,32}$/;
export const ID_RE = /^[\x21-\x7e]{1,200}$/;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const LIMITS = { text: 2000, reasoning: 20000, question: 500, dataUsed: 200, cited: 50, jsonBytes: 64 * 1024, entryBytes: 16 * 1024, argsBytes: 8 * 1024, valueBytes: 1024 };

const bad = (what, why) => {
  throw new ValidationError(`${what}: ${why}`);
};
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const bytes = (v) => Buffer.byteLength(canonicalize(v));
const onlyKeys = (o, keys, what) => {
  for (const k of Object.keys(o)) if (!keys.includes(k)) bad(what, `unknown field ${k}`);
};
const text = (v, max, what, { nullable = false, empty = false } = {}) => {
  if (v === null && nullable) return;
  if (typeof v !== 'string' || v.length > max || (!empty && !v.trim())) bad(what, `text of ${empty ? 0 : 1} to ${max} characters${nullable ? ', or null' : ''}`);
};
const id = (v, what) => {
  if (typeof v !== 'string' || !ID_RE.test(v)) bad(what, 'printable ASCII without spaces, 1 to 200 characters');
};
const iso = (v, what, nullable = false) => {
  if (v === null && nullable) return;
  if (!isIsoUtc(v)) bad(what, `a UTC ISO time${nullable ? ' or null' : ''}`);
};
const fp = (v, what, nullable = false) => {
  if (v === null && nullable) return;
  if (!isFingerprint(v)) bad(what, `a sha256:<hex> fingerprint${nullable ? ' or null' : ''}`);
};
const json = (v, max, what) => {
  if (v === null) return;
  if (bytes(v) > max) bad(what, `at most ${max} bytes`);
};
const numOrNull = (v, what) => {
  if (v !== null && !isNum(v)) bad(what, 'a number or null');
};

// ---- runs ---------------------------------------------------------------------

export function validateRun(b) {
  if (!isObj(b)) bad('run', 'body must be an object');
  onlyKeys(b, ['run_id', 'arm', 'model', 'instructions_sha256', 'tools', 'tools_sha256', 'cap_usd', 'trigger', 'details', 'settings_sha256', 'rules'], 'run');
  id(b.run_id, 'run_id');
  if (b.arm !== null && (typeof b.arm !== 'string' || !/^[A-Z]$/.test(b.arm))) bad('arm', 'a single capital letter or null');
  text(b.model, 200, 'model', { nullable: true });
  fp(b.instructions_sha256, 'instructions_sha256', true);
  if (!Array.isArray(b.tools) || b.tools.length > 500) bad('tools', 'a list of at most 500');
  for (const t of b.tools) {
    if (!isObj(t)) bad('tools', 'entries are { name, source }');
    onlyKeys(t, ['name', 'source'], 'tools[]');
    text(t.name, 200, 'tools[].name');
    text(t.source, 200, 'tools[].source', { nullable: true, empty: true });
  }
  fp(b.tools_sha256, 'tools_sha256');
  if (!isNum(b.cap_usd) || b.cap_usd < 0) bad('cap_usd', 'a non-negative number');
  json(b.trigger, 4096, 'trigger');
  json(b.details, LIMITS.jsonBytes, 'details');
  fp(b.settings_sha256, 'settings_sha256', true);
  if (b.rules !== undefined) {
    // The settings in force at run start, filled by the ledger, so labels never follow a later config edit.
    if (!isObj(b.rules)) bad('rules', 'an object');
    onlyKeys(b.rules, ['commit_window_minutes', 'forbidden_tools', 'instruments', 'day_cap_usd'], 'rules');
    if (!isNum(b.rules.commit_window_minutes) || b.rules.commit_window_minutes < 0) bad('rules.commit_window_minutes', 'a number of minutes');
    for (const k of ['forbidden_tools', 'instruments']) if (!Array.isArray(b.rules[k]) || b.rules[k].length > 500 || b.rules[k].some((x) => typeof x !== 'string' || !x || x.length > 200)) bad(`rules.${k}`, 'a list of at most 500 names');
    if (b.rules.day_cap_usd !== null && (!isNum(b.rules.day_cap_usd) || b.rules.day_cap_usd < 0)) bad('rules.day_cap_usd', 'a non-negative number or null');
  }
}

export function validateRunEnd(b) {
  if (!isObj(b)) bad('run_end', 'body must be an object');
  onlyKeys(b, ['run_id', 'status', 'spend_usd', 'error', 'details'], 'run_end');
  id(b.run_id, 'run_id');
  if (typeof b.status !== 'string' || !/^[a-z][a-z_]{0,39}$/.test(b.status)) bad('status', 'a lower-case word such as ok or failed');
  if (b.spend_usd !== null && (!isNum(b.spend_usd) || b.spend_usd < 0)) bad('spend_usd', 'a non-negative number or null');
  text(b.error, LIMITS.text, 'error', { nullable: true });
  json(b.details, LIMITS.jsonBytes, 'details');
}

// ---- forecasts ------------------------------------------------------------------

function validateSettle(s) {
  if (!isObj(s)) bad('settle', 'an object');
  if (s.type === 'manual') return onlyKeys(s, ['type'], 'settle');
  if (s.type !== 'threshold') bad('settle.type', 'threshold or manual');
  onlyKeys(s, ['type', 'source', 'op', 'threshold'], 'settle');
  if (s.source !== 'close') bad('settle.source', 'close');
  if (!OPS.includes(s.op)) bad('settle.op', OPS.join(' '));
  if (!isNum(s.threshold) || s.threshold <= 0) bad('settle.threshold', 'a positive number');
}

function validateOption(o) {
  if (o === null) return;
  if (!isObj(o)) bad('market.option', 'an object or null');
  onlyKeys(o, ['right', 'strike', 'expiry', 'entry_price', 'bid', 'ask', 'multiplier', 'multiplier_source', 'chain_as_of', 'entry_stale', 'entry_missing'], 'market.option');
  if (o.right !== 'call' && o.right !== 'put') bad('market.option.right', 'call or put');
  if (!isNum(o.strike) || o.strike <= 0) bad('market.option.strike', 'a positive number');
  if (typeof o.expiry !== 'string' || !isDateString(o.expiry)) bad('market.option.expiry', 'a real date, YYYY-MM-DD');
  for (const k of ['entry_price', 'bid', 'ask']) if (o[k] !== undefined) numOrNull(o[k], `market.option.${k}`);
  if (o.multiplier !== undefined && (!isNum(o.multiplier) || o.multiplier <= 0)) bad('market.option.multiplier', 'a positive number');
  if (o.multiplier_source !== undefined) text(o.multiplier_source, 200, 'market.option.multiplier_source', { nullable: true });
  if (o.chain_as_of !== undefined) iso(o.chain_as_of, 'market.option.chain_as_of', true);
  if (o.entry_stale !== undefined && typeof o.entry_stale !== 'boolean') bad('market.option.entry_stale', 'true or false');
  if (o.entry_missing !== undefined) text(o.entry_missing, 500, 'market.option.entry_missing', { nullable: true });
}

function validateMarket(m, p) {
  if (m === null) return;
  if (!isObj(m)) bad('market', 'an object or null');
  onlyKeys(m, ['call', 'predicted_move_pct', 'reference_capture_id', 'reference_capture', 'reference_price', 'option'], 'market');
  if (!CALLS.includes(m.call)) bad('market.call', CALLS.join(', '));
  if (m.call === 'CALL' && p < 0.5) bad('market.call', 'a CALL needs p of at least 0.5');
  if (m.call === 'PUT' && p > 0.5) bad('market.call', 'a PUT needs p of at most 0.5');
  numOrNull(m.predicted_move_pct, 'market.predicted_move_pct');
  if (m.reference_capture_id !== null) id(m.reference_capture_id, 'market.reference_capture_id');
  if (m.reference_capture !== null) {
    if (!isObj(m.reference_capture)) bad('market.reference_capture', '{ id, seq, fingerprint } or null');
    onlyKeys(m.reference_capture, ['id', 'seq', 'fingerprint'], 'market.reference_capture');
    id(m.reference_capture.id, 'market.reference_capture.id');
    if (!Number.isSafeInteger(m.reference_capture.seq) || m.reference_capture.seq < 0) bad('market.reference_capture.seq', 'a whole number');
    fp(m.reference_capture.fingerprint, 'market.reference_capture.fingerprint');
  }
  if (m.reference_price !== null && (!isNum(m.reference_price) || m.reference_price <= 0)) bad('market.reference_price', 'a positive number or null');
  validateOption(m.option);
}

function validateCited(list, what) {
  if (!Array.isArray(list) || list.length > LIMITS.cited) bad(what, `a list of at most ${LIMITS.cited}`);
  for (const c of list) {
    if (!isObj(c)) bad(what, 'entries are { path, value }');
    onlyKeys(c, ['path', 'value', 'cited_text'], what);
    text(c.path, 500, `${what}[].path`);
    if (c.value === undefined) bad(`${what}[].value`, 'required');
    json(c.value, LIMITS.valueBytes, `${what}[].value`);
    if (c.cited_text !== undefined) text(c.cited_text, 200, `${what}[].cited_text`, { empty: true });
  }
}

function validateDataEntry(e, i) {
  const w = `data_used[${i}]`;
  if (!isObj(e)) bad(w, 'an object');
  if (bytes(e) > LIMITS.entryBytes) bad(w, `at most ${LIMITS.entryBytes} bytes`);
  if (e.kind === 'tool') {
    onlyKeys(e, ['kind', 'tool', 'args', 'ref', 'response_fingerprint', 'observed_at', 'ok', 'live', 'error', 'cited'], w);
    text(e.tool, 200, `${w}.tool`);
    if (e.args !== undefined && (!isObj(e.args) || bytes(e.args) > LIMITS.argsBytes)) bad(`${w}.args`, `an object of at most ${LIMITS.argsBytes} bytes`);
    if (e.ref !== undefined) text(e.ref, 200, `${w}.ref`, { nullable: true });
    fp(e.response_fingerprint, `${w}.response_fingerprint`, true);
    if (e.observed_at !== undefined) iso(e.observed_at, `${w}.observed_at`, true);
    if (e.ok !== undefined && typeof e.ok !== 'boolean') bad(`${w}.ok`, 'true or false');
    if (e.live !== undefined && typeof e.live !== 'boolean') bad(`${w}.live`, 'true or false');
    if (e.error !== undefined) text(e.error, 500, `${w}.error`, { nullable: true, empty: e.ok === false });
    if (e.cited !== undefined) validateCited(e.cited, `${w}.cited`);
    // Nothing to fingerprint is only honest for a call that failed, and nothing can be cited from it.
    if (e.response_fingerprint === null) {
      if (!(e.ok === false || (typeof e.error === 'string' && e.error.trim()))) bad(`${w}.response_fingerprint`, 'null only for a failed call (ok: false or an error)');
      if (Array.isArray(e.cited) && e.cited.length) bad(`${w}.cited`, 'a call with no saved response has nothing to cite');
    }
    return;
  }
  if (e.kind === 'web') {
    onlyKeys(e, ['kind', 'via', 'url', 'query', 'title', 'page_age', 'retrieved_at', 'read_at', 'cited'], w);
    // fetch: a page read; search: a query run; search_result: a hit seen in a result listing, not read.
    if (e.via !== undefined && e.via !== 'fetch' && e.via !== 'search' && e.via !== 'search_result') bad(`${w}.via`, 'fetch, search or search_result');
    for (const k of ['url', 'query', 'title', 'page_age']) if (e[k] !== undefined) text(e[k], 2000, `${w}.${k}`, { nullable: true, empty: true });
    if (e.retrieved_at !== undefined) iso(e.retrieved_at, `${w}.retrieved_at`, true);
    if (e.via === 'search' && e.url !== undefined && e.url !== null) bad(`${w}.url`, 'a search has a query, not a url (record each result as via search_result)');
    if ((e.via === undefined || e.via === 'fetch' || e.via === 'search_result') && (typeof e.url !== 'string' || !e.url.trim())) bad(`${w}.url`, 'required for a page read or a search result');
    if (e.via === 'search' && (typeof e.query !== 'string' || !e.query.trim())) bad(`${w}.query`, 'required for a search');
    iso(e.read_at, `${w}.read_at`);
    if (e.cited !== undefined) validateCited(e.cited, `${w}.cited`);
    return;
  }
  bad(`${w}.kind`, 'tool or web');
}

export const FORECAST_KEYS = ['forecast_id', 'version', 'replaces', 'arm', 'run_id', 'subject', 'p', 'reference_time', 'horizon_trading_days', 'horizon_date', 'horizon_end', 'question', 'settle', 'market', 'reasoning', 'data_used', 'change_reason', 'commit_window_minutes'];

export function validateForecast(b) {
  if (!isObj(b)) bad('forecast', 'body must be an object');
  onlyKeys(b, FORECAST_KEYS, 'forecast');
  id(b.forecast_id, 'forecast_id');
  if (!Number.isSafeInteger(b.version) || b.version < 1) bad('version', 'a whole number from 1');
  if (b.version === 1 ? b.replaces !== null : !isFingerprint(b.replaces)) bad('replaces', 'null for version 1, else the fingerprint of the version it replaces');
  if (b.arm !== null && (typeof b.arm !== 'string' || !/^[A-Z]$/.test(b.arm))) bad('arm', 'a single capital letter or null');
  if (b.run_id !== null) id(b.run_id, 'run_id');
  if ((b.arm === null) !== (b.run_id === null)) bad('arm', 'an arm forecast comes from a run, and only an arm forecast does');
  if (typeof b.subject !== 'string' || !SUBJECT_RE.test(b.subject)) bad('subject', 'a symbol: letters, digits and . ^ = _ -, at most 32');
  if (!isNum(b.p) || b.p < 0 || b.p > 1) bad('p', 'a number from 0 to 1');
  iso(b.reference_time, 'reference_time');
  if (!Number.isInteger(b.horizon_trading_days) || b.horizon_trading_days < 1 || b.horizon_trading_days > 260) bad('horizon_trading_days', 'a whole number from 1 to 260');
  if (typeof b.horizon_date !== 'string' || !DATE_RE.test(b.horizon_date)) bad('horizon_date', 'YYYY-MM-DD');
  iso(b.horizon_end, 'horizon_end');
  if (Date.parse(b.horizon_end) <= Date.parse(b.reference_time)) bad('horizon_end', 'after the reference time');
  text(b.question, LIMITS.question, 'question', { nullable: true });
  if (b.commit_window_minutes !== undefined && (!isNum(b.commit_window_minutes) || b.commit_window_minutes < 0)) bad('commit_window_minutes', 'a number of minutes (filled by the ledger)');
  if ((b.question === null || b.question === undefined) && b.settle?.type === 'manual') bad('question', 'required for a manually settled forecast');
  validateSettle(b.settle);
  validateMarket(b.market, b.p);
  text(b.reasoning, LIMITS.reasoning, 'reasoning', { nullable: true, empty: true });
  if (!Array.isArray(b.data_used) || b.data_used.length > LIMITS.dataUsed) bad('data_used', `a list of at most ${LIMITS.dataUsed}`);
  b.data_used.forEach(validateDataEntry);
  if (b.version === 1 ? b.change_reason !== null : typeof b.change_reason !== 'string' || !b.change_reason.trim() || b.change_reason.length > LIMITS.text) bad('change_reason', 'null for version 1, else why it changed');
}

// ---- results ----------------------------------------------------------------------

export function validateSettlement(b) {
  if (!isObj(b)) bad('settlement', 'body must be an object');
  onlyKeys(b, ['settlement_id', 'outcome_id', 'forecast_id', 'subject', 'date', 'value', 'y', 'automatic', 'source', 'source_time', 'adjusted', 'evidence', 'evidence_blob', 'replaces', 'note'], 'settlement');
  id(b.settlement_id, 'settlement_id');
  if ((b.outcome_id === null) === (b.forecast_id === null)) bad('settlement', 'settles exactly one of outcome_id (a close) or forecast_id (a manual forecast)');
  if (b.outcome_id !== null) {
    id(b.outcome_id, 'outcome_id');
    if (typeof b.subject !== 'string' || !SUBJECT_RE.test(b.subject)) bad('subject', 'a symbol');
    if (typeof b.date !== 'string' || !DATE_RE.test(b.date)) bad('date', 'YYYY-MM-DD');
    if (b.outcome_id !== `${b.subject}@${b.date}`) bad('outcome_id', 'SUBJECT@DATE');
    if (!isNum(b.value) || b.value <= 0) bad('value', 'a positive closing price');
    if (b.y !== null) bad('y', 'null for a close (each forecast reads its own y from it)');
  } else {
    id(b.forecast_id, 'forecast_id');
    if (b.subject !== null || b.date !== null || b.value !== null) bad('settlement', 'a manual result has no subject, date or value');
    if (b.y !== 0 && b.y !== 1) bad('y', '0 or 1');
  }
  if (typeof b.automatic !== 'boolean') bad('automatic', 'true or false');
  text(b.source, 200, 'source');
  iso(b.source_time, 'source_time', true);
  if (typeof b.adjusted !== 'boolean') bad('adjusted', 'true or false');
  json(b.evidence, 16 * 1024, 'evidence');
  fp(b.evidence_blob, 'evidence_blob', true);
  fp(b.replaces, 'replaces', true);
  text(b.note, LIMITS.text, 'note', { nullable: true, empty: true });
}

export function validateDispute(b) {
  if (!isObj(b)) bad('dispute', 'body must be an object');
  onlyKeys(b, ['dispute_id', 'forecast_id', 'outcome_id', 'settlement', 'reason', 'evidence', 'proposed_close'], 'dispute');
  id(b.dispute_id, 'dispute_id');
  id(b.forecast_id, 'forecast_id');
  if (b.outcome_id !== null) id(b.outcome_id, 'outcome_id');
  fp(b.settlement, 'settlement');
  text(b.reason, LIMITS.text, 'reason');
  json(b.evidence, 16 * 1024, 'evidence');
  if (b.proposed_close !== null && (!isNum(b.proposed_close) || b.proposed_close <= 0)) bad('proposed_close', 'a positive number or null');
}

export function validateResolution(b) {
  if (!isObj(b)) bad('dispute_resolution', 'body must be an object');
  onlyKeys(b, ['dispute_id', 'forecast_id', 'outcome_id', 'outcome', 'reason', 'evidence', 'settlement'], 'dispute_resolution');
  id(b.dispute_id, 'dispute_id');
  id(b.forecast_id, 'forecast_id');
  if (b.outcome_id !== null) id(b.outcome_id, 'outcome_id');
  if (b.outcome !== 'rejected' && b.outcome !== 'settled') bad('outcome', 'rejected or settled');
  text(b.reason, LIMITS.text, 'reason', { nullable: b.outcome === 'settled' });
  json(b.evidence, 16 * 1024, 'evidence');
  fp(b.settlement, 'settlement', b.outcome === 'rejected');
}

export function validateClosure(b) {
  if (!isObj(b)) bad('closure', 'body must be an object');
  onlyKeys(b, ['forecast_id', 'reason'], 'closure');
  id(b.forecast_id, 'forecast_id');
  text(b.reason, LIMITS.text, 'reason');
}

export function validateReview(b) {
  if (!isObj(b)) bad('review', 'body must be an object');
  onlyKeys(b, ['target', 'kind', 'note'], 'review');
  text(b.target, 500, 'target');
  if (!REVIEW_KINDS.includes(b.kind)) bad('kind', REVIEW_KINDS.join(', '));
  text(b.note, LIMITS.text, 'note');
}

export function validatePlan(b) {
  if (!isObj(b)) bad('plan', 'body must be an object');
  onlyKeys(b, ['version', 'plan', 'change', 'replaces'], 'plan');
  if (!Number.isSafeInteger(b.version) || b.version < 1) bad('version', 'a whole number from 1');
  if (!isObj(b.plan)) bad('plan', 'an object');
  json(b.plan, LIMITS.jsonBytes, 'plan');
  text(b.change, LIMITS.text, 'change', { nullable: b.version === 1 });
  if (b.version === 1 ? b.replaces !== null : !isFingerprint(b.replaces)) bad('replaces', 'null for version 1, else the fingerprint of the version it replaces');
}

export function validateSettings(b) {
  if (!isObj(b)) bad('settings', 'body must be an object');
  onlyKeys(b, ['changes', 'reason'], 'settings');
  if (!isObj(b.changes) || !Object.keys(b.changes).length) bad('changes', 'an object naming at least one setting');
  json(b.changes, LIMITS.jsonBytes, 'changes');
  text(b.reason, LIMITS.text, 'reason', { nullable: true, empty: true });
}

let registered = false;
export function registerLedgerFormats() {
  if (registered) return;
  registerFormat(F.RUN, 1, validateRun);
  registerFormat(F.RUN_END, 1, validateRunEnd);
  registerFormat(F.FORECAST, 1, validateForecast);
  registerFormat(F.DISPUTE, 1, validateDispute);
  registerFormat(F.RESOLUTION, 1, validateResolution);
  registerFormat(F.SETTLEMENT, 1, validateSettlement);
  registerFormat(F.CLOSURE, 1, validateClosure);
  registerFormat(F.REVIEW, 1, validateReview);
  registerFormat(F.PLAN, 1, validatePlan);
  registerFormat(F.SETTINGS, 1, validateSettings);
  registered = true;
}
registerLedgerFormats();
