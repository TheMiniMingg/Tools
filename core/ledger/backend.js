// openDashboardBackend: the real records behind the dashboard and the
// `integrity` command (the calls and answers are in docs/UI-DATA.md, "The backend").
//
//   snapshot(project)  the dashboard snapshot (snapshot.js)
//   get(path)          a saved response or a reference capture
//   post(path, body)   a write, or its preview (body.preview)
//   usage(event)       optional page-use events
//
// Every write needs body.rev, the snapshot's rev: a page showing older records
// is refused with STALE_PAGE. body.request_id makes a retry safe.

import { randomUUID } from 'node:crypto';
import { canonicalize } from '../shared/canonical-json.js';
import { zonedTimeToUtc } from '../shared/time.js';
import { STREAM } from './formats.js';
import { outcomeY } from './index.js';
import { buildSnapshot, coreSettingKey, PLAN_SETTING_KEYS } from './snapshot.js';

const STATUS = {
  NOT_FOUND: 404,
  STALE_PAGE: 409,
  NOT_SUPPORTED: 501,
};
const BAD_INPUT = new Set(['REASON_REQUIRED', 'BAD_VALUE', 'EVIDENCE_REQUIRED', 'BAD_TARGET', 'BAD_KIND', 'NOTE_REQUIRED', 'BAD_UNTIL', 'UNKNOWN_SETTING', 'UNKNOWN_SECTION', 'BAD_KEY', 'VALIDATION', 'BAD_REQUEST']);
const statusOf = (code) => STATUS[code] ?? (BAD_INPUT.has(code) ? 400 : 409);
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
      return Array.isArray(value) && value.length >= 1 && value.length <= 200 && value.every((s) => typeof s === 'string' && /^[A-Za-z0-9.^=_-]{1,32}$/.test(s)) && new Set(value).size === value.length ? null : 'Instruments are a list of distinct symbols';
    case 'arms.B.forbidden_tools':
      return Array.isArray(value) && value.length <= 200 && value.every((s) => typeof s === 'string' && s.trim() && s.length <= 200) ? null : 'The block list is a list of sites or tool names';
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
  const nowOf = () => (snapshotOptions.now ? new Date(snapshotOptions.now).toISOString() : undefined);

  async function rev() {
    const h = await store.head(STREAM);
    return h ? `${h.seq}-${String(h.fingerprint).slice(-16)}` : '0';
  }

  async function snapshot(project) {
    if (project !== undefined && project !== null && snapshotOptions.project?.id && project !== snapshotOptions.project.id) {
      return fail('NOT_FOUND', `There is no project named ${project}`);
    }
    return buildSnapshot(ledger, { ...snapshotOptions, inspector: insp, now: nowOf() });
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
  const ctxOf = (body, suffix = '') => ({ requestId: body.request_id ? `ui:${body.request_id}${suffix}` : undefined, author: author ?? undefined, now: nowOf() });

  async function post(path, body) {
    body = isObj(body) ? body : {};
    try {
      if (path === '/api/usage') {
        if (typeof usage === 'function') await usage(body.event ?? body);
        return { status: 200, ok: true };
      }
      if (path.startsWith('/api/keys/')) return await keysCall(path, body);
      const current = await rev();
      if (typeof body.rev !== 'string' || body.rev !== current) return fail('STALE_PAGE', 'The records changed since this page was loaded. Reload and try again', { rev: current });
      if (body.request_id !== undefined && (typeof body.request_id !== 'string' || !/^[\x21-\x7e]{1,150}$/.test(body.request_id))) refuse('BAD_REQUEST', 'request_id must be printable text without spaces');
      const preview = body.preview === true;
      switch (path) {
        case '/api/disputes':
          return await disputeCall(body, preview);
        case '/api/settlements':
          return await settleCall(body, preview);
        case '/api/disputes/reject':
          return await rejectCall(body, preview);
        case '/api/closures':
          return await closeCall(body, preview);
        case '/api/reviews':
          return await reviewCall(body, preview);
        case '/api/pause':
          return await pauseCall(body, preview);
        case '/api/resume':
          return await resumeCall(body, preview);
        case '/api/settings':
          return await settingsCall(body, preview);
        case '/api/settings/reset':
          return await resetCall(body, preview);
        default:
          return fail('NOT_FOUND', 'No such action');
      }
    } catch (e) {
      if (e instanceof Refusal) return fail(e.code, e.message, e.extra);
      if (e && typeof e.code === 'string' && e.code !== 'INTEGRITY' && e.code !== 'GIT') return fail(e.code, e.message);
      throw e;
    }
  }

  const answer = (res, extra = {}) => ({ status: res.created === false ? 200 : 201, ok: true, record: res.record, created: res.created !== false, ...extra });
  const previewAnswer = (p, extra = {}) => ({ status: 200, ok: true, preview: true, record: { format: p.format, body: p.body }, ...extra });

  async function needOutcome(body) {
    const oid = text(body.outcome_id);
    if (!oid) refuse('NOT_FOUND', 'Say which result (outcome_id)');
    const all = await ledger._all({ now: nowOf() });
    const fs = outcomeForecasts(all.list, oid);
    if (!fs.length) refuse('NOT_FOUND', `No result named ${oid}`);
    return { oid, fs, all };
  }

  async function disputeCall(body, preview) {
    const { fs } = await needOutcome(body);
    const input = { forecastId: fs[0].forecast_id, reason: text(body.reason), evidence: body.evidence ?? null, proposed_close: body.proposed_close ?? null };
    if (preview) return previewAnswer(await ledger.prepare.dispute(input, ctxOf(body)));
    return answer(await ledger.dispute(input, ctxOf(body)));
  }

  async function settleCall(body, preview) {
    const { fs } = await needOutcome(body);
    const isManual = !fs[0].outcome_id;
    const input = isManual ? { forecastId: fs[0].forecast_id, y: body.y, evidence: body.evidence, source_time: body.source_time ?? null } : { forecastId: fs[0].forecast_id, close: body.close, evidence: body.evidence, source_time: body.source_time ?? null };
    const p = await ledger.prepare.settleManual(input, ctxOf(body));
    const effects = fs.map((v) => {
      const b = v.original.body;
      const s = v.settlement;
      const y = isManual ? body.y : outcomeY(b.settle, body.close);
      return { forecast_id: v.forecast_id, arm: v.arm, p: b.p, before: s ? { close: s.value, y: s.y, brier: v.scores?.brier ?? null } : null, after: { close: isManual ? null : body.close, y, brier: (b.p - y) ** 2 } };
    });
    if (preview) return previewAnswer(p, { effects });
    return answer(await ledger.settleManual(input, ctxOf(body)), { effects });
  }

  async function rejectCall(body, preview) {
    const { fs, oid } = await needOutcome(body);
    const open = fs.map((v) => v.dispute).find(Boolean);
    if (!open) refuse('NO_OPEN_DISPUTE', `${oid} has no open dispute`);
    const input = { disputeId: open.dispute_id, reason: text(body.reason), evidence: body.evidence ?? null };
    if (preview) return previewAnswer(await ledger.prepare.rejectDispute(input, ctxOf(body)));
    return answer(await ledger.rejectDispute(input, ctxOf(body)));
  }

  async function closeCall(body, preview) {
    const { fs, oid } = await needOutcome(body);
    const at = Date.parse(nowOf() ?? new Date().toISOString());
    if (fs.some((v) => Date.parse(v.horizon_end) > at)) refuse('NOT_DUE', `${oid} isn't due yet`);
    const reason = text(body.reason);
    if (!reason) refuse('REASON_REQUIRED', 'Say why no result can be found');
    const todo = fs.filter((v) => !v.closure);
    if (!todo.length) refuse('CLOSED', `${oid} is already closed`);
    if (todo.some((v) => v.settlement && !v.dispute)) refuse('ALREADY_SETTLED', `${oid} is settled. Dispute it instead`);
    // One closure per forecast on this result; with a request_id each has its own, so a retry finishes the set.
    const base = body.request_id ? `${body.request_id}` : randomUUID();
    if (preview) {
      const ps = [];
      for (const v of todo) ps.push(await ledger.prepare.close({ forecastId: v.forecast_id, reason }, { ...ctxOf(body), requestId: `ui:${base}:${v.forecast_id}` }));
      return previewAnswer(ps[0], { records: ps.map((p) => ({ format: p.format, body: p.body })) });
    }
    const out = [];
    for (const v of todo) out.push(await ledger.close({ forecastId: v.forecast_id, reason }, { ...ctxOf(body), requestId: `ui:${base}:${v.forecast_id}` }));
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

  async function pauseCall(body, preview) {
    const all = await ledger._all({ now: nowOf() });
    const { settings, plan, at } = all;
    const tz = settings.timezone;
    const today = cal.sessionDate(at);
    const endDate = plan?.start_date && plan.main_days != null ? lastPlanDay(plan) : null;
    if (endDate && today > endDate) refuse('FINISHED', 'The experiment has finished: there are no scheduled runs to pause');
    if (settings.paused && !(settings.paused.until && settings.paused.until <= at)) refuse('ALREADY_PAUSED', 'Runs are already paused');
    const reason = text(body.reason);
    if (!reason) refuse('REASON_REQUIRED', "Give a reason; it's recorded");
    const scope = body.scope === undefined ? 'all' : body.scope;
    if (!['all', 'arms', 'observer'].includes(scope)) refuse('BAD_VALUE', 'scope is all, arms or observer');
    let until = null;
    if (body.until !== undefined && body.until !== null && body.until !== '') {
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
    if (preview) return previewAnswer(await ledger.prepare.changeSettings(input, ctxOf(body)), { estimate: est });
    return answer(await ledger.changeSettings(input, ctxOf(body)), { estimate: est });
  }

  async function resumeCall(body, preview) {
    const { settings } = await ledger.effectiveSettings();
    if (!settings.paused) refuse('NOT_PAUSED', "Runs aren't paused");
    const input = { changes: { paused: null }, reason: text(body.reason) || null };
    if (preview) return previewAnswer(await ledger.prepare.changeSettings(input, ctxOf(body)));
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
    const text = `At these caps, ${hit.A} of Arm A's and ${hit.B} of Arm B's last ${of} runs would have stopped early${days.length ? `, and ${days.length} recent day${days.length === 1 ? '' : 's'} would have hit the day cap` : ''}. That can stop one arm more often than the other.`;
    return { A: hit.A, B: hit.B, of, days, text };
  }

  async function applySettings(changes, body, preview, { label = null } = {}) {
    const all = await ledger._all({ now: nowOf() });
    const { settings, plan, list } = all;
    for (const [k, v] of Object.entries(changes)) {
      const problem = settingProblem(k, v);
      if (problem) refuse('BAD_VALUE', problem);
    }
    const changed = Object.fromEntries(Object.entries(changes).filter(([k, v]) => canonicalize(getPath(settings, k) ?? null) !== canonicalize(v ?? null)));
    if (!Object.keys(changed).length) refuse('NO_CHANGE', "That's already the value");
    const reason = text(body.reason) || null;
    const planKeys = Object.keys(changed).filter((k) => PLAN_SETTING_KEYS.includes(k));
    const planChange = !!plan && planKeys.length > 0 && list.length > 0;
    const impact = await capImpact(changed, settings);
    const warnings = [];
    if (impact) warnings.push(impact.text);
    const removed = changed['arms.B.forbidden_tools'] ? (settings.arms?.B?.forbidden_tools || []).filter((x) => !changed['arms.B.forbidden_tools'].includes(x)) : [];
    if (removed.length && list.length) warnings.push(`Arm B could use ${removed.join(' and ')} again from the next run. Forecasts from runs that use a blocked tool are labelled contaminated and left out of the pairs.`);
    const input = { changes: changed, reason };
    const p = await ledger.prepare.changeSettings(input, ctxOf(body));
    const extra = { plan_change: planChange, ...(warnings.length ? { warnings } : {}) };
    if (planChange && !reason) refuse('REASON_REQUIRED', 'This changes the pre-registered plan, so a reason is required', { record: { format: p.format, body: p.body }, plan_change: true });
    if (warnings.length && !reason) refuse('REASON_REQUIRED', `${warnings[0]} A reason is required, and every report lists the change`, { record: { format: p.format, body: p.body }, plan_change: planChange, warnings });
    if (preview) return previewAnswer(p, extra);
    const res = await ledger.changeSettings(input, ctxOf(body));
    if (planChange && res.created !== false) {
      const { version, change, saved_at, saved_by, fingerprint, seq, versions, ...planBody } = plan;
      const next = { ...planBody, settings: Object.fromEntries(PLAN_SETTING_KEYS.map((k) => [k, changed[k] ?? getPath(settings, k)])) };
      const what = label || planKeys.join(', ');
      try {
        const pr = await ledger.savePlan(next, { ...ctxOf(body, ':plan'), change: `${what}. Reason: ${reason}` });
        extra.plan = pr.record;
      } catch (e) {
        if (e?.code !== 'NO_CHANGE') throw e;
      }
    }
    return answer(res, extra);
  }

  async function settingsCall(body, preview) {
    const key = coreSettingKey(body.key);
    if (!key) refuse('UNKNOWN_SETTING', 'There is no setting with that name');
    const { settings } = await ledger.effectiveSettings();
    if (key.startsWith('freshness_seconds.') && getPath(settings, key) === undefined) refuse('UNKNOWN_SETTING', 'There is no setting with that name');
    return applySettings({ [key]: body.value }, body, preview, { label: body.label ? String(body.label).slice(0, 200) : null });
  }

  async function resetCall(body, preview) {
    const D = sectionDefaults(ledger.config)[body.section];
    if (!D || typeof body.section !== 'string') refuse('UNKNOWN_SECTION', 'There is no settings section with that name');
    return applySettings({ ...D }, body, preview, { label: `Reset ${body.section} to the defaults` });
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

