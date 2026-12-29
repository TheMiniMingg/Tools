/* Integrity dashboard: data, routing, shell, actions and keyboard.
   It renders the "dashboard.snapshot" v1 from /api/snapshot (or the demo
   fixtures) and never computes scores itself: every number comes from core, so
   the dashboard, the report and the command line agree (Audit Standard C02.08).
   Writes go through the server's preview first (core's ledger.prepare.X), and
   the page re-reads the snapshot after every save. */
(function () {
  'use strict';
  const IX = window.IX;
  const { $, $$, esc, isNum, when, dayLabel, icon, ICON, store, prefs, applyPrefs, hrefFor, price, money, plural, int, brier, pct } = IX;
  const P = IX.pages;

  // ---------------------------------------------------------------- data
  // The local server hands the page a one-time key in the address (?k=…); it's
  // kept for this tab only and sent with every request (Origin and Host are checked too).
  const BOOT_QS = (() => { try { return new URLSearchParams(location.search); } catch (e) { return new URLSearchParams(); } })();
  const KEY = (() => { try { const k = new URLSearchParams(location.search).get('k'); if (k) { sessionStorage.setItem('integrity.key', k); history.replaceState(null, '', location.pathname + location.hash); } return sessionStorage.getItem('integrity.key') || ''; } catch (e) { return ''; } })();
  // `integrity open --project <id>` names the project in the link; otherwise the last one picked here.
  let project = (BOOT_QS.get('k') && BOOT_QS.get('project')) || store.get('project', '');
  store.set('project', project);

  let snap = null;
  let state = 'loading'; // loading | ready | failed
  let fail = null; // { kind: 'offline' | 'denied' | 'error', message }
  let stale = null; // { since, message, kind?, detail? }
  let newer = null; // a newer snapshot found by the background refresh, not shown yet

  const fetchSnapshot = async () => {
    let res;
    try { res = await fetch(`/api/snapshot?project=${encodeURIComponent(project)}`, { headers: { accept: 'application/json', 'x-integrity-key': KEY }, cache: 'no-store' }); } catch (e) { throw { kind: 'offline' }; }
    if (res.status === 401 || res.status === 403) throw { kind: 'denied' };
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw { kind: 'error', message: body.error || `The local server answered ${res.status}.` };
    return body;
  };
  let asked = 0, shown = 0; // reads are numbered: one that comes back after a later one is dropped
  // The refresh buttons while the reader waits (the data repository is asked first, so it can take a few seconds).
  let refreshing = false;
  const setRefreshing = (on) => {
    refreshing = on;
    $$('[data-act="refresh"]').forEach((b) => { if (on) b.setAttribute('aria-disabled', 'true'); else b.removeAttribute('aria-disabled'); });
  };
  /** The shell redrawn outside a page render: focus stays on the button it was on. */
  const reshell = () => { const f = focusSelector(document.activeElement); shell(); if (f && document.activeElement === document.body) { const el = $(f); if (el) el.focus({ preventScroll: true }); } };
  // mode: initial | refresh (the reader asked) | background (quiet) | after (an action saved)
  const load = async (mode) => {
    const n = ++asked;
    if (mode === 'initial') { state = 'loading'; render(); }
    if (mode === 'refresh') setRefreshing(true);
    try {
      const next = await fetchSnapshot().finally(() => { if (mode === 'refresh') setRefreshing(false); });
      if (n < shown) return;
      shown = n;
      // The server says when it couldn't pull the data repository and is showing its last copy.
      stale = next.stale || null;
      IX.setZone((next.project && next.project.timezone) || (next.settings && next.settings.tz) || 'UTC');
      IX.holdView(next);
      // The server answers for the project it found (its default when none was named): follow it.
      if (next.project && next.project.id && next.project.id !== project) { project = next.project.id; store.set('project', project); }
      if (mode === 'background' && snap) {
        if (IX.sameData(next, snap)) { snap = next; newer = null; } else newer = next;
        reshell();
        return;
      }
      snap = next; newer = null; state = 'ready'; fail = null;
      $('#proto').hidden = !next.demo;
      render({ keep: mode !== 'initial' });
      if (stale && mode === 'refresh') toast('Couldn’t refresh. Still showing the older data.', 'bad');
    } catch (e) {
      if (n < shown) return;
      shown = n;
      if (snap && e.kind !== 'denied') { stale = { since: snap.generated_at, message: e.kind === 'offline' ? 'The local server isn’t answering.' : e.message }; reshell(); if (mode === 'refresh') toast('Couldn’t refresh. Still showing the older data.', 'bad'); return; }
      state = 'failed'; fail = e; render();
    }
  };
  const showNewer = () => { if (newer) { snap = newer; newer = null; render({ keep: true }); toast('Showing the latest data.'); } };

  // ---------------------------------------------------------------- routing
  const parse = () => {
    let h = location.hash.replace(/^#\/?/, '');
    let anchor = null;
    const ai = h.indexOf('#'); if (ai >= 0) { anchor = h.slice(ai + 1); h = h.slice(0, ai); }
    const [path, qs] = h.split('?');
    const parts = path.split('/').filter(Boolean);
    const q = {};
    new URLSearchParams(qs || '').forEach((v, k) => { q[k] = v; });
    let id = null; if (parts[1]) { try { id = decodeURIComponent(parts[1]); } catch (e) { id = parts[1]; } }
    return { page: parts[0] || 'overview', id, q, anchor };
  };
  const go = (href) => { if (location.hash === href) render({ keep: true }); else location.hash = href.slice(1); };
  let lastList = '#/forecasts';
  const listPos = {}; // list URL -> { y, key }
  const PAGES = [['overview', 'Overview', 'o'], ['forecasts', 'Forecasts', 'f'], ['experiment', 'Experiment', 'e'], ['data', 'Data checks', 'd'], ['runs', 'Runs and costs', 'r'], ['settings', 'Settings', 's']];
  const ROUTES = { overview: 1, forecasts: 1, forecast: 1, experiment: 1, explore: 1, instrument: 1, data: 1, runs: 1, settings: 1, recovery: 1 };

  // ---------------------------------------------------------------- usage (C02.09)
  // Events: "visit" once per page load; "open" once per navigation to a forecast;
  // time to find runs from the visit (or the last forecast opened) to the next open.
  const usage = store.get('usage', { visits: 0, opened: 0, finds: [] });
  let findFrom = Date.now();
  const track = (ev) => {
    if (ev === 'visit') usage.visits++;
    if (ev === 'open') { usage.opened++; usage.finds.push(Math.round((Date.now() - findFrom) / 1000)); usage.finds = usage.finds.slice(-200); findFrom = Date.now(); }
    store.set('usage', usage);
    fetch('/api/usage', { method: 'POST', headers: { 'content-type': 'application/json', 'x-integrity-key': KEY }, body: JSON.stringify({ event: ev }) }).catch(() => {});
  };

  // ---------------------------------------------------------------- shell
  const shell = () => {
    const r = parse();
    const navPage = r.page === 'forecast' ? 'forecasts' : r.page === 'explore' || r.page === 'instrument' ? 'experiment' : r.page;
    $('#nav').innerHTML = PAGES.map(([id, label]) => `<a href="#/${id}"${navPage === id ? ' aria-current="page"' : ''}>${label}</a>`).join('');
    const s = snap;
    $('#asof').innerHTML = s ? `<span class="asof-t">Data as of ${when(s.generated_at)}</span>${newer ? '<button class="btn sm accent" data-act="show-newer">Newer data: update</button>' : ''}<button class="icon-btn sm" data-act="refresh" aria-label="Refresh data now" title="Refresh data now"${refreshing ? ' aria-disabled="true"' : ''}>${ICON.refresh}</button>` : '';
    const proj = $('#project');
    if (proj) { proj.hidden = !s || s.projects.length < 2; if (s) proj.innerHTML = s.projects.map((p) => `<option value="${esc(p.id)}"${p.id === s.project.id ? ' selected' : ''}>${esc(p.name)}</option>`).join(''); }
    $('#who').innerHTML = s ? `${icon('user', 'ic-s')}<span>Acting as <b>${esc(s.user)}</b></span>` : '';
    const banners = [];
    if (stale) {
      const reach = !stale.kind || stale.kind === 'unreachable';
      banners.push(`<div class="banner ${stale.kind === 'refused' ? 'bad' : 'warn'}" role="${stale.kind === 'refused' ? 'alert' : 'status'}">${icon('alert')}<span><strong>Showing older data.</strong> These numbers are from ${when(stale.since)}. ${esc(stale.message)} ${reach ? 'Check that the data repository is reachable; the page' : 'The page'} tries again every minute.${stale.detail ? ` <span class="small stale-detail">Details: ${esc(stale.detail)}</span>` : ''}</span><button class="btn sm" data-act="refresh">Try again</button></div>`);
    }
    if (s && s.paused) banners.push(`<div class="banner warn" role="status">${icon('pause')}<span><strong>Scheduled runs are paused</strong> (${esc({ all: 'both arms and the observer', arms: 'both arms', observer: 'the observer' }[s.paused.scope])}) by ${esc(s.paused.by)} ${when(s.paused.at)}${s.paused.until ? `, until ${when(s.paused.until)}` : ', with no end time'}. Reason: ${esc(s.paused.reason)}</span><button class="btn sm" data-act="resume">Resume…</button></div>`);
    // A calendar gap is not a chain problem: the page itself says what to do, so no banner repeats it.
    if (s && !s.chain.ok && s.broken !== 'calendar' && r.page !== 'recovery') banners.push(`<div class="banner bad" role="alert">${icon('alert')}<span><strong>Chain check failed. Results are on hold.</strong> ${esc(s.chain.problems[0].detail)}</span><a class="btn sm" href="#/recovery">How to restore</a></div>`);
    $('#banners').innerHTML = banners.join('');
    let title = (PAGES.find((p) => p[0] === navPage) || ['', r.page === 'recovery' ? 'Chain check' : 'Integrity'])[1];
    if (r.page === 'forecast' && s) { const f = s.forecasts.find((x) => x.id === r.id); if (f) title = f.question ? f.question : `${f.subject}, ${dayLabel(f.date)}, Arm ${f.arm}`; }
    if (r.page === 'explore') title = 'Explore';
    if (r.page === 'instrument') { const sym = String(r.id || '').trim().toUpperCase(); title = s && s.explore && (s.explore.instruments_planned || []).includes(sym) ? `${sym} pairs` : 'Instrument not found'; }
    document.title = `${title} · Integrity${s && s.projects.length > 1 ? ` · ${s.project.name}` : ''}`;
  };

  // ---------------------------------------------------------------- render
  let observers = [];
  let lastRoute = null, lastPage = null;
  let focusNext = null; // after a save: where focus goes once the page is re-read
  let cameFrom = null; // the page a forecast was opened from, for Esc
  const focusSelector = (ae) => {
    if (!ae || ae === document.body || !(ae instanceof Element)) return null;
    if (ae.dataset.key) return `${ae.tagName.toLowerCase()}[data-key="${CSS.escape(ae.dataset.key)}"]`;
    if (ae.type === 'radio' && ae.name) return `input[name="${CSS.escape(ae.name)}"][value="${CSS.escape(ae.value)}"]`;
    if (ae.dataset.set) return `[data-set="${CSS.escape(ae.dataset.set)}"]`;
    if (ae.id) return `#${CSS.escape(ae.id)}`;
    if (ae.dataset.act) return `[data-act="${ae.dataset.act}"]${ae.dataset.id ? `[data-id="${CSS.escape(ae.dataset.id)}"]` : ''}`;
    if (ae.dataset.sort) return `[data-sort="${ae.dataset.sort}"]`;
    if (ae.getAttribute('href')) return `a[href="${CSS.escape(ae.getAttribute('href'))}"]`;
    return null;
  };
  const render = (opt = {}) => {
    const r = parse();
    const routeKey = location.hash || '#/overview';
    // A change of filters, sort or page is the same page: keep focus and scroll.
    const pageKey = `${r.page}/${r.id || ''}`;
    const sameRoute = routeKey === lastRoute || (pageKey === lastPage && !r.anchor);
    if (pageKey !== lastPage && r.page === 'forecast' && lastPage && !lastPage.startsWith('forecast/')) cameFrom = lastRoute;
    // Keep the reader's place on a re-render: focus (by a stable key) and scroll.
    const ae = document.activeElement;
    const fsel = focusSelector(ae);
    const caret = ae && ae.selectionStart != null && ae.type !== 'number' ? ae.selectionStart : null;
    const y = window.scrollY;
    shell();
    observers.forEach((o) => o.disconnect()); observers = [];
    const main = $('#main');
    if (state === 'loading') { main.innerHTML = P.loading(); lastRoute = routeKey; lastPage = pageKey; return; }
    if (state === 'failed') { main.innerHTML = P.failed(fail.kind, fail.message); lastRoute = routeKey; lastPage = pageKey; return; }
    const ctx = { s: snap, r, lastList, savedViews: store.get('views', []), usage };
    const notFound = `<div class="card empty">${icon('inbox')}<h2>Page not found</h2><p>There’s no page at this address.</p><a class="btn" href="#/overview">Go to Overview</a></div>`;
    // A page that can't be drawn (a mistyped address, say) shows a message, never the previous page.
    let html;
    try { html = snap.broken && ROUTES[r.page] && (r.page !== 'recovery' || snap.broken === 'calendar') ? P.broken(snap) : ROUTES[r.page] ? P[r.page](ctx) : notFound; } catch (e) { console.error(e); html = `<div class="card empty">${icon('alert')}<h2>This page couldn’t be shown</h2><p>Something in the address or the data didn’t fit. Nothing was changed.</p><a class="btn" href="#/overview">Go to Overview</a></div>`; }
    main.innerHTML = html;
    const s = snap;
    const watch = (id, draw) => { const el = document.getElementById(id); if (!el) return; let w0 = -1, h0 = -1; const ro = new ResizeObserver(() => requestAnimationFrame(() => { if (!el.isConnected || (el.clientWidth === w0 && el.clientHeight === h0)) return; draw(el); w0 = el.clientWidth; h0 = el.clientHeight; })); ro.observe(el); observers.push(ro); };
    if (s.experiment) {
      const v = P.verdict(s);
      watch('fig-ci', (el) => IX.drawCI(el, v.interim));
      watch('fig-ov', (el) => IX.drawLine(el, s.experiment.series, { gaps: s.experiment.gaps }));
      watch('fig-exp', (el) => IX.drawLine(el, s.experiment.series, { benchmarks: true, gaps: s.experiment.gaps }));
      watch('fig-cal', (el) => IX.drawCal(el, s.experiment.calibration));
    }
    if (s.explore && !s.explore.empty && !s.explore.on_hold) {
      const x = s.explore;
      watch('fig-forest', (el) => IX.drawForest(el, x.conditions, x.overall, x.min_days));
      watch('fig-heat', (el) => IX.drawHeat(el, x.grid, P.HEAT_CAP));
      watch('fig-roll', (el) => IX.drawRoll(el, x.rolling));
      watch('fig-hist', (el) => IX.drawHist(el, x.confidence));
      watch('fig-scatter', (el) => IX.drawScatter(el, x.moves));
      if (r.page === 'instrument') watch('fig-ibars', (el) => IX.drawDiffBars(el, x.grid.cells.filter((g) => g.subject === String(r.id || '').trim().toUpperCase()).sort((a, b) => (a.date < b.date ? -1 : 1))));
    }
    if (s.experiment) {
      const mo = (s.runs.months || []).find((m) => m.ym === r.q.month) || s.runs.month;
      watch('fig-spend', (el) => IX.drawSpend(el, mo.days));
    }
    if (r.page === 'forecasts') lastList = routeKey;
    if (sameRoute) {
      window.scrollTo(0, y);
      if (fsel) { const el = $(fsel); if (el) { el.focus({ preventScroll: true }); if (caret != null && el.setSelectionRange) try { el.setSelectionRange(caret, caret); } catch (e) { /* not a text field */ } const tr = el.closest && el.closest('tr.row'); if (tr) markRow(tr); } }
    } else {
      lastRoute = routeKey;
      if (r.page === 'forecast' && r.id) track('open');
      const pos = listPos[routeKey];
      if (r.page === 'forecasts' && pos) {
        requestAnimationFrame(() => { window.scrollTo(0, pos.y); const el = pos.key && $(`#main a.rowlink[data-key="${CSS.escape(pos.key)}"]`); if (el) { el.focus({ preventScroll: true }); markRow(el.closest('tr')); } });
      } else {
        const target = r.anchor ? document.getElementById(r.anchor) : r.q.run ? document.getElementById('run-' + r.q.run) : r.q.section ? document.getElementById('sec-' + r.q.section) : null;
        if (target) requestAnimationFrame(() => target.scrollIntoView({ block: 'start' }));
        else window.scrollTo(0, 0);
        // Move focus to the page heading for screen readers, without scrolling.
        const h1 = $('#main h1'); if (h1 && !target && !opt.keep) { h1.setAttribute('tabindex', '-1'); h1.focus({ preventScroll: true }); }
      }
    }
    if (focusNext) {
      const el = $(focusNext) || $('#main h1');
      if (el) { if (el.matches('h1,h2,section')) el.setAttribute('tabindex', '-1'); el.focus({ preventScroll: true }); }
      focusNext = null;
    }
    lastRoute = routeKey; lastPage = pageKey;
  };
  const markRow = (tr) => { $$('#main tr.row.sel').forEach((x) => { if (x !== tr) x.classList.remove('sel'); }); if (tr) tr.classList.add('sel'); };

  // ---------------------------------------------------------------- dialogs and toasts
  const toast = (msg, kind) => { const t = document.createElement('div'); t.className = 'toast' + (kind ? ' ' + kind : ''); t.setAttribute('role', kind === 'bad' ? 'alert' : 'status'); t.textContent = msg; $('#toasts').appendChild(t); setTimeout(() => t.remove(), 5200); };
  let lastFocus = null, dialogClosedAt = 0;
  const dialog = (html, onSubmit) => {
    lastFocus = document.activeElement;
    const d = $('#dlg');
    d.innerHTML = html;
    const h = d.querySelector('h2'); if (h) { h.id = 'dlg-h'; d.setAttribute('aria-labelledby', 'dlg-h'); }
    d.showModal();
    const first = d.querySelector('input:not([type=hidden]):not([type=radio]),textarea,select,button.primary');
    if (first) first.focus();
    d.onclose = () => { d.innerHTML = ''; dialogClosedAt = Date.now(); if (lastFocus && lastFocus.isConnected && lastFocus.focus) lastFocus.focus(); };
    // Esc with typed text asks first: a second Esc within 4 seconds discards it.
    let warnedAt = 0;
    d.oncancel = (e) => {
      const typed = [...d.querySelectorAll('input:not([type=radio]):not([type=hidden]),textarea')].some((x) => x.value !== x.defaultValue);
      if (typed && Date.now() - warnedAt > 4000) { e.preventDefault(); warnedAt = Date.now(); const f = d.querySelector('.foot'); if (f && !d.querySelector('.esc-warn')) f.insertAdjacentHTML('beforebegin', '<p class="small warn-t esc-warn" role="status">You’ve typed something. Press Esc again to discard it, or Cancel.</p>'); }
    };
    d.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => d.close()));
    const form = d.querySelector('form');
    if (form) form.addEventListener('submit', (e) => { e.preventDefault(); if (onSubmit) onSubmit(new FormData(form), d, form); });
    return d;
  };

  // ---------------------------------------------------------------- writes
  let reqN = 0;
  // One request ID per dialog, for its previews and its save: the preview shows the real IDs, and a retry is safe.
  const newRequestId = () => `dash-${Date.now().toString(36)}-${++reqN}`; // no ':' (core keeps them for its own)
  const api = async (path, body, preview, rid) => {
    const b = Object.assign({}, body, { rev: snap.rev, preview: !!preview, request_id: rid || newRequestId() });
    try {
      const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-integrity-key': KEY }, body: JSON.stringify(b) });
      const out = await res.json().catch(() => ({}));
      return Object.assign({ status: res.status, ok: res.ok }, out);
    } catch (e) { return { status: 0, ok: false, code: 'OFFLINE', error: 'The local server isn’t answering. Nothing was saved.' }; }
  };
  // Preview, then confirm. The preview is the exact record the server would save.
  const confirmFlow = (cfg) => {
    let saved = false;
    const d = dialog(`<form class="dlg"><h2>${esc(cfg.title)}</h2>${cfg.intro ? `<p class="small muted">${cfg.intro}</p>` : ''}${cfg.fields || ''}
      <div class="preview"><h3>What will be saved</h3><div id="pv-sum" class="small" aria-live="polite">Fill in the fields to see the record.</div>
      <details><summary class="small">The record itself</summary><pre id="pv-rec"></pre></details></div>
      <p class="small muted">${icon('user', 'ic-s')} Saved as <b>${esc(snap.user)}</b>. Records can’t be edited or deleted; a mistake is fixed with a new record.</p>
      <div class="foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary" id="pv-ok" disabled>${esc(cfg.confirm || 'Save')}</button></div></form>`, async (fd, dd) => {
      const ok = $('#pv-ok', dd);
      if (!shown || ok.disabled) return; // the form changed after the preview: wait for the new one
      ok.disabled = true; ok.textContent = 'Saving…';
      const out = await api(cfg.path, shown, false, rid);
      if (out.ok) { saved = true; focusNext = cfg.focusAfter || '#main h1'; dd.close(); await load('after'); toast(out.code === 'FINISHED_EARLIER_RESULT' ? (out.message || 'Finished the earlier save; what you typed wasn’t saved.') : out.note ? out.note : cfg.done ? cfg.done(out) : 'Saved.'); return; }
      if (out.code === 'STALE_PAGE') { saved = true; dd.close(); await load('after'); toast(out.error, 'bad'); return; }
      // A store or network failure, or a save that stopped part way: it may be saved. The same request
      // (same ID, same values) is safe to send again; core never saves it twice.
      if (out.maybe_saved || out.partial) {
        $('#pv-sum', dd).innerHTML = `<p class="warn-t" role="alert">${icon('alert', 'ic-s')} ${esc(IX.unsureText(out))}</p><p class="small">Trying again is safe: the same request is never saved twice. Don’t change the fields, or it becomes a new request.</p>`;
        ok.textContent = 'Try again'; ok.disabled = false; return;
      }
      $('#pv-sum', dd).innerHTML = `<span class="down">${esc(out.error)}</span>`; ok.textContent = cfg.confirm || 'Save';
    });
    if (cfg.onCancel) d.addEventListener('close', () => { if (!saved) cfg.onCancel(); }, { once: true });
    const form = d.querySelector('form');
    let t = null, seq = 0, shown = null; // shown: the body whose preview is on screen
    const rid = newRequestId();
    const stale = () => {
      if (shown && JSON.stringify(cfg.body(new FormData(form))) === JSON.stringify(shown)) return false; // nothing changed: keep the preview
      ++seq; shown = null; $('#pv-ok', d).disabled = true; return true;
    };
    const update = async () => {
      const my = ++seq;
      // A required field still empty: say so here rather than ask the server for a refusal.
      if (!form.checkValidity()) { $('#pv-sum', d).textContent = 'Fill in the required fields to see the record.'; $('#pv-ok', d).disabled = true; return; }
      const body = cfg.body(new FormData(form));
      const out = await api(cfg.path, body, true, rid);
      if (my !== seq || !d.open) return;
      const ok = $('#pv-ok', d), sum = $('#pv-sum', d), rec = $('#pv-rec', d);
      if (out.record) rec.textContent = JSON.stringify(out.record, null, 2);
      if (out.ok && out.code === 'FINISHES_EARLIER_RESULT') { shown = body; sum.innerHTML = `<p class="warn-t">${icon('alert', 'ic-s')} ${esc(out.message || 'An earlier save is finished instead.')} The values you typed aren’t saved.</p>`; ok.disabled = false; }
      else if (out.ok) { shown = body; sum.innerHTML = cfg.summary(out.record, out) + (out.note ? `<p class="warn-t">${icon('alert', 'ic-s')} ${esc(out.note)}</p>` : '') + (out.warnings && out.warnings.length ? `<p class="warn-t">${icon('alert', 'ic-s')} ${out.warnings.map(esc).join(' ')}</p>` : ''); ok.disabled = false; }
      // A preview never writes, so a store failure here saved nothing.
      else if (out.maybe_saved) { sum.innerHTML = `<span class="down">The data repository didn’t answer, so there’s no preview. Nothing was saved.</span> <button type="button" class="btn sm" data-repreview>Check again</button>`; ok.disabled = true; $('[data-repreview]', d).addEventListener('click', () => { sum.textContent = 'Checking…'; update(); }); }
      else { sum.innerHTML = `<span class="down">${esc(out.error)}</span>`; ok.disabled = true; if (cfg.onError) cfg.onError(out, d); }
    };
    form.addEventListener('input', () => { if (stale()) { clearTimeout(t); t = setTimeout(update, 150); } });
    form.addEventListener('change', () => { if (stale()) { clearTimeout(t); t = setTimeout(update, 0); } });
    update();
  };
  const forecastById = (id) => snap.forecasts.find((x) => x.id === id);
  const plainDay = (ymd) => dayLabel(ymd).replace(/<[^>]+>/g, '');
  const closeWords = (f) => `the ${f.subject} close on ${plainDay(f.horizon_date)}`;
  const pairsWords = (f) => { const both = snap.forecasts.filter((x) => x.outcome_id === f.outcome_id); return `${plural(both.length, 'forecast')} (${both.map((x) => `Arm ${x.arm}`).join(' and ')})`; };

  const actDispute = (id) => {
    const f = forecastById(id);
    const both = snap.forecasts.filter((x) => x.outcome_id === f.outcome_id);
    const inPair = both.length === 2 && both.every((x) => x.status === 'settled' && !x.labels.includes('LATE') && !x.labels.includes('ARM_CONTAMINATED'));
    confirmFlow({
      title: `Dispute ${f.subject}’s close on ${plainDay(f.horizon_date)}`, path: '/api/disputes', confirm: 'Open the dispute',
      intro: `A dispute is about the close, so it covers ${esc(pairsWords(f))}. Their scores are held out of every result until someone settles it with a corrected close. The settled close was ${price(f.settlement.close)}.`,
      fields: '<div class="field"><label for="d-reason">Why is the close wrong? (required)</label><textarea id="d-reason" name="reason" required></textarea></div><div class="field"><label for="d-ev">Evidence</label><input id="d-ev" name="evidence" placeholder="A link, or where the evidence is saved in the data repository"></div>',
      body: (fd) => ({ outcome_id: f.outcome_id, reason: String(fd.get('reason') || ''), evidence: String(fd.get('evidence') || '') }),
      summary: (rec) => `<p>Opens a dispute on ${esc(closeWords(f))}. ${esc(rec.forecasts.join(' and '))} will be held out, which takes <b>${inPair ? '1 matched pair' : 'no matched pairs'}</b> out of the results until it’s settled.</p>`,
      done: () => 'Dispute opened. The forecasts are held out until it’s settled.'
    });
  };
  const actSettle = (id) => {
    const f = forecastById(id);
    const disputed = f.status === 'disputed';
    confirmFlow({
      title: disputed ? `Settle the dispute on ${f.subject}` : `Settle ${f.subject} by hand`, path: '/api/settlements', confirm: disputed ? 'Settle the dispute' : 'Save the settlement',
      intro: `${disputed ? `This settles dispute ${esc(f.dispute.id)} with a corrected close and keeps the old settlement, marked as replaced.` : 'Use this only when the close is past and no automatic result has arrived.'} It covers ${esc(pairsWords(f))}. Reference price ${price(f.ref_price)}.`,
      fields: `${disputed && isNum(f.dispute.proposed_close) ? `<p class="small">The dispute says the close was <b>${price(f.dispute.proposed_close)}</b>; it’s filled in below. Check it against the evidence before saving.</p>` : ''}<div class="field"><label for="s-close">Official close on ${plainDay(f.horizon_date)} (US dollars)</label><input id="s-close" name="close" type="number" step="0.01" inputmode="decimal" required${disputed && isNum(f.dispute.proposed_close) ? ` value="${esc(String(f.dispute.proposed_close))}"` : ''}></div><div class="field"><label for="s-ev">Where the close comes from (required)</label><input id="s-ev" name="evidence" required placeholder="For example: Nasdaq official close, evidence/D-0002.png"></div>`,
      body: (fd) => ({ outcome_id: f.outcome_id, close: parseFloat(fd.get('close')), evidence: String(fd.get('evidence') || '') }),
      summary: (rec, out) => `${effectsTable(out.effects)}${disputed ? `<p>${rejoinWords(f)}</p>` : ''}<p>Settles ${esc(closeWords(f))} at <b>${price(rec.value)}</b>${out.effects && out.effects[0] && out.effects[0].after ? `, which is ${out.effects[0].after.y ? 'higher' : 'not higher'} than the reference price of ${price(f.ref_price)}` : ''}, for ${esc(rec.forecasts.join(' and '))}.${rec.resolves_dispute ? ` Resolves dispute ${esc(rec.resolves_dispute)}.` : ''}${rec.revises ? ` Replaces settlement ${esc(rec.revises)}, which is kept.` : ''}</p>`,
      done: () => (disputed ? 'Dispute settled. The new close is in every result now.' : 'Settlement saved.')
    });
  };
  // Before and after, as the server worked them out (the page computes no score).
  // While on hold the Brier column is left out (the same rule as the snapshot's holdView).
  const effectsTable = (ef) => { if (!ef || !ef.length) return ''; const sc = !snap.held; return `<table class="small eff"><caption class="sr">What changes</caption><thead><tr><th scope="col"></th><th scope="col">Close</th><th scope="col">Outcome</th>${sc ? '<th scope="col" class="num">Brier</th>' : ''}</tr></thead><tbody>${ef.map((x) => `<tr><th scope="row">Arm ${esc(x.arm)} <span class="muted">(${pct(x.p)})</span></th><td>${x.before ? `${price(x.before.close)} → ` : ''}<b>${price(x.after.close)}</b></td><td>${x.before ? `${x.before.y ? 'Higher' : 'Not higher'} → ` : ''}<b>${x.after.y ? 'Higher' : 'Not higher'}</b>${x.before && x.before.y !== x.after.y ? ' <span class="warn-t">(flips)</span>' : ''}</td>${sc ? `<td class="num">${x.before ? `${brier(x.before.brier)} → ` : ''}<b>${brier(x.after.brier)}</b></td>` : ''}</tr>`).join('')}</tbody></table>${sc ? '' : '<p class="small muted">Brier scores are on hold while the chain check fails.</p>'}`; };
  // Both forecasts of a disputed result rejoin the pairs once it's resolved (when neither is late or contaminated).
  const rejoinWords = (f) => {
    const both = snap.forecasts.filter((x) => x.outcome_id === f.outcome_id);
    const ok = both.length === 2 && both.every((x) => !x.labels.includes('LATE') && !x.labels.includes('ARM_CONTAMINATED'));
    if (!ok) return 'The scores go back into the results; the pair stays out of the matched pairs (one forecast is late, contaminated or missing).';
    const pilot = f.stage === 'pilot', cur = pilot ? snap.summary.pilot : snap.summary.diff;
    if (snap.held || !cur || !isNum(cur.pairs)) return `The pair rejoins the ${pilot ? 'pilot' : 'main-experiment'} matched pairs. Results are on hold while the chain check fails, so no counts are shown.`;
    return `The pair rejoins the ${pilot ? 'pilot' : 'main-experiment'} matched pairs: ${int(cur.pairs)} → ${int(cur.pairs + 1)}. The page shows the new result after saving.`;
  };
  // Rejecting changes no score: the held scores simply count again.
  const keptTable = (f) => { const both = snap.forecasts.filter((x) => x.outcome_id === f.outcome_id); return `<table class="small eff"><caption class="sr">Scores that count again</caption><thead><tr><th scope="col"></th><th scope="col">Close</th><th scope="col">Outcome</th><th scope="col" class="num">Brier</th></tr></thead><tbody>${both.map((x) => `<tr><th scope="row">Arm ${esc(x.arm)} <span class="muted">(${Math.round(x.p * 100)}%)</span></th><td>${price(x.settlement.close)}, kept</td><td>${x.settlement.y ? 'Higher' : 'Not higher'}</td><td class="num">${snap.held ? 'On hold' : `${brier(x.held_score && x.held_score.brier)}, counts again`}</td></tr>`).join('')}</tbody></table>`; };
  const actRejectDispute = (id) => {
    const f = forecastById(id);
    confirmFlow({
      title: `Reject the dispute on ${f.subject}’s close`, path: '/api/disputes/reject', confirm: 'Reject the dispute',
      intro: `Use this when the settled close of ${price(f.settlement.close)} turns out to be right. Dispute ${esc(f.dispute.id)} is closed, the settlement stays as it is with no “revised” label, and ${esc(pairsWords(f))} count again.`,
      fields: '<div class="field"><label for="rj-reason">Why is the settled close right? (required)</label><textarea id="rj-reason" name="reason" required></textarea></div><div class="field"><label for="rj-ev">Evidence</label><input id="rj-ev" name="evidence" placeholder="For example: Nasdaq official close matches"></div>',
      body: (fd) => ({ outcome_id: f.outcome_id, reason: String(fd.get('reason') || ''), evidence: String(fd.get('evidence') || '') }),
      summary: (rec) => `${keptTable(f)}<p>Closes dispute ${esc(rec.dispute_id)} as rejected and keeps settlement ${esc(rec.keeps_settlement)}. ${rejoinWords(f)}</p>`,
      done: () => 'Dispute rejected. The settled close stands.'
    });
  };
  const actReview = (key) => {
    const a = snap.attention.find((x) => x.key === key); if (!a) return;
    confirmFlow({
      title: 'Mark as reviewed', path: '/api/reviews', confirm: 'Mark reviewed', focusAfter: '#att-h',
      intro: `<b>${esc(a.title)}.</b> ${esc(a.detail)}`,
      fields: '<div class="field"><label for="rv-note">What did you check? (required, recorded)</label><input id="rv-note" name="note" required placeholder="For example: search provider outage; nothing to fix"></div>',
      body: (fd) => ({ target: a.target, kind: a.review_kind, note: String(fd.get('note') || '') }),
      summary: () => '<p>Saves a note with your name. The item leaves the attention list; nothing about the results changes.</p>',
      done: () => 'Marked reviewed.'
    });
  };
  const actCloseOutcome = (id) => {
    const f = forecastById(id);
    confirmFlow({
      title: `Close ${f.subject} without a result`, path: '/api/closures', confirm: 'Close without a result',
      intro: `For when no close will ever exist. It covers ${esc(pairsWords(f))}; they stay in every count as closed.`,
      fields: '<div class="field"><label for="c-reason">Why can’t a result be found? (required)</label><textarea id="c-reason" name="reason" required></textarea></div>',
      body: (fd) => ({ outcome_id: f.outcome_id, reason: String(fd.get('reason') || '') }),
      summary: (rec) => `<p>Closes ${esc(closeWords(f))} without a result for ${esc(rec.forecasts.join(' and '))}.</p>`,
      done: () => 'Closed without a result.'
    });
  };
  const SCOPE = { all: 'both arms and the observer', arms: 'both arms', observer: 'the observer' };
  const timeList = (ts) => ts.map((t) => when(t, { date: 'auto', today: snap.now })).join(', ');
  // The jobs a pause stops first, leaving out any that fall after its end time.
  const stopsFor = (scope, until) => {
    const sc = snap.schedule; if (!sc) return '';
    const before = (t) => !until || t < until;
    const obsT = sc.observer_today.filter(before);
    const obs = obsT.length ? `the observer at ${timeList(obsT)}` : sc.observer && before(sc.observer) && !sc.observer_today.length ? `the observer from ${when(sc.observer, { date: 'auto', today: snap.now })}` : '';
    const arms = sc.arms && before(sc.arms) ? `Arm A and Arm B on ${when(sc.arms, { date: 'auto', today: snap.now })}` : '';
    const parts = (scope === 'observer' ? [obs] : scope === 'arms' ? [arms] : [obs, arms]).filter(Boolean);
    return parts.length ? parts.join(', then ') : '';
  };
  // hh:mm on day ymd in the project's time zone, as an exact time (the same steps as core's zonedTime).
  const projectTz = () => (snap && ((snap.project && snap.project.timezone) || (snap.settings && snap.settings.tz))) || 'UTC';
  const zonedIso = (ymd, hh, mm) => {
    const tz = projectTz(), want = Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10), hh, mm);
    const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    let t = want;
    for (let i = 0; i < 3; i++) { const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value])); const shown = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute); if (shown === want) break; t += want - shown; }
    return new Date(t).toISOString().replace(/\.\d+Z$/, 'Z');
  };
  const actPause = () => confirmFlow({
    title: 'Pause scheduled runs', path: '/api/pause', confirm: 'Pause',
    intro: 'Runs stop from the next scheduled time. Each trading day while paused is missing in every report, for whatever is paused. The 17:00 settlement keeps running, so forecasts already saved still settle. (The observer is the job that saves the tested source’s data on a schedule, so Arm A’s citations can be checked.)',
    fields: `<fieldset class="field"><legend>What to pause</legend>${[['all', 'Both arms and the observer'], ['arms', 'Both arms only (the observer keeps recording)'], ['observer', 'The observer only']].map(([v, l], i) => `<label class="radio"><input type="radio" name="scope" value="${v}"${i === 0 ? ' checked' : ''}> ${l}</label>`).join('')}</fieldset><div class="field"><label for="p-until">Resume automatically on (optional, at 09:00 in the project’s time zone)</label><input id="p-until" name="until" type="date" min="${esc(snap.today.date)}"></div><div class="field"><label for="p-reason">Reason (required, recorded)</label><input id="p-reason" name="reason" required placeholder="For example: data source maintenance"></div>`,
    body: (fd) => ({ reason: String(fd.get('reason') || ''), scope: fd.get('scope'), until: fd.get('until') ? zonedIso(String(fd.get('until')), 9, 0) : null }),
    summary: (rec, out) => {
      const to = rec.changes[0].to, e = (out && out.estimate) || null;
      const stops = stopsFor(to.scope, to.until);
      const first = !stops ? 'Nothing is scheduled before then, so nothing stops.' : `First to stop: ${stops}.`;
      const cost = !e ? '' : to.until
        ? (e.arm_days.length || e.observer_runs ? ` Missed, and never redone: ${[e.arm_days.length ? `${plural(e.arm_days.length, 'trading day')} of forecast runs (${int(e.forecasts)} forecasts, ${e.arm_days.length === 1 ? dayLabel(e.arm_days[0]) : `${dayLabel(e.arm_days[0])} to ${dayLabel(e.arm_days[e.arm_days.length - 1])}`})` : '', e.observer_runs ? `${plural(e.observer_runs, 'observer run')}` : ''].filter(Boolean).join(' and ')}.` : '')
        : ` Each trading day while paused misses ${[e.per_day.forecasts ? `${e.per_day.forecasts} forecasts` : '', e.per_day.observer_runs ? `${e.per_day.observer_runs} observer runs` : ''].filter(Boolean).join(' and ')}; they’re never redone.`;
      return `<p>Pauses ${esc(SCOPE[to.scope])}${to.until ? ` until ${when(to.until)}` : ' until someone resumes'}. ${first}${cost}${to.scope === 'observer' ? ' The arms keep running, so Arm A’s data checks for those times will show UNKNOWN.' : ''} The 17:00 settlement still runs${snap.today.due_today ? `, so the ${snap.today.due_today} forecasts due at today’s close settle as usual` : ''}.</p>${e && e.crosses_end ? `<p class="warn-t">${icon('alert', 'ic-s')} This runs past the experiment’s last day (${dayLabel(e.end_date || snap.stage.end_date)}): every remaining day would be missing, and the plan doesn’t extend it.</p>` : e && e.crosses_main_start ? `<p class="warn-t">${icon('alert', 'ic-s')} This runs past the start of the main experiment (${dayLabel(snap.stage.main_start)}). Its first days would be missing, and the plan doesn’t move the start.</p>` : ''}`;
    },
    done: () => 'Paused. Resume from Settings or the banner.'
  });
  const actResume = () => confirmFlow({
    title: 'Resume scheduled runs', path: '/api/resume', confirm: 'Resume',
    intro: `Paused by ${esc(snap.paused.by)} ${when(snap.paused.at)}: ${esc(snap.paused.reason)}`,
    fields: '<div class="field"><label for="r-reason">Note (optional, recorded)</label><input id="r-reason" name="reason" placeholder="For example: maintenance finished"></div>',
    body: (fd) => ({ reason: String(fd.get('reason') || '') }),
    summary: () => { const m = snap.paused.missed || []; return `<p>${m.length ? `Missed while paused, and staying missing: ${m.map((x) => `${esc(x.job)} at ${when(x.at, { date: 'auto', today: snap.now })}`).join(', ')}. ` : 'Nothing was missed yet. '}Next: ${stopsFor(snap.paused.scope)}.</p>`; },
    done: () => 'Resumed.'
  });
  const SETTING_LABEL = {
    reference_time: (a, b) => `Reference time changed from ${a} to ${b} ${IX.projectZoneLabel()}`,
    horizon_trading_days: (a, b) => `Horizon changed from ${a} to ${b} trading days`,
    commit_window_minutes: (a, b) => `Commit window changed from ${a} to ${b} minutes`,
    'caps.run': (a, b) => `Run cap changed from $${a.toFixed(2)} to $${b.toFixed(2)}`,
    'caps.day': (a, b) => `Day cap changed from $${a.toFixed(2)} to $${b.toFixed(2)}`,
    'freshness_seconds.quotes': (a, b) => `Freshness limit for quotes changed from ${a} to ${b} seconds`,
    'freshness_seconds.chains': (a, b) => `Freshness limit for option chains changed from ${a / 60} to ${b / 60} minutes`,
    'freshness_seconds.bars': (a, b) => `Freshness limit for daily bars changed from ${a / 86400} to ${b / 86400} trading days`,
    arm_b_blocked: (a, b) => { const add = b.filter((x) => !a.includes(x)), rm = a.filter((x) => !b.includes(x)); return `${add.length ? `Blocked ${add.join(', ')}` : ''}${add.length && rm.length ? '; ' : ''}${rm.length ? `Unblocked ${rm.join(', ')}` : ''} for Arm B`; },
    instruments: (a, b) => { const add = b.filter((x) => !a.includes(x)), rm = a.filter((x) => !b.includes(x)); return `${add.length ? `Added ${add.join(', ')}` : ''}${add.length && rm.length ? '; ' : ''}${rm.length ? `Removed ${rm.join(', ')}` : ''} (instruments)`; }
  };
  const getSetting = (key) => key.split('.').reduce((o, p) => o[p], snap.settings);
  const actSetting = (key, value, input) => {
    const from = getSetting(key);
    const label = SETTING_LABEL[key] ? SETTING_LABEL[key](from, value) : `${key} changed`;
    const restore = () => { if (input && input.isConnected) input.value = input.dataset.orig; };
    confirmFlow({
      title: 'Change a setting', path: '/api/settings', confirm: 'Save the change',
      intro: `This will save one change: ${esc(label.charAt(0).toLowerCase() + label.slice(1))}.${key === 'arm_b_blocked' ? ' A site and its subdomains are blocked together (for example example.com and *.example.com).' : ''}`,
      fields: '<div class="field"><label for="set-reason">Reason <span id="set-req" class="muted">(optional)</span></label><input id="set-reason" name="reason" placeholder="Why this change"></div>',
      body: (fd) => ({ key, value, label, reason: String(fd.get('reason') || '') }),
      // The value is already in force but its plan version was never saved (an interrupted change): saving records it.
      summary: (rec, out) => out && out.plan_change && !rec.plan && rec.changes ? `<ul class="small">${rec.changes.map((c) => `<li>${SETTING_LABEL[c.key] && c.from != null ? esc(SETTING_LABEL[c.key](c.from, c.to)) : `<code>${esc(c.key)}</code>: <b>${esc(JSON.stringify(c.to))}</b>`}.</li>`).join('')}</ul>` : `<p>${esc(label)}.${rec.plan ? ` <b>This changes the pre-registered plan</b>: it saves plan ${rec.plan.id && !/^plan$/i.test(rec.plan.id) ? `${esc(rec.plan.id)} ` : ''}v${rec.plan.to_version}, and every report from now on shows the change.` : ' It applies from the next run.'}</p>`,
      onError: (out, d) => { if (out.plan_change) { const r = $('#set-req', d); if (r) { r.textContent = '(required: see above)'; r.className = 'warn-t'; } } },
      onCancel: restore,
      done: () => `Saved: ${label}.`
    });
  };
  const actRevert = (id) => { const x = snap.settings_log.find((e) => e.id === id); actSetting(x.key, x.from, null); };
  const actTestKey = async (id, btn) => {
    const out = $('#kt-' + id); btn.disabled = true; out.textContent = 'testing…';
    const r = await api('/api/keys/test', { id }, false);
    out.innerHTML = r.ok ? `<span class="up">worked just now (${r.ms} ms)</span>` : `<span class="down">failed: ${esc(r.error)}</span>`;
    btn.disabled = false;
  };
  const RUNBOOK = {
    mingstreet: '<ol class="steps small"><li>Make a new key with the button below, and copy it.</li><li>In Mingstreet’s Vercel project settings, set <code>MCP_OWNER_KEY</code> to that value and redeploy. From then on the old key stops working, so Arm A and the observer fail until step 3 is done.</li><li>Paste the same key below. It’s tested against Mingstreet; only if it works is it stored in your keychain and in the Actions secret, for Arm A and the observer.</li></ol>',
    anthropic: '<ol class="steps small"><li>Create a new key in the Anthropic Console.</li><li>Paste it below. It’s tested first; only if it works is it stored in your keychain and the Actions secret.</li><li>Then delete the old key in the Console.</li></ol>',
    github: '<ol class="steps small"><li>Create a new fine-grained token with access to the data repository only.</li><li>Paste it below. It’s tested first; only if it works does it replace the old one in your keychain.</li><li>Then revoke the old token on GitHub.</li></ol>'
  };
  const actRotate = (id) => {
    const k = snap.settings.keys.find((x) => x.id === id);
    const etHour = (() => { const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(new Date(snap.now)); const g = (t) => +p.find((x) => x.type === t).value; return g('hour') + g('minute') / 60; })();
    const risky = id === 'mingstreet' && snap.today.trading && etHour >= 9.5 && etHour < 17.5 && !(snap.paused && snap.paused.scope === 'all');
    const nextUse = snap.schedule ? [snap.schedule.observer, snap.schedule.arms].filter(Boolean).sort()[0] : null;
    focusNext = null;
    dialog(`<form class="dlg"><h2>Rotate the ${esc(k.label)}</h2>${risky ? `<div class="banner warn inset">${icon('alert')}<span><strong>It’s market hours.</strong> The next job that uses this key is ${nextUse ? when(nextUse, { date: 'auto', today: snap.now }) : 'soon'}. If Mingstreet gets the new key before it’s stored here, that job fails and its data is missing. Safer: do this after 17:30 ET, or pause first.</span></div>` : ''}${RUNBOOK[id] || ''}
      ${id === 'mingstreet' ? '<div class="field"><button type="button" class="btn sm" data-gen>Make a new key</button> <code id="k-gen" class="small"></code></div>' : ''}
      <div class="field"><label for="k-new">New key</label><input id="k-new" name="key" type="password" autocomplete="off" required></div><p id="k-out" class="small" role="status"></p>
      <p class="small muted">${icon('user', 'ic-s')} Recorded as a change by <b>${esc(snap.user)}</b>. The key itself is never saved in the data repository.</p>
      <div class="foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Test and replace</button></div></form>`, async (fd, d) => {
      const key = String(fd.get('key') || ''); const out = $('#k-out', d);
      out.textContent = 'Testing the new key…';
      const r = await api('/api/keys/rotate', { id, key }, false);
      if (r.ok) { focusNext = `[data-act="rotate"][data-id="${id}"]`; d.close(); await load('after'); toast(`Rotated. The new key ends ${key.slice(-4)}.`); } else out.innerHTML = `<span class="down">${esc(r.error)}</span>`;
    });
    const gen = $('[data-gen]'); if (gen) gen.addEventListener('click', async () => { const r = await api('/api/keys/new', {}, false); if (!r.ok) { toast(r.error || 'Couldn’t make a key.', 'bad'); return; } const c = $('#k-gen'); c.textContent = r.key; c.insertAdjacentHTML('afterend', ` <button type="button" class="copy" data-copy="${esc(r.key)}">Copy</button>`); });
  };
  const actInstruments = (next) => actSetting('instruments', next, null);
  const RESET_LABEL = { instruments: 'instruments', schedule: 'schedule', caps: 'spending caps', freshness: 'freshness limits', blocked: 'sites Arm B can’t read' };
  const actReset = (section) => confirmFlow({
    title: `Reset the ${RESET_LABEL[section]} to the defaults`, path: '/api/settings/reset', confirm: 'Reset',
    intro: 'Each value goes back to what setup suggests. The preview lists every value that changes.',
    fields: '<div class="field"><label for="rs-reason">Reason <span id="rs-req" class="muted">(optional)</span></label><input id="rs-reason" name="reason" placeholder="Why reset"></div>',
    body: (fd) => ({ section, reason: String(fd.get('reason') || '') }),
    summary: (rec) => `<ul class="small">${rec.changes.map((c) => `<li>${SETTING_LABEL[c.key] ? esc(SETTING_LABEL[c.key](c.from, c.to)) : `<code>${esc(c.key)}</code>: ${esc(JSON.stringify(c.from))} → <b>${esc(JSON.stringify(c.to))}</b>`}.</li>`).join('')}</ul><p class="small">${rec.plan ? '' : 'It applies from the next run.'}</p>${rec.plan ? `<p><b>This changes the pre-registered plan</b>: it saves plan ${rec.plan.id && !/^plan$/i.test(rec.plan.id) ? `${esc(rec.plan.id)} ` : ''}v${rec.plan.to_version}, and every report shows it.</p>` : ''}`,
    onError: (out, d) => { if (out.plan_change) { const r = $('#rs-req', d); if (r) { r.textContent = '(required: see above)'; r.className = 'warn-t'; } } },
    done: () => 'Reset to the defaults.'
  });
  const viewSaved = async (path, title) => {
    const r = await fetch(path, { headers: { 'x-integrity-key': KEY } }).then((x) => x.json()).catch(() => ({ ok: false, error: 'The local server isn’t answering.' }));
    if (!r.ok) { toast(r.error || 'Couldn’t open it.', 'bad'); return; }
    const body = r.kind === 'response'
      ? `<dl class="kv small"><dt>Tool</dt><dd><code>${esc(r.tool)}</code> ${esc(JSON.stringify(r.args))}</dd><dt>Saved</dt><dd>${when(r.saved_at, { seconds: true, both: true })}</dd><dt>Fingerprint</dt><dd class="mono small">${esc(r.fingerprint)}</dd><dt>The forecast cited</dt><dd>${esc(r.cited)}</dd></dl>
         <pre class="json">${esc(JSON.stringify(r.json, null, 2)).replace(new RegExp(`(&quot;${esc(String(r.highlight || '')).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}&quot;: [^\n]*)`), '<mark>$1</mark>')}</pre><p class="small muted">${r.answer === 'UNKNOWN' ? 'This response was partial: the highlighted field is missing, so the cited value can’t be checked (UNKNOWN). ' : r.answer === 'LIVE' ? 'This value was live when the forecast read it, so no saved observation can confirm it. ' : 'The highlighted field is the one the checker compared. '}Read-only: saved responses can’t be changed.</p>`
      : `<p class="small">Taken ${when(r.taken_at, { seconds: true, both: true })}. Both arms received these reference prices.</p><table class="small"><thead><tr><th scope="col">Instrument</th><th scope="col" class="num">Price</th></tr></thead><tbody>${r.rows.map((x) => `<tr${x.symbol === title.sub ? ' class="em"' : ''}><th scope="row">${esc(x.symbol)}${x.symbol === title.sub ? ' <span class="small muted">(this forecast)</span>' : ''}</th><td class="num">${price(x.price)}</td></tr>`).join('')}</tbody></table>`;
    dialog(`<div class="dlg"><h2>${esc(title.text)}</h2>${body}<div class="foot"><button class="btn primary" data-close>Close</button></div></div>`);
  };

  const showHelp = () => dialog(`<div class="dlg"><h2>Keyboard shortcuts</h2><div class="kbd-list">
      <span><kbd>/</kbd></span><span>Search forecasts</span><span><kbd>j</kbd> <kbd>k</kbd></span><span>Move down and up a list</span><span><kbd>Enter</kbd></span><span>Open the selected row</span><span><kbd>Esc</kbd></span><span>Close a dialog, or go back from a forecast to the page you opened it from</span>
      ${PAGES.map(([, l, k]) => `<span><kbd>g</kbd> <kbd>${k}</kbd></span><span>Go to ${l}</span>`).join('')}<span><kbd>?</kbd></span><span>This list</span></div>
      <p class="small muted">Times are in the project’s time zone unless you choose UTC in Settings; hover any time for the other zone.</p><div class="foot"><button class="btn primary" data-close>Close</button></div></div>`);

  // ---------------------------------------------------------------- events
  const filterQuery = (form) => { const q = {}; for (const [k, v] of new FormData(form)) if (v) q[k] = v; return q; };
  document.addEventListener('click', (e) => {
    // Removing a filter chip re-renders the list: keep focus on that filter's control (or the next chip).
    const chip = e.target.closest && e.target.closest('a.chip.on[data-k], a.chip.clear');
    if (chip) { const k = chip.dataset.k; const next = chip.nextElementSibling && chip.nextElementSibling.dataset.k; focusNext = k ? (next ? `a.chip.on[data-k="${next}"]` : `#f-${k}`) : '#f-q'; }
    const t = e.target instanceof Element ? e.target : null; if (!t) return;
    const sortBtn = t.closest('[data-sort]');
    if (sortBtn) { const r = parse(); const cur = r.q.sort || '-date'; const k = sortBtn.dataset.sort; go(hrefFor('forecasts', Object.assign({}, r.q, { sort: cur === '-' + k ? k : '-' + k, page: '' }))); return; }
    const copyBtn = t.closest('[data-copy]');
    if (copyBtn) { if (navigator.clipboard) navigator.clipboard.writeText(copyBtn.dataset.copy).then(() => toast('Copied.'), () => toast('Couldn’t copy. Select the text instead.', 'bad')); return; }
    // Remember the list position before opening a forecast, so Back restores it.
    const link = t.closest('a[href^="#/forecast/"]');
    if (link && parse().page === 'forecasts') { const tr = link.closest('tr.row'); listPos[location.hash || '#/forecasts'] = { y: window.scrollY, key: tr ? tr.dataset.key : null }; }
    const row = t.closest('tr.row');
    if (row && !t.closest('a,button,input,select,label')) { const a = row.querySelector('a.rowlink'); if (a) a.click(); return; }
    const actEl = t.closest('[data-act]'); if (!actEl) return;
    const a = actEl.dataset.act, id = actEl.dataset.id;
    if (a === 'refresh') { if (!refreshing) load('refresh'); }
    else if (a === 'show-newer') showNewer();
    else if (a === 'reload') load('initial');
    else if (a === 'dispute') actDispute(id);
    else if (a === 'settle') actSettle(id);
    else if (a === 'close-outcome') actCloseOutcome(id);
    else if (a === 'pause') actPause();
    else if (a === 'resume') actResume();
    else if (a === 'test-key') actTestKey(id, actEl);
    else if (a === 'rotate') actRotate(id);
    else if (a === 'revert') actRevert(id);
    else if (a === 'reject-dispute') actRejectDispute(id);
    else if (a === 'review') actReview(id);
    else if (a === 'reset') actReset(id);
    else if (a === 'rm-blocked') actSetting('arm_b_blocked', snap.settings.arm_b_blocked.filter((x) => x !== actEl.dataset.v), null);
    else if (a === 'view-response') viewSaved(`/api/responses/${encodeURIComponent(id)}`, { text: 'Saved response' });
    else if (a === 'view-capture') viewSaved(`/api/captures/${encodeURIComponent(id)}`, { text: `Reference capture ${id}`, sub: actEl.dataset.sub });
    else if (a === 'rm-inst') actInstruments(snap.settings.instruments.filter((x) => x !== actEl.dataset.v));
    else if (a === 'copy-link') { if (navigator.clipboard) navigator.clipboard.writeText(location.href).then(() => toast('Link copied. It opens this exact view.'), () => toast('Couldn’t copy. Copy the address bar instead.', 'bad')); }
    else if (a === 'save-view') dialog('<form class="dlg"><h2>Save this view</h2><div class="field"><label for="v-name">Name</label><input id="v-name" name="name" required maxlength="40"></div><p class="small muted">Saved on this computer only.</p><div class="foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save view</button></div></form>', (fd, d) => { const name = String(fd.get('name') || '').trim(); if (!name) return; const views = store.get('views', []); const q = Object.assign({}, parse().q); delete q.page; views.push({ name, q }); store.set('views', views); d.close(); render({ keep: true }); toast(`Saved the view “${name}”.`); });
    else if (a === 'del-view') { const views = store.get('views', []); const v = views.splice(+actEl.dataset.i, 1)[0]; store.set('views', views); render({ keep: true }); toast(`Removed the view “${v.name}”.`); }
    else if (a === 'theme') { prefs.theme = { system: 'light', light: 'dark', dark: 'system' }[prefs.theme]; store.set('prefs', prefs); applyPrefs(); if (parse().page === 'settings') render({ keep: true }); }
    else if (a === 'help') showHelp();
  });
  document.addEventListener('change', (e) => {
    const t = e.target;
    if (t.form && t.form.id === 'filters' && t.id !== 'f-q') { go(hrefFor('forecasts', filterQuery(t.form))); return; }
    if (t.dataset.nav) { const r = parse(); go(hrefFor(t.dataset.nav, Object.assign({}, r.q, { [t.dataset.key]: t.value, status: t.dataset.nav === 'data' ? '' : r.q.status })) + (t.dataset.nav === 'data' ? '#obs' : '')); return; }
    if (t.dataset.set) {
      let v = t.type === 'time' ? t.value : parseFloat(t.value);
      if (t.type === 'time' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) { toast('Enter a time as HH:MM, like 10:15. Nothing was saved.', 'bad'); t.value = t.dataset.orig; return; }
      if (t.type !== 'time') {
        // The field's own rules (whole numbers, cents, range), so the record holds exactly what the page shows.
        const lo = t.min !== '' ? +t.min : 0, hi = t.max !== '' ? +t.max : Infinity;
        const whole = t.step === '1', cents = !!t.dataset.cents;
        const bad = !isNum(v) || v <= 0 || v < lo || v > hi ? `Enter a number from ${lo} to ${hi === Infinity ? 'any size' : hi}.`
          : whole && !Number.isInteger(v) ? 'Enter a whole number.'
            : cents && Math.abs(Math.round(v * 100) - v * 100) > 1e-6 ? 'Enter dollars and cents, at most two decimal places.' : null;
        if (bad) { toast(`${bad} Nothing was saved.`, 'bad'); t.value = t.dataset.orig; return; }
        if (cents) v = Math.round(v * 100) / 100;
        if (t.dataset.scale) v *= +t.dataset.scale;
      }
      actSetting(t.dataset.set, v, t); return;
    }
    if (t.dataset.pref) { prefs[t.dataset.pref] = t.value; store.set('prefs', prefs); applyPrefs(); render({ keep: true }); return; }
    if (t.id === 'project') { project = t.value; store.set('project', project); snap = null; location.hash = '#/overview'; load('initial'); return; }
  });
  document.addEventListener('submit', (e) => {
    const f = e.target;
    if (f.id === 'filters') { e.preventDefault(); go(hrefFor('forecasts', filterQuery(f))); }
    if (f.id === 'gsearch') { e.preventDefault(); const v = $('#gq').value.trim(); const exact = snap && snap.forecasts.find((x) => x.id.toLowerCase() === v.toLowerCase()); go(exact ? `#/forecast/${encodeURIComponent(exact.id)}` : hrefFor('forecasts', { q: v })); $('#gq').blur(); }
    if (f.dataset.form === 'add-blocked') { e.preventDefault(); const v = String(new FormData(f).get('site') || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''); if (!/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v)) { toast('Enter a site such as example.com or *.example.com. Nothing was saved.', 'bad'); return; } const host = v.replace(/^www\./, ''); const adds = host.startsWith('*.') ? [host] : [host, '*.' + host]; const next = adds.filter((x) => !snap.settings.arm_b_blocked.includes(x)); if (!next.length) { toast(`${host} is already blocked.`); return; } actSetting('arm_b_blocked', snap.settings.arm_b_blocked.concat(next), null); }
    if (f.dataset.form === 'add-inst') { e.preventDefault(); const v = String(new FormData(f).get('sym') || '').trim().toUpperCase(); if (!/^[A-Z][A-Z.]{0,5}$/.test(v)) { toast('Enter a ticker of 1 to 6 letters. Nothing was saved.', 'bad'); return; } if (snap.settings.instruments.includes(v)) { toast(`${v} is already on the list.`); return; } actInstruments(snap.settings.instruments.concat(v)); }
  });
  let searchTimer = null;
  document.addEventListener('input', (e) => {
    if (e.target.id !== 'f-q') return;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { history.replaceState(null, '', hrefFor('forecasts', filterQuery(e.target.form))); lastRoute = location.hash; render({ keep: true }); }, 250);
  });

  // Keyboard. Typing in a field never triggers a shortcut.
  let gAt = 0;
  document.addEventListener('keydown', (e) => {
    const t = e.target instanceof Element ? e.target : document.body;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (t.closest('input,textarea,select,[contenteditable]')) { if (e.key === 'Escape' && !t.closest('dialog')) t.blur(); return; }
    if ($('#dlg').open) return;
    const r = parse();
    if (gAt && Date.now() - gAt < 1200) { gAt = 0; const p = PAGES.find((x) => x[2] === e.key); if (p) { e.preventDefault(); go('#/' + p[0]); } return; }
    if (e.key === 'g') { gAt = Date.now(); return; }
    if (e.key === '/') { e.preventDefault(); const el = r.page === 'forecasts' ? $('#f-q') : $('#gq'); el.focus(); el.select(); }
    else if (e.key === '?') { e.preventDefault(); showHelp(); }
    else if (e.key === 'Escape' && r.page === 'forecast' && Date.now() - dialogClosedAt > 400) { e.preventDefault(); go(cameFrom || lastList); }
    else if (e.key === 'j' || e.key === 'k') {
      const links = $$('#main tr.row a.rowlink'); if (!links.length) return;
      e.preventDefault();
      const cur = links.indexOf(document.activeElement);
      const next = cur < 0 ? 0 : Math.max(0, Math.min(links.length - 1, cur + (e.key === 'j' ? 1 : -1)));
      links[next].focus(); markRow(links[next].closest('tr'));
      links[next].closest('tr').scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && parse().page === 'forecasts' && document.activeElement && document.activeElement.matches('a.rowlink')) {
      const tr = document.activeElement.closest('tr.row'); listPos[location.hash || '#/forecasts'] = { y: window.scrollY, key: tr ? tr.dataset.key : null };
    }
  });
  document.addEventListener('focusin', (e) => { const a = e.target instanceof Element && e.target.closest('#main tr.row a.rowlink'); if (a) markRow(a.closest('tr')); });
  window.addEventListener('hashchange', () => render());

  // ---------------------------------------------------------------- boot
  applyPrefs();
  // ---------------------------------------------------------------- chart tooltips
  // Any chart mark with data-tip shows its numbers on hover or tap; every chart also has a table.
  const tipEl = document.createElement('div'); tipEl.className = 'tip'; tipEl.hidden = true; tipEl.setAttribute('aria-hidden', 'true'); document.body.appendChild(tipEl);
  const showTip = (e) => {
    const t = e.target instanceof Element ? e.target.closest('.fig [data-tip]') : null;
    if (!t) { tipEl.hidden = true; document.querySelectorAll('.fig .xhair').forEach((l) => { l.style.display = 'none'; }); return; }
    tipEl.textContent = t.getAttribute('data-tip'); tipEl.hidden = false;
    const r = tipEl.getBoundingClientRect(), vw = document.documentElement.clientWidth;
    let x = e.clientX + 14, y = e.clientY + 16;
    if (x + r.width > vw - 8) x = Math.max(8, e.clientX - r.width - 14);
    if (y + r.height > window.innerHeight - 8) y = Math.max(8, e.clientY - r.height - 14);
    tipEl.style.left = x + 'px'; tipEl.style.top = y + 'px';
    const hair = t.dataset.x && t.ownerSVGElement && t.ownerSVGElement.querySelector('.xhair');
    if (hair) { hair.setAttribute('x1', t.dataset.x); hair.setAttribute('x2', t.dataset.x); hair.style.display = ''; }
  };
  document.addEventListener('pointermove', showTip);
  document.addEventListener('pointerdown', showTip);
  document.addEventListener('scroll', () => { tipEl.hidden = true; }, { passive: true });

  track('visit');
  load('initial');
  setInterval(() => { if (state === 'ready' && !document.hidden) load('background'); }, 60000);
})();
