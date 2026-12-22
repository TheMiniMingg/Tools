// Text formatting shared by the weekly report, the GitHub Actions run summary
// and the `integrity` command. The dashboard keeps its own copy of the same
// rules in dashboard/public/util.js and pages.js (plain browser code can't
// import this file); tests/ui/report-format.test.js checks the two agree.
//
// Everything here formats numbers it is given. Nothing computes a score: the
// numbers come from the ledger (`buildSnapshot`, `buildReportData`).
// See docs/UI-DATA.md for the shapes.

import { recordPath } from '../shared/index.js';

/** True while the chain check fails: no result of any kind is shown. */
export const onHold = (s) => !!(s && ((s.summary && s.summary.on_hold) || (s.chain && s.chain.ok === false)));
/**
 * The snapshot as a front end may show it. While on hold: no score, held score, benchmark or
 * option result on any forecast, no summary result (simple projects included), no experiment
 * figure (series, calibration, benchmarks, per instrument, sensitivity, move, no action,
 * options) and no Explore numbers. Counts, records, runs, the plan and the data checks stay.
 * The backend should do this too. dashboard/public/util.js has the same rule (tested).
 */
export const holdExperiment = (e) => (e ? Object.assign({}, e, { on_hold: true, series: [], calibration: null, by_instrument: [], benchmarks: null, no_action: null, move: null, options: null, sensitivity: [] }) : e);
export const holdView = (s) => {
  if (!onHold(s)) return s;
  const out = Object.assign({}, s, { held: true });
  out.forecasts = (s.forecasts || []).map((f) => Object.assign({}, f, { scores: null, held_score: null }, f.option ? { option: Object.assign({}, f.option, { result: null, value_at_expiry: null }) } : {}));
  if (s.experiment) out.experiment = holdExperiment(s.experiment);
  out.summary = Object.assign({}, s.summary, { on_hold: true, diff: null, pilot: null, byArm: null, simple: s.summary && s.summary.simple ? Object.assign({}, s.summary.simple, { brier: null }) : s.summary && s.summary.simple });
  if (s.explore && !s.explore.on_hold) out.explore = { scope: s.explore.scope, on_hold: true, instruments_planned: s.explore.instruments_planned };
  return out;
};

/** A write answer (a preview or a save) as a front end may show it while on hold: the effects keep their outcomes, not their scores. */
/** A save that may or may not have gone through (maybe_saved) or stopped part way (partial): one sentence, without repeating core's own retry advice. */
export const unsureText = (res) => {
  const err = String((res && res.error) || '');
  if (res && res.partial) return `Only part of this was saved: ${err.replace(/\s*Try again with the same request[^.]*\.?\s*$/i, '').replace(/[.\s]+$/, '') || 'a later record didn’t save'}.`;
  const why = (err.match(/^This may or may not have been saved \(([^)]*)\)/i) || [])[1] || err.replace(/\s*Try again with the same request[^.]*\.?(\s*[^.]*never saved twice\.?)?\s*$/i, '').replace(/[.\s]+$/, '');
  return `This may or may not have been saved${why && !/^This may or may not/i.test(why) ? ` (${why})` : ''}.`;
};
export const holdAnswer = (a) => (a && Array.isArray(a.effects) ? Object.assign({}, a, { effects: a.effects.map((e) => Object.assign({}, e, e.before ? { before: Object.assign({}, e.before, { brier: null }) } : {}, e.after ? { after: Object.assign({}, e.after, { brier: null }) } : {})) }) : a);

/** Used only when the data names no time zone; projects set theirs (`timezone` in the config). */
export const DEFAULT_TZ = 'UTC';
const MINUS = '−';
const NOT_KNOWN = 'not known';

// ---------------------------------------------------------------- numbers
export const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
export const signed = (x, dp) => { const r = Number(x.toFixed(dp)); return `${r > 0 ? '+' : r < 0 ? MINUS : ''}${Math.abs(r).toFixed(dp)}`; };
const unsigned = (x, dp) => { const r = Number(x.toFixed(dp)); return `${r < 0 ? MINUS : ''}${Math.abs(r).toFixed(dp)}`; };
export const brier = (x) => (isNum(x) ? unsigned(x, 4) : NOT_KNOWN);
export const sbrier = (x) => (isNum(x) ? signed(x, 4) : NOT_KNOWN);
const roundHalfAway = (x) => { const r = Math.sign(x) * Math.round(Math.abs(Number(x.toPrecision(12)))); return r + 0 || 0; };
export const pct = (p) => (isNum(p) ? `${roundHalfAway(p * 100)}%` : NOT_KNOWN);
/** A rate shown rounded down to 0.1%, so it never looks better than it is. */
export const pct1 = (r) => (isNum(r) ? `${(Math.floor(r * 1000 + 1e-9) / 10).toFixed(1)}%` : NOT_KNOWN);
export const spct = (x, dp = 2) => (isNum(x) ? `${signed(x, dp)}%` : NOT_KNOWN);
export const money = (x) => { if (!isNum(x)) return NOT_KNOWN; const r = Number(x.toFixed(2)); return `${r < 0 ? MINUS : ''}$${Math.abs(r).toFixed(2)}`; };
export const int = (x) => (isNum(x) ? (x + 0 || 0).toLocaleString('en-US') : NOT_KNOWN);
export const plural = (n, one, many) => `${int(n)} ${n === 1 ? one : many || one + 's'}`;
export const callText = (c) => (c === 'NO_ACTION' ? 'No action' : c === 'CALL' ? 'Call' : c === 'PUT' ? 'Put' : '–');
export const short = (fp) => (fp ? String(fp).replace('sha256:', '').slice(0, 8) + '…' + String(fp).slice(-4) : '');
export const ivl = (r) => (r && r.ci95 ? `${sbrier(r.ci95[0])} to ${sbrier(r.ci95[1])}` : 'no interval');

