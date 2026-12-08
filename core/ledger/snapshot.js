// The dashboard snapshot: one object that the dashboard, the `integrity` command
// and the weekly report all read (shape in docs/UI-DATA.md, worked example in
// dashboard/demo/fixtures.js). Core works out every number here; the front ends
// only pick and format.
//
// buildSnapshot(ledger, opts) reads everything from one view of the records.
// Core names no project: the project's name, the observer's schedule, the
// benchmark sources and the explore groups all come in through `opts`.

import { addDays, zonedTimeToUtc, zonedDate, toIso } from '../shared/time.js';
import { clustered } from './score.js';
import { canonicalize } from '../shared/canonical-json.js';
import { STREAM } from './formats.js';

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100 + 0);
const r4 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10000) / 10000 + 0);
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const ARMS = ['A', 'B'];
const BINS = [[0, 0.3], [0.3, 0.4], [0.4, 0.5], [0.5, 0.6], [0.6, 0.7], [0.7, 1.0001]];
const WORST = ['CONFLICT', 'UNKNOWN', 'ABSENT', 'NOT_RECORDED'];
const LEVEL_RANK = { bad: 0, warn: 1, info: 2 };
const who = (w) => (w && typeof w === 'object' ? w.id ?? w.kind ?? null : w ?? null);
const MAX_OBSERVATIONS = 2000;

/** A time for a sentence, in the project's time zone: "Thu 10 Dec, 09:00 EST". */
// US zones as people write them (ET for New York all year).
const US_ZONES = { EST: 'ET', EDT: 'ET', CST: 'CT', CDT: 'CT', MST: 'MT', MDT: 'MT', PST: 'PT', PDT: 'PT' };
/** A day as the pages write it: "Fri 4 Dec". */
function dayText(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return date ?? '';
  const d = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return date;
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).formatToParts(d);
  const g = (t) => parts.find((x) => x.type === t)?.value ?? '';
  return `${g('weekday')} ${g('day')} ${g('month')}`;
}

function when(iso, tz) {
  if (!iso) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', }).formatToParts(new Date(iso));
    const g = (t) => parts.find((x) => x.type === t)?.value ?? '';
    const zone = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(new Date(iso)).find((x) => x.type === 'timeZoneName')?.value ?? '';
    return `${g('weekday')} ${g('day')} ${g('month')}, ${g('hour')}:${g('minute')} ${US_ZONES[zone] ?? zone}`;
  } catch {
    return iso;
  }
}

/** Setting keys as the dashboard names them, and where each lives in core's settings. */
export const DASHBOARD_SETTING_KEYS = {
  instruments: 'instruments',
  reference_time: 'reference_time',
  tz: 'timezone',
  horizon_trading_days: 'horizon_trading_days',
  commit_window_minutes: 'commit_window_minutes',
  'caps.run': 'caps.run_usd',
  'caps.day': 'caps.day_usd',
  arm_b_blocked: 'arms.B.forbidden_tools',
};
/** Settings whose change after the first forecast is a change to the pre-registered plan. */
/** The dashboard's freshness names and core's kind names. */
export const FRESHNESS_NAMES = { quotes: 'quote', chains: 'chain', bars: 'daily_bar' };
const FRESHNESS_BACK = Object.fromEntries(Object.entries(FRESHNESS_NAMES).map(([a, b]) => [b, a]));

/** A core dotted key in the dashboard's naming (the reverse of coreSettingKey). */
export function dashboardKey(key) {
  for (const [d, c] of Object.entries(DASHBOARD_SETTING_KEYS)) if (c === key) return d;
  const m = /^freshness_seconds\.(.+)$/.exec(key);
  if (m) return `freshness_seconds.${FRESHNESS_BACK[m[1]] ?? m[1]}`;
  return key;
}

export const PLAN_SETTING_KEYS = ['instruments', 'reference_time', 'horizon_trading_days', 'commit_window_minutes'];

/** A dashboard key (including freshness_seconds.<kind>) to core's dotted key, or null. */
export function coreSettingKey(key) {
  if (typeof key !== 'string') return null;
  if (Object.prototype.hasOwnProperty.call(DASHBOARD_SETTING_KEYS, key)) return DASHBOARD_SETTING_KEYS[key];
  const m = /^freshness_seconds\.([a-z][a-z0-9_]*)$/.exec(key);
  return m ? `freshness_seconds.${FRESHNESS_NAMES[m[1]] ?? m[1]}` : null;
}

/** Core's settings in the dashboard's shape. */
export function dashboardSettings(s, defaults = null) {
  return {
    instruments: (s.instruments || []).slice(),
    default_instruments: (defaults?.instruments || s.instruments || []).slice(),
    reference_time: s.reference_time,
    tz: s.timezone,
    horizon_trading_days: s.horizon_trading_days,
    commit_window_minutes: s.commit_window_minutes,
    settle_time: s.settle_time ?? null,
    caps: { run: s.caps?.run_usd ?? null, day: s.caps?.day_usd ?? null },
    freshness_seconds: Object.fromEntries(Object.entries(s.freshness_seconds || {}).map(([k, v]) => [FRESHNESS_BACK[k] ?? k, v])),
    arm_b_blocked: (s.arms?.B?.forbidden_tools || []).slice(),
    arms: Object.fromEntries(Object.entries(s.arms || {}).map(([k, v]) => [k, { label: v.label ?? null, forbidden_tools: (v.forbidden_tools || []).slice() }])),
  };
}

function getPath(o, key) {
  return key.split('.').reduce((x, p) => (x && typeof x === 'object' && Object.prototype.hasOwnProperty.call(x, p) ? x[p] : undefined), o);
}
function setPath(o, key, v) {
  const out = structuredClone(o);
  const ps = key.split('.');
  const last = ps.pop();
  let cur = out;
  for (const p of ps) {
    if (!cur[p] || typeof cur[p] !== 'object') cur[p] = {};
    cur = cur[p];
  }
  cur[last] = v;
  return out;
}

/**
 * buildSnapshot(ledger, opts) -> the dashboard snapshot (format 'dashboard.snapshot', version 1).
 *
 * opts (all optional):
 *   now           the time to build for (default: the ledger's clock)
 *   project       { id, name, kind, data_repo, release, timezone, tested, arms: { A, B } }
 *   projects      [{ id, name, kind }] for the project switcher
 *   user, identity who saves, and where that name comes from
 *   inspector     the Inspector (createInspector): data checks, coverage, observations
 *   benchmarks    async (forecastView) -> { coin_flip: { p }, history: { p }, options: { p } }
 *   chain         a chain check result ({ ok, problems, ... }) to use instead of running one
 *   anchors       anchors for the chain check (store.verifyAll)
 *   observerSlots ['HH:MM', ...] in the project's time zone: when the observer runs
 *   slotsText     a sentence describing the observer's times, for the Data page
 *   explore       { market, funds, eventRisk } for the explore groups (docs/UI-DATA.md)
 *   keys          [{ id, label, masked, where, last_tested, ok }] for Settings (never the key itself)
 *   demo, stale   passed through
 */
export async function buildSnapshot(ledger, opts = {}) {
  try {
    return await buildFullSnapshot(ledger, opts);
  } catch (e) {
    if (e?.code === 'INTEGRITY') return brokenSnapshot(ledger, opts, e);
    // The trading calendar doesn't reach today: nothing date-based can be worked out until it is extended.
    if (e?.code === 'VALIDATION' && /no holiday data/.test(e.message)) return brokenSnapshot(ledger, opts, e, 'calendar');
    throw e;
  }
}

/**
 * A record can't be read (edited or damaged), so nothing can be shown from the records: a snapshot
 * with no results, the chain problems and the way to recover. `broken: true` marks it.
 */
