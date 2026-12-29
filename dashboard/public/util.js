/* Integrity dashboard: shared helpers (formatting, icons, pills, preferences).
   Plain browser JavaScript, no build step, no dependencies. Every formatter is
   null-safe: a missing number shows as "not known", never as 0 or NaN. */
(function () {
  'use strict';
  const IX = (window.IX = window.IX || {});

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  // A writer saved as { kind, id } shows as its id; any other object as JSON, never "[object Object]".
  const textOf = (v) => (v == null ? '' : typeof v === 'object' ? (typeof v.id === 'string' ? v.id : JSON.stringify(v)) : String(v));
  const esc = (v) => textOf(v).replace(/[&<>"']/g, (c) => ESC[c]);
  const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
  const UNKNOWN = '<span class="unknown">not known</span>';
  const DASH = '<span class="muted" aria-label="none">–</span>';
  const MINUS = '−';

  // The sign follows the rounded value, so a tiny negative never shows as "-0.00".
  const signed = (x, dp) => { const r = Number(x.toFixed(dp)); return `${r > 0 ? '+' : r < 0 ? MINUS : ''}${Math.abs(r).toFixed(dp)}`; };
  const roundHalfAway = (x) => { const r = Math.sign(x) * Math.round(Math.abs(Number(x.toPrecision(12)))); return r + 0 || 0; };
  const pct = (p) => (isNum(p) ? `${roundHalfAway(p * 100)}%` : UNKNOWN);
  const spct = (x, dp = 2) => (isNum(x) ? `${signed(x, dp)}%` : UNKNOWN);
  const pts = (x, dp = 2) => (isNum(x) ? `${signed(x, dp)} pts` : UNKNOWN);
  const apts = (x, dp = 2) => (isNum(x) ? `${Math.abs(x).toFixed(dp)} pts` : UNKNOWN);
  // Same rules as core/ledger/report-format.js (a test checks they agree).
  const unsigned = (x, dp) => { const r = Number(x.toFixed(dp)); return `${r < 0 ? MINUS : ''}${Math.abs(r).toFixed(dp)}`; };
  const brier = (x) => (isNum(x) ? unsigned(x, 4) : UNKNOWN);
  const sbrier = (x) => (isNum(x) ? signed(x, 4) : UNKNOWN);
  const money = (x) => { if (!isNum(x)) return UNKNOWN; const r = Number(x.toFixed(2)); return `${r < 0 ? MINUS : ''}$${Math.abs(r).toFixed(2)}`; };
  // While the chain check fails no score of any kind is shown: the same rule as core's holdView
  // (core/ledger/report-format.js). Changes the snapshot in place.
  const holdView = (s) => {
    if (!(s && ((s.summary && s.summary.on_hold) || (s.chain && s.chain.ok === false)))) return s;
    s.held = true;
    (s.forecasts || []).forEach((f) => { f.scores = null; f.held_score = null; if (f.option) f.option = Object.assign({}, f.option, { result: null, value_at_expiry: null }); });
    if (s.experiment) s.experiment = Object.assign({}, s.experiment, { on_hold: true, series: [], calibration: null, by_instrument: [], benchmarks: null, no_action: null, move: null, options: null, sensitivity: [] });
    s.summary = Object.assign({}, s.summary, { on_hold: true, diff: null, pilot: null, byArm: null });
    if (s.summary.simple) s.summary.simple = Object.assign({}, s.summary.simple, { brier: null });
    if (s.explore && !s.explore.on_hold) s.explore = { scope: s.explore.scope, on_hold: true, instruments_planned: s.explore.instruments_planned };
    return s;
  };
  // The same data read at another moment? Everything counts but the clock: when it was read, and any time that is just "now".
  const sameData = (a, b) => {
    const text = (s) => JSON.stringify(s, (k, v) => (k === 'generated_at' || k === 'now' || k === 'checked_at' || k === 'stale' || (v && v === s.now) ? undefined : v));
    return a.rev === b.rev && text(a) === text(b);
  };
  // A project without dates and stages (Owner forecasts only); the CLI uses the same test.
  const isSimple = (s) => !s.stage;
  const price = (x) => (isNum(x) ? `$${x.toFixed(2)}` : UNKNOWN);
  const int = (x) => (isNum(x) ? (x + 0 || 0).toLocaleString('en-US') : UNKNOWN);
  const ratio = (a, b) => (isNum(a) && isNum(b) && b > 0 ? a / b : null);
  const width = (a, b) => { const r = ratio(a, b); return r == null ? 0 : Math.max(0, Math.min(100, r * 100)); };
  const short = (fp) => (fp ? fp.replace('sha256:', '').slice(0, 8) + '…' + fp.slice(-4) : '');
  const plural = (n, one, many) => `${int(n)} ${n === 1 ? one : many || one + 's'}`;
  const cap1 = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

  // ---- time: the project's time zone by default, UTC on request; the other zone is always available.
  // main.js sets the zone from each snapshot (project.timezone, else settings.tz).
  const store = {
    get(k, d) { try { const v = localStorage.getItem('integrity.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('integrity.' + k, JSON.stringify(v)); } catch (e) { /* private mode: keep in memory */ } }
  };
  const prefs = Object.assign({ theme: 'system', time: 'ny', density: 'comfortable', textsize: '100' }, store.get('prefs', {}));
  const tzParts = (iso, tz) => {
    const o = {};
    for (const p of new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(iso))) o[p.type] = p.value;
    return o;
  };
  let projectZone = 'UTC';
  const setZone = (tz) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); projectZone = tz || 'UTC'; } catch (e) { projectZone = 'UTC'; } };
  // The same short names as the command line: "ET" for New York, else what Intl gives at that moment.
  const labelFor = (tz, iso) => {
    if (tz === 'America/New_York') return 'ET';
    if (tz === 'UTC' || tz === 'Etc/UTC') return 'UTC';
    const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, timeZoneName: 'short' }).formatToParts(iso ? new Date(iso) : new Date()).find((x) => x.type === 'timeZoneName');
    return p ? p.value : tz;
  };
  const zone = () => (prefs.time === 'utc' ? 'UTC' : projectZone);
  const other = () => (prefs.time === 'utc' ? projectZone : 'UTC');
  const zoneLabel = (iso) => labelFor(zone(), iso);
  // The project's own zone, whatever the reader's display choice: for values that are project times (the reference time).
  const projectZoneLabel = (iso) => labelFor(projectZone, iso);
  const otherText = (iso) => { const n = tzParts(iso, other()); return `${n.weekday} ${n.day} ${n.month} ${n.year}, ${n.hour}:${n.minute}:${n.second} ${labelFor(other(), iso)}`; };
  const otherShort = (iso) => { const p = tzParts(iso, other()); return `${p.hour}:${p.minute} ${labelFor(other(), iso)}`; };
  // when(iso, { date: false | 'auto', time: false, seconds, both, today })
  // date 'auto' leaves the date out only when the moment is on `today`.
  const when = (iso, opt = {}) => {
    if (!iso || !Number.isFinite(Date.parse(iso))) return UNKNOWN;
    const p = tzParts(iso, zone());
    let showDate = opt.date !== false && opt.time !== 'only';
    if (opt.date === 'auto' && opt.today) { const t = tzParts(opt.today, zone()); showDate = !(t.day === p.day && t.month === p.month && t.year === p.year); }
    const date = `${p.weekday} ${p.day} ${p.month}${opt.year ? ' ' + p.year : ''}`;
    const time = `${p.hour}:${p.minute}${opt.seconds ? ':' + p.second : ''} ${zoneLabel(iso)}`;
    const text = opt.time === false ? date : showDate ? `${date}, ${time}` : time;
    const extra = opt.both && opt.time !== false ? ` <span class="muted">(${esc(otherShort(iso))})</span>` : '';
    return `<time datetime="${esc(iso)}" title="${esc(otherText(iso))}">${esc(text)}</time>${extra}`;
  };
  const dayParts = (ymd) => tzParts(ymd + 'T17:00:00Z', 'UTC');
  // A calendar date that isn't one (from a typed address, say) shows as "not known", never an error.
  const okDay = (ymd) => /^\d{4}-\d{2}-\d{2}$/.test(String(ymd)) && Number.isFinite(Date.parse(ymd + 'T17:00:00Z'));
  const dayLabel = (ymd) => { if (!okDay(ymd)) return UNKNOWN; const p = dayParts(ymd); return `${p.weekday} ${p.day} ${p.month}`; };
  const shortDay = (ymd) => { if (!okDay(ymd)) return UNKNOWN; const p = dayParts(ymd); return `${p.day} ${p.month}`; };

  const svg = (d, extra) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${extra || ''}>${d}</svg>`;
  const ICON = {
    alert: svg('<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/>'),
    x: svg('<path d="M18 6 6 18M6 6l12 12"/>'),
    check: svg('<path d="m5 12 5 5L20 7"/>'),
    clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
    info: svg('<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>'),
    flag: svg('<path d="M5 21V4h11l-2 4 2 4H5"/>'),
    minus: svg('<path d="M6 12h12"/>'),
    half: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2.4"/><path d="M12 4a8 8 0 0 1 0 16Z" fill="currentColor"/></svg>',
    edit: svg('<path d="M4 20h4L19 9l-4-4L4 16v4Z"/>'),
    stop: svg('<rect x="6" y="6" width="12" height="12" rx="1"/>'),
    pause: svg('<path d="M9 5v14M15 5v14"/>'),
    moon: svg('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/>'),
    sun: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
    auto: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor"/></svg>',
    refresh: svg('<path d="M21 12a9 9 0 1 1-2.6-6.4L21 8"/><path d="M21 3v5h-5"/>'),
    help: svg('<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17h.01"/>'),
    back: svg('<path d="M15 18l-6-6 6-6"/>', ' width="16" height="16"'),
    inbox: svg('<path d="M3 13h5l2 3h4l2-3h5"/><path d="M5 5h14l2 8v6H3v-6Z"/>', ' stroke-width="1.6"'),
    lock: svg('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
    plug: svg('<path d="M9 2v6M15 2v6M7 8h10v4a5 5 0 0 1-10 0V8ZM12 17v5"/>'),
    user: svg('<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>')
  };
  const icon = (name, cls) => (ICON[name] || '').replace('<svg', `<svg class="${cls || 'ic'}"`);

  // Every status, label and answer has an icon and words, never colour alone.
  const STATUS = {
    open: ['neutral', 'clock', 'Open', 'The horizon hasn’t been reached yet'],
    waiting: ['warn', 'clock', 'Past due', 'The close has passed and no result has arrived'],
    settled: ['ok', 'check', 'Settled', 'Scored against the close'],
    disputed: ['warn', 'flag', 'Disputed', 'Held out of the main result until the dispute is settled or rejected'],
    closed: ['outline', 'minus', 'Closed, no result', 'No result could be found; still counted']
  };
  const LABEL = {
    LATE: ['warn', 'clock', 'Late', 'Saved after the commit window: left out of the pairs'],
    ARM_CONTAMINATED: ['bad', 'alert', 'Contaminated', 'Arm B reached the tested tool’s data: left out of the pairs'],
    AMENDED: ['info', 'edit', 'Amended', 'Changed before the reference time'],
    AMENDED_LATE: ['info', 'edit', 'Amended late', 'Changed after the reference time: only version 1 counts'],
    REVISED: ['info', 'info', 'Result revised', 'The settlement was corrected; the old one is kept']
  };
  const ANSWER = {
    VERIFIED: ['ok', 'check', 'Verified', 'The value is in a saved observation or response'],
    ABSENT: ['neutral', 'minus', 'Absent', 'The value isn’t there and the response was complete'],
    UNKNOWN: ['outline', 'half', 'Unknown', 'No observation covers the time, or a partial response could change the answer'],
    CONFLICT: ['bad', 'alert', 'Conflict', 'The value the forecast says it used doesn’t match the saved response'],
    LIVE: ['info', 'clock', 'Live value', 'A live tool value: kept, not checked'],
    NOT_RECORDED: ['outline', 'minus', 'Not recorded', 'The forecast didn’t record its data']
  };
  const RUN = {
    ok: ['ok', 'check', 'Saved all'],
    failed: ['bad', 'x', 'Failed'],
    cap: ['warn', 'stop', 'Stopped at cap'],
    partial: ['warn', 'half', 'Partly saved'],
    running: ['neutral', 'clock', 'Running']
  };
  const pill = (def, title) => (def ? `<span class="pill ${def[0]}"${title || def[3] ? ` title="${esc(title || def[3])}"` : ''}>${ICON[def[1]]}${esc(def[2])}</span>` : '');
  const armTag = (a) => (a ? `<span class="arm ${a === 'B' ? 'b' : 'a'}">Arm ${esc(a)}</span>` : '');
  const checkPill = (f) => (f.check === 'CONFLICT' ? pill(['bad', 'alert', 'Data conflict', 'A cited value doesn’t match the saved response']) : f.check === 'UNKNOWN' ? pill(['outline', 'half', 'Check unknown', 'A cited value couldn’t be checked']) : '');
  const statusPills = (f) => [pill(STATUS[f.status])].concat(f.labels.map((l) => pill(LABEL[l]))).concat(checkPill(f) ? [checkPill(f)] : []).join(' ');
  const callText = (c) => (c === 'NO_ACTION' ? 'No action' : c === 'CALL' ? 'Call' : c === 'PUT' ? 'Put' : c ? esc(c) : DASH);
  const moveCls = (x) => (isNum(x) ? (x > 0 ? 'up' : x < 0 ? 'down' : '') : '');

  const applyPrefs = () => {
    const root = document.documentElement;
    if (prefs.theme === 'system') root.removeAttribute('data-theme'); else root.setAttribute('data-theme', prefs.theme);
    root.setAttribute('data-density', prefs.density);
    root.style.setProperty('--zoom', String((+prefs.textsize || 100) / 100));
    const b = $('#theme-btn');
    if (b) { b.innerHTML = ICON[prefs.theme === 'dark' ? 'moon' : prefs.theme === 'light' ? 'sun' : 'auto']; b.setAttribute('aria-label', `Theme: ${prefs.theme}. Change theme`); b.title = `Theme: ${prefs.theme} (click to change)`; }
  };

  // Why forecasts are missing, from counts.missing_by (runs that didn't save everything).
  const missingWhy = (cn) => { const m = cn.missing_by || { failed: cn.missing_runs }; const parts = [m.failed ? plural(m.failed, 'failed run') : '', m.cap ? `${plural(m.cap, 'run')} stopped at the cap` : '', m.partial ? `${plural(m.partial, 'run')} saved only some` : '', m.paused ? 'today’s paused runs' : ''].filter(Boolean); return parts.length ? parts.join(', ') : 'none'; };
  // Same words as unsureText in core/ledger/report-format.js (a test checks they agree).
  const unsureText = (res) => {
    const err = String((res && res.error) || '');
    if (res && res.partial) return `Only part of this was saved: ${err.replace(/\s*Try again with the same request[^.]*\.?\s*$/i, '').replace(/[.\s]+$/, '') || 'a later record didn’t save'}.`;
    const why = (err.match(/^This may or may not have been saved \(([^)]*)\)/i) || [])[1] || err.replace(/\s*Try again with the same request[^.]*\.?(\s*[^.]*never saved twice\.?)?\s*$/i, '').replace(/[.\s]+$/, '');
    return `This may or may not have been saved${why && !/^This may or may not/i.test(why) ? ` (${why})` : ''}.`;
  };
  Object.assign(IX, { unsureText, holdView, sameData, setZone, zone, zoneLabel, projectZoneLabel, isSimple, missingWhy, $, $$, esc, isNum, UNKNOWN, DASH, MINUS, signed, pct, spct, pts, apts, brier, sbrier, money, price, int, ratio, width, short, plural, cap1, store, prefs, tzParts, when, dayLabel, shortDay, ICON, icon, STATUS, LABEL, ANSWER, RUN, pill, armTag, checkPill, statusPills, callText, moveCls, applyPrefs, otherShort });
})();