// ---------------------------------------------------------------- times
const partsCache = new Map();
const knownTz = new Map();
/** `tz` if this system knows the zone, else DEFAULT_TZ, so a bad setting can't crash a report. */
export const safeTz = (tz) => {
  if (!knownTz.has(tz)) { let ok = false; try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); ok = typeof tz === 'string' && tz !== ''; } catch (e) { ok = false; } knownTz.set(tz, ok); }
  return knownTz.get(tz) ? tz : DEFAULT_TZ;
};
const fmtFor = (tz0) => {
  const tz = safeTz(tz0);
  if (!partsCache.has(tz)) partsCache.set(tz, new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }));
  return partsCache.get(tz);
};
// Some ICU versions call September "Sept"; the text always says "Sep".
const parts = (iso, tz) => Object.fromEntries(fmtFor(tz).formatToParts(new Date(iso)).map((p) => [p.type, p.type === 'month' ? p.value.slice(0, 3) : p.value]));
const numCache = new Map();
/** Numeric year, month, day, hour and minute in `tz`, with no month names to look up. */
const numParts = (t, tz0) => {
  const tz = safeTz(tz0);
  if (!numCache.has(tz)) numCache.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
  return Object.fromEntries(numCache.get(tz).formatToParts(new Date(t)).map((p) => [p.type, p.value]));
};
/**
 * The zone's short name for text: "ET" for New York (either season), else what Intl gives
 * at `at` ("GMT+1", "CET"), so a summer date gets the summer name.
 */
export const zoneLabel = (tz0 = DEFAULT_TZ, at) => {
  const tz = safeTz(tz0);
  if (tz === 'America/New_York') return 'ET';
  if (tz === 'UTC' || tz === 'Etc/UTC') return 'UTC';
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, timeZoneName: 'short' }).formatToParts(at ? new Date(at) : new Date()).find((x) => x.type === 'timeZoneName');
  return p ? p.value : tz;
};
/** The exact time (ISO, UTC) of hh:mm on calendar day `ymd` in zone `tz`, daylight saving time included. */
export const zonedTime = (ymd, hh, mm, tz = DEFAULT_TZ) => {
  if (!realDay(ymd)) throw new RangeError(`Not a calendar day: ${ymd}`); // 30 Feb would roll into March
  const want = Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10), hh, mm);
  const shown = (t) => { const p = numParts(t, tz); return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute); };
  const offAt = (t) => shown(t) - t;
  // The zone's offset a day before and a day after. A time that exists once uses whichever fits;
  // in the autumn overlap the earlier instant wins; a time skipped in spring moves forward by the gap.
  const before = offAt(want - DAY_MS), after = offAt(want + DAY_MS);
  const fits = [want - before, want - after].filter((t, i, a) => a.indexOf(t) === i && shown(t) === want).sort((a, b) => a - b);
  const t = fits.length ? fits[0] : want - before;
  return new Date(t).toISOString().replace(/\.\d+Z$/, 'Z');
};
const okTime = (iso) => iso != null && Number.isFinite(Date.parse(iso));
export const localTime = (iso, sec, tz = DEFAULT_TZ) => { if (!okTime(iso)) return NOT_KNOWN; const p = parts(iso, tz); return `${p.hour}:${p.minute}${sec ? ':' + p.second : ''}`; };
export const localDay = (iso, year, tz = DEFAULT_TZ) => { if (!okTime(iso)) return NOT_KNOWN; const p = parts(iso, tz); return `${p.weekday} ${p.day} ${p.month}${year ? ' ' + p.year : ''}`; };
/** A calendar date (YYYY-MM-DD) as "Mon 7 Dec": read at noon UTC so no zone moves it. */
const realDay = (ymd) => /^\d{4}-\d{2}-\d{2}$/.test(String(ymd)) && okTime(ymd + 'T12:00:00Z') && new Date(ymd + 'T12:00:00Z').toISOString().slice(0, 10) === ymd; // 30 Feb is not a day
export const day = (ymd, year) => { if (!realDay(ymd)) return NOT_KNOWN; const p = parts(ymd + 'T12:00:00Z', 'UTC'); return `${p.weekday} ${p.day} ${p.month}${year ? ' ' + p.year : ''}`; };
export const utcTime = (iso) => String(iso).slice(11, 16);