async function brokenSnapshot(ledger, opts, err, why = 'chain') {
  const at = toIso(opts.now ?? ledger.clock?.() ?? new Date());
  let chainRes = opts.chain ?? null;
  if (!chainRes && typeof ledger.store?.verifyAll === 'function') {
    try {
      chainRes = await ledger.store.verifyAll({ anchors: opts.anchors, now: at });
    } catch (e) {
      chainRes = null;
    }
  }
  if (why === 'calendar') {
    const base = await brokenSnapshot(ledger, { ...opts, chain: { ok: false, problems: [{ kind: 'calendar', detail: err.message }] } }, err);
    return {
      ...base,
      broken: 'calendar',
      chain: chainRes ? { ok: chainRes.ok !== false, checked_at: at, records: null, streams: null, problems: chainRes.problems || [] } : base.chain,
      summary: { ...base.summary, warnings: ["The trading calendar doesn't cover today, so no dates can be worked out. Extend the calendar's holidays and coverage."] },
      attention: [{ key: 'calendar_coverage', level: 'bad', kind: 'calendar_coverage', title: "The trading calendar doesn't cover today", detail: `${err.message}. Add the new year's holidays and early closes to the calendar, then reload.`, href: '#/settings', action: 'Settings', at, reviewable: false }],
    };
  }
  const problems = (chainRes?.problems?.length ? chainRes.problems : [{ kind: err.reason || 'unreadable', detail: err.message }]).map((p) => ({ ...p, detail: p.detail ?? '' }));
  const config = ledger.config || {};
  const project = { id: opts.project?.id ?? 'project', name: opts.project?.name ?? config.project ?? 'Project', kind: opts.project?.kind ?? null, ...(opts.project || {}) };
  const p0 = problems[0];
  return {
    format: 'dashboard.snapshot',
    version: 1,
    broken: true,
    demo: !!opts.demo,
    rev: null,
    generated_at: at,
    now: at,
    project,
    projects: opts.projects ?? [{ id: project.id, name: project.name, kind: project.kind }],
    user: opts.user ?? null,
    identity: opts.identity ?? null,
    paused: null,
    chain: { ok: false, checked_at: at, records: null, streams: null, problems },
    stage: null,
    summary: { diff: null, pilot: null, byArm: null, counts: {}, on_hold: true, warnings: ['A record could not be read, so no forecast or result is shown until the data repository is restored.'] },
    schedule: null,
    today: null,
    attention: [{ key: 'chain_break', level: 'bad', kind: 'chain_break', title: `Chain check failed${p0.stream ? `: ${p0.stream} record ${p0.seq ?? '?'} is ${p0.kind}` : `: ${p0.kind}`}`, detail: `${p0.detail} Nothing can be shown until it's restored.`, href: '#/recovery', action: 'How to restore', at, reviewable: false }],
    forecasts: [],
    experiment: null,
    explore: null,
    data: null,
    runs: { list: [], month: null, months: [], observer: null },
    settings: { ...dashboardSettings(config, config), keys: (opts.keys || []).map((k) => ({ ...k })) },
    settings_log: [],
    reviews: [],
  };
}