// ---------------------------------------------------------------- sentences
// "Arm A's Brier score is 0.0042 lower than Arm B's (0.2282 against 0.2324)".
export const compare = (x) => {
  if (!x || !isNum(x.mean) || !isNum(x.a_mean) || !isNum(x.b_mean)) return 'no comparison yet';
  const r = Number(x.mean.toFixed(4));
  if (r === 0) return `Arm A’s Brier score is level with Arm B’s (${brier(x.a_mean)} against ${brier(x.b_mean)})`;
  return `Arm A’s Brier score is ${Math.abs(r).toFixed(4)} ${r < 0 ? 'lower' : 'higher'} than Arm B’s (${brier(x.a_mean)} against ${brier(x.b_mean)}; lower is better)`;
};
// Judged on the interval as shown (4 places), so the words never contradict the numbers.
const hasCi = (x) => !!(x && Array.isArray(x.ci95) && isNum(x.ci95[0]) && isNum(x.ci95[1]));
const excludesZero = (x) => hasCi(x) && (Number(x.ci95[0].toFixed(4)) > 0 || Number(x.ci95[1].toFixed(4)) < 0);
export const ciText = (x) => (hasCi(x) ? `The 95% interval runs from ${sbrier(x.ci95[0])} to ${sbrier(x.ci95[1])}, which ${excludesZero(x) ? 'doesn’t include' : 'includes'} zero` : `There’s no interval yet: it needs pairs on at least ${x && isNum(x.min_days) ? x.min_days : 2} days`);
/** The plain-language reading. Interim looks never claim a result. */
export const plainChance = (x, final) => (!x || !x.ci95 ? '' : excludesZero(x)
  ? (final ? `In plain words: a gap this size is unlikely to be luck alone; Arm ${x.mean < 0 ? 'A' : 'B'} was more accurate on these forecasts.` : 'In plain words: so far the gap is bigger than luck usually gives, but this is an early look. Early gaps often shrink, so the plan waits for the end before calling it.')
  : (final ? 'In plain words: the gap could easily be luck. Neither arm was shown to be more accurate.' : 'In plain words: so far the gap could easily be luck. Neither arm has shown it’s more accurate yet.'));

/** The answer so far, as the Overview and `status` show it. */
const firstRun = (s) => {
  const plan = s.experiment && s.experiment.plan;
  const at = plan && plan.start_date ? plan.start_date : s.today && s.today.next_run ? String(s.today.next_run).slice(0, 10) : null;
  return at ? day(at) : 'not scheduled yet';
};
export const verdict = (s) => {
  const st = s.stage, d = s.summary.diff, p = s.summary.pilot;
  if (s.summary.on_hold) return { kicker: 'On hold', title: 'Results are on hold until the chain check passes', interim: null, plain: '', sub: 'A record may be missing from the data repository, so no result is shown. The counts below are as saved and may be missing that record.', command: "integrity open '#/recovery'", look: '', on_hold: true };
  // No saved plan (a project set up but not started, or one without an experiment): nothing to compare.
  if (!st) return { kicker: '', title: 'No experiment plan saved yet', interim: null, plain: '', sub: 'Without a saved plan there are no arms to compare, so no answer is given. Forecasts are still saved, settled and counted.', look: '', no_plan: true };
  if (st.name === 'pilot' && !st.day && !(p && p.pairs)) return {
    kicker: `Pilot: 0 of ${st.days} trading days run`, title: 'Pilot not started yet', interim: p, plain: '',
    sub: `The first scheduled run is ${firstRun(s)}. The pilot checks the set-up and sets the sample size; its pairs never count toward the answer.`,
    look: ''
  };
  if (st.name === 'pilot') return {
    kicker: `Pilot: ${st.day} of ${st.days} trading days run`, title: 'Pilot under way: no answer yet', interim: p, plain: plainChance(p),
    sub: `The pilot checks the set-up and sets the sample size; its pairs never count toward the answer. The main experiment starts on ${day(st.main_start)} and runs for ${st.main_days} trading days, whatever the result.`,
    look: p && p.pairs ? `Interim look, for information only (${int(p.pairs)} pilot pairs on ${p.days} days): ${compare(p)}. ${ciText(p)}.` : 'No settled pilot pairs yet.'
  };
  if (st.name === 'main' && st.runs_done) return {
    kicker: `Main experiment: all ${st.days} trading days run`, title: 'Runs finished: waiting for the last results', interim: d, plain: plainChance(d),
    sub: 'Every scheduled run has happened. The answer is read once the last results settle; until then this is still an interim look, for information only.',
    look: d && d.pairs ? `Interim look (${int(d.pairs)} pairs on ${d.days} days): ${compare(d)}. ${ciText(d)}.` : 'No settled pairs from the main experiment yet.'
  };
  if (st.name === 'main') return {
    kicker: `Main experiment: ${st.day} of ${st.days} trading days run`, title: 'Main experiment under way: too early to tell', interim: d, plain: plainChance(d),
    sub: `The answer is read once, after day ${st.days} (${day(st.end_date)}). Looks before then are for information only, and the experiment doesn’t stop early.`,
    look: d && d.pairs ? `Interim look (${int(d.pairs)} pairs on ${d.days} days): ${compare(d)}. ${ciText(d)}.` : 'No settled pairs from the main experiment yet.'
  };
  if (!d || !d.pairs) return { kicker: 'Finished', interim: d, final: true, plain: '', title: 'No answer: there were no matched pairs', sub: 'The experiment ended without a single matched pair, so the arms can’t be compared.', look: '' };
  const clear = excludesZero(d);
  const tested = s.project && s.project.tested;
  const better = d.mean < 0 ? 'more' : 'less';
  return {
    kicker: `Finished: ${st.main_days} trading days, ${day(st.main_start)} to ${day(st.end_date)}`, interim: d, final: true, plain: plainChance(d, true),
    title: !clear ? 'No clear difference between the arms' : tested ? `With ${tested}, forecasts were ${better} accurate` : `Arm A’s forecasts were ${better} accurate than Arm B’s`,
    sub: `${compare(d)}, over ${int(d.pairs)} matched pairs on ${d.days} days. ${ciText(d)}.${isNum(d.needed) && d.pairs < d.needed ? ` That’s fewer pairs than the plan’s estimate of ${int(d.needed)}, so the test had less power than planned.` : ''}`,
    look: ''
  };
};

/** The month line: spent so far, the most it can cost, and the pace. */
export const monthLine = (m) => m.finished
  ? `${money(m.spend)} over ${plural(m.days_so_far, 'trading day')} with runs`
  : `${money(m.spend)} so far · the most it can cost is ${money(m.cap_month)}, if each of the ${plural(m.days_left, 'trading day')} left reaches the ${money(m.day_cap)} day cap${isNum(m.pace) ? ` · at this pace, about ${money(m.pace)}` : ''}`;
export const missingWhy = (cn) => {
  const m = cn.missing_by || { failed: cn.missing_runs };
  const out = [m.failed ? plural(m.failed, 'failed run') : '', m.cap ? `${plural(m.cap, 'run')} stopped at the cap` : '', m.partial ? `${plural(m.partial, 'run')} saved only some` : '', m.paused ? 'today’s paused runs' : ''].filter(Boolean);
  return out.length ? out.join(', ') : 'none';
};
export const LEVELS = [['bad', 'Act now', '✗'], ['warn', 'Check', '!'], ['info', 'For the record', 'i']];

// ---------------------------------------------------------------- commands for attention items
const query = (href) => new URLSearchParams(String(href || '').split('?')[1] || '');
const forecastOf = (a, s) => (s.forecasts || []).find((x) => String(a.href || '').endsWith('/' + x.id));
/** What `integrity review` takes for an item: its record ID, or kind@date when it covers several records. */
export const reviewArg = (a) => (!a.reviewable ? null : String(a.target).includes(',') ? `${a.review_kind}@${a.date}` : a.target);
/** One command per attention item, so the report and `status` say what to run next. */
export const commandFor = (a, s) => {
  const q = query(a.href);
  if (a.kind.startsWith('run_')) return `integrity runs ${q.get('run') || a.target}`;
  if (a.kind === 'dispute') { const f = forecastOf(a, s); return `integrity ledger show ${f ? f.outcome_id : a.target}`; }
  // `integrity inspect` comes with the inspector; until then `ledger show` lists each cited value's check.
  if (a.kind === 'conflict') return `integrity ledger show ${String(a.href).split('/').pop()}`;
  if (a.kind === 'late') return 'integrity ledger list --label LATE';
  if (a.kind === 'contaminated') return 'integrity ledger list --label ARM_CONTAMINATED';
  if (a.kind === 'waiting') return 'integrity ledger list --status waiting';
  if (a.kind === 'unknown') return `integrity ledger show ${String(a.target).split(',')[0]}`;
  if (a.kind === 'failed_obs') return `integrity open '#/data?day=${q.get('day') || a.date}'`;
  if (a.kind === 'paused') return 'integrity resume';
  if (a.kind === 'chain_break') return "integrity open '#/recovery'";
  return 'integrity status';
};
/** The one result waiting on a past-due close, or RESULT when there are several. */
export const waitingResult = (s) => { const ids = [...new Set((s.forecasts || []).filter((f) => f.status === 'waiting').map((f) => f.outcome_id))]; return ids.length === 1 ? ids[0] : 'RESULT'; };
/** Follow-up after the first look, so every item can be acted on from the report alone. */
export const thenFor = (a, s) => {
  if (a.kind === 'dispute') { const f = forecastOf(a, s); const o = f ? f.outcome_id : 'RESULT'; return `settle it with \`integrity ledger settle ${o} --close PRICE --evidence FILE\`, or keep the settled close with \`integrity ledger reject ${o} --reason "…"\``; }
  if (a.kind === 'waiting') { const o = waitingResult(s); return `settle ${o === 'RESULT' ? 'each' : 'it'} by hand with \`integrity ledger settle ${o} --close PRICE --evidence FILE\`, or \`integrity ledger close ${o} --reason "…"\` if no close will ever exist`; }
  if (a.reviewable) return `mark it reviewed with \`integrity review ${reviewArg(a)} --note "…"\``;
  return null;
};

// ---------------------------------------------------------------- record links
/** The path of a stored record, as core's store lays it out. */
export const recordFile = (stream, seq) => recordPath(stream, seq); // the store's own layout

// ---------------------------------------------------------------- report data from a snapshot
/**
 * The weekly report's data, shaped from a dashboard snapshot (docs/UI-DATA.md).
 * Counts only: every score and interval comes from the snapshot as given.
 */