async function buildFullSnapshot(ledger, opts = {}) {
  const all = await ledger._all({ now: opts.now });
  const { st, settings, list, plan, at } = all;
  const cal = ledger.calendar;
  const store = ledger.store;
  const tz = settings.timezone || opts.project?.timezone || 'UTC';
  const today = cal.sessionDate(at);
  const nowMs = Date.parse(at);
  const inspector = opts.inspector ?? ledger.captures ?? null;
  const instruments = (settings.instruments || []).slice();
  // A pause whose end time has passed is over.
  const pauseOn = settings.paused && !(settings.paused.until && Date.parse(settings.paused.until) <= Date.parse(at)) ? settings.paused : null;
  const armsPaused = !!pauseOn && (pauseOn.scope ?? 'all') !== 'observer';
  const obsPaused = !!pauseOn && (pauseOn.scope ?? 'all') !== 'arms';
  const armsFrom = armsPaused ? pauseOn.until ?? null : at; // arms run again from here (null: not until resumed)
  const obsFrom = obsPaused ? pauseOn.until ?? null : at;

  // ---- chain check ----
  let chainRes = opts.chain ?? null;
  if (!chainRes && typeof store.verifyAll === 'function') {
    try {
      chainRes = await store.verifyAll({ anchors: opts.anchors, now: at });
    } catch (e) {
      chainRes = { ok: false, problems: [{ kind: 'unreadable', detail: e.message }] };
    }
  }
  const head = typeof store.head === 'function' ? await store.head(STREAM) : null;
  let recordCount = 0;
  let streamCount = 0;
  if (typeof store.streams === 'function') {
    for (const s of await store.streams()) {
      streamCount += 1;
      const h = await store.head(s);
      recordCount += h ? h.seq + 1 : 0;
    }
  }
  const chainOk = !chainRes || chainRes.ok !== false;
  const chain = {
    ok: chainOk,
    checked_at: chainRes ? (chainRes.checked_at ?? at) : null,
    records: recordCount,
    streams: streamCount,
    problems: (chainRes?.problems || []).map((p) => ({ stream: p.stream ?? null, seq: p.seq ?? null, kind: p.kind ?? 'problem', detail: p.detail ?? '', found_at: p.found_at ?? at })),
  };

  // ---- forecast views ----
  const checks = new Map();
  if (inspector && typeof inspector.checkForecast === 'function') {
    for (const v of list) {
      if (!v.original.body.data_used?.length && v.arm !== 'A') continue;
      try {
        checks.set(v.forecast_id, await inspector.checkForecast(v));
      } catch {
        checks.set(v.forecast_id, null);
      }
    }
  }
  const bench = new Map();
  if (typeof opts.benchmarks === 'function') {
    for (const v of list) {
      if (!v.scores) continue;
      try {
        bench.set(v.forecast_id, (await opts.benchmarks(v)) || null);
      } catch {
        bench.set(v.forecast_id, null);
      }
    }
  }

  const forecasts = list.map((v) => forecastView(v, all, checks.get(v.forecast_id), bench.get(v.forecast_id)));

  // ---- stage ----
  let stageInfo = null;
  let planProblem = null;
  if (plan?.start_date) {
    try {
      stageInfo = stageOf(plan, cal, today, forecasts);
      // The last scheduled run has passed (results may still be due).
      if (stageInfo) stageInfo.runs_done = !!stageInfo.end_date && zonedTimeToUtc(stageInfo.end_date, settings.reference_time, tz).toISOString() <= at;
    } catch (e) {
      planProblem = `The plan's days can't be worked out (${e.message}), so no stage or result is shown.`;
    }
  }
  const measureStage = stageInfo ? (stageInfo.name === 'pilot' ? 'pilot' : 'main') : null;

  // ---- pairs ----
  const onTime = (f) => !f.labels.includes('LATE') && !f.labels.includes('ARM_CONTAMINATED');
  const main = (f) => f.status === 'settled' && onTime(f);
  const pairsBy = (rule, stage) => {
    const byKey = new Map();
    for (const f of forecasts) {
      if (!ARMS.includes(f.arm) || !f.outcome_id) continue;
      if (stage && f.stage !== stage) continue;
      const key = `${f.date}|${f.outcome_id}`;
      const e = byKey.get(key) || {};
      if (!e[f.arm] || e[f.arm]._seq > f._seq) e[f.arm] = f;
      byKey.set(key, e);
    }
    const out = [];
    for (const [key, e] of byKey) {
      if (!e.A || !e.B || !rule(e.A) || !rule(e.B) || e.A._settle !== e.B._settle) continue;
      const sa = e.A.scores || e.A.held_score;
      const sb = e.B.scores || e.B.held_score;
      if (!sa || !sb || !isNum(sa.brier) || !isNum(sb.brier)) continue;
      const a = (e.A.scores || e.A.held_score).brier;
      const b = (e.B.scores || e.B.held_score).brier;
      out.push({ date: key.split('|')[0], subject: e.A.subject, outcome_id: e.A.outcome_id, fa: e.A, fb: e.B, a, b, diff: a - b });
    }
    return out.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : x.subject < y.subject ? -1 : x.subject > y.subject ? 1 : 0));
  };
  const pilotPairs = stageInfo ? pairsBy(main, 'pilot') : [];
  const mainPairs = stageInfo ? pairsBy(main, 'main') : [];
  const allMeasure = measureStage === 'pilot' ? pilotPairs : mainPairs;
  const pairDays = Array.from(new Set(allMeasure.map((p) => p.date))).sort();

  // ---- runs ----
  const runRows = (await ledger.runs()).map((r) => runRow(r, forecasts));
  const failedRunDays = new Set(runRows.filter((r) => r.status === 'failed').map((r) => r.date));
  const gapDays = !plan || !stageInfo ? [] : stageDays(plan, cal, measureStage, today).filter((d) => !pairDays.includes(d) && (failedRunDays.has(d) || forecasts.some((f) => f.date === d && ['settled', 'disputed', 'closed'].includes(f.status))));

  // ---- counts and summary ----
  const counts = countsOf(forecasts, runRows, at, armsPaused);
  const byArm = {};
  for (const arm of ARMS) {
    const s = forecasts.filter((f) => f.arm === arm && f.status === 'settled' && onTime(f));
    byArm[arm] = { n: s.length, brier: chainOk ? r4(mean(s.map((f) => f.scores.brier))) : null, abs_move_err: chainOk ? r2(mean(s.map((f) => f.scores.abs_move_err).filter(isNum))) : null };
  }
  const warnings = [];
  if (planProblem) warnings.push(planProblem);
  if (counts.waiting) warnings.push(`${counts.waiting} forecast${counts.waiting === 1 ? ' is' : 's are'} past their close with no result yet. Missing results could skew the comparison.`);
  if (counts.disputed) warnings.push(`${counts.disputed} forecast${counts.disputed === 1 ? ' is' : 's are'} held out while a dispute is open.`);
  if (counts.revised) warnings.push(`${counts.revised} forecast${counts.revised === 1 ? ' was' : 's were'} settled again after a correction; the numbers use the corrected results.`);
  // On hold: no result leaves core (the same rule as report-format.js holdView).
  const hold = (x) => (chainOk ? x : null);
  const summary = {
    diff: hold({ ...clustered(mainPairs, { minDays: 2 }), needed: plan?.sample_size ?? null, stage: 'main' }),
    pilot: hold({ ...clustered(pilotPairs, { minDays: 2 }), stage: 'pilot' }),
    byArm: chainOk ? byArm : null,
    counts,
    on_hold: !chainOk,
    warnings,
  };
  if (!stageInfo) {
    const settled = forecasts.filter((f) => f.status === 'settled' && f.scores);
    summary.simple = { n: forecasts.length, settled: settled.length, brier: chainOk ? r4(mean(settled.map((f) => f.scores.brier))) : null };
  }

  // ---- experiment ----
  const experiment = stageInfo ? experimentOf({ plan, settings, stageInfo, measureStage, forecasts, allMeasure, pairsBy, main, onTime, pairDays, gapDays, instruments, chainOk, cal }) : null;

  // ---- explore ----
  let explore = null;
  if (stageInfo) {
    if (!chainOk) explore = { scope: measureStage, on_hold: true, instruments_planned: instruments.slice() };
    else {
      try {
        const { buildExplore } = await import('./explore.js');
        explore = buildExplore({
          scope: measureStage,
          pairs: allMeasure,
          forecasts: forecasts.filter((f) => f.stage === measureStage),
          runs: runRows.filter((r) => stageOfDate(plan, cal, r.date) === measureStage).map((r) => ({ id: r.id, arm: r.arm, date: r.date, spend: r.spend ?? 0 })),
          clustered,
          instruments,
          gapDays,
          options: opts.explore || {},
        });
      } catch (e) {
        explore = { scope: measureStage, pairs: allMeasure.length, days: pairDays.length, instruments_planned: instruments.slice(), unavailable: true, error: e instanceof RangeError ? e.message : `explore views are not available (${e.message})` };
      }
    }
  }

  // ---- runs, months, today ----
  const listRows = runRows.slice().sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.arm < b.arm ? -1 : a.arm > b.arm ? 1 : 0));
  const months = monthsOf(runRows, settings, cal, today, stageInfo, { at, armsFrom, tz });
  const ym = today.slice(0, 7);
  const todayRuns = listRows.filter((r) => r.date === today);
  const started = !plan || !plan.start_date ? today : plan.start_date;
  const finished = stageInfo?.name === 'complete';
  let nextRun = null;
  if (armsFrom && !finished) {
    // Past the calendar's coverage there is no next run to show (not an error).
    try {
      const from = armsFrom > at ? armsFrom : at;
      const fromDay = zonedDate(from, tz);
      let d = cal.isTradingDay(fromDay) ? fromDay : cal.nextTradingDay(fromDay);
      if (zonedTimeToUtc(d, settings.reference_time, tz).toISOString() <= from) d = cal.nextTradingDay(d);
      if (d < started) d = cal.isTradingDay(started) ? started : cal.nextTradingDay(started);
      if (!stageInfo?.end_date || d <= stageInfo.end_date) nextRun = zonedTimeToUtc(d, settings.reference_time, tz).toISOString();
    } catch {
      nextRun = null;
    }
  }
  const todayBlock = {
    date: today,
    trading: (() => {
      try {
        return cal.isTradingDay(today);
      } catch {
        return null; // past the calendar's coverage
      }
    })(),
    runs: todayRuns,
    spend: { day: r2(todayRuns.reduce((s, r) => s + (r.spend ?? 0), 0)), cap_day: settings.caps?.day_usd ?? null, cap_run: settings.caps?.run_usd ?? null },
    due_today: forecasts.filter((f) => f.horizon_date === today && f.status === 'open').length,
    next_run: nextRun,
  };

  // ---- observer and data checks ----
  const data = await dataOf({ inspector, forecasts, checks, tz, at, opts, start: plan?.start_date ?? null });
  const slots = (opts.observerSlots || []).slice().sort();
  const nextAt = (times, from) => {
    try {
      return nextAtRaw(times, from);
    } catch {
      return null;
    }
  };
  const nextAtRaw = (times, from) => {
    if (!times.length) return null;
    let d = cal.isTradingDay(zonedDate(from, tz)) ? zonedDate(from, tz) : cal.nextTradingDay(zonedDate(from, tz));
    for (let n = 0; n < 10; n++, d = cal.nextTradingDay(d)) {
      for (const t of times) {
        const iso = zonedTimeToUtc(d, t, tz).toISOString();
        if (iso > from) return iso;
      }
    }
    return null;
  };
  const schedule = finished
    ? null
    : {
        arms: nextRun,
        observer: obsFrom ? nextAt(slots, obsFrom > at ? obsFrom : at) : null,
        settlement: settings.settle_time ? nextAt([settings.settle_time], at) : null,
        observer_today: cal.isTradingDay(today) && obsFrom ? slots.map((t) => zonedTimeToUtc(today, t, tz).toISOString()).filter((t) => t > at && t >= obsFrom) : [],
        note: 'Pausing never stops the settlement job: forecasts already saved still settle.',
      };

  // ---- pause ----
  let paused = null;
  if (pauseOn) {
    const p = pauseOn;
    const missed = [];
    const scope = p.scope || 'all';
    if (p.at) {
      for (let d = zonedDate(p.at, tz), n = 0; d <= today && n < 400; d = addDays(d, 1), n++) {
        if (!cal.isTradingDay(d)) continue;
        if (scope !== 'observer') {
          const t = zonedTimeToUtc(d, settings.reference_time, tz).toISOString();
          if (t > p.at && t <= at) missed.push({ job: 'Arm A and Arm B', at: t });
        }
        if (scope !== 'arms') {
          for (const s of slots) {
            const t = zonedTimeToUtc(d, s, tz).toISOString();
            if (t > p.at && t <= at) missed.push({ job: 'the observer', at: t });
          }
        }
      }
    }
    paused = { by: p.by, at: p.at ?? null, reason: p.reason ?? null, scope, until: p.until ?? null, missed: missed.sort((x, y) => (x.at < y.at ? -1 : 1)) };
  }

  // ---- attention ----
  const attention = attentionOf({ all, forecasts, runRows, chain, paused, data, today, at, stageInfo, plan, cal, instruments, tz });

  // ---- settings log and reviews ----
  const { log: settingsLog } = settingsLogOf(st, ledger.config);
  const reviews = st.reviews.map((r) => ({ id: `${STREAM}#${r.seq}`, kind: r.body.kind, target: r.body.target, note: r.body.note, by: who(r.writer), at: r.written_at }));

  const project = {
    id: opts.project?.id ?? settings.project ?? 'project',
    name: opts.project?.name ?? settings.project ?? 'Project',
    kind: opts.project?.kind ?? (plan ? 'experiment' : 'simple'),
    data_repo: opts.project?.data_repo ?? null,
    release: opts.project?.release ?? null,
    timezone: opts.project?.timezone ?? tz,
    ...(opts.project?.tested ? { tested: opts.project.tested } : {}),
    arms: opts.project?.arms ?? Object.fromEntries(ARMS.map((a) => [a, settings.arms?.[a]?.label ?? null])),
  };

  const toolsByRun = new Map(runRows.map((r) => [r.id, r.tools]));
  for (const f of forecasts) {
    delete f._seq;
    delete f._settle;
    f.tools = toolsByRun.get(f.run_id) ?? [];
    // On hold: no scores or option results leave core while the chain check fails.
    if (!chainOk) {
      f.on_hold = true;
      f.scores = null;
      f.held_score = null;
      if (f.option) f.option = { ...f.option, value_at_expiry: null, result: null };
    }
  }

  return {
    format: 'dashboard.snapshot',
    version: 1,
    demo: !!opts.demo,
    ...(opts.stale ? { stale: opts.stale } : {}),
    rev: all.rev ?? (head ? `${head.seq}-${String(head.fingerprint).slice(-16)}` : '0'),
    generated_at: at,
    now: at,
    project,
    projects: opts.projects ?? [{ id: project.id, name: project.name, kind: project.kind }],
    user: opts.user ?? null,
    identity: opts.identity ?? null,
    paused,
    chain,
    stage: stageInfo,
    summary,
    schedule,
    today: todayBlock,
    attention,
    forecasts,
    experiment,
    explore,
    data,
    runs: {
      list: listRows,
      month: months.find((m) => m.ym === ym) || emptyMonth(ym, settings, cal),
      months,
      observer: data.observer,
    },
    settings: { ...dashboardSettings(settings, ledger.config), keys: (opts.keys || []).map((k) => ({ ...k })) },
    settings_log: settingsLog,
    reviews,
  };
}