export const reportDataFromSnapshot = (s, { from, to, week }) => {
  const inRange = (d) => d >= from && d <= to;
  const runs = (s.runs && s.runs.list) || [];
  const arm = (A) => {
    const fs = s.forecasts.filter((f) => f.arm === A && inRange(f.date));
    const rs = runs.filter((r) => r.arm === A && inRange(r.date));
    return {
      runs: rs.length, runs_ok: rs.filter((r) => r.status === 'ok').length, saved: fs.length,
      settled: fs.filter((f) => f.status === 'settled').length, open: fs.filter((f) => f.status === 'open').length, waiting: fs.filter((f) => f.status === 'waiting').length,
      disputed: fs.filter((f) => f.status === 'disputed').length, closed: fs.filter((f) => f.status === 'closed').length,
      late: fs.filter((f) => f.labels.includes('LATE')).length,
      contaminated: fs.filter((f) => f.labels.includes('ARM_CONTAMINATED')).length,
      spend: Math.round(rs.reduce((t, r) => t + (r.spend || 0), 0) * 100) / 100
    };
  };
  const counts = (f) => f.status === 'settled' && !f.labels.includes('LATE') && !f.labels.includes('ARM_CONTAMINATED');
  const byOutcome = {};
  s.forecasts.filter((f) => inRange(f.date) && counts(f)).forEach((f) => { (byOutcome[f.outcome_id] = byOutcome[f.outcome_id] || {})[f.arm] = f; });
  const repo = (s.project && s.project.data_repo) || null;
  const repoUrl = repo ? `https://github.com/${repo}/blob/main/` : null;
  const exp = s.experiment || {};
  const tz = (s.project && s.project.timezone) || (s.settings && s.settings.tz) || DEFAULT_TZ;
  const localYmd = (iso) => { const p = numParts(Date.parse(iso), tz); return `${p.year}-${p.month}-${p.day}`; };
  const today = (s.today && s.today.date) || (s.generated_at ? localYmd(s.generated_at) : null);
  const start = exp.plan ? exp.plan.start_date : null, mainStart = s.stage ? s.stage.main_start : null;
  // Which part of the experiment the period fell in, so an old or future week isn't read as this one.
  const held = onHold(s);
  const period = today && from > today ? 'future' : start && to < start ? 'before' : mainStart && to < mainStart ? 'pilot' : mainStart && from < mainStart ? 'both' : 'main';
  return {
    project: s.project, data_repo: repo, timezone: tz, week, from, to, period, in_progress: !!(today && from <= today && to >= today), through: today,
    generated_at: s.generated_at, records: s.chain ? s.chain.records : null, chain_ok: !held,
    verdict: verdict(s), stage: s.stage, start_date: start,
    attention: (s.attention || []).map((a) => Object.assign({}, a, {
      command: commandFor(a, s), then: thenFor(a, s), open: `integrity open '${a.href}'`,
      records: (a.records || []).map((x) => Object.assign({}, x, { file: x.file || recordFile(x.stream, x.seq) })).map((x) => Object.assign(x, { url: repoUrl ? repoUrl + x.file : null }))
    })),
    matched_week: Object.values(byOutcome).filter((o) => o.A && o.B).length,
    reviewed: (s.reviews || []).filter((x) => { const d = localYmd(x.at); return d >= from && d <= to && x.at <= s.generated_at; }),
    arms: { A: arm('A'), B: arm('B') },
    run_days: new Set(runs.filter((r) => inRange(r.date)).map((r) => r.date)).size,
    // On hold: no result, benchmark or sensitivity figure leaves here, in Markdown or JSON.
    sensitivity: held ? [] : exp.sensitivity || [], benchmarks: held ? null : exp.benchmarks || null, counts: s.summary.counts, demo: !!s.demo,
    data: s.data ? s.data.summary : null, arm_a: s.data ? s.data.arm_a : null, checks: s.data ? s.data.checks : {},
    month: Object.assign({}, s.runs && s.runs.month), start: exp.plan ? exp.plan.start_date : null, main_start: s.stage ? s.stage.main_start : null,
    settled_pairs: held ? 0 : ((exp.sensitivity || [])[0] || {}).pairs || 0,
    explore_available: !!(s.explore && !s.explore.empty && !s.explore.on_hold)
  };
};

// ---------------------------------------------------------------- Markdown
const CHECK_WORD = { VERIFIED: 'verified', LIVE: 'live (not checkable)', UNKNOWN: 'unknown', CONFLICT: 'conflict', ABSENT: 'absent', NOT_RECORDED: 'not recorded' };
/** A table cell: pipes and line breaks in text can't break the table. */
const cell = (v) => String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const mdRow = (cells) => `| ${cells.join(' | ')} |`;
export const mdTable = (head, rows, align) => [mdRow(head.map(cell)), mdRow(head.map((_, i) => (align && align[i] === 'r' ? '---:' : '---'))), ...rows.map((r) => mdRow(r.map((c) => cell(c))))].join('\n');
/** Text that came from a record (a reason, a note): no Markdown, no HTML, one line. */
export const mdText = (v) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').replace(/[\\`*_[\]<>|#]/g, (c) => '\\' + c);
const DAY_MS = 86400000;
/** The ISO week ("2026-W49") of a Date, or of a calendar day given as YYYY-MM-DD. */
export const isoWeekOf = (x) => {
  if (typeof x === 'string' && !realDay(x)) return null;
  const d = typeof x === 'string' ? new Date(x + 'T12:00:00Z') : x;
  if (!(d instanceof Date) || !Number.isFinite(d.getTime())) return null;
  const thu = new Date(d.getTime() + (3 - ((d.getUTCDay() + 6) % 7)) * DAY_MS); // the Thursday of d's week
  const y = thu.getUTCFullYear();
  const n = 1 + Math.floor((thu - Date.UTC(y, 0, 1)) / DAY_MS / 7);
  return `${y}-W${String(n).padStart(2, '0')}`;
};
/** The ISO week before `w` ("2027-W01" -> "2026-W53"), or null for anything that isn't a week. */
export const prevWeek = (w) => {
  const m = /^(\d{4})-W(\d{2})$/.exec(String(w || ''));
  if (!m) return null;
  const y = Number(m[1]), n = Number(m[2]);
  const jan4 = new Date(Date.UTC(y, 0, 4)); // 4 January is always in week 1
  const monday1 = jan4.getTime() - ((jan4.getUTCDay() + 6) % 7) * DAY_MS;
  const monday = new Date(monday1 + (n - 1) * 7 * DAY_MS);
  if (n < 1 || isoWeekOf(monday) !== w) return null; // week 53 of a 52-week year, week 00
  return isoWeekOf(new Date(monday.getTime() - 7 * DAY_MS));
};
/** Monday to Friday of ISO week `w`: { from, to }, or null for anything that isn't a week. */
export const weekDays = (w) => {
  if (!prevWeek(w)) return null;
  const y = +w.slice(0, 4), n = +w.slice(6);
  const jan4 = new Date(Date.UTC(y, 0, 4));
  const mon = jan4.getTime() - ((jan4.getUTCDay() + 6) % 7) * DAY_MS + (n - 1) * 7 * DAY_MS;
  return { from: new Date(mon).toISOString().slice(0, 10), to: new Date(mon + 4 * DAY_MS).toISOString().slice(0, 10) };
};