// ---- forecasts -------------------------------------------------------------------

function forecastView(v, all, check, bench) {
  const f = all.flat(v);
  const b = v.original.body;
  const latest = v.latest.body;
  const answers = check?.answers || [];
  const worst = WORST.find((a) => answers.some((x) => x.answer === a)) || null;
  const s = v.settlement;
  let scores = null;
  if (v.scores) {
    const y = v.scores.y;
    const hp = bench?.history?.p ?? null;
    const op = bench?.options?.p ?? null;
    const cp = bench?.coin_flip?.p ?? 0.5;
    scores = {
      brier: v.scores.brier,
      y,
      coin: isNum(cp) ? r4((cp - y) ** 2) : null,
      history: isNum(hp) ? r4((hp - y) ** 2) : null,
      options: isNum(op) ? r4((op - y) ** 2) : null,
      history_p: hp,
      options_p: op,
      actual_move: v.scores.actual_move,
      move_err: v.scores.move_error,
      abs_move_err: v.scores.abs_move_error,
      move_error: v.scores.move_error,
      abs_move_error: v.scores.abs_move_error,
      option_result: v.scores.option_result,
      counted: v.counted,
    };
  }
  const option = b.market?.option
    ? {
        ...b.market.option,
        entry: b.market.option.entry_price ?? null,
        value_at_expiry: v.scores?.option_result?.per_share != null && v.status === 'settled' ? v.scores.option_result.value_at_expiry ?? null : null,
        result: v.status === 'settled' ? v.scores?.option_result?.per_share ?? null : null,
      }
    : null;
  const used = (b.data_used || []).map((d, i) => {
    const a = answers.filter((x) => x.entry === i);
    const ans = WORST.find((w) => a.some((x) => x.answer === w)) || (a.some((x) => x.answer === 'LIVE') ? 'LIVE' : a.length ? a[0].answer : null);
    const first = a.find((x) => x.answer === ans) || a[0] || null;
    return {
      kind: d.kind,
      tool: d.tool ?? null,
      url: d.url ?? null,
      via: d.kind === 'web' ? d.via ?? 'fetch' : null,
      title: d.title ?? null,
      query: d.query ?? null,
      args: d.args ?? null,
      fingerprint: d.response_fingerprint ?? null,
      at: d.observed_at ?? d.read_at ?? d.retrieved_at ?? null,
      path: d.cited?.[0]?.path ?? null,
      cited: d.cited?.[0]?.value ?? null,
      cited_all: d.cited ?? [],
      served: first && 'served' in first ? first.served : d.cited?.[0]?.value ?? null,
      answer: ans,
      reason: first?.reason ?? null,
      evidence: first?.evidence ?? null,
    };
  });
  const settlementOut = s ? { id: s.settlement_id, close: s.value, y: s.y, actual_move: s.actual_move, settled_at: s.written_at, source: s.source, automatic: s.automatic, by: who(s.writer), evidence: evidenceText(s.evidence), evidence_record: s.evidence ?? null, source_time: s.source_time ?? null } : null;
  return {
    ...f,
    _seq: v.original.seq,
    _settle: canonicalize(b.settle),
    version: latest.version,
    author: who(v.original.writer),
    question: latest.question ?? b.question ?? null,
    reasoning: latest.reasoning ?? null,
    p: b.p,
    latest_p: latest.p,
    option,
    check: worst,
    due_label: null,
    waiting_reason: v.waiting_reason,
    settlement: settlementOut,
    settlements: v.settlements.map((x, i) => ({ id: x.settlement_id, value: x.value, close: x.value, y: x.y, at: x.written_at, source: x.source, automatic: x.automatic, by: who(x.writer), evidence: evidenceText(x.evidence), revised: i < v.settlements.length - 1 })),
    scores: v.status === 'settled' ? scores : null,
    held_score: v.status === 'disputed' ? scores : null,
    data_used: used,
    pages: used.filter((u) => u.kind === 'web' && u.url).map((u) => ({ url: u.url, at: u.at, via: u.via, title: u.title })),
    versions: v.versions.map((r, i) => ({ version: r.body.version, saved_at: r.written_at, author: who(r.writer), p: r.body.p, call: r.body.market?.call ?? null, move: r.body.market?.predicted_move_pct ?? null, change_reason: r.body.change_reason ?? null, fingerprint: r.fingerprint, seq: r.seq, counts: i === 0, late: Date.parse(r.written_at) > Date.parse(v.window_end) })),
    dispute: v.dispute ? disputeView(v.dispute) : v.disputes.length ? disputeView(v.disputes[v.disputes.length - 1]) : null,
    closure: v.closure ? { ...v.closure, by: who(v.closure.by) } : null,
    seq: v.original.seq,
    prev_fingerprint: v.original.prev ?? null,
  };
}

function disputeView(d) {
  const r = d.resolution;
  return { ...d, id: d.dispute_id, opened_at: d.at, by: who(d.by), evidence: evidenceText(d.evidence), open: !r, resolved_at: r?.at ?? null, resolved_by: r ? who(r.by) : null, rejected: r?.outcome === 'rejected', resolution: r ? r.reason ?? (r.outcome === 'settled' ? 'settled with a corrected close' : 'rejected') : null, resolution_record: r ? { ...r, by: who(r.by) } : null };
}

/** Evidence as a short text for the pages: a string as it is, an object by its link or source. */
function evidenceText(ev) {
  if (ev === null || ev === undefined) return null;
  if (typeof ev === 'string') return ev;
  if (typeof ev === 'object') {
    const parts = [ev.url, ev.source, ev.text_blob ? `saved text ${String(ev.text_blob).slice(0, 19)}` : null, ev.stored_as_blob ? `saved as ${String(ev.stored_as_blob).slice(0, 19)}` : null].filter((x) => typeof x === 'string' && x);
    return parts.length ? parts.join(' · ') : JSON.stringify(ev).slice(0, 200);
  }
  return String(ev);
}

// ---- stage -----------------------------------------------------------------------

function dayNumber(plan, cal, date) {
  return (cal.isTradingDay(plan.start_date) ? 1 : 0) + cal.tradingDaysBetween(plan.start_date, date);
}
function nthTradingDay(plan, cal, n) {
  // The n-th trading day of the plan (1 = the first).
  const first = cal.isTradingDay(plan.start_date) ? plan.start_date : cal.nextTradingDay(plan.start_date);
  return n <= 1 ? first : cal.addTradingDays(first, n - 1);
}
function stageOfDate(plan, cal, date) {
  if (!plan?.start_date || date < plan.start_date) return 'before';
  const n = dayNumber(plan, cal, date);
  const pilot = plan.pilot_days ?? 0;
  if (n <= pilot) return 'pilot';
  if (plan.main_days == null || n <= pilot + plan.main_days) return 'main';
  return 'after';
}

function stageOf(plan, cal, today, forecasts) {
  if (!plan.start_date) return null;
  const pilot = plan.pilot_days ?? 0;
  const mainDays = plan.main_days ?? null;
  const n = today < plan.start_date ? 0 : dayNumber(plan, cal, today);
  const mainStart = nthTradingDay(plan, cal, pilot + 1);
  const endDate = mainDays == null ? null : nthTradingDay(plan, cal, pilot + mainDays);
  const unsettledMain = forecasts.some((f) => f.stage === 'main' && (f.status === 'open' || f.status === 'waiting' || f.status === 'disputed'));
  let name;
  if (mainDays != null && n > pilot + mainDays && !unsettledMain) name = 'complete';
  else if (n > pilot) name = 'main';
  else name = 'pilot';
  const day = name === 'pilot' ? n : name === 'main' ? Math.min(n - pilot, mainDays ?? Infinity) : mainDays;
  return { name, day, days: name === 'pilot' ? pilot : mainDays, pilot_days: pilot, main_days: mainDays, main_start: mainStart, end_date: endDate, pilot_end: pilot ? nthTradingDay(plan, cal, pilot) : null, start_date: plan.start_date };
}

/** Trading days of a stage up to today. */
function stageDays(plan, cal, stage, today) {
  const out = [];
  const pilot = plan.pilot_days ?? 0;
  const from = stage === 'pilot' ? 1 : pilot + 1;
  const to = stage === 'pilot' ? pilot : plan.main_days == null ? Infinity : pilot + plan.main_days;
  for (let n = from; n <= to && n < 5000; n++) {
    const d = nthTradingDay(plan, cal, n);
    if (d > today) break;
    out.push(d);
  }
  return out;
}

// ---- runs ------------------------------------------------------------------------

function runRow(r, forecasts) {
  const expected = r.expected ?? 0;
  const mine = forecasts.filter((f) => f.run_id === r.run_id);
  let status;
  if (r.status === 'running') status = 'running';
  else if (r.status === 'failed') status = 'failed';
  else if (r.end_status === 'cap' || r.end_status === 'partial') status = r.end_status;
  else if (expected && mine.length < expected) status = 'partial';
  else status = 'ok';
  const log = [`${r.started_at.slice(11, 19)}Z  started${r.model ? ` (${r.model})` : ''}`];
  if (r.ended_at) log.push(`${r.ended_at.slice(11, 19)}Z  ${r.status === 'failed' ? `failed: ${r.error ?? 'no message saved'}` : `finished (${r.end_status})`}${isNum(r.spend_usd) ? `, $${r.spend_usd.toFixed(2)}` : ''}`);
  return {
    id: r.run_id,
    run_id: r.run_id,
    arm: r.arm,
    date: r.date,
    status,
    trigger: r.trigger ?? null,
    model: r.model ?? null,
    cap: r.cap_usd ?? null,
    spend: r.spend_usd ?? (r.status === 'running' ? r.cap_usd ?? null : null),
    spend_final: r.status !== 'running',
    started_at: r.started_at,
    finished_at: r.ended_at,
    error: r.error ?? null,
    tools: r.tools ?? [],
    saved: mine.length,
    expected: expected || null,
    day_cap: r.day_cap_usd ?? null,
    late: mine.filter((f) => f.labels.includes('LATE')).length,
    contaminated: mine.filter((f) => f.labels.includes('ARM_CONTAMINATED')).length,
    contaminated_run: !!r.contaminated,
    log,
    seq: r.seq,
    fingerprint: r.fingerprint,
  };
}