/** The weekly (or any-range) report as Markdown. The answer first, so a phone preview shows it. */
export const renderReport = (d) => {
  const tz = d.timezone || DEFAULT_TZ, zl = zoneLabel(tz, d.generated_at);
  const v = d.verdict, A = d.arms.A, B = d.arms.B, c = d.counts;
  const st = d.stage || {};
  const out = [];
  const span = (x, y) => (x ? day(x, y).slice(4) : NOT_KNOWN);
  out.push(`# ${mdText(d.project.name)}: ${d.week ? 'week of ' : ''}${span(d.from, !d.to || d.from.slice(0, 4) !== d.to.slice(0, 4))} to ${span(d.to, true)}`);
  out.push(`**${v.title}.** ${[v.on_hold || !v.kicker ? '' : `${v.kicker}.`, v.sub, v.command ? `See what’s wrong with \`${v.command}\`.` : '', v.look, v.plain].filter(Boolean).join(' ')}`);
  if (d.demo) out.push('> **Demo data.** Everything in this report is made up, for trying the tools. Add `--demo` to any command below to try it on the demo data.');
  out.push(`> Generated ${localDay(d.generated_at, true, tz)}, ${localTime(d.generated_at, false, tz)} ${zl} (${utcTime(d.generated_at)} UTC)${isNum(d.records) ? ` from ${int(d.records)} records` : ''}. ${d.chain_ok ? 'Chain check passed.' : '**Chain check failed: results are on hold.**'} Brier score: lower is better; 0.25 is a coin flip.`);
  out.push('## Needs attention');
  if (!d.attention.length) out.push('Nothing needs attention.');
  for (const [lvl, label, sym] of LEVELS) {
    const items = d.attention.filter((a) => a.level === lvl);
    if (!items.length) continue;
    out.push(`**${label}**\n\n` + items.map((a) => `- ${sym} **${mdText(a.title)}.** ${mdText(a.detail)} Next: \`${a.command}\`${a.then ? `, then ${a.then}` : ''}.${a.records.length ? ` Record${a.records.length > 1 ? 's' : ''}: ${a.records.map((x) => (x.url ? `[${mdText(x.label)}](${x.url})` : `\`${x.file}\``)).join(', ')}.` : ''}`).join('\n'));
  }
  if (d.reviewed.length) out.push(`**Reviewed since ${day(d.from)}** (no longer listed above)\n\n` + d.reviewed.map((x) => `- ✓ ${mdText(x.target)} (${x.kind.replace(/_/g, ' ')}), by ${mdText(x.by)} on ${localDay(x.at, false, tz)}: ${mdText(x.note)}`).join('\n'));
  if (d.attention.length) out.push(`To see an item in the dashboard, add its page to \`integrity open\`, for example \`${d.attention[0].open}\`.`);
  out.push(`## ${d.week ? 'This week' : 'This period'} (${plural(d.run_days, 'day')} with runs)`);
  const when = d.week ? 'This week' : 'This period';
  const periodNote = d.period === 'main' && d.in_progress ? `${when} isn’t over yet: this covers it through ${day(d.through)}.` : d.period === 'pilot' && d.in_progress ? `${when} was part of the pilot, and isn’t over yet (through ${day(d.through)}).` : { future: `${when} hasn’t happened yet, so there’s nothing to count.`, before: `${when} was before the pilot started.`, pilot: `${when} was part of the pilot: its pairs never count toward the answer.`, both: `${when} includes the last pilot days and the first main-experiment days.` }[d.period];
  if (periodNote) out.push(periodNote);
  out.push(mdTable(['', 'Arm A', 'Arm B'], [
    ['Runs that saved everything', `${A.runs_ok} of ${A.runs}`, `${B.runs_ok} of ${B.runs}`],
    ['Forecasts saved', A.saved, B.saved],
    ['Settled', A.settled, B.settled],
    ['Open (close still to come)', A.open, B.open],
    ['Waiting (close is past due)', A.waiting, B.waiting],
    ['Disputed (held out)', A.disputed, B.disputed],
    ['Late (left out of pairs)', A.late, B.late],
    ['Contaminated (left out of pairs)', A.contaminated, B.contaminated],
    ['Closed without a result', A.closed, B.closed],
    ['Spend', money(A.spend), money(B.spend)]
  ], ['l', 'r', 'r']));
  const armsText = d.project && d.project.arms && d.project.arms.A && d.project.arms.B ? `Arm A is ${mdText(d.project.arms.A)}; Arm B is ${mdText(d.project.arms.B)}. ` : '';
  if (d.stage) out.push(`${armsText}${plural(d.matched_week, 'matched pair')} ${d.matched_week === 1 ? 'comes' : 'come'} from ${d.week ? 'this week’s' : 'this period’s'} forecasts. The arms are compared only on matched pairs (same instrument, same day, both on time), across the whole ${st.name === 'pilot' ? 'pilot' : 'main experiment'}: see below. A week on its own is too small to read.`);
  if (d.month && d.month.label) out.push(`**Spend in ${d.month.label}, as of this report:** ${monthLine(d.month)}.`);
  const pilot = st.name === 'pilot', final = !!v.final;
  out.push(!d.stage ? '## Results' : pilot ? `## Since the start (${day(d.start)})` : `## Since the main experiment started (${day(d.main_start)})`);
  if (!d.stage) {
    out.push('No experiment plan is saved yet, so there are no arms to compare.');
  } else if (!d.chain_ok) {
    out.push('No result, benchmark or sensitivity check is shown while the chain check fails. See what’s wrong with `integrity open \'#/recovery\'`.');
  } else if (!d.settled_pairs) {
    out.push(pilot ? 'No settled pilot pairs yet.' : 'No settled pairs from the main experiment yet.');
  } else {
    out.push(pilot ? `These are **pilot** pairs, for information only: they never count toward the answer. The main experiment starts ${day(st.main_start)}.`
      : final ? 'Main-experiment pairs. The answer was read once, after the last day.'
        : `Main-experiment pairs so far. This is an interim look, for information only: the answer is read once, after day ${st.days} (${day(st.end_date)}).`);
    const strong = (t, i) => (i === 0 && final ? `**${t}**` : t);
    out.push(mdTable(['Which forecasts', 'Pairs', 'A minus B (95% interval)'], d.sensitivity.map((r, i) => [strong(mdText(r.label), i), int(r.pairs), `${strong(sbrier(r.mean), i)}<br>${r.ci95 ? ivl(r) : 'no interval'}`]), ['l', 'r', 'r']));
    out.push('A minus B below zero means Arm A was more accurate. The first row is the measure the plan names; the others show how it moves when you add or remove forecasts.');
    const bm = d.benchmarks;
    if (bm && bm.matched) {
      const m = bm.matched, all = { A: (bm.all || []).find((b) => b.arm === 'A') || {}, B: (bm.all || []).find((b) => b.arm === 'B') || {} };
      out.push(mdTable([`Average Brier (${int(m.n)} matched pairs)`, 'Arm A', 'Arm B'], [
        ['The arm', brier(m.A), brier(m.B)],
        ['History', brier(m.history), brier(m.history)],
        ['Options market', brier(m.options), brier(m.options)],
        ['Coin flip', brier(m.coin), brier(m.coin)]
      ], ['l', 'r', 'r']));
      out.push(mdTable(['All settled (not matched)', 'Arm A', 'Arm B'], [
        ['Forecasts', int(all.A.n), int(all.B.n)],
        ['The arm', brier(all.A.brier), brier(all.B.brier)],
        ['History', brier(all.A.history), brier(all.B.history)],
        ['Options market', brier(all.A.options), brier(all.B.options)]
      ], ['l', 'r', 'r']));
      out.push('History: how often the instrument rose over one trading day in the last 250. Options market: the chance of a rise implied by option prices (risk-neutral). On matched pairs both arms face the same benchmark. The unmatched table is for the record only: the arms forecast different sets there, so don’t compare its columns.');
    }
    if (d.explore_available) out.push('**More views, not in the plan.** `integrity explore` (or the dashboard’s Explore page) splits the same pairs by market conditions, instrument and day, and shows where the difference comes from, when the arms disagreed, and the cost per forecast. None of it changes the answer above.');
  }
  out.push(`**Every forecast, counted.** ${int(c.total)} saved: ${int(c.settled)} settled, ${int(c.open)} open, ${int(c.waiting)} waiting on a past-due close, ${int(c.disputed)} disputed, ${int(c.closed)} closed without a result. Of those, ${int(c.late)} late and ${int(c.contaminated)} contaminated.${isNum(c.missing_forecasts) ? (c.missing_forecasts ? ` ${int(c.missing_forecasts)} never saved (${missingWhy(c)}).` : ' None missing.') : ''}${c.by_stage && c.by_stage.main ? ` These counts cover the pilot (${int(c.by_stage.pilot)}) and the main experiment (${int(c.by_stage.main)}) together.` : ''}`);
  if (d.data && d.data.due) {
    out.push('## Data checks');
    const total = Object.values(d.checks || {}).reduce((t, n) => t + n, 0);
    out.push(`${pct1(d.data.rate)} of scheduled observations saved (${int(d.data.ok)} of ${int(d.data.due)}, rounded down; target 99%): ${int(d.data.partial)} partial, ${int(d.data.failed)} failed${d.data.missed ? `, ${int(d.data.missed)} missed while paused` : ''}.${d.arm_a ? ` ${int(d.arm_a.clean)} of ${int(d.arm_a.forecasts)} Arm A forecasts check out against the saved data.` : ''}${total ? ` Of ${int(total)} values they cite: ${Object.entries(d.checks).filter(([, n]) => n).map(([k, n]) => `${int(n)} ${CHECK_WORD[k] || k.toLowerCase()}`).join(', ')}.` : ''}`);
  }
  // No link to a week before the project started.
  const prevW = d.week ? prevWeek(d.week) : null;
  const prev = prevW && !d.in_progress && d.period !== 'future' && (!d.start_date || weekDays(prevW).to >= d.start_date) ? prevW : null;
  out.push(`Open the dashboard on your computer with \`integrity open\`.${d.data_repo ? ` Records are in [${d.data_repo}](https://github.com/${d.data_repo}).` : ''}${prev ? ` Last week’s report: [${prev}](${prev}.md).` : ''}`);
  return out.join('\n\n') + '\n';
};

/**
 * The GitHub Actions job summary for one run.
 * run: a runs() row plus { saved, tools, model, instructions_fingerprint, release };
 * forecasts: that run's forecast views; opts: { instruments, window_minutes, repo, timezone }.
 */
export const renderRunSummary = (r, fs, opts = {}) => {
  const tz = opts.timezone || DEFAULT_TZ, zl = zoneLabel(tz, r.started_at);
  const tested = opts.tested || null;
  const late = fs.filter((f) => f.labels.includes('LATE'));
  const contam = fs.filter((f) => f.labels.includes('ARM_CONTAMINATED'));
  const windowEnd = fs[0] ? fs[0].window_end : null;
  const n = isNum(opts.instruments) ? opts.instruments : null;
  const out = [];
  const of = (k) => (n == null ? String(k) : `${k} of ${n}`);
  out.push(`# Arm ${r.arm} · ${day(r.date)} · ${r.status === 'failed' ? 'saved nothing' : `saved ${of(r.saved)}`}`);
  const counted = fs.filter((f) => !f.labels.includes('LATE') && !f.labels.includes('ARM_CONTAMINATED')).length;
  out.push(mdTable(['Saved', 'Counted', 'Late', 'Contaminated', 'Missing', 'Spend'], [[
    of(r.saved), counted, late.length ? `${late.length} (${late.map((f) => f.subject).join(', ')})` : '0', contam.length, n == null ? NOT_KNOWN : Math.max(0, n - r.saved), `${money(r.spend)} of ${money(r.cap)} cap`
  ]], ['r', 'r', 'l', 'r', 'r', 'l']));
  const lines = [`Started ${localTime(r.started_at, true, tz)} ${zl}${r.finished_at ? `, finished ${localTime(r.finished_at, true, tz)} ${zl}` : ', still running'}.${windowEnd ? ` The commit window closed at ${localTime(windowEnd, true, tz)} ${zl}.` : ''}`];
  if (late.length) lines.push(`◷ **Late:** ${late.map((f) => `${f.subject} saved ${localTime(f.saved_at, true, tz)}`).join(' and ')}, after the ${isNum(opts.window_minutes) ? `${opts.window_minutes}-minute ` : ''}commit window. Labelled LATE and left out of the matched pairs; they’re still scored and listed.`);
  if (contam.length) lines.push(`⚠ **Contaminated:** ${contam.map((f) => f.subject).join(', ')} ${tested ? `read ${tested} pages` : 'used a source this arm may not use'}. Left out of the pairs.`);
  if (r.error) lines.push(`✗ **${mdText(r.error)}**`);
  if (r.tools) lines.push(`Tools: ${r.tools.map((t) => `\`${t.name}\``).join(', ')}.${r.arm === 'B' && tested ? ` No ${tested} tools and no ${tested} key in this job.` : ''}`);
  lines.push(`Model \`${r.model}\`${r.instructions_fingerprint ? `, instructions \`${short(r.instructions_fingerprint)}\`` : ''}${r.release ? `, release ${r.release}` : ''}, run \`${r.id}\`.`);
  out.push(lines.map((l) => `- ${l}`).join('\n'));
  if (fs.length) out.push(mdTable(['Instrument', 'Call', 'Chance higher', 'Predicted move', `Saved (${zl})`, ''], fs.map((f) => [f.subject, callText(f.call), pct(f.p), spct(f.move), localTime(f.saved_at, true, tz), f.labels.includes('LATE') ? '◷ Late' : f.labels.includes('ARM_CONTAMINATED') ? '⚠ Contaminated' : '✓ Counted']), ['l', 'l', 'r', 'r', 'r', 'l']));
  out.push(`Records are in ${opts.repo ? `\`${opts.repo}\`` : 'the data repository'} under \`streams/ledger/\`.${fs[0] ? ` Each settles after the close on ${day(fs[0].horizon_date)}.` : ''} Open one with \`integrity ledger show <id>\`.`);
  return out.join('\n\n') + '\n';
};