function monthLabel(ym) {
  return new Date(`${ym}-15T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}
function tradingInMonth(cal, ym) {
  let n = 0;
  for (let d = `${ym}-01`; d.startsWith(ym); d = addDays(d, 1)) if (cal.isTradingDay(d)) n++;
  return n;
}
function emptyMonth(ym, settings, cal) {
  return { ym, label: monthLabel(ym), spend: 0, trading_days: tradingInMonth(cal, ym), days_so_far: 0, days_left: null, day_cap: settings.caps?.day_usd ?? null, days: [], cap_month: null, allowed_so_far: 0, pace: null, finished: false, near_cap: [] };
}

function monthsOf(runRows, settings, cal, today, stageInfo, { at, armsFrom, tz }) {
  const dayCap = settings.caps?.day_usd ?? null;
  const yms = Array.from(new Set(runRows.map((r) => r.date.slice(0, 7)).concat([today.slice(0, 7)]))).sort().reverse();
  return yms.map((ym) => {
    const rows = runRows.filter((r) => r.date.startsWith(ym));
    const dates = Array.from(new Set(rows.map((r) => r.date))).sort();
    const days = dates.map((d) => {
      const a = rows.filter((r) => r.date === d && r.arm === 'A');
      const b = rows.filter((r) => r.date === d && r.arm === 'B');
      const sum = (xs) => r2(xs.reduce((t, r) => t + (r.spend ?? 0), 0));
      const cap = [...a, ...b][0]?.day_cap ?? dayCap;
      return { date: d, A: sum(a), B: sum(b), cap, A_cap: a[0]?.cap ?? settings.caps?.run_usd ?? null, B_cap: b[0]?.cap ?? settings.caps?.run_usd ?? null };
    });
    const spent = r2(days.reduce((t, d) => t + d.A + d.B, 0));
    const lastRun = dates.length ? dates[dates.length - 1] : '';
    const end = stageInfo?.end_date ?? null;
    const startDate = stageInfo?.start_date ?? null;
    let left = 0;
    if (ym >= today.slice(0, 7) && stageInfo?.name !== 'complete' && armsFrom) {
      for (let d = `${ym}-01`; d.startsWith(ym); d = addDays(d, 1)) {
        if (!cal.isTradingDay(d) || d <= lastRun || d < today || (startDate && d < startDate) || (end && d > end)) continue;
        // A day counts while its run time is still ahead (and after any pause ends).
        const t = zonedTimeToUtc(d, settings.reference_time, tz).toISOString();
        if (t <= at || t < armsFrom) continue;
        left++;
      }
    }
    const finished = ym < today.slice(0, 7) || !left;
    return {
      ym,
      label: monthLabel(ym),
      spend: spent,
      trading_days: tradingInMonth(cal, ym),
      days_so_far: days.length,
      days_left: left,
      day_cap: dayCap,
      days,
      cap_month: dayCap == null ? null : r2(spent + left * dayCap),
      allowed_so_far: days.some((d) => d.cap == null) ? null : r2(days.reduce((t, d) => t + d.cap, 0)),
      pace: days.length && left ? r2((spent / days.length) * (days.length + left)) : null,
      finished,
      near_cap: days.flatMap((d) => [['A', d.A, d.A_cap], ['B', d.B, d.B_cap]].filter(([, v, c]) => isNum(c) && v >= 0.9 * c).map(([arm, v, c]) => ({ date: d.date, arm, spend: v, cap: c }))),
    };
  });
}

// ---- counts ----------------------------------------------------------------------

function countsOf(forecasts, runRows, at, armsPaused) {
  const n = (pred) => forecasts.filter(pred).length;
  const by = (s) => runRows.filter((r) => r.status === s).length;
  const missingForecasts = runRows.reduce((t, r) => t + (r.status === 'failed' ? r.expected || 0 : r.status === 'cap' || r.status === 'partial' ? Math.max(0, (r.expected || 0) - r.saved) : 0), 0);
  return {
    total: forecasts.length,
    due: n((f) => Date.parse(f.horizon_end) <= Date.parse(at)),
    open: n((f) => f.status === 'open'),
    settled: n((f) => f.status === 'settled'),
    waiting: n((f) => f.status === 'waiting'),
    disputed: n((f) => f.status === 'disputed'),
    closed: n((f) => f.status === 'closed'),
    late: n((f) => f.labels.includes('LATE')),
    contaminated: n((f) => f.labels.includes('ARM_CONTAMINATED')),
    revised: n((f) => f.labels.includes('REVISED')),
    conflict: n((f) => f.check === 'CONFLICT'),
    missing_runs: by('failed'),
    missing_by: { failed: by('failed'), cap: by('cap'), partial: by('partial'), paused: armsPaused ? 1 : 0 },
    by_stage: { pilot: n((f) => f.stage === 'pilot'), main: n((f) => f.stage === 'main') },
    missing_forecasts: missingForecasts,
  };
}

// ---- experiment ------------------------------------------------------------------

function experimentOf({ plan, settings, stageInfo, measureStage, forecasts, allMeasure, pairsBy, main, onTime, pairDays, gapDays, instruments, chainOk, cal }) {
  const horizon = settings.horizon_trading_days;
  const planView = {
    ...plan,
    saved_by: who(plan.saved_by),
    versions: (plan.versions || []).map((x) => ({ ...x, saved_by: who(x.saved_by) })),
    instruments: instruments.slice(),
    reference_time: `${settings.reference_time} ${settings.timezone}`,
    horizon: `${horizon} trading day${horizon === 1 ? '' : 's'}`,
    commit_window: `${settings.commit_window_minutes} minutes`,
    measure: plan.measure ?? 'Average difference in Brier score, Arm A minus Arm B, on matched forecasts (same subject and day) that are settled, on time and not contaminated. Main-experiment days only.',
    other_measures: plan.other_measures ?? ['Each arm against coin flip, history and the options market', 'Size-of-move error (percentage points)', 'Option result per share for named options', 'Calibration by probability band'],
    stop_rule: plan.stop_rule ?? (stageInfo?.main_days ? `The main experiment ends after ${stageInfo.main_days} trading days whatever the result. Looks before then are for information only.` : null),
    main_start: stageInfo?.main_start ?? null,
    end_date: stageInfo?.end_date ?? null,
    pilot_end: stageInfo?.pilot_end ?? null,
  };
  if (!chainOk) {
    return { plan: planView, on_hold: true, series: [], gaps: gapDays, calibration: null, by_instrument: [], benchmarks: null, no_action: null, move: null, options: null, sensitivity: [], measure_stage: measureStage };
  }
  const series = pairDays.map((d) => {
    const upto = allMeasure.filter((p) => p.date <= d);
    const hist = upto.map((p) => p.fa.scores?.history).filter(isNum);
    const opt = upto.map((p) => p.fa.scores?.options).filter(isNum);
    return { date: d, pairs: upto.length, A: r4(mean(upto.map((p) => p.a))), B: r4(mean(upto.map((p) => p.b))), coin: 0.25, history: hist.length === upto.length ? r4(mean(hist)) : null, options: opt.length === upto.length ? r4(mean(opt)) : null };
  });
  const calibration = {};
  for (const arm of ARMS) {
    const s = allMeasure.map((p) => (arm === 'A' ? p.fa : p.fb));
    calibration[arm] = BINS.map(([lo, hi]) => {
      const inBin = s.filter((f) => f.p >= lo && f.p < hi);
      return { lo, hi: Math.min(hi, 1), n: inBin.length, mean_p: inBin.length ? r4(mean(inBin.map((f) => f.p))) : null, freq: inBin.length ? r4(mean(inBin.map((f) => f.settlement.y))) : null };
    });
  }
  const meanOr = (xs) => (xs.length && xs.every(isNum) ? r4(mean(xs)) : null);
  const settledIn = (arm) => forecasts.filter((f) => f.arm === arm && f.status === 'settled' && onTime(f) && f.stage === measureStage);
  const benchmarks = {
    matched: { n: allMeasure.length, A: r4(mean(allMeasure.map((p) => p.a))), B: r4(mean(allMeasure.map((p) => p.b))), history: meanOr(allMeasure.map((p) => p.fa.scores?.history)), options: meanOr(allMeasure.map((p) => p.fa.scores?.options)), coin: 0.25 },
    all: ARMS.map((arm) => {
      const s = settledIn(arm);
      return { arm, n: s.length, brier: r4(mean(s.map((f) => f.scores.brier))), history: meanOr(s.map((f) => f.scores.history)), options: meanOr(s.map((f) => f.scores.options)) };
    }),
  };
  const subjects = instruments.concat(Array.from(new Set(allMeasure.map((p) => p.subject))).filter((x) => !instruments.includes(x)).sort());
  const by_instrument = subjects.map((s) => {
    const ps = allMeasure.filter((p) => p.subject === s);
    return { subject: s, pairs: ps.length, A: ps.length ? r4(mean(ps.map((p) => p.a))) : null, B: ps.length ? r4(mean(ps.map((p) => p.b))) : null, diff: ps.length ? r4(mean(ps.map((p) => p.diff))) : null };
  });
  const matchedOf = (arm) => allMeasure.map((p) => (arm === 'A' ? p.fa : p.fb));
  const no_action = {};
  for (const arm of ARMS) {
    const s = matchedOf(arm).filter((f) => f.call === 'NO_ACTION');
    no_action[arm] = { n: s.length, of: allMeasure.length, call_right: s.filter((f) => f.settlement.y === 1).length, put_right: s.filter((f) => f.settlement.y === 0).length };
  }
  const move = {};
  for (const arm of ARMS) {
    const xs = matchedOf(arm).map((f) => f.scores?.abs_move_err).filter(isNum);
    move[arm] = xs.length ? r2(mean(xs)) : null;
  }
  const opts = matchedOf('A').concat(matchedOf('B')).filter((f) => f.option && isNum(f.option.result));
  const options = { n: opts.length, mean_result: opts.length ? r2(mean(opts.map((f) => f.option.result))) : null, right_direction_but_lost: opts.filter((f) => f.settlement.y === (f.option.right === 'call' ? 1 : 0) && f.option.result < 0).length };
  const conflictFree = (f) => main(f) && f.check !== 'CONFLICT';
  const sensitivity = [
    ['Main result (on time, not contaminated, not disputed)', main],
    ['Including late forecasts', (f) => f.status === 'settled' && !f.labels.includes('ARM_CONTAMINATED')],
    ['Including late and contaminated', (f) => f.status === 'settled'],
    ['Including disputed (their held scores)', (f) => (f.status === 'settled' || f.status === 'disputed') && onTime(f)],
    ['Leaving out forecasts with a data conflict', conflictFree],
  ].map(([label, rule]) => ({ label, ...clustered(pairsBy(rule, measureStage), { minDays: 2 }) }));
  const finished = stageInfo?.name === 'complete';
  for (const r of sensitivity.slice(1)) if (r.pairs === sensitivity[0].pairs && r.mean === sensitivity[0].mean) r.note = finished ? 'Same pairs as the main result' : 'Same pairs as the main result so far';
  return { plan: planView, series, gaps: gapDays, calibration, by_instrument, benchmarks, no_action, move, options, sensitivity, measure_stage: measureStage };
}

// ---- data checks -----------------------------------------------------------------

async function dataOf({ inspector, forecasts, checks, tz, at, opts, start }) {
  const checkCounts = { VERIFIED: 0, ABSENT: 0, UNKNOWN: 0, CONFLICT: 0, LIVE: 0, NOT_RECORDED: 0 };
  const checkRows = [];
  for (const f of forecasts) {
    for (const u of f.data_used) {
      if (!u.answer) continue;
      checkCounts[u.answer] = (checkCounts[u.answer] || 0) + 1;
      if (u.answer !== 'VERIFIED' && u.answer !== 'LIVE') checkRows.push({ forecast_id: f.id, subject: f.subject, date: f.date, tool: u.tool ?? u.url ?? u.query, cited: u.cited, served: u.served, answer: u.answer, reason: u.reason, evidence: u.evidence });
    }
  }
  checkRows.sort((a, b) => (a.answer === 'CONFLICT' ? 0 : 1) - (b.answer === 'CONFLICT' ? 0 : 1) || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0) || (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0));
  const armA = forecasts.filter((f) => f.arm === 'A');
  const sum = { scheduled: 0, due: 0, ok: 0, partial: 0, failed: 0, missed: 0, pending: 0, rate: null, rate_rule: 'rounded down to 0.1%', from: start, missed_known: false };
  let coverage = [];
  let observations = [];
  let truncated = false;
  const today = zonedDate(at, tz);
  const observer = { runs_today: 0, runs_total: 0, spend: 0 };
  if (inspector && typeof inspector.listObservations === 'function') {
    const obs = await inspector.listObservations({});
    const days = new Map();
    const runsAll = new Set();
    const runsToday = new Set();
    for (const o of obs) {
      const d = zonedDate(o.observed_at, tz);
      runsAll.add(o.run_id);
      if (d === today) runsToday.add(o.run_id);
      const kinds = days.get(d) || {};
      const k = kinds[o.kind || o.tool] || { scheduled: 0, ok: 0, partial: 0, failed: 0, missed: 0, pending: 0 };
      k.scheduled += 1;
      if (o.status in k) k[o.status] += 1;
      kinds[o.kind || o.tool] = k;
      days.set(d, kinds);
      if (!start || d >= start) {
        sum.scheduled += 1;
        if (o.status in sum) sum[o.status] += 1;
      }
    }
    sum.due = sum.scheduled - sum.pending;
    sum.rate = sum.due ? Math.floor((sum.ok / sum.due) * 1000) / 1000 : null;
    coverage = [...days.keys()].sort().map((d) => ({ date: d, kinds: days.get(d) }));
    const sorted = obs.slice().sort((a, b) => b.seq - a.seq);
    truncated = sorted.length > MAX_OBSERVATIONS;
    observations = sorted.slice(0, MAX_OBSERVATIONS).map((o) => ({ id: o.run_id, seq: o.seq, fingerprint: o.fingerprint, day: zonedDate(o.observed_at, tz), slot: o.slot ?? null, tool: o.tool, subject: o.subject ?? null, kind: o.kind ?? null, status: o.status, error: o.error ?? null, observed_at: o.observed_at, as_of: o.as_of ?? null, response: o.response_blob ?? null, missing: o.missing ?? [] }));
    observer.runs_today = runsToday.size;
    observer.runs_total = runsAll.size;
  }
  return {
    summary: sum,
    arm_a: { forecasts: armA.length, clean: armA.filter((f) => !f.check).length },
    checks: checkCounts,
    check_rows: checkRows,
    coverage,
    observations,
    observations_truncated: truncated,
    observation_days: Array.from(new Set(observations.map((o) => o.day))).sort().reverse(),
    first_observation: observations.length ? observations[observations.length - 1].observed_at : null,
    slots: opts.slotsText ?? (opts.observerSlots?.length ? `${opts.observerSlots.join(', ')} (${tz})` : null),
    observer,
  };
}

// ---- attention -------------------------------------------------------------------

const REVIEW_KIND = { run_failed: 'run_failed', run_cap: 'run_failed', run_partial: 'run_failed', conflict: 'conflict', late: 'late', failed_obs: 'failed_obs', contaminated: 'contaminated', unknown: 'unknown' };

function attentionOf({ all, forecasts, runRows, chain, paused, data, today, at, stageInfo, plan, cal, tz }) {
  const st = all.st;
  const att = [];
  let recentFrom = today;
  try {
    for (let i = 0; i < 5; i++) recentFrom = cal.prevTradingDay(recentFrom);
  } catch {
    recentFrom = addDays(today, -7);
  }
  if (!chain.ok) {
    const p = chain.problems[0] || { kind: 'problem', detail: '' };
    att.push({ level: 'bad', kind: 'chain_break', title: `Chain check failed${p.stream ? `: ${p.stream} record ${p.seq ?? '?'} is ${p.kind}` : `: ${p.kind}`}`, detail: `${p.detail} Results are on hold until it's restored.`, href: '#/recovery', action: 'How to restore', at: p.found_at ?? at });
  }
  if (paused) att.push({ level: 'warn', kind: 'paused', title: 'Scheduled runs are paused', detail: `Paused by ${paused.by}${paused.until ? ` until ${when(paused.until, tz)}` : ', with no end time'}. Each trading day while paused is missing for ${paused.scope === 'observer' ? 'the observer' : paused.scope === 'arms' ? 'both arms' : 'both arms and the observer'}.`, href: '#/settings?section=runs', action: 'Resume runs', at: paused.at ?? at });
  for (const r of runRows.filter((x) => ['failed', 'cap', 'partial'].includes(x.status) && x.date >= recentFrom)) {
    const missing = r.expected ? Math.max(0, r.expected - r.saved) : null;
    const title = r.status === 'failed' ? `Arm ${r.arm} run failed on ${r.date}` : r.status === 'cap' ? `Arm ${r.arm} stopped at its cap on ${r.date}` : `Arm ${r.arm} saved ${r.saved}${r.expected ? ` of ${r.expected}` : ''} on ${r.date}`;
    att.push({ level: 'warn', kind: `run_${r.status}`, title, detail: `${missing != null ? `${missing} forecast${missing === 1 ? ' is' : 's are'} missing for Arm ${r.arm}, so their pairs are left out. ` : ''}${r.status === 'cap' ? 'Raise the run cap in Settings if this keeps happening.' : `${r.error ? `The run said: ${r.error}. ` : ''}A missed run can't be redone later. Check the log for the cause, then mark it reviewed.`}`, href: `#/runs?run=${encodeURIComponent(r.id)}`, action: 'Open run', at: r.finished_at ?? r.started_at, target: r.id, date: r.date, records: [{ label: 'run', stream: STREAM, seq: r.seq }] });
  }
  const disputedOutcomes = new Map();
  for (const f of forecasts) if (f.status === 'disputed' && f.dispute && !disputedOutcomes.has(f.outcome_id ?? f.id)) disputedOutcomes.set(f.outcome_id ?? f.id, f);
  for (const [oid, f] of disputedOutcomes) {
    let n = 0;
    try {
      n = cal.tradingDaysBetween(cal.sessionDate(f.dispute.at), today);
    } catch {}
    att.push({ level: 'warn', kind: 'dispute', title: `A result is disputed: ${f.subject} close on ${dayText(f.horizon_date)}`, detail: `Opened by ${who(f.dispute.by)} ${n === 0 ? 'today' : `${n} trading day${n === 1 ? '' : 's'} ago`}. Both arms' forecasts are held out until someone settles it with a corrected close or rejects the dispute.`, href: `#/forecast/${encodeURIComponent(f.id)}`, action: 'Review dispute', at: f.dispute.at, target: oid, date: f.horizon_date, records: f.dispute.seq ? [{ label: 'dispute', stream: STREAM, seq: f.dispute.seq }] : undefined });
  }
  for (const f of forecasts.filter((x) => x.check === 'CONFLICT')) att.push({ level: 'warn', kind: 'conflict', title: `Data conflict: ${f.subject}, Arm ${f.arm}, ${dayText(f.date)}`, detail: "The forecast cites a value that doesn't match the saved response. It still counts, and the sensitivity check shows the result without it. Look at the evidence, then mark it reviewed with what you found.", href: `#/forecast/${encodeURIComponent(f.id)}`, action: 'Open forecast', at: f.saved_at, target: f.id, date: f.date, records: [{ label: 'forecast', stream: STREAM, seq: f.seq }] });
  for (const row of runRows.filter((x) => x.contaminated_run)) {
    const n = row.contaminated;
    att.push({ level: 'warn', kind: 'contaminated', title: `Run ${row.id} (Arm ${row.arm}) used a tool its arm forbids`, detail: `${n} forecast${n === 1 ? ' is' : 's are'} labelled contaminated and left out of the pairs. To stop it happening again, add the site or tool to the arm's block list.`, href: '#/forecasts?label=ARM_CONTAMINATED', action: 'Show them', at: row.started_at, target: row.id, date: row.date, records: [{ label: 'run', stream: STREAM, seq: row.seq }] });
  }
  const waiting = forecasts.filter((f) => f.status === 'waiting');
  if (waiting.length) {
    const outs = Array.from(new Set(waiting.map((f) => f.outcome_id ?? f.id)));
    att.push({ level: 'warn', kind: 'waiting', title: `${outs.length} close${outs.length === 1 ? '' : 's'} past due with no result`, detail: `${outs.join(', ')}. Settle by hand with evidence, or close without a result if it will never come.`, href: '#/forecasts?status=waiting', action: 'Show them', at });
  }
  // An option scored at a later expiry whose close never arrived (the outcome source must supply it).
  const optWaiting = forecasts.filter((f) => !f.on_hold && f.option && typeof f.option.expiry === 'string' && f.option.expiry < today && f.scores?.option_result?.pending === true);
  if (optWaiting.length) {
    const outs = Array.from(new Set(optWaiting.map((f) => `${f.subject}@${f.option.expiry}`)));
    att.push({ level: 'warn', kind: 'waiting', title: `${outs.length} option expiry close${outs.length === 1 ? '' : 's'} missing`, detail: `${outs.join(', ')}. The option result stays pending until the outcome source has that close.`, href: '#/forecasts?status=settled', action: 'Show them', at });
  }

  for (const f of forecasts.filter((x) => x.labels.includes('LATE'))) att.push({ level: 'info', kind: 'late', title: `Late forecast: ${f.subject}, Arm ${f.arm ?? '-'}, ${dayText(f.date)}`, detail: `Saved ${when(f.saved_at, tz)}, after the commit window closed at ${when(f.window_end, tz)}. Recorded and left out of the pairs.`, href: `#/forecast/${encodeURIComponent(f.id)}`, action: 'Open forecast', at: f.saved_at, target: f.id, date: f.date, records: [{ label: 'forecast', stream: STREAM, seq: f.seq }] });
  for (const f of forecasts.filter((x) => x.check === 'UNKNOWN')) att.push({ level: 'info', kind: 'unknown', title: `A value that can't be checked: ${f.subject}, Arm ${f.arm ?? '-'}, ${dayText(f.date)}`, detail: 'The saved response was partial or missing a time, so the cited value is UNKNOWN. It still counts.', href: '#/data?status=problem', action: 'See it', at: f.saved_at, target: f.id, date: f.date, records: [{ label: 'forecast', stream: STREAM, seq: f.seq }] });
  const failedToday = (data.observations || []).filter((o) => o.day === today && o.status === 'failed');
  if (failedToday.length) {
    const runIds = Array.from(new Set(failedToday.map((o) => o.id)));
    att.push({ level: 'info', kind: 'failed_obs', title: `${failedToday.length} observation${failedToday.length === 1 ? '' : 's'} failed today`, detail: `${failedToday.slice(0, 8).map((o) => `${o.subject ?? o.tool}${o.slot ? ` at ${o.slot}` : ''}`).join(', ')}${failedToday.length > 8 ? ' and more' : ''}: ${failedToday[0].error ?? 'no error message'}.`, href: `#/data?day=${today}&status=failed`, action: 'See them', at: failedToday[0].observed_at, target: runIds.join(','), date: today });
  }
  // Reviewed items drop off (shown in Settings); so do pilot items once the main experiment starts.
  const reviewed = new Set(st.reviews.map((x) => `${x.body.kind}:${x.body.target}`));
  for (const a of att) {
    a.target = a.target || a.kind;
    a.key = `${a.kind}:${a.target}`;
    a.review_kind = REVIEW_KIND[a.kind] || null;
    a.reviewable = a.level !== 'bad' && !!a.review_kind;
    if (a.records === undefined) delete a.records;
  }
  const pilotEnd = stageInfo?.pilot_end ?? null;
  const out = att.filter((a) => !(a.reviewable && reviewed.has(`${a.review_kind}:${a.target}`)) && !(stageInfo && stageInfo.name !== 'pilot' && pilotEnd && a.date && a.date <= pilotEnd && a.reviewable));
  out.sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level] || (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return out;
}

// ---- settings log ----------------------------------------------------------------

function settingsLogOf(st, fileConfig) {
  let cur = structuredClone(fileConfig);
  const log = [];
  for (const r of st.settings) {
    for (const [k, v] of Object.entries(r.body.changes)) {
      const from = getPath(cur, k);
      cur = setPath(cur, k, v);
      log.push({ id: `${STREAM}#${r.seq}`, seq: r.seq, at: r.written_at, by: who(r.writer), key: dashboardKey(k), core_key: k, from: from ?? null, to: v, change: describeChange(k, from, v), reason: r.body.reason ?? null });
    }
  }
  for (const p of st.plans) log.push({ id: `${STREAM}#${p.seq}`, seq: p.seq, at: p.written_at, by: who(p.writer), key: 'plan', from: null, to: `v${p.body.version}`, change: `Experiment plan v${p.body.version} saved${p.body.change ? `: ${p.body.change}` : ''}`, reason: null, plan_version: p.body.version });
  log.sort((a, b) => a.seq - b.seq);
  return { log, settings: cur };
}

function describeChange(k, from, to) {
  if (k === 'paused') return to ? `Paused ${to.scope === 'arms' ? 'both arms (the observer keeps running)' : to.scope === 'observer' ? 'the observer only' : 'both arms and the observer'}${to.until ? ` until ${to.until}` : ''}${to.reason ? `: ${to.reason}` : ''}` : 'Resumed scheduled runs';
  return `${k} changed from ${JSON.stringify(from ?? null)} to ${JSON.stringify(to)}`;
}

