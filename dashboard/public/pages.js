/* Integrity dashboard: the pages. Each page is a function of the snapshot and
   the route; it returns HTML and never computes a score (C02.08). */
(function () {
  'use strict';
  const IX = window.IX;
  const { isSimple, esc, isNum, UNKNOWN, DASH, pct, spct, pts, apts, brier, sbrier, money, price, int, width, short, plural, cap1, when, dayLabel, icon, ICON, STATUS, LABEL, ANSWER, RUN, pill, armTag, statusPills, callText, moveCls, otherShort } = IX;
  const P = (IX.pages = {});

  const hrefFor = (page, q) => { const s = new URLSearchParams(Object.entries(q || {}).filter(([, v]) => v !== '' && v != null)).toString(); return `#/${page}${s ? '?' + s : ''}`; };
  IX.hrefFor = hrefFor;
  const fid = (id) => `#/forecast/${encodeURIComponent(id)}`;
  const head = (title, sub, actions) => `<div class="page-head"><div><h1>${title}</h1>${sub ? `<p>${sub}</p>` : ''}</div>${actions ? `<div class="actions">${actions}</div>` : ''}</div>`;
  const emptyCard = (ic, title, body, actions) => `<div class="card empty">${icon(ic)}<h2>${title}</h2><p>${body}</p>${actions ? `<div class="actions">${actions}</div>` : ''}</div>`;
  const notUsed = (s, what) => head(what) + emptyCard('info', `${esc(s.project.name)} has no ${what.toLowerCase()}`, `This project holds Owner forecasts settled by hand. ${what} pages are for projects with scheduled runs.`, '<a class="btn" href="#/forecasts">Go to Forecasts</a>');
  // The source the experiment tests (project.tested, e.g. a research site); never named in the code.
  const tested = (s) => (s && s.project && s.project.tested) || 'the tested source';
  const testedPos = (s) => (s && s.project && s.project.tested ? `${s.project.tested}’s` : 'the tested source’s');
  /** A blocked-site or tool pattern ("example.com", "*.example.com", "*example*") as a test on a URL or name. */
  const patternTest = (b) => {
    const x = String(b || '').trim().toLowerCase(); if (!x) return () => false;
    if (/^\*[^.]|\*$/.test(x) && !x.startsWith('*.')) { const core = x.replace(/^\*+|\*+$/g, ''); return (u) => !!core && String(u).toLowerCase().includes(core); }
    const d = x.replace(/^\*\./, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(^|[./])${d}(\\/|:|$)`); return (u) => re.test(String(u).toLowerCase().replace(/^https?:\/\//, ''));
  };
  const LEVEL = { bad: ['bad', 'alert', 'Act now'], warn: ['warn', 'alert', 'Check'], info: ['neutral', 'info', 'For the record'] };

  // "Arm A's Brier score is 0.0042 lower than Arm B's (0.2282 against 0.2324)".
  const compare = (x) => {
    if (!x || !isNum(x.mean) || !isNum(x.a_mean) || !isNum(x.b_mean)) return 'no comparison yet';
    const r = Number(x.mean.toFixed(4));
    if (r === 0) return `Arm A’s Brier score is level with Arm B’s (${brier(x.a_mean)} against ${brier(x.b_mean)})`;
    return `Arm A’s Brier score is ${Math.abs(r).toFixed(4)} ${r < 0 ? 'lower' : 'higher'} than Arm B’s (${brier(x.a_mean)} against ${brier(x.b_mean)}; lower is better)`;
  };
  // Judged on the interval as shown (4 places), so the words never contradict the numbers (core's excludesZero).
  const hasCi = (x) => !!(x && Array.isArray(x.ci95) && isNum(x.ci95[0]) && isNum(x.ci95[1]));
  const excludesZero = (x) => hasCi(x) && (Number(x.ci95[0].toFixed(4)) > 0 || Number(x.ci95[1].toFixed(4)) < 0);
  IX.excludesZero = excludesZero;
  const ciText = (x) => (hasCi(x) ? `The 95% interval runs from ${sbrier(x.ci95[0])} to ${sbrier(x.ci95[1])}, which ${excludesZero(x) ? 'doesn’t include' : 'includes'} zero` : `There’s no interval yet: it needs pairs on at least ${x && isNum(x.min_days) ? x.min_days : 2} days`);
  IX.compare = compare; IX.ciText = ciText;

  // The interval in plain words, for readers who don't use statistics.
  // An interim look never claims a result: the plan reads the answer once, at the end.
  const plainChance = (x, final) => (!x || !x.ci95 ? '' : excludesZero(x)
    ? (final ? `In plain words: a gap this size is unlikely to be luck alone; Arm ${x.mean < 0 ? 'A' : 'B'} was more accurate on these forecasts.` : `In plain words: so far the gap is bigger than luck usually gives, but this is an early look. Early gaps often shrink, so the plan waits for the end before calling it.`)
    : (final ? 'In plain words: the gap could easily be luck. Neither arm was shown to be more accurate.' : 'In plain words: so far the gap could easily be luck. Neither arm has shown it’s more accurate yet.'));
  IX.plainChance = plainChance;
  const verdict = (s) => {
    const st = s.stage, d = s.summary.diff, p = s.summary.pilot;
    const plan = s.experiment && s.experiment.plan;
    const first = plan && plan.start_date ? dayLabel(plan.start_date) : s.today && s.today.next_run ? dayLabel(String(s.today.next_run).slice(0, 10)) : 'not scheduled yet';
    if (s.summary.on_hold) return { kicker: 'On hold', title: 'Results are on hold until the chain check passes', interim: null, plain: '', sub: '', look: '', on_hold: true };
    if (!st) return { kicker: '', title: 'No experiment plan saved yet', interim: null, plain: '', sub: 'Without a saved plan there are no arms to compare, so no answer is given.', look: '', no_plan: true };
    if (st.name === 'pilot' && !st.day && !(p && p.pairs)) return {
      kicker: `Pilot: 0 of ${st.days} trading days run`, title: 'Pilot not started yet', interim: p, plain: '',
      sub: `The first scheduled run is ${first}. The pilot checks the set-up and sets the sample size; its pairs never count toward the answer.`,
      look: ''
    };
    if (st.name === 'pilot') return {
      kicker: `Pilot: ${st.day} of ${st.days} trading days run`, title: 'Pilot under way: no answer yet', interim: p, plain: plainChance(p),
      sub: `The pilot checks the set-up and sets the sample size; its pairs never count toward the answer. The main experiment starts on ${dayLabel(st.main_start)} and runs for ${st.main_days} trading days, whatever the result.`,
      look: p && p.pairs ? `Interim look, for information only (${int(p.pairs)} pilot pairs on ${p.days} days): ${compare(p)}. ${ciText(p)}.` : 'No settled pilot pairs yet.'
    };
    if (st.name === 'main' && st.runs_done) return {
      kicker: `Main experiment: all ${st.days} trading days run`, title: 'Runs finished: waiting for the last results', interim: d, plain: plainChance(d),
      sub: 'Every scheduled run has happened. The answer is read once the last results settle; until then this is still an interim look, for information only.',
      look: d && d.pairs ? `Interim look (${int(d.pairs)} pairs on ${d.days} days): ${compare(d)}. ${ciText(d)}.` : 'No settled pairs from the main experiment yet.'
    };
    if (st.name === 'main') return {
      kicker: `Main experiment: ${st.day} of ${st.days} trading days run`, title: 'Main experiment under way: too early to tell', interim: d, plain: plainChance(d),
      sub: `The answer is read once, after day ${st.days} (${dayLabel(st.end_date)}). Looks before then are for information only, and the experiment doesn’t stop early.`,
      look: d && d.pairs ? `Interim look (${int(d.pairs)} pairs on ${d.days} days): ${compare(d)}. ${ciText(d)}.` : 'No settled pairs from the main experiment yet.'
    };
    if (!d || !d.pairs) return { kicker: 'Finished', interim: d, final: true, plain: '', title: 'No answer: there were no matched pairs', sub: 'The experiment ended without a single matched pair, so the arms can’t be compared.', look: '' };
    const clear = excludesZero(d);
    const better = d.mean < 0;
    return {
      kicker: `Finished: ${st.main_days} trading days, ${dayLabel(st.main_start)} to ${dayLabel(st.end_date)}`, interim: d, final: true, plain: plainChance(d, true),
      title: !clear ? 'No clear difference between the arms' : s.project && s.project.tested ? `With ${s.project.tested}, forecasts were ${better ? 'more' : 'less'} accurate` : `Arm A’s forecasts were ${better ? 'more' : 'less'} accurate than Arm B’s`,
      sub: `${compare(d)}, over ${int(d.pairs)} matched pairs on ${d.days} days. ${ciText(d)}.${isNum(d.needed) && d.pairs < d.needed ? ` That’s fewer pairs than the plan’s estimate of ${int(d.needed)}, so the test had less power than planned.` : ''}`,
      look: ''
    };
  };
  P.verdict = verdict;

  // ---------------------------------------------------------------- overview
  const ciFigure = (d, label) => `<div class="fig fig-ci" id="fig-ci" role="img" aria-label="${esc(d && isNum(d.mean) ? `${label}: Arm A minus Arm B Brier difference ${sbrier(d.mean)}${d.ci95 ? `, 95% interval ${sbrier(d.ci95[0])} to ${sbrier(d.ci95[1])}` : ''}. Below zero means Arm A is more accurate.` : 'No difference yet')}"><svg aria-hidden="true"></svg></div>`;
  const lineFigure = (id, label) => `<div class="fig fig-line" id="${id}" role="img" aria-label="${esc(label)}"><svg aria-hidden="true"></svg></div>`;
  const seriesTable = (series, gaps) => `<details class="table-alt"><summary>Show as a table</summary><div class="scroll"><table><caption class="sr">Running Brier score by day</caption><thead><tr><th scope="col">Through</th><th scope="col" class="num">Pairs</th><th scope="col" class="num">Arm A</th><th scope="col" class="num">Arm B</th><th scope="col" class="num">History</th><th scope="col" class="num">Options market</th><th scope="col" class="num">Coin flip</th></tr></thead><tbody>${series.map((p) => `<tr><th scope="row">${dayLabel(p.date)}</th><td class="num">${int(p.pairs)}</td><td class="num">${brier(p.A)}</td><td class="num">${brier(p.B)}</td><td class="num">${brier(p.history)}</td><td class="num">${brier(p.options)}</td><td class="num">${brier(p.coin)}</td></tr>`).join('')}</tbody></table></div>${gaps && gaps.length ? `<p class="small muted">No pairs on ${gaps.map(dayLabel).join(', ')}: a run saved nothing that day.</p>` : ''}</details>`;
  IX.lineFigure = lineFigure; IX.seriesTable = seriesTable;

  // How many instruments each run forecasts: from the settings, so adding one changes the counts.
  const nInst = (s) => (s.settings && Array.isArray(s.settings.instruments) ? s.settings.instruments.length : UNKNOWN);
  // How the pages name the pairs they use: interim until the experiment has finished.
  const pairsWord = (s, pilot, one) => (pilot ? `pilot pair${one ? '' : 's'} (information only)` : s.stage && s.stage.name === 'complete' ? `main experiment pair${one ? '' : 's'}` : `main experiment pair${one ? '' : 's'} so far (an interim look, for information only)`);
  const runStat = (s, r, arm) => {
    const k = `<span class="k">${armTag(arm)} today</span>`;
    if (!r) {
      if (s.stage.name === 'complete') return `<div class="stat">${k}<span class="v">No run</span><span class="d">The experiment has finished</span></div>`;
      if (s.paused) return `<a class="stat stretch" href="#/settings?section=runs">${k}<span class="v">${icon('pause', 'ic-in')}Paused</span><span class="d">Not run: paused by ${esc(s.paused.by)}</span><span class="d">This day counts as missing</span></a>`;
      if (!s.today.trading) return `<div class="stat">${k}<span class="v">No run</span><span class="d">Market closed today</span></div>`;
      return `<div class="stat">${k}<span class="v">Not yet</span><span class="d">Starts ${when(s.today.next_run, { date: 'auto', today: s.now })}</span></div>`;
    }
    const v = r.status === 'failed' ? 'Failed' : `${r.saved}<small> of ${nInst(s)} saved</small>`;
    const d = r.status === 'failed' ? 'Nothing saved; counts as a missing day' : r.status === 'cap' ? 'The rest of its forecasts are missing' : r.status === 'partial' ? 'Stopped early; the rest are missing' : `Finished ${when(r.finished_at, { date: 'auto', today: s.now })}${r.late ? `, ${r.late} late` : ''}`;
    return `<a class="stat stretch${r.status !== 'ok' ? ' warn' : ''}" href="#/runs?run=${esc(r.id)}">${k}<span class="v">${v}</span><span class="d">${r.status !== 'ok' ? pill(RUN[r.status]) + ' ' : ''}${d}</span><span class="d">Spent ${money(r.spend)} of ${money(r.cap)} cap</span><div class="meter${r.spend >= r.cap ? ' over' : ''}" aria-hidden="true"><i style="width:${width(r.spend, r.cap)}%"></i></div></a>`;
  };
  const attList = (items) => items.length
    ? items.map((a) => `<li class="${esc(a.level)}">${icon(a.level === 'info' ? 'info' : 'alert')}<div><span class="lvl">${pill(LEVEL[a.level])}</span><b>${esc(a.title)}</b><p>${esc(a.detail)}</p></div><div class="go-col"><a class="go" href="${esc(a.href)}">${esc(a.action)} <span aria-hidden="true">→</span></a>${a.reviewable ? `<button class="btn sm ghost" data-act="review" data-id="${esc(a.key)}" aria-label="Mark reviewed: ${esc(a.title)}">Mark reviewed</button>` : ''}</div></li>`).join('')
    : `<li class="ok">${icon('check')}<div><b>Nothing needs attention</b><p>Nothing is blocked, waiting on a decision or unreviewed. The chain check passed.</p></div></li>`;

  P.overview = (c) => {
    const s = c.s;
    if (isSimple(s)) return simpleOverview(s);
    if (!s.forecasts.length) return head('Overview') + emptyProject(s);
    const d = s.summary.diff, v = verdict(s), cn = s.summary.counts, st = s.stage;
    const runA = s.today.runs.find((r) => r.arm === 'A'), runB = s.today.runs.find((r) => r.arm === 'B');
    const prog = st.name === 'pilot'
      ? `<div class="bar" role="progressbar" aria-label="Pilot progress" aria-valuemin="0" aria-valuemax="${st.days}" aria-valuenow="${st.day}" aria-valuetext="Day ${st.day} of ${st.days}"><i style="width:${width(st.day, st.days)}%"></i></div><div class="lbl"><span><b class="ink">${st.day} of ${st.days}</b> pilot days run</span><span>Main experiment: ${st.main_days} trading days from ${dayLabel(st.main_start)}</span></div>`
      : `<div class="bar" role="progressbar" aria-label="Main experiment progress" aria-valuemin="0" aria-valuemax="${st.days}" aria-valuenow="${st.day}" aria-valuetext="Day ${st.day} of ${st.days}"><i style="width:${width(st.day, st.days)}%"></i></div><div class="lbl"><span><b class="ink">${st.day} of ${st.days}</b> trading days run${st.name === 'complete' ? ' (finished)' : ''}</span><span>${!d ? 'Results on hold' : `${int(d.pairs)} matched pairs`}${d && isNum(d.needed) ? `; the plan needs at least ${int(d.needed)} (${d.pairs >= d.needed ? 'reached' : `${int(d.needed - d.pairs)} to go`})` : ''}</span></div>`;
    const answer = s.summary.on_hold
      ? `<section class="card answer hold" aria-labelledby="answer-h"><div><p class="kicker">${esc(v.kicker)}</p><h1 id="answer-h">Results are on hold</h1><p class="sub">The chain check failed, so a record may be missing. No result is shown until the data repository is restored and the check passes again: the experiment figures and Explore are held, and the weekly report says it’s on hold. Counts and single scores elsewhere are shown as saved and may be missing that record. Runs keep saving.</p><div class="actions"><a class="btn primary" href="#/recovery">How to restore</a></div></div></section>`
      : `<section class="card answer" aria-labelledby="answer-h">
      <div>
        <p class="kicker">${esc(v.kicker)}${s.project && s.project.tested ? ` · Does ${esc(s.project.tested)} make forecasts better?` : ''}${s.project && s.project.arms && s.project.arms.A && s.project.arms.B ? ` Arm A (${esc(s.project.arms.A)}) against Arm B (${esc(s.project.arms.B)})` : ''}</p>
        <h1 id="answer-h">${esc(v.title)}</h1>
        <p class="sub">${v.sub}</p>
        ${v.look ? `<p class="sub look">${v.look}</p>` : ''}
        ${v.plain ? `<p class="sub plain">${esc(v.plain)}</p>` : ''}
        <div class="progress">${prog}</div>
      </div>
      <div><p class="fig-cap">${v.final ? 'Arm A minus Arm B, main experiment' : st.name === 'pilot' ? 'Interim look: pilot pairs only' : `Interim look: main experiment through ${dayLabel(s.experiment.series.length ? s.experiment.series[s.experiment.series.length - 1].date : st.main_start)}`}</p>${ciFigure(v.interim, v.final ? 'Final result' : 'Interim look')}<p class="help">Brier score: lower is better; 0.25 is a coin flip. The interval allows for same-day forecasts moving together. <a href="#/experiment">See the experiment</a></p></div>
    </section>`;
    const rows = [
      [STATUS.open, 'Horizon not reached yet', cn.open, hrefFor('forecasts', { status: 'open' })],
      [STATUS.waiting, 'Close passed, no result yet', cn.waiting, hrefFor('forecasts', { status: 'waiting' })],
      [STATUS.settled, 'Scored against the close', cn.settled, hrefFor('forecasts', { status: 'settled' })],
      [STATUS.disputed, 'Score held out until the dispute is settled', cn.disputed, hrefFor('forecasts', { status: 'disputed' })],
      [STATUS.closed, 'No result could be found; listed here, never scored', cn.closed, hrefFor('forecasts', { status: 'closed' })],
      [LABEL.LATE, 'Saved after the commit window; left out of the pairs', cn.late, hrefFor('forecasts', { label: 'LATE' })],
      [LABEL.ARM_CONTAMINATED, `Arm B reached ${esc(tested(s))} data; left out of the pairs`, cn.contaminated, hrefFor('forecasts', { label: 'ARM_CONTAMINATED' })],
      [['bad', 'alert', 'Data conflict'], 'Still counted; a sensitivity row leaves them out', cn.conflict, hrefFor('forecasts', { check: 'CONFLICT' })],
      [['bad', 'x', 'Missing'], `Never saved: ${IX.missingWhy(cn)}`, cn.missing_forecasts, hrefFor('runs', { status: 'problem' })]
    ];
    return `${answer}
    <div class="section figs" aria-label="Today">
      ${runStat(s, runA, 'A')}${runStat(s, runB, 'B')}
      <div class="stat"><span class="k">Spend today</span><span class="v">${money(s.today.spend.day)}<small> of ${money(s.today.spend.cap_day)}</small></span><span class="d">Day cap, both runs together</span><div class="meter" aria-hidden="true"><i style="width:${width(s.today.spend.day, s.today.spend.cap_day)}%"></i></div></div>
      <a class="stat stretch" href="${hrefFor('forecasts', { status: 'open' })}"><span class="k">Open</span><span class="v">${int(cn.open)}</span><span class="d">${s.stage.name === 'complete' ? (cn.open ? 'Waiting for their closes' : 'None: every forecast has its result') : `${int(s.today.due_today)} due at today’s close, settled after 17:00 ET`}</span></a>
      ${s.chain.ok ? `<div class="stat"><span class="k">Chain check</span><span class="v">${icon('check', 'ic-in')}Passed</span><span class="d">${int(s.chain.records)} records, checked ${when(s.chain.checked_at, { date: 'auto', today: s.now })}</span></div>` : `<a class="stat stretch bad" href="#/recovery"><span class="k">Chain check</span><span class="v">${icon('alert', 'ic-in')}Failed</span><span class="d">${s.chain.problems && s.chain.problems[0] ? `${esc(s.chain.problems[0].stream)} record ${esc(String(s.chain.problems[0].seq))} is ${esc(s.chain.problems[0].kind)}` : 'A record may be missing'}. How to restore →</span></a>`}
    </div>
    <div class="section grid g2" style="align-items:start">
      <section aria-labelledby="att-h"><h2 id="att-h" class="h-gap">Needs attention</h2><ul class="att">${attList(s.attention)}</ul>
        <p class="help" style="margin-top:8px">Act now: results are blocked or wrong. Check: affects results or needs a decision. For the record: saved, nothing to do. “Mark reviewed” saves a note with your name and takes the item off this list.${(s.reviews || []).length ? ` <a href="#/settings?section=history">${plural(s.reviews.length, 'item')} reviewed</a>.` : ''}</p></section>
      <section class="card" aria-labelledby="count-h">
        <header><h2 id="count-h">Every forecast, counted</h2><p>${int(cn.total)} saved${cn.by_stage && cn.by_stage.main ? ` since the pilot began: ${int(cn.by_stage.pilot)} pilot, ${int(cn.by_stage.main)} main experiment` : ''}${s.summary.on_hold ? ' · may be missing a record (chain check failed)' : ''}</p></header>
        <table class="small counted"><caption class="sr">Forecasts by status and label</caption><tbody>
          ${rows.map(([stp, l, n, href]) => `<tr><th scope="row">${pill(stp)}</th><td class="muted">${l}</td><td class="num">${n ? `<a href="${href}" aria-label="${esc(`${n} ${stp[2]}`)}">${int(n)}</a>` : int(n)}</td></tr>`).join('')}
        </tbody></table>
        <p class="help" style="margin-top:8px">Labels overlap with statuses: a late forecast is also settled or open.</p>
        ${s.summary.warnings.map((w) => `<p class="help" style="margin-top:6px">${icon('info', 'ic-s')} ${esc(w)}</p>`).join('')}
      </section>
    </div>
    ${s.summary.on_hold ? '' : `<section class="card section" aria-labelledby="run-h">
      <header><h2 id="run-h">Running Brier score by arm</h2><p>${cap1(pairsWord(s, st.name === 'pilot'))}: matched, settled, on time. Lower is better.</p></header>
      ${lineFigure('fig-ov', 'Running Brier score of Arm A and Arm B by day, with the coin flip at 0.25')}
      ${seriesTable(s.experiment.series, s.experiment.gaps)}
    </section>`}`;
  };
  const emptyProject = (s) => emptyCard('inbox', 'No forecasts yet', `The plan is saved and the first scheduled runs start ${when(s.schedule && s.schedule.arms ? s.schedule.arms : s.today.next_run)}. Results appear here after the first close settles, at about 17:00 ET the next trading day. You’ll also be able to add a forecast by hand with <code>integrity ledger add</code> (arrives with the Decision Ledger).`, '<a class="btn" href="#/experiment">Read the plan</a><a class="btn" href="#/settings">Check settings</a>');
  const simpleOverview = (s) => {
    const sm = s.summary.simple, open = s.forecasts.filter((f) => f.status === 'open');
    return head(`${esc(s.project.name)}`, 'Owner forecasts, settled by hand. No arms and no scheduled runs.') + `
    <div class="figs"><div class="stat"><span class="k">Forecasts</span><span class="v">${int(sm.n)}</span></div><div class="stat"><span class="k">Settled</span><span class="v">${int(sm.settled)}</span></div><div class="stat"><span class="k">Average Brier score</span><span class="v">${s.held ? 'On hold' : brier(sm.brier)}</span><span class="d">${s.held ? 'The chain check failed: no score is shown until it passes' : 'Settled forecasts; lower is better'}</span></div><a class="stat stretch" href="${hrefFor('forecasts', { status: 'open' })}"><span class="k">Open</span><span class="v">${int(open.length)}</span></a></div>
    <section class="card section"><header><h2>Open questions</h2></header><ul class="plain">${open.map((f) => `<li><a href="${fid(f.id)}">${esc(f.question)}</a> <span class="muted small">${pct(f.p)} yes, by ${esc(f.author)}, resolves ${dayLabel(f.horizon_date)}</span></li>`).join('') || '<li class="muted">None</li>'}</ul></section>`;
  };

  // ---------------------------------------------------------------- forecasts list
  const COLS = [
    ['date', 'Date', (f) => f.ref_time],
    ['subject', 'Instrument', (f) => f.subject],
    ['arm', 'Arm', (f) => f.arm],
    ['call', 'Call', (f) => f.call],
    ['p', 'Chance higher', (f) => f.p, true],
    ['move', 'Predicted move', (f) => f.move, true],
    ['status', 'Status', (f) => f.status],
    ['actual', 'Actual move', (f) => (f.settlement ? f.settlement.actual_move : null), true],
    ['brier', 'Brier (lower is better)', (f) => (f.scores ? f.scores.brier : null), true]
  ];
  const SORTS = [['-date', 'Newest first'], ['date', 'Oldest first'], ['subject', 'Instrument, A to Z'], ['-p', 'Chance higher, highest first'], ['p', 'Chance higher, lowest first'], ['brier', 'Brier, best first'], ['-brier', 'Brier, worst first'], ['status', 'Status']];
  const COLS_SIMPLE = [
    ['date', 'Made', (f) => f.ref_time], ['subject', 'Question', (f) => f.question], ['author', 'By', (f) => f.author], ['p', 'Chance yes', (f) => f.p, true], ['status', 'Status', (f) => f.status], ['outcome', 'Outcome', (f) => (f.settlement ? f.settlement.y : null)], ['brier', 'Brier', (f) => (f.scores ? f.scores.brier : null), true]
  ];
  const VIEWS = [['All forecasts', {}], ['Today', { date: 'today' }], ['Open', { status: 'open' }], ['Past due', { status: 'waiting' }], ['Disputed', { status: 'disputed' }], ['Late or contaminated', { label: 'LATE,ARM_CONTAMINATED' }], ['Data conflicts', { check: 'CONFLICT' }]];
  const FILTER_KEYS = ['q', 'arm', 'subject', 'status', 'call', 'label', 'check', 'date'];
  const FILTER_NAMES = { q: 'Search', arm: 'Arm', subject: 'Instrument', status: 'Status', call: 'Call', label: 'Label', check: 'Check', date: 'Date' };
  IX.FILTER_KEYS = FILTER_KEYS;
  const filterValueText = (k, v) => {
    if (k === 'status') return (STATUS[v] || [, , v])[2];
    if (k === 'label') return v.split(',').map((l) => (LABEL[l] || [, , l])[2]).join(' or ');
    if (k === 'check') return (ANSWER[v] || [, , v])[2];
    if (k === 'call') return callText(v);
    if (k === 'date') return v === 'today' ? 'Today' : dayLabel(v);
    if (k === 'arm') return `Arm ${v}`;
    return v;
  };
  const filterForecasts = (s, q) => {
    let out = s.forecasts;
    const today = s.today.date;
    if (q.q) { const t = q.q.toLowerCase(); out = out.filter((f) => f.id.toLowerCase().includes(t) || f.subject.toLowerCase().startsWith(t) || (f.question || '').toLowerCase().includes(t) || f.reasoning.toLowerCase().includes(t)); }
    if (q.arm) out = out.filter((f) => f.arm === q.arm);
    if (q.subject) out = out.filter((f) => f.subject === q.subject);
    if (q.status) out = out.filter((f) => f.status === q.status);
    if (q.call) out = out.filter((f) => f.call === q.call);
    if (q.label) { const ls = q.label.split(','); out = out.filter((f) => f.labels.some((l) => ls.includes(l))); }
    if (q.check) out = out.filter((f) => f.data_used.some((u) => u.answer === q.check));
    if (q.date) out = out.filter((f) => f.date === (q.date === 'today' ? today : q.date));
    const cols = isSimple(s) ? COLS_SIMPLE : COLS;
    const sort = q.sort || '-date', key = sort.replace(/^-/, ''), dir = sort.startsWith('-') ? -1 : 1;
    const col = cols.find((x) => x[0] === key) || cols[0];
    // Empty values always sort last, whichever direction; ties break on the ID.
    return out.slice().sort((a, b) => {
      const va = col[2](a), vb = col[2](b), ea = va == null, eb = vb == null;
      if (ea !== eb) return ea ? 1 : -1;
      if (!ea && va !== vb) return (va < vb ? -1 : 1) * dir;
      return a.id < b.id ? -1 : 1;
    });
  };
  IX.filterForecasts = filterForecasts;
  const PER_PAGE = 50;

  P.forecasts = (c) => {
    const s = c.s, q = c.r.q, simple = isSimple(s);
    if (!s.forecasts.length) return head('Forecasts') + emptyProject(s);
    const rows = filterForecasts(s, q);
    const pages = Math.max(1, Math.ceil(rows.length / PER_PAGE));
    const page = Math.min(pages, Math.max(1, +q.page || 1));
    const shown = rows.slice((page - 1) * PER_PAGE, page * PER_PAGE);
    const active = FILTER_KEYS.filter((k) => q[k]);
    const same = (vq) => FILTER_KEYS.every((k) => (vq[k] || '') === (q[k] || ''));
    const saved = c.savedViews;
    const opt = (v, l, cur) => `<option value="${esc(v)}"${(cur || '') === v ? ' selected' : ''}>${esc(l)}</option>`;
    const subjects = Array.from(new Set(s.forecasts.map((f) => f.subject))).sort();
    const dates = Array.from(new Set(s.forecasts.map((f) => f.date))).sort().reverse();
    const cols = simple ? COLS_SIMPLE : COLS;
    const sortNow = q.sort || '-date';
    const th = ([k, l, , numeric]) => { const on = sortNow.replace(/^-/, '') === k, desc = sortNow.startsWith('-'); return `<th scope="col" class="${numeric ? 'num' : ''}"${on ? ` aria-sort="${desc ? 'descending' : 'ascending'}"` : ''}><button class="sort" data-sort="${k}" aria-label="Sort by ${esc(l)}${on ? (desc ? ', now newest or largest first' : ', now oldest or smallest first') : ''}">${l}${on ? (desc ? ' ↓' : ' ↑') : ''}</button></th>`; };
    // Runs that saved nothing or only part: say so, since missing forecasts aren't rows.
    const shownDates = new Set(rows.map((f) => f.date));
    const gaps = simple ? [] : s.runs.list.filter((r) => r.status !== 'ok' && (!q.arm || q.arm === r.arm) && (!q.date || (q.date === 'today' ? s.today.date : q.date) === r.date) && (q.date || shownDates.has(r.date) || !active.length));
    const chips = active.map((k) => { const rest = Object.assign({}, q, { [k]: '', page: '' }); return `<a class="chip on" data-k="${esc(k)}" href="${hrefFor('forecasts', rest)}" aria-label="Remove filter ${esc(FILTER_NAMES[k])}: ${esc(filterValueText(k, q[k]))}">${esc(FILTER_NAMES[k])}: ${esc(filterValueText(k, q[k]))} <span aria-hidden="true">×</span></a>`; }).join('');
    const listRow = (f, i) => simple
      ? `<tr class="row" data-row="${i}" data-key="${esc(f.id)}" data-href="${fid(f.id)}"><td data-l="Made" class="nowrap">${when(f.ref_time, { time: false })}</td><td data-l="Question"><a class="rowlink" href="${fid(f.id)}" data-key="${esc(f.id)}">${esc(f.question)}</a></td><td data-l="By">${esc(f.author)}</td><td data-l="Chance yes" class="num">${pct(f.p)}</td><td data-l="Status">${statusPills(f)}</td><td data-l="Outcome">${f.settlement ? (f.settlement.y ? 'Yes' : 'No') : DASH}</td><td data-l="Brier" class="num">${f.scores ? brier(f.scores.brier) : DASH}</td></tr>`
      : `<tr class="row" data-row="${i}" data-key="${esc(f.id)}" data-href="${fid(f.id)}">
        <td data-l="Date" class="nowrap">${when(f.ref_time, { time: false })}</td>
        <td data-l="Instrument"><a class="rowlink" href="${fid(f.id)}" data-key="${esc(f.id)}" aria-label="${esc(`${f.subject}, Arm ${f.arm}, ${dayLabel(f.date).replace(/<[^>]+>/g, '')}`)}">${esc(f.subject)}</a></td>
        <td data-l="Arm">${armTag(f.arm)}</td>
        <td data-l="Call">${callText(f.call)}${f.option ? ' <span class="muted small">+ option</span>' : ''}</td>
        <td data-l="Chance higher" class="num">${pct(f.p)}</td>
        <td data-l="Predicted move" class="num ${moveCls(f.move)}">${spct(f.move, 2)}</td>
        <td data-l="Status">${statusPills(f)}</td>
        <td data-l="Actual move" class="num ${f.settlement && f.status === 'settled' ? moveCls(f.settlement.actual_move) : ''}">${f.settlement && f.status === 'settled' ? spct(f.settlement.actual_move) : DASH}</td>
        <td data-l="Brier" class="num">${f.scores ? brier(f.scores.brier) : f.held_score ? `<span class="muted" title="Held out while disputed">(${brier(f.held_score.brier)})</span>` : DASH}</td></tr>`;
    return `
    ${head('Forecasts', simple ? 'Every forecast the Owners have saved in this project. Nothing can be edited or deleted: a change is a new version.' : 'Every forecast both arms and the Owners have saved. Nothing here can be edited or deleted: a change is a new version, and a wrong result is disputed.', '<button class="btn" data-act="copy-link">Copy link to this view</button>')}
    <div class="views" role="group" aria-label="Saved views">
      ${VIEWS.filter(([, vq]) => !simple || (!vq.check && !vq.label)).map(([l, vq]) => `<a class="chip" href="${hrefFor('forecasts', vq)}" aria-current="${same(vq) ? 'true' : 'false'}">${esc(l)}</a>`).join('')}
      ${saved.map((v, i) => `<span class="chip" aria-current="${same(v.q) ? 'true' : 'false'}"><a href="${hrefFor('forecasts', v.q)}">${esc(v.name)}</a><button class="x" data-act="del-view" data-i="${i}" aria-label="Remove saved view ${esc(v.name)}">×</button></span>`).join('')}
      ${active.length && !VIEWS.concat(saved.map((v) => [v.name, v.q])).some(([, vq]) => same(vq)) ? '<button class="chip" data-act="save-view">+ Save this view</button>' : ''}
    </div>
    <form class="filters" id="filters" role="search" aria-label="Filter forecasts">
      <div class="field"><label for="f-sort">Sort</label><select id="f-sort" name="sort">${(simple ? [['-date', 'Newest first'], ['date', 'Oldest first'], ['-p', 'Chance yes, highest first'], ['brier', 'Brier, best first'], ['-brier', 'Brier, worst first']] : SORTS).filter(([v]) => !(s.held && /brier/.test(v))).map(([v, l]) => opt(v === '-date' ? '' : v, l, q.sort || '')).join('')}${q.sort && !SORTS.some(([v]) => v === q.sort) ? opt(q.sort, 'Column sort', q.sort) : ''}</select></div>
      <div class="field grow"><label for="f-q">Search</label><input type="search" id="f-q" name="q" value="${esc(q.q || '')}" placeholder="${simple ? 'Words or ID' : 'Instrument, ID or words'}"></div>
      ${simple ? '' : `<div class="field"><label for="f-arm">Arm</label><select id="f-arm" name="arm">${opt('', 'Both', q.arm)}${opt('A', 'Arm A', q.arm)}${opt('B', 'Arm B', q.arm)}</select></div>
      <div class="field"><label for="f-subject">Instrument</label><select id="f-subject" name="subject">${opt('', 'All', q.subject)}${subjects.map((x) => opt(x, x, q.subject)).join('')}</select></div>`}
      <div class="field"><label for="f-status">Status</label><select id="f-status" name="status">${opt('', 'Any', q.status)}${Object.entries(STATUS).map(([k, v]) => opt(k, v[2], q.status)).join('')}</select></div>
      ${simple ? '' : `<div class="field"><label for="f-call">Call</label><select id="f-call" name="call">${opt('', 'Any', q.call)}${opt('CALL', 'Call', q.call)}${opt('PUT', 'Put', q.call)}${opt('NO_ACTION', 'No action', q.call)}</select></div>
      <div class="field"><label for="f-label">Label</label><select id="f-label" name="label">${opt('', 'Any', q.label)}${Object.entries(LABEL).map(([k, v]) => opt(k, v[2], q.label)).join('')}${q.label && q.label.includes(',') ? opt(q.label, filterValueText('label', q.label), q.label) : ''}</select></div>
      <div class="field"><label for="f-check">Data check</label><select id="f-check" name="check">${opt('', 'Any', q.check)}${['CONFLICT', 'UNKNOWN', 'ABSENT', 'NOT_RECORDED', 'LIVE', 'VERIFIED'].map((k) => opt(k, ANSWER[k][2], q.check)).join('')}</select></div>`}
      <div class="field"><label for="f-date">Date</label><select id="f-date" name="date">${opt('', 'Any', q.date)}${opt('today', 'Today', q.date)}${dates.map((x) => opt(x, dayLabel(x), q.date)).join('')}</select></div>
    </form>
    ${active.length ? `<div class="chips active" aria-label="Active filters">${chips}<a class="chip clear" href="${hrefFor('forecasts', { sort: q.sort })}">Clear all</a></div>` : ''}
    ${gaps.length ? `<p class="note">${icon('info', 'ic-s')} Not in this list: ${gaps.map((r) => `<a href="#/runs?run=${esc(r.id)}">Arm ${r.arm} on ${dayLabel(r.date)}</a> (${r.status === 'failed' ? 'saved nothing' : `saved ${r.saved} of ${nInst(s)}`})`).join('; ')}. Missing forecasts are counted as missing, not as rows.</p>` : ''}
    <section class="card tbl-card" aria-label="Forecast list">
      ${rows.length ? `<div class="scroll"><table class="stack pairs" id="list"><caption class="sr">Forecasts, ${esc(sortNow.startsWith('-') ? 'descending' : 'ascending')} by ${esc((cols.find((x) => x[0] === sortNow.replace(/^-/, '')) || cols[0])[1])}</caption><thead><tr>${cols.map(th).join('')}</tr></thead><tbody>
      ${shown.map(listRow).join('')}
      </tbody></table></div>` : `<div class="empty">${icon('inbox')}<h2>No forecasts match</h2><p>Nothing matches these filters. Remove one above, or clear them all.</p><a class="btn" href="${hrefFor('forecasts', {})}">Clear all filters</a></div>`}
      <div class="tbl-foot"><span>${rows.length ? `${int((page - 1) * PER_PAGE + 1)}–${int((page - 1) * PER_PAGE + shown.length)} of ${int(rows.length)}` : '0 forecasts'}${rows.length !== s.forecasts.length ? ` (filtered from ${int(s.forecasts.length)})` : ''}. Empty values sort last.</span>
        <span class="actions">${page > 1 ? `<a class="btn sm" href="${hrefFor('forecasts', Object.assign({}, q, { page: page - 1 }))}">Previous</a>` : ''}<span class="muted" style="align-self:center">Page ${page} of ${pages}</span>${page < pages ? `<a class="btn sm" href="${hrefFor('forecasts', Object.assign({}, q, { page: page + 1 }))}">Next</a>` : ''}</span></div>
    </section>
    <p class="help" style="margin-top:10px"><kbd>j</kbd> <kbd>k</kbd> move through the list, <kbd>Enter</kbd> opens, <kbd>/</kbd> searches. ${simple ? 'Brier score: lower is better.' : 'Chance higher is the chance the price ends above the reference price. Brier score: lower is better; 0.25 is a coin flip. A score in brackets is held out while disputed.'}</p>`;
  };

  // ---------------------------------------------------------------- one forecast
  const settlementHistory = (f) => !f.settlements.length ? '' : `
    <h3 class="h-gap-t">Settlement history</h3>
    <ol class="versions">${f.settlements.map((x, i) => `<li class="${x.revised ? 'nocount' : ''}"><b>${i + 1}</b><span>${price(x.value)} ${x.revised ? pill(['outline', 'minus', 'Replaced', 'A later settlement replaced this one; it’s kept']) : pill(['ok', 'check', 'Current'])}${x.dispute_id ? ` <span class="small muted">settles dispute ${esc(x.dispute_id)}</span>` : ''}</span><span></span><span class="small muted">${x.automatic ? 'Automatic' : `By hand, by ${esc(x.by)}`}, ${when(x.at, { both: true })} · ${esc(x.source)} · evidence: ${esc(x.evidence)} · <span class="mono">${esc(x.id)}</span></span></li>`).join('')}</ol>`;

  P.forecast = (c) => {
    const s = c.s, r = c.r;
    const f = s.forecasts.find((x) => x.id === r.id);
    const back = `<a class="crumb" href="${esc(c.lastList)}" id="back">${ICON.back} Forecasts</a>`;
    if (!f) return back + emptyCard('inbox', 'Forecast not found', `No forecast has the ID <code>${esc(r.id)}</code> in this data repository. Check the link, or search the list.`, '<a class="btn" href="#/forecasts">Go to Forecasts</a>');
    if (isSimple(s)) return back + simpleForecast(s, f);
    const sc = f.scores, st = f.settlement;
    const other = s.forecasts.find((x) => x.date === f.date && x.subject === f.subject && x.arm !== f.arm);
    const otherForecasts = s.forecasts.filter((x) => x.outcome_id === f.outcome_id);
    const beat = (b) => (isNum(b) && sc ? Number((b - sc.brier).toFixed(4)) : null);
    const benchRow = (name, p, score, note) => { const bt = beat(score); return `<tr><th scope="row">${name}<div class="small muted">${note}</div></th><td data-l="Chance higher" class="num">${p == null ? DASH : pct(p)}</td><td data-l="Brier" class="num">${brier(score)}</td><td data-l="This forecast">${bt == null ? UNKNOWN : bt === 0 ? 'Level with it' : bt > 0 ? `<span class="up">Beat it by ${bt.toFixed(4)}</span>` : `<span class="down">Behind by ${Math.abs(bt).toFixed(4)}</span>`}</td></tr>`; };
    const outcomeWords = `${esc(f.subject)} close on ${dayLabel(f.horizon_date)}`;
    const covers = `This close settles ${otherForecasts.length === 2 ? 'both arms’ forecasts' : plural(otherForecasts.length, 'forecast')} for ${esc(f.subject)} on ${dayLabel(f.date)}.`;
    const heldOk = () => `
      <h3 class="h-gap-t">Against the benchmarks</h3>
      <p class="help" style="margin-bottom:8px">Brier score (p − y)²: lower is better; a perfect forecast scores 0 and a coin flip 0.25. The benchmarks are the same for both arms and are never shown to the runs.</p>
      <div class="scroll"><table class="stack"><caption class="sr">This forecast against the benchmarks</caption><thead><tr><th scope="col">Forecast or benchmark</th><th scope="col" class="num">Chance higher</th><th scope="col" class="num">Brier</th><th scope="col">Compared with this forecast</th></tr></thead><tbody>
        <tr><th scope="row"><b>This forecast</b></th><td data-l="Chance higher" class="num">${pct(f.p)}</td><td data-l="Brier" class="num"><b>${brier(sc.brier)}</b></td><td data-l="">${DASH}</td></tr>
        ${benchRow('Coin flip', 0.5, sc.coin, 'Always 50%')}
        ${benchRow('History', sc.history_p, sc.history, 'How often it rose over one trading day in the last 250')}
        ${benchRow('Options market', sc.options_p, sc.options, 'Risk-neutral chance from the reference capture’s option chain')}
      </tbody></table></div>
      <h3 class="h-gap-t">Size of move</h3>
      <p class="small">Predicted ${spct(f.move, 2)}, actual ${spct(st.actual_move, 2)}. Error ${pts(sc.move_err)} (predicted minus actual), or ${apts(sc.abs_move_err)} either way.</p>
      ${f.option && isNum(f.option.result) ? `<h3 class="h-gap-t">Option result</h3><p class="small">${esc(cap1(f.option.right))} at a ${price(f.option.strike)} strike, expiring ${dayLabel(f.option.expiry)}, bought at ${price(f.option.entry)} a share (spread ${price(f.option.spread)}). Worth ${price(f.option.value_at_expiry)} at expiry: <b class="${f.option.result >= 0 ? 'up' : 'down'}">${f.option.result >= 0 ? '+' : '−'}$${Math.abs(f.option.result).toFixed(2)} a share</b>${(f.option.right === 'call') === (!!st.y) && f.option.result < 0 ? ', a loss even though the direction was right' : ''}. Accuracy and trading result are reported separately.</p>` : ''}
`;
    let result;
    if (f.status === 'settled') {
      result = `
      <div class="big-figs">
        <div><div class="k">Close at horizon</div><div class="v">${price(st.close)}</div></div>
        <div><div class="k">Actual move</div><div class="v ${moveCls(st.actual_move)}">${spct(st.actual_move)}</div></div>
        <div><div class="k">Outcome</div><div class="v">${st.y ? 'Higher' : 'Not higher'}</div></div>
        <div><div class="k">Brier score</div><div class="v">${sc ? brier(sc.brier) : 'On hold'}</div></div>
      </div>
      <p class="small muted">${st.automatic ? `Settled automatically ${when(st.settled_at, { both: true })} from ${esc(st.source)}` : `Settled by hand by ${esc(st.by)} ${when(st.settled_at, { both: true })}, with evidence: ${esc(st.evidence)}`}. ${covers}</p>
      ${f.dispute && f.dispute.rejected ? `<p class="small">${icon('flag', 'ic-s')} Dispute ${esc(f.dispute.id)} by ${esc(f.dispute.by)} was rejected by ${esc(f.dispute.resolved_by)} ${when(f.dispute.resolved_at)}: ${esc(f.dispute.resolution)}</p>` : ''}
      ${!sc ? `<p class="small">${icon('alert', 'ic-s')} The chain check failed, so this forecast’s score and benchmarks are on hold until it passes.</p>` : heldOk()}
      ${f.call === 'NO_ACTION' ? `<p class="small" style="margin-top:12px">No action was taken. ${st.y ? 'A call' : 'A put'} would have been the right direction.</p>` : ''}
      ${settlementHistory(f)}`;
    } else if (f.status === 'open') {
      result = `<div class="empty compact">${icon('clock')}<h2>Waiting for the ${outcomeWords}</h2><p>${esc(f.due_label || '')}. It settles automatically from the daily close. Settling by hand only becomes possible if the close is past and no result arrives.</p></div>`;
    } else if (f.status === 'waiting') {
      result = `<div class="empty compact">${icon('clock')}<h2>The ${outcomeWords} is past, with no result</h2><p>The automatic settlement hasn’t found a close. If you have the official close, settle it by hand with evidence. If no close will ever exist, close it without a result. ${covers}</p><div class="actions"><button class="btn primary" data-act="settle" data-id="${esc(f.id)}">Settle by hand…</button><button class="btn" data-act="close-outcome" data-id="${esc(f.id)}">Close without a result…</button></div></div>`;
    } else if (f.status === 'disputed') {
      const hs = f.held_score;
      result = `<div class="banner warn inset">${icon('flag')}<span><strong>Disputed</strong> by ${esc(f.dispute.by)} ${when(f.dispute.opened_at)}. The dispute covers the ${outcomeWords}, so both arms’ forecasts for it are held out of the main result until someone settles it or rejects the dispute.</span></div>
        <dl class="kv" style="margin-top:12px"><dt>Reason</dt><dd>${esc(f.dispute.reason)}</dd>${isNum(f.dispute.proposed_close) ? `<dt>Close it says is right</dt><dd><b>${price(f.dispute.proposed_close)}</b> (settled now at ${price(st && st.close)}, ${st && st.y ? 'higher' : 'not higher'} than the reference price of ${price(f.ref_price)})</dd>` : ''}<dt>Evidence</dt><dd>${f.dispute.evidence ? evLink(f.dispute.evidence, s) : 'None given'}</dd><dt>Dispute</dt><dd class="mono">${esc(f.dispute.id)}</dd>
        <dt>Held-out score</dt><dd>${hs ? `Brier ${brier(hs.brier)}` : 'On hold while the chain check fails'} against the disputed close of ${price(st && st.close)}. While the dispute is open it’s left out of the main result, the charts and the report; one row of the sensitivity check on the Experiment page puts it back in, to show the effect.</dd></dl>
        <div class="actions" style="margin-top:12px"><button class="btn primary" data-act="settle" data-id="${esc(f.id)}">Settle with a corrected close…</button><button class="btn" data-act="reject-dispute" data-id="${esc(f.id)}">Reject: the close is right…</button></div>
        <p class="help" style="margin-top:6px">Rejecting keeps the settled close of ${price(st && st.close)}, adds no “revised” label, and puts both scores back into the results.</p>
        ${settlementHistory(f)}`;
    } else {
      result = `<div class="banner inset neutral">${icon('minus')}<span><strong>Closed without a result</strong> by ${esc(f.closure.by)} ${when(f.closure.at)}. ${esc(f.closure.reason)}</span></div>`;
    }
    // A page is marked when the server says so, else when it matches a site Arm B may not read.
    const blockedTests = ((s.settings && s.settings.arm_b_blocked) || []).map(patternTest);
    const contaminatedPage = (p) => (typeof p.contaminated === 'boolean' ? p.contaminated : blockedTests.some((t) => t(p.url)));
    const tools = f.tools || [], pages = f.pages || [];
    const viaTool = tools.some((t) => String(t.source || '').toLowerCase() === String(tested(s)).toLowerCase() || blockedTests.some((b) => b(t.name)));
    const contamNote = f.labels.includes('ARM_CONTAMINATED') ? `<div class="banner bad inset">${icon('alert')}<span><strong>Contaminated.</strong> ${viaTool ? `This run’s tool list included a ${esc(tested(s))} tool, which Arm B must never have.` : `Arm B’s tools had no ${esc(tested(s))} access, but its web search reached a blocked page (marked below).`} The forecast is kept and counted, and left out of the matched pairs.</span></div>` : '';
    const dataUsed = f.arm === 'A' ? `
      <p class="help" style="margin-bottom:8px">Every ${esc(tested(s))} call made for this forecast, with the fingerprint of the response it saved. The checker compares each value the forecast cites with that response and the nearest observation.</p>
      <div class="scroll"><table class="stack"><caption class="sr">Data used by this forecast</caption><thead><tr><th scope="col">Tool</th><th scope="col">Called</th><th scope="col">Cited</th><th scope="col">In the saved response</th><th scope="col">Check</th><th scope="col">Why, and evidence</th><th scope="col">Response</th></tr></thead><tbody>
      ${f.data_used.map((u) => `<tr><td data-l="Tool"><code>${esc(u.tool)}</code></td><td data-l="Called" class="nowrap">${when(u.at, { date: false, seconds: true })}</td><td data-l="Cited">${esc(u.cited)}</td><td data-l="In the saved response">${u.served ? esc(u.served) : UNKNOWN}</td><td data-l="Check">${pill(ANSWER[u.answer])}</td><td data-l="Why" class="small">${esc(u.reason)}${u.evidence && u.evidence.length ? `<div class="muted">Evidence: ${u.evidence.map((e) => { const cap = /^capture (C-\d{8}-1015)/.exec(e); return cap ? `<button class="linkish" data-act="view-capture" data-id="${esc(cap[1])}" data-sub="${esc(f.subject)}">${esc(e)}</button>` : /response/.test(e) ? `<button class="linkish" data-act="view-response" data-id="${esc(u.fingerprint)}">${esc(e)}</button>` : esc(e); }).join('; ')}</div>` : ''}</td><td data-l="Response" class="fpr">${esc(short(u.fingerprint))} <button class="linkish" data-act="view-response" data-id="${esc(u.fingerprint)}" aria-label="View the saved ${esc(u.tool)} response">View</button> <button class="copy" data-copy="${esc(u.fingerprint)}" aria-label="Copy fingerprint of the ${esc(u.tool)} response">Copy</button></td></tr>`).join('')}
      </tbody></table></div>`
      : `${contamNote}<p class="help" style="margin-bottom:8px">Arm B’s tools: ${tools.length ? tools.map((t) => `<code>${esc(t.name)}</code>`).join(', ') : 'not recorded'}. It never had ${esc(tested(s))} credentials. These are the pages its run opened or saw in search results, with the time of each.</p>
      <ul class="pages small">${pages.map((p) => `<li${contaminatedPage(p) ? ' class="bad"' : ''}><a href="${esc(p.url)}" rel="noreferrer noopener" target="_blank">${esc(p.title || p.url.replace(/^https:\/\//, ''))}</a> <span class="muted">${when(p.at, { date: false, seconds: true })}${p.via === 'search_result' ? ', seen in search results, not opened' : ''}</span>${contaminatedPage(p) ? ' ' + pill(LABEL.ARM_CONTAMINATED, 'A blocked page') : ''}</li>`).join('')}</ul>`;
    const versions = `<ol class="versions">${f.versions.map((v) => `<li class="${v.counts ? '' : 'nocount'}"><b>v${v.version}</b><span>${esc(v.note)} ${v.counts ? (f.labels.includes('LATE') ? pill(['warn', 'clock', 'Scored; not in the pairs (late)']) : f.labels.includes('ARM_CONTAMINATED') ? pill(['warn', 'alert', 'Scored; not in the pairs (contaminated)']) : pill(['ok', 'check', 'Counts'])) : pill(['outline', 'minus', 'Doesn’t count'])}</span><span></span><span class="small muted">${esc(v.author)}, ${when(v.saved_at, { seconds: true, both: true })}${v.late && v.version > 1 ? ' (after the reference time)' : v.late ? ' (after the commit window)' : ''} · ${callText(v.call)} · ${pct(v.p)} chance higher · <span class="fpr">${esc(short(v.fingerprint))}</span></span></li>`).join('')}</ol>`;
    const actions = [
      f.status === 'settled' ? `<button class="btn" data-act="dispute" data-id="${esc(f.id)}">Dispute this result…</button>` : '',
      other ? `<a class="btn" href="${fid(other.id)}">Arm ${other.arm}’s forecast →</a>` : '',
      s.explore && !s.explore.empty && !s.explore.on_hold && s.explore.grid.subjects.includes(f.subject) ? `<a class="btn" href="#/instrument/${encodeURIComponent(f.subject)}">All ${esc(f.subject)} pairs</a>` : '',
      '<button class="btn" data-act="copy-link">Copy link</button>'
    ].join('');
    return `${back}
    <div class="page-head tight"><div>
      <div class="title-row"><h1>${esc(f.subject)}, ${dayLabel(f.date)}</h1>${armTag(f.arm)} ${statusPills(f)}</div>
      <p><span class="mono">${esc(f.id)}</span> · saved by ${esc(f.author)} ${when(f.saved_at, { seconds: true, both: true })}</p></div>
      <div class="actions">${actions}</div></div>
    <div class="big-figs">
      <div><div class="k">Call</div><div class="v">${callText(f.call)}</div></div>
      <div><div class="k">Chance higher</div><div class="v">${pct(f.p)}</div></div>
      <div><div class="k">Predicted move</div><div class="v ${moveCls(f.move)}">${spct(f.move, 2)}</div></div>
      <div><div class="k">Reference price</div><div class="v">${price(f.ref_price)}</div></div>
      <div><div class="k">Horizon</div><div class="v sm">${when(f.horizon_end)}</div><div class="small muted">${esc(otherShort(f.horizon_end))}</div></div>
    </div>
    <div class="grid g2" style="align-items:start">
      <section class="card" aria-labelledby="res-h"><header><h2 id="res-h">Result</h2></header>${result}</section>
      <section class="card" aria-labelledby="fc-h"><header><h2 id="fc-h">The forecast</h2></header>
        <p class="reason">${esc(f.reasoning)}</p>
        <dl class="kv" style="margin-top:14px">
          <dt>Reference</dt><dd>${price(f.ref_price)} from capture <span class="mono">${esc(f.capture_id)}</span>, ${when(f.ref_time, { both: true })}</dd>
          <dt>Commit window</dt><dd>Until ${when(f.window_end, { date: false, both: true })}${f.labels.includes('LATE') ? ' <b>(missed)</b>' : ''}</dd>
          ${f.option ? `<dt>Named option</dt><dd>${esc(cap1(f.option.right))}, ${price(f.option.strike)} strike, expires ${dayLabel(f.option.expiry)}, entry ${price(f.option.entry)} (bid-ask midpoint)</dd>` : ''}
          <dt>Run</dt><dd><a href="#/runs?run=${esc(f.run_id)}">${esc(f.run_id)}</a></dd>
          <dt>Result</dt><dd class="mono">${esc(f.outcome_id)}</dd>
          <dt>Fingerprint</dt><dd class="fpr">${esc(f.fingerprint)} <button class="copy" data-copy="${esc(f.fingerprint)}" aria-label="Copy this forecast’s fingerprint">Copy</button></dd>
          <dt>Previous record</dt><dd class="fpr">${esc(f.prev_fingerprint)}</dd>
        </dl>
        <h3 class="h-gap-t" style="margin-bottom:8px">Versions</h3>${versions}
      </section>
    </div>
    <section class="card section" aria-labelledby="du-h"><header><h2 id="du-h">Data used</h2>${(() => { const it = s.attention.find((x) => x.reviewable && String(x.target).split(',').includes(f.id)); return it ? `<p class="small">${esc(it.title)}. <button class="btn sm" data-act="review" data-id="${esc(it.key)}">Mark reviewed…</button></p>` : ''; })()}${f.arm === 'A' ? `<p>${f.data_used.filter((u) => u.answer === 'VERIFIED').length} verified, ${f.data_used.filter((u) => u.answer === 'LIVE').length} live, ${f.data_used.filter((u) => !['VERIFIED', 'LIVE'].includes(u.answer)).length} need a look</p>` : `<p>${plural(f.pages.length, 'page')} read</p>`}</header>${dataUsed}</section>`;
  };
  const simpleForecast = (s, f) => `
    <div class="page-head tight"><div><div class="title-row"><h1>${esc(f.question)}</h1> ${statusPills(f)}</div><p><span class="mono">${esc(f.id)}</span> · by ${esc(f.author)} ${when(f.saved_at, { both: true })}</p></div><div class="actions"><button class="btn" data-act="copy-link">Copy link</button></div></div>
    <div class="big-figs"><div><div class="k">Chance yes</div><div class="v">${pct(f.p)}</div></div><div><div class="k">Resolves by</div><div class="v sm">${dayLabel(f.horizon_date)}</div></div><div><div class="k">Outcome</div><div class="v">${f.settlement ? (f.settlement.y ? 'Yes' : 'No') : 'Not yet'}</div></div><div><div class="k">Brier score</div><div class="v">${f.scores ? brier(f.scores.brier) : DASH}</div></div></div>
    <section class="card"><header><h2>Result</h2></header>${f.settlement ? `<p class="small">${esc(f.settlement.source)} ${when(f.settlement.settled_at)}. Evidence: ${esc(f.settlement.evidence)}.</p>` : `<p class="small">Open. It’s settled by hand once the date passes. Settling an Owner forecast from the command line arrives with the Decision Ledger.</p>`}</section>`;

  // ---------------------------------------------------------------- experiment
  const band = (b) => (b.lo === 0 ? `Under ${Math.round(b.hi * 100)}%` : b.hi >= 1 ? `${Math.round(b.lo * 100)}% or more` : `${Math.round(b.lo * 100)}% to under ${Math.round(b.hi * 100)}%`);
  P.experiment = (c) => {
    const s = c.s;
    if (isSimple(s)) return notUsed(s, 'Experiment');
    const e = s.experiment, p = e.plan, st = s.stage, pilot = e.measure_stage === 'pilot';
    const scope = pairsWord(s, pilot);
    if (s.summary.on_hold) return subtabs('experiment') + head('Experiment', 'Results are on hold.') + emptyCard('alert', 'Results are on hold until the chain check passes', `A record may be missing from the data repository, so no result, chart or benchmark is shown. The plan itself is unchanged: ${esc(p.id)} v${p.version}, saved ${when(p.saved_at)}.`, '<a class="btn primary" href="#/recovery">How to restore</a>');
    const calRows = (arm) => e.calibration[arm].filter((b) => b.n).map((b) => `<tr><td>${armTag(arm)}</td><td>${band(b)}</td><td class="num">${int(b.n)}</td><td class="num">${pct(b.mean_p)}</td><td class="num">${pct(b.freq)}</td></tr>`).join('');
    const maxAbs = Math.max(0.01, ...e.by_instrument.filter((x) => isNum(x.diff)).map((x) => Math.abs(x.diff)));
    const bar = (v) => (!isNum(v) ? '' : `<div class="divbar" aria-hidden="true"><i class="${v < 0 ? 'a' : 'b'}" style="${v < 0 ? `right:50%;width:${Math.abs(v) / maxAbs * 50}%` : `left:50%;width:${v / maxAbs * 50}%`}"></i></div>`);
    const bm = e.benchmarks.matched;
    const stageText = st.name === 'pilot' ? `Pilot: ${st.day} of ${st.days} trading days run. Ends ${dayLabel(p.pilot_end)}; the main experiment runs ${dayLabel(p.main_start)} to ${dayLabel(p.end_date)}.` : st.name === 'main' ? `Main experiment: ${st.day} of ${st.days} trading days run. Ends ${dayLabel(p.end_date)}.` : `Finished on ${dayLabel(p.end_date)} after ${st.main_days} main trading days.`;
    return `${subtabs('experiment')}
    ${head('Experiment', `The plan was saved before the first run. Changes are new versions, listed below. ${esc(p.stop_rule)}`)}
    <p class="note">${icon('info', 'ic-s')} ${stageText} Everything on this page uses ${scope}.</p>
    <div class="grid g3" style="align-items:start">
      <section class="card span2" aria-labelledby="ex-run-h"><header><h2 id="ex-run-h">Running Brier score, both arms and the benchmarks</h2><p>${cap1(scope)}</p></header>
        ${lineFigure('fig-exp', 'Running Brier score of Arm A, Arm B, history, options market and coin flip by day')}${seriesTable(e.series, e.gaps)}</section>
      <section class="card" aria-labelledby="plan-h"><header><h2 id="plan-h">Pre-registered plan</h2><p>${esc(p.id)} v${p.version}</p></header>
        <dl class="kv small">
          <dt>Saved</dt><dd>${when(p.saved_at)} by ${esc(p.saved_by)}</dd>
          <dt>Stages</dt><dd>Pilot ${p.pilot_days} trading days from ${dayLabel(p.start_date)}, then the main experiment, ${p.main_days} trading days</dd>
          <dt>Main measure</dt><dd>${esc(p.measure)}</dd>
          <dt>Sample size</dt><dd>${int(p.sample_size)} pairs. ${esc(p.sample_note)}</dd>
          <dt>Instruments</dt><dd>${esc(p.instruments.join(', '))}</dd>
          <dt>Timing</dt><dd>Reference ${esc(p.reference_time)}; horizon ${esc(p.horizon)}; commit window ${esc(p.commit_window)}</dd>
          <dt>Other measures</dt><dd>${p.other_measures.map(esc).join('; ')}</dd>
          <dt>Versions</dt><dd><ol class="plain">${p.versions.map((v) => `<li>v${v.version}, ${when(v.saved_at, { time: false })}, ${esc(v.saved_by)}: ${esc(v.change)} <span class="fpr">${esc(short(v.fingerprint))}</span></li>`).join('')}</ol></dd>
        </dl></section>
    </div>
    ${!bm.n ? `<div class="section">${emptyCard('clock', 'No matched pairs yet', 'The sensitivity check, benchmarks, calibration and the per-instrument table appear once both arms have a settled forecast for the same instrument and day.')}</div>` : `
    <section class="card section tbl-card" aria-labelledby="sens-h"><div class="tbl-head"><h2 id="sens-h">${st.name === 'complete' ? 'How much the answer depends on the rules' : 'How much the result so far depends on the rules'}</h2><p class="small muted">Arm A minus Arm B on ${scope}, with each rule loosened in turn. Below zero means Arm A was more accurate. The first row is the measure the plan names.</p></div>
      <div class="scroll"><table class="stack"><caption class="sr">Sensitivity of the result</caption><thead><tr><th scope="col">Which pairs</th><th scope="col" class="num">Pairs</th><th scope="col" class="num">A minus B <span class="small muted">(below 0: A better)</span></th><th scope="col" class="num">95% interval</th><th scope="col">Note</th></tr></thead><tbody>
      ${e.sensitivity.map((r, i) => `<tr${i === 0 ? ' class="em"' : ''}><th scope="row">${esc(r.label)}</th><td data-l="Pairs" class="num">${int(r.pairs)}</td><td data-l="A minus B" class="num">${sbrier(r.mean)}</td><td data-l="95% interval" class="num">${r.ci95 ? `${sbrier(r.ci95[0])} to ${sbrier(r.ci95[1])}` : UNKNOWN}</td><td data-l="Note" class="small muted">${esc(r.note || '')}</td></tr>`).join('')}
      </tbody></table></div></section>
    <div class="grid g2 section" style="align-items:start">
      <section class="card" aria-labelledby="bm-h"><header><h2 id="bm-h">Against the benchmarks</h2><p>Average Brier score; lower is better</p></header>
        <div class="scroll"><table><caption class="sr">Benchmarks on the matched pairs</caption><thead><tr><th scope="col">On the ${int(bm.n)} matched pairs</th><th scope="col" class="num">Brier</th></tr></thead><tbody>
          <tr><th scope="row">${armTag('A')} ${esc(s.project && s.project.arms && s.project.arms.A ? s.project.arms.A : `with ${tested(s)}`)}</th><td class="num"><b>${brier(bm.A)}</b></td></tr>
          <tr><th scope="row">${armTag('B')} web search only</th><td class="num"><b>${brier(bm.B)}</b></td></tr>
          <tr><th scope="row">History <span class="small muted">(base rate, last 250 days)</span></th><td class="num">${brier(bm.history)}</td></tr>
          <tr><th scope="row">Options market</th><td class="num">${brier(bm.options)}</td></tr>
          <tr><th scope="row">Coin flip</th><td class="num">${brier(bm.coin)}</td></tr>
        </tbody></table></div>
        <details class="table-alt"><summary>All settled forecasts, not matched</summary><p class="small muted">Includes late, contaminated and unpaired forecasts, so the arms aren’t compared like for like here.</p><div class="scroll"><table><caption class="sr">All settled forecasts, not matched</caption><thead><tr><th scope="col">Arm</th><th scope="col" class="num">Forecasts</th><th scope="col" class="num">The arm</th><th scope="col" class="num">History</th><th scope="col" class="num">Options market</th></tr></thead><tbody>${e.benchmarks.all.map((b) => `<tr><td>${armTag(b.arm)}</td><td class="num">${int(b.n)}</td><td class="num">${brier(b.brier)}</td><td class="num">${brier(b.history)}</td><td class="num">${brier(b.options)}</td></tr>`).join('')}</tbody></table></div></details></section>
      <section class="card" aria-labelledby="cal-h"><header><h2 id="cal-h">Calibration</h2><p>Do 60% forecasts come true 60% of the time?</p></header>
        <div class="fig fig-cal" id="fig-cal" role="img" aria-label="Calibration: forecast chance against how often the price ended higher, by band, for each arm"><svg aria-hidden="true"></svg></div>
        <details class="table-alt"><summary>Show as a table</summary><div class="scroll"><table><caption class="sr">Calibration by band</caption><thead><tr><th scope="col">Arm</th><th scope="col">Band</th><th scope="col" class="num">Forecasts</th><th scope="col" class="num">Average forecast</th><th scope="col" class="num">Ended higher</th></tr></thead><tbody>${calRows('A')}${calRows('B')}</tbody></table></div></details>
        <p class="help" style="margin-top:8px">Points on the diagonal are well calibrated. Bands with few forecasts move a lot; the count is in the table.</p></section>
    </div>
    <div class="grid g2 section" style="align-items:start">
      <section class="card tbl-card" aria-labelledby="inst-h"><div class="tbl-head"><h2 id="inst-h">By instrument</h2><p class="small muted">Arm A minus Arm B; left of the middle favours Arm A</p></div>
        <div class="scroll"><table class="stack"><caption class="sr">Results by instrument</caption><thead><tr><th scope="col">Instrument</th><th scope="col" class="num">Pairs</th><th scope="col" class="num">Arm A</th><th scope="col" class="num">Arm B</th><th scope="col" class="num">Difference</th><th scope="col"><span class="sr">Bar</span></th></tr></thead><tbody>
        ${e.by_instrument.map((x) => `<tr><th scope="row"><a href="#/instrument/${encodeURIComponent(x.subject)}">${esc(x.subject)}</a></th><td data-l="Pairs" class="num">${int(x.pairs)}</td><td data-l="Arm A" class="num">${brier(x.A)}</td><td data-l="Arm B" class="num">${brier(x.B)}</td><td data-l="Difference" class="num">${sbrier(x.diff)}</td><td data-l="">${bar(x.diff)}</td></tr>`).join('')}
        </tbody></table></div><p class="help" style="padding:0 16px 14px">Per-instrument numbers are small samples; they’re for spotting problems, not for conclusions. Pick an instrument for its pairs day by day, or see <a href="#/explore">Explore</a> for more views.</p></section>
      <section class="card" aria-labelledby="other-h"><header><h2 id="other-h">Other measures</h2></header>
        <dl class="kv small">
          <dt>Size of move</dt><dd>Average error either way, ${scope}: Arm A ${apts(e.move.A)}, Arm B ${apts(e.move.B)}</dd>
          <dt>No action</dt><dd>${['A', 'B'].map((a) => `Arm ${a}: ${int(e.no_action[a].n)} of the ${int(e.no_action[a].of)} matched pairs; a call would have been right ${int(e.no_action[a].call_right)} times, a put ${int(e.no_action[a].put_right)}`).join('. ')}.</dd>
          <dt>Named options</dt><dd>Arm A only (Arm B names none): ${int(e.options.n)} in the matched pairs, average ${isNum(e.options.mean_result) ? `${e.options.mean_result >= 0 ? '+' : '−'}$${Math.abs(e.options.mean_result).toFixed(2)}` : UNKNOWN} a share. ${int(e.options.right_direction_but_lost)} lost money despite the right direction.</dd>
        </dl></section>
    </div>`}`;
  };


  // ---------------------------------------------------------------- explore (exploratory views of the same pairs)
  const subtabs = (on) => `<nav class="subtabs" aria-label="Experiment views"><a href="#/experiment"${on === 'experiment' ? ' aria-current="page"' : ''}>Plan and result</a><a href="#/explore"${on === 'explore' ? ' aria-current="page"' : ''}>Explore</a>${on === 'instrument' ? '<span class="sep" aria-hidden="true">›</span><span aria-current="page">One instrument</span>' : ''}</nav>`;
  P.subtabs = subtabs;
  const CALLW = { CALL: 'Call', PUT: 'Put', NO_ACTION: 'No action' };
  const figBox = (id, label, cls) => `<div class="fig ${cls || ''}" id="${id}" role="img" aria-label="${esc(label)}"><svg aria-hidden="true"></svg></div>`;
  const ivlText = (r, minDays) => (r.ci95 && !(minDays && r.days < minDays) ? `${sbrier(r.ci95[0])} to ${sbrier(r.ci95[1])}` : `<span class="muted">too few days (${r.days})</span>`);
  const pctN = (v) => (isNum(v) ? `${v}%` : UNKNOWN);
  const bandName = (b) => (b.lo === 0 ? `Under ${Math.round(b.hi * 100)}%` : b.hi >= 1 ? `${Math.round(b.lo * 100)}% or more` : `${Math.round(b.lo * 100)}% to under ${Math.round(b.hi * 100)}%`);
  P.bandName = bandName;
  const HEAT_CAP = 0.15;
  P.HEAT_CAP = HEAT_CAP;
  const IVL_HELP = 'The 95% interval is the range the true gap likely falls in. It allows for forecasts made on the same day moving together, so it depends on the number of days more than the number of pairs.';
  P.explore = (c) => {
    const s = c.s;
    if (isSimple(s) || !s.explore) return notUsed(s, 'Experiment');
    const x = s.explore, pilot = x.scope === 'pilot';
    const scope = pairsWord(s, pilot);
    const intro = `Extra views of the same ${scope} the Experiment page uses. None of them is in the pre-registered plan, so none of them changes the answer there.`;
    if (s.summary.on_hold || x.on_hold) return subtabs('explore') + head('Explore', intro) + emptyCard('alert', 'Results are on hold until the chain check passes', 'A record may be missing from the data repository, so no view is shown.', '<a class="btn primary" href="#/recovery">How to restore</a>');
    if (x.empty) return subtabs('explore') + head('Explore', intro) + emptyCard('clock', 'No matched pairs yet', 'These views appear once both arms have a settled forecast for the same instrument and day.');
    const d = x.decomposition, A = d.A, B = d.B, df = d.diff;
    const decRow = (label, help, k) => `<tr><th scope="row">${label}<div class="small muted">${help}</div></th><td data-l="Arm A" class="num">${(k === 'within_band' ? sbrier : brier)(A[k])}</td><td data-l="Arm B" class="num">${(k === 'within_band' ? sbrier : brier)(B[k])}</td></tr>`;
    const ag = x.agreement;
    const cell = (a, b) => ag.cells.find((q) => q.a === a && q.b === b);
    const op = ag.opposite;
    const cost = x.cost;
    const mvA = x.moves.A, mvB = x.moves.B;
    const confRows = (arm) => x.confidence[arm].filter((b) => b.n).map((b) => `<tr><td>${armTag(arm)}</td><td>${bandName(b)}</td><td class="num">${int(b.n)}</td></tr>`).join('');
    const moveRows = (arm) => x.moves[arm].bands.map((b) => `<tr><td data-l="Arm">${armTag(arm)}</td><td data-l="Forecast move">${esc(b.label)}</td><td data-l="Forecasts" class="num">${int(b.n)}</td><td data-l="Average actual move" class="num">${spct(b.avg_actual)}</td><td data-l="Ended higher" class="num">${pctN(b.ended_higher)}</td></tr>`).join('');
    const few = x.conditions.flatMap((g) => g.rows).filter((r) => r.few_days).length;
    return `${subtabs('explore')}
    ${head('Explore', intro)}
    <div class="banner info inset" role="note">${icon('info')}<span><strong>For spotting leads, not for conclusions.</strong> When the overall result is clear, most rows below miss zero too, so that alone tells you nothing new. A lead is a row whose interval doesn’t reach the overall line. ${x.cuts ? `Even if nothing really differed between conditions, the chance that at least one of the ${x.cuts} rows with an interval looks different by luck is roughly ${pct(x.chance_any)} (a rough guide: the rows share the same pairs).` : `No row has an interval yet: each needs pairs on at least ${isNum(x.min_days) ? x.min_days : 5} days.`}</span></div>
    <div class="grid g2 ex section" style="align-items:start">
      <section class="card tbl-card" aria-labelledby="dec-h"><div class="tbl-head"><h2 id="dec-h">Where the difference comes from</h2><p class="small muted">The Brier score (lower = more accurate) split into its parts, on the ${int(x.pairs)} pairs. Both arms forecast the same outcomes, so the uncertainty part is the same for both.</p></div>
        <div class="scroll"><table class="stack"><caption class="sr">Brier score parts by arm</caption><thead><tr><th scope="col">Part</th><th scope="col" class="num">Arm A</th><th scope="col" class="num">Arm B</th></tr></thead><tbody>
          ${decRow('Reliability', 'How far forecasts in each 10-point band were from how often the price actually rose. Lower is better.', 'reliability')}
          ${decRow('Resolution', 'How well the forecasts told rising days from falling ones. Higher is better.', 'resolution')}
          ${decRow('Uncertainty', `Set by the outcomes alone: ${pct(A.ended_higher)} ended higher.`, 'uncertainty')}
          ${decRow('Left over from banding', 'Because forecasts in a band aren’t all the same number.', 'within_band')}
          <tr class="em"><th scope="row">Brier score<div class="small muted">Reliability − resolution + uncertainty + left over</div></th><td data-l="Arm A" class="num">${brier(A.brier)}</td><td data-l="Arm B" class="num">${brier(B.brier)}</td></tr>
          <tr><th scope="row">Average distance from 50%<div class="small muted">How bold the forecasts were, in points. Bolder isn’t better on its own.</div></th><td data-l="Arm A" class="num">${(A.sharpness * 100).toFixed(1)} pts</td><td data-l="Arm B" class="num">${(B.sharpness * 100).toFixed(1)} pts</td></tr>
        </tbody></table></div>
        <p class="help" style="padding:0 16px 6px">Of the ${sbrier(df.total)} difference (A minus B), reliability adds ${sbrier(df.reliability)}, resolution ${sbrier(df.resolution)} and banding ${sbrier(df.within_band)}.</p>
        <p class="help" style="padding:0 16px 14px">These parts have no interval of their own, so a difference between them can be chance; only the overall interval above says how sure the difference is.</p></section>
      <section class="card tbl-card" aria-labelledby="ag-h"><div class="tbl-head"><h2 id="ag-h">When the arms agreed and disagreed</h2><p class="small muted">Pairs by each arm’s call, with A minus B for those pairs. Below zero means Arm A was more accurate.</p></div>
        <div class="scroll"><table class="matrix"><caption class="sr">Arm A’s call against Arm B’s call</caption><thead><tr><th scope="col"><span class="sr">Arm A’s call</span><span aria-hidden="true">Arm A ↓ Arm B →</span></th>${ag.calls.map((cb2) => `<th scope="col" class="num">B: ${CALLW[cb2]}</th>`).join('')}</tr></thead><tbody>
          ${ag.calls.map((ca2) => `<tr><th scope="row">A: ${CALLW[ca2]}</th>${ag.calls.map((cb2) => { const q = cell(ca2, cb2); return `<td class="num${ca2 === cb2 ? ' diag' : ''}"><b>${int(q.n)}</b><div class="small muted">${q.n ? sbrier(q.mean) : DASH}</div></td>`; }).join('')}</tr>`).join('')}
        </tbody></table></div>
        <p class="help" style="padding:0 16px 6px">${op.n ? `They called opposite directions on ${plural(op.n, 'pair')}: Arm A was right ${int(op.a_right)} times, Arm B ${int(op.b_right)} times${op.few ? ` (${plural(op.n, 'pair')} is too few to compare)` : ` (${pctN(op.a_pct)} against ${pctN(op.b_pct)}; one count, no interval)`}.` : 'They never called opposite directions.'} ${ag.same.n ? `When both made the same call (${plural(ag.same.n, 'pair')}), it was right ${int(ag.same.right)} times.` : ''}</p>
        <p class="help" style="padding:0 16px 14px">“No action” means the forecast chance was from 45% to 55%; it is still scored.</p></section>
    </div>
    <section class="card section" aria-labelledby="cond-h"><header><h2 id="cond-h">By market conditions</h2><p>Arm A minus Arm B for each condition on its own, with its 95% interval. The solid line is the overall result for comparison. Rows with fewer than ${x.min_days} days show no interval.</p></header>
      ${figBox('fig-forest', `Arm A minus Arm B by condition, against the overall ${sbrier(x.overall.mean)}: ${x.conditions.map((g) => g.rows.map((r) => `${r.label} ${sbrier(r.mean)}${r.few_days ? ' (too few days)' : ''}`).join(', ')).join('; ')}`, 'fig-forest')}
      <details class="table-alt"><summary>Show as a table</summary><div class="scroll"><table class="stack"><caption class="sr">Arm A minus Arm B by condition</caption><thead><tr><th scope="col">Condition</th><th scope="col" class="num">Pairs</th><th scope="col" class="num">Days</th><th scope="col" class="num">A minus B</th><th scope="col" class="num">95% interval</th></tr></thead><tbody>
        <tr class="em"><th scope="row">All pairs (the overall line)</th><td data-l="Pairs" class="num">${int(x.overall.pairs)}</td><td data-l="Days" class="num">${int(x.overall.days)}</td><td data-l="A minus B" class="num">${sbrier(x.overall.mean)}</td><td data-l="95% interval" class="num">${ivlText(x.overall)}</td></tr>
        ${x.conditions.map((g) => `<tr class="grp"><th scope="rowgroup" colspan="5">${esc(g.label)}</th></tr>${g.rows.map((r) => `<tr><th scope="row">${esc(r.label)}</th><td data-l="Pairs" class="num">${int(r.pairs)}</td><td data-l="Days" class="num">${int(r.days)}</td><td data-l="A minus B" class="num">${sbrier(r.mean)}</td><td data-l="95% interval" class="num">${ivlText(r, x.min_days)}</td></tr>`).join('')}`).join('')}
      </tbody></table></div></details>
      <ul class="help plain-list" style="margin-top:8px">${x.conditions.map((g) => `<li><b>${esc(g.label)}.</b> ${esc(g.note)}.</li>`).join('')}<li>${IVL_HELP}${few ? ` ${plural(few, 'row')} ${few === 1 ? 'has' : 'have'} fewer than ${x.min_days} days, too few for a trustworthy interval.` : ''}</li></ul></section>
    <section class="card section" aria-labelledby="heat-h"><header><h2 id="heat-h">Every pair, by instrument and day</h2><p>Each square is one pair. Gold: Arm A more accurate that day. Blue: Arm B. Grey: about the same. An outlined square has no pair; a striped column is a day with no pairs at all. Pick an instrument to see its pairs.</p></header>
      ${figBox('fig-heat', `Heat map of Arm A minus Arm B for ${x.grid.subjects.length} instruments over ${x.grid.days.length} days; the table below gives each instrument’s totals`, 'fig-heat')}
      <details class="table-alt"><summary>Show as a table</summary><div class="scroll"><table class="stack"><caption class="sr">Pairs by instrument</caption><thead><tr><th scope="col">Instrument</th><th scope="col" class="num">Pairs</th><th scope="col" class="num">Arm A better</th><th scope="col" class="num">Arm B better</th><th scope="col" class="num">A minus B</th><th scope="col" class="num">95% interval</th></tr></thead><tbody>
        ${x.instruments.map((q) => `<tr><th scope="row"><a href="#/instrument/${encodeURIComponent(q.subject)}">${esc(q.subject)}</a></th><td data-l="Pairs" class="num">${int(q.pairs)}</td><td data-l="Arm A better" class="num">${int(q.a_better)}</td><td data-l="Arm B better" class="num">${int(q.b_better)}</td><td data-l="A minus B" class="num">${sbrier(q.mean)}</td><td data-l="95% interval" class="num">${ivlText(q, x.min_days)}</td></tr>`).join('')}
      </tbody></table></div></details>
      <p class="help" style="margin-top:8px">Colours stop getting darker at ±${HEAT_CAP.toFixed(2)}. Hover over or tap a square for its numbers. Each instrument’s interval in the table is another row that can look different by luck.</p></section>
    <section class="card section" aria-labelledby="roll-h"><header><h2 id="roll-h">Is the gap steady over time?</h2><p>A minus B over the last 10 days that have pairs, ending on each day, with its 95% interval as the shaded band. Days with no pairs are skipped, so a window can span more than 10 trading days.</p></header>
      ${figBox('fig-roll', `Rolling 10-day A minus B; latest ${sbrier(x.rolling[x.rolling.length - 1].mean)}`, 'fig-roll')}
      <details class="table-alt"><summary>Show as a table</summary><div class="scroll"><table><caption class="sr">Rolling 10-day difference</caption><thead><tr><th scope="col">Days</th><th scope="col" class="num">Pairs</th><th scope="col" class="num">A minus B</th><th scope="col" class="num">95% interval</th></tr></thead><tbody>
        ${x.rolling.slice().reverse().map((r) => `<tr><td>${dayLabel(r.from)} to ${dayLabel(r.date)}</td><td class="num">${int(r.pairs)}</td><td class="num">${sbrier(r.mean)}</td><td class="num">${ivlText(r, x.min_days)}</td></tr>`).join('')}
      </tbody></table></div></details></section>
    <div class="grid g2 ex section" style="align-items:start">
      <section class="card" aria-labelledby="conf-h"><header><h2 id="conf-h">How sure each arm was</h2><p>Forecast chances in 5-point bands; the dashed line is 50%</p></header>
        ${figBox('fig-hist', 'Histograms of forecast chances for Arm A and Arm B; the table gives the counts', 'fig-hist')}
        <details class="table-alt"><summary>Show as a table</summary><div class="scroll"><table><caption class="sr">Forecasts by chance band</caption><thead><tr><th scope="col">Arm</th><th scope="col">Chance</th><th scope="col" class="num">Forecasts</th></tr></thead><tbody>${confRows('A')}${confRows('B')}</tbody></table></div></details></section>
      <section class="card tbl-card" aria-labelledby="cost-h"><div class="tbl-head"><h2 id="cost-h">What each forecast cost</h2><p class="small muted">${pilot ? 'Pilot' : 'Main experiment'} runs only, per forecast saved (not per pair). Failed runs count: they cost money and saved nothing.</p></div>
        <div class="scroll"><table class="stack"><caption class="sr">Cost per forecast by arm</caption><thead><tr><th scope="col">Arm</th><th scope="col" class="num">Runs</th><th scope="col" class="num">Spent</th><th scope="col" class="num">Saved</th><th scope="col" class="num">Per forecast</th></tr></thead><tbody>
          ${cost.map((q) => `<tr><th scope="row">${armTag(q.arm)}</th><td data-l="Runs" class="num">${int(q.runs)}</td><td data-l="Spent" class="num">${money(q.spend)}</td><td data-l="Saved" class="num">${int(q.saved)}</td><td data-l="Per forecast" class="num">${isNum(q.per_forecast) ? `$${q.per_forecast.toFixed(3)}` : UNKNOWN}</td></tr>`).join('')}
        </tbody></table></div>
        ${isNum(x.cost_diff) ? `<p class="help" style="padding:0 16px 14px">${x.cost_diff === 0 ? 'Both arms cost the same per forecast.' : `Arm A cost $${Math.abs(x.cost_diff).toFixed(3)} ${x.cost_diff > 0 ? 'more' : 'less'} per forecast than Arm B.`} This is the runs’ model use only (${esc(testedPos(s))} own running costs aren’t included), and it isn’t a judgement of value.</p>` : ''}</section>
    </div>
    <section class="card section" aria-labelledby="mv-h"><header><h2 id="mv-h">Size of move: forecast against actual</h2><p>Each dot is one forecast. On the dashed line, the forecast move was exactly right. The two axes have different ranges: forecast moves are much smaller than real ones.</p></header>
      ${figBox('fig-scatter', `Forecast move against actual move; correlation Arm A ${isNum(mvA.corr) ? mvA.corr.toFixed(2) : 'not known'}, Arm B ${isNum(mvB.corr) ? mvB.corr.toFixed(2) : 'not known'}; the table summarises it`, 'fig-scatter')}
      <details class="table-alt"><summary>Show as a table</summary><div class="scroll"><table class="stack"><caption class="sr">Actual moves by forecast move</caption><thead><tr><th scope="col">Arm</th><th scope="col">Forecast move</th><th scope="col" class="num">Forecasts</th><th scope="col" class="num">Average actual move</th><th scope="col" class="num">Ended higher</th></tr></thead><tbody>${moveRows('A')}${moveRows('B')}</tbody></table></div></details>
      <dl class="kv small" style="margin-top:10px">
        <dt>Correlation</dt><dd>Arm A ${isNum(mvA.corr) ? mvA.corr.toFixed(2) : UNKNOWN}, Arm B ${isNum(mvB.corr) ? mvB.corr.toFixed(2) : UNKNOWN}. 1 would mean bigger forecast moves always came with bigger real ones, in a straight line; 0 means no such relation. All instruments are pooled, so it partly reflects which instruments move more.</dd>
        <dt>Move had the right sign</dt><dd>Arm A ${int(mvA.direction_right)} of ${int(mvA.direction_of)} (${pctN(mvA.direction_pct)}), Arm B ${int(mvB.direction_right)} of ${int(mvB.direction_of)} (${pctN(mvB.direction_pct)}). This uses the forecast move, which can disagree with the call; forecast moves of exactly 0% are left out.</dd>
      </dl></section>`;
  };

  // ---------------------------------------------------------------- one instrument
  P.instrument = (c) => {
    const s = c.s, sym = String(c.r.id || '').trim().toUpperCase();
    if (isSimple(s) || !s.explore) return notUsed(s, 'Experiment');
    const x = s.explore, planned = x.instruments_planned || [];
    if (!planned.includes(sym)) return subtabs('instrument') + head('Instrument not found') + emptyCard('inbox', sym ? `${esc(sym)} isn’t one of the experiment’s instruments` : 'No instrument named', `The instruments are ${esc(planned.join(', '))}.`, '<a class="btn" href="#/explore">Go to Explore</a>');
    if (s.summary.on_hold || x.on_hold) return subtabs('instrument') + head(esc(sym)) + emptyCard('alert', 'Results are on hold until the chain check passes', 'A record may be missing from the data repository, so no pairs are shown.', '<a class="btn primary" href="#/recovery">How to restore</a>');
    if (x.empty) return subtabs('instrument') + head(esc(sym)) + emptyCard('clock', 'No matched pairs yet', 'Pairs appear once both arms have a settled forecast for the same day.', `<a class="btn" href="${hrefFor('forecasts', { subject: sym })}">All ${esc(sym)} forecasts</a>`);
    const q = x.instruments.find((i) => i.subject === sym);
    const cells = x.grid.cells.filter((g) => g.subject === sym).sort((a, b) => (a.date < b.date ? -1 : 1));
    const byId = {}; for (const f of s.forecasts) byId[f.id] = f;
    const ex = x.excluded.filter((e) => e.subject === sym);
    const exDays = Array.from(new Set(ex.map((e) => e.date))).sort().reverse();
    const fcell = (f) => (f ? `<a href="${fid(f.id)}">${pct(f.p)}</a> <span class="small muted">${callText(f.call)}</span>` : DASH);
    return `${subtabs('instrument')}
    ${head(`${esc(sym)}: Arm A against Arm B`, `Every ${pairsWord(s, x.scope === 'pilot', true)} for ${esc(sym)}. One instrument is a small sample: use it to check a pattern, not to decide.`, `<a class="btn" href="${hrefFor('forecasts', { subject: sym })}">All ${esc(sym)} forecasts</a>`)}
    <div class="big-figs">
      <div><div class="k">Pairs</div><div class="v">${int(q.pairs)}</div><div class="small muted">on ${plural(q.days, 'day')}</div></div>
      <div><div class="k">Arm A Brier</div><div class="v">${brier(q.a_mean)}</div><div class="small muted">lower = more accurate</div></div>
      <div><div class="k">Arm B Brier</div><div class="v">${brier(q.b_mean)}</div><div class="small muted">lower = more accurate</div></div>
      <div><div class="k">A minus B</div><div class="v">${sbrier(q.mean)}</div><div class="small muted">95% interval ${ivlText(q, x.min_days)}</div></div>
    </div>
    <p class="small muted" style="margin:8px 0 0">Arm A was more accurate on ${plural(q.a_better, 'day')}, Arm B on ${plural(q.b_better, 'day')}${q.tied ? `, tied on ${plural(q.tied, 'day')}` : ''}.</p>
    <section class="card section" aria-labelledby="ib-h"><header><h2 id="ib-h">Day by day</h2><p><span class="nowrap"><span class="key a"></span>Below zero, gold: Arm A more accurate.</span> <span class="nowrap"><span class="key b"></span>Above zero, blue: Arm B.</span></p></header>
      ${figBox('fig-ibars', `${sym}: Arm A minus Arm B by day; the table below lists every pair`, 'fig-ibars')}</section>
    <section class="card section tbl-card" aria-labelledby="it-h"><div class="tbl-head"><h2 id="it-h">Pairs</h2><p class="small muted">Newest first. Chance is the forecast chance the price ends higher than at 10:15 ET.</p></div>
      <div class="scroll"><table class="stack"><caption class="sr">${esc(sym)} pairs by day</caption><thead><tr><th scope="col">Day</th><th scope="col">Arm A</th><th scope="col">Arm B</th><th scope="col" class="num">Result</th><th scope="col" class="num">A Brier</th><th scope="col" class="num">B Brier</th><th scope="col" class="num">A minus B</th></tr></thead><tbody>
      ${cells.slice().reverse().map((g) => { const fa = byId[g.fa], fb = byId[g.fb]; const st = fa && fa.settlement; return `<tr><th scope="row">${dayLabel(g.date)}</th><td data-l="Arm A">${fcell(fa)}</td><td data-l="Arm B">${fcell(fb)}</td><td data-l="Result" class="num"><span class="${st ? (st.y ? 'up' : 'down') : ''}">${st ? `${st.y ? 'Higher' : 'Not higher'}, ${spct(st.actual_move)}` : UNKNOWN}</span></td><td data-l="A Brier" class="num">${brier(g.a)}</td><td data-l="B Brier" class="num">${brier(g.b)}</td><td data-l="A minus B" class="num"><b>${sbrier(g.diff)}</b></td></tr>`; }).join('')}
      </tbody></table></div></section>
    ${exDays.length ? `<section class="card section tbl-card" aria-labelledby="iu-h"><div class="tbl-head"><h2 id="iu-h">Not in the pairs</h2><p class="small muted">Days in this stage where ${esc(sym)} has a forecast that isn’t counted yet, or isn’t counted at all, and why.</p></div>
      <div class="scroll"><table class="stack"><caption class="sr">${esc(sym)} forecasts not in the pairs</caption><thead><tr><th scope="col">Day</th><th scope="col">Forecasts</th></tr></thead><tbody>
      ${exDays.map((dd) => { const its = ex.filter((e) => e.date === dd).sort((a, b) => (a.arm < b.arm ? -1 : 1)); const missing = ['A', 'B'].filter((a) => !its.some((e) => e.arm === a) && !cells.some((g) => g.date === dd)); return `<tr><th scope="row">${dayLabel(dd)}</th><td data-l="Forecasts">${its.map((e) => `<a href="${fid(e.id)}">Arm ${esc(e.arm)}</a>: ${esc(e.reason)}`).concat(missing.filter((a) => !its.some((e) => e.arm === a)).map((a) => `Arm ${a}: no forecast saved`)).join('; ')}</td></tr>`; }).join('')}
      </tbody></table></div></section>` : ''}`;
  };

  // ---------------------------------------------------------------- data checks
  const KINDS = [['quotes', 'Quotes'], ['chains', 'Option chains'], ['signals', 'Grades'], ['bars', 'Daily bars']];
  P.data = (c) => {
    const s = c.s;
    if (isSimple(s)) return notUsed(s, 'Data checks');
    const dt = s.data, q = c.r.q, sm = dt.summary;
    if (!dt.observation_days.length) return head('Data checks', `The observer records what ${esc(tested(s))} served, when, with a fingerprint, and the checker compares each Arm A forecast with those records.`) + emptyCard('inbox', 'No observations yet', `The observer’s first run is ${s.schedule && s.schedule.observer ? when(s.schedule.observer) : 'at the next scheduled time'}. Coverage and checker answers appear here after it saves something; until then there’s nothing to check.`, '<a class="btn" href="#/settings?section=runs">See the schedule</a>');
    const day = q.day && dt.observation_days.includes(q.day) ? q.day : dt.observation_days[0];
    const obsAll = dt.observations.filter((o) => o.day === day);
    const obs = q.status ? obsAll.filter((o) => (q.status === 'problem' ? o.status !== 'ok' : o.status === q.status)) : obsAll;
    const cell = (k) => {
      const due = k.scheduled - k.pending;
      if (k.missed && !k.ok && !k.failed && !k.partial) return `<span class="c failed">${icon('pause')}<span class="n">0 of ${int(due)}</span><span class="sub">${int(k.missed)} missed while paused${k.pending ? `, ${int(k.pending)} later today` : ''}</span></span>`;
      if (!due) return `<span class="c pending">${icon('clock')}<span class="n">${int(k.pending)} later today</span></span>`;
      const cls = k.failed ? 'failed' : k.partial ? 'partial' : 'ok';
      const extra = [k.failed ? `${k.failed} failed` : '', k.partial ? `${k.partial} partial` : '', k.missed ? `${k.missed} missed while paused` : '', k.pending ? `${k.pending} later today` : ''].filter(Boolean).join(', ');
      return `<span class="c ${cls}">${icon(cls === 'ok' ? 'check' : cls === 'partial' ? 'half' : 'x')}<span class="n">${int(k.ok)} of ${int(due)}</span>${extra ? `<span class="sub">${esc(extra)}</span>` : ''}</span>`;
    };
    const covRows = dt.coverage.slice().reverse();
    const showAll = q.cov === 'all';
    const covShown = showAll ? covRows : covRows.slice(0, 15);
    return `
    ${head('Data checks', `The observer records what ${esc(tested(s))} served, when, with a fingerprint. The checker compares what each Arm A forecast says it used with those records. Answers cover observed moments only: anything before ${when(dt.first_observation, { time: false })} is unknown.`)}
    <div class="figs">
      <div class="stat"><span class="k">Observations saved</span><span class="v">${sm.rate == null ? UNKNOWN : `${(Math.floor(sm.rate * 1000) / 10).toFixed(1)}%`}</span><span class="d">${int(sm.ok)} of ${int(sm.due)} due since ${dayLabel(sm.from)}, rounded down. Target 99%.${sm.missed ? ` ${int(sm.missed)} missed while paused count as not saved.` : ''}${sm.pending ? ` ${int(sm.pending)} later today aren’t due yet.` : ''}</span></div>
      <a class="stat stretch" href="${hrefFor('data', { day, status: 'problem' })}#obs"><span class="k">Failed or partial</span><span class="v">${int(sm.failed + sm.partial)}</span><span class="d">${int(sm.failed)} failed, ${int(sm.partial)} partial since ${dayLabel(sm.from)}. Each is recorded, never skipped.</span></a>
      <div class="stat"><span class="k">Arm A forecasts that check out</span><span class="v">${int(dt.arm_a.clean)}<small> of ${int(dt.arm_a.forecasts)}</small></span><span class="d">Every cited value verified or live</span></div>
      <div class="stat"><span class="k">Checker answers</span><span class="d answers">${Object.entries(dt.checks).map(([k, n]) => `<span>${pill(ANSWER[k])} <b class="small">${int(n)}</b></span>`).join('')}</span></div>
    </div>
    <div class="grid g2 section" style="align-items:start">
      <section class="card tbl-card" aria-labelledby="cov-h"><div class="tbl-head"><h2 id="cov-h">Coverage by day</h2><p class="small muted">Saved of due, per kind of call. ${esc(dt.slots)}.</p></div>
        <div class="scroll"><table class="covt stack"><caption class="sr">Observations saved per day and kind</caption><thead><tr><th scope="col">Day</th>${KINDS.map(([, l]) => `<th scope="col">${l}</th>`).join('')}</tr></thead><tbody>
          ${covShown.map((r) => `<tr><th scope="row"><a href="${hrefFor('data', { day: r.date })}#obs">${dayLabel(r.date)}</a></th>${KINDS.map(([k, l]) => `<td data-l="${l}">${cell(r.kinds[k])}</td>`).join('')}</tr>`).join('')}
        </tbody></table></div>
        ${covRows.length > 15 ? `<p class="help" style="padding:0 16px 12px">${showAll ? `Showing all ${covRows.length} days. <a href="${hrefFor('data', Object.assign({}, q, { cov: '' }))}">Show the last 15</a>` : `Showing the last 15 of ${covRows.length} days. <a href="${hrefFor('data', Object.assign({}, q, { cov: 'all' }))}">Show all</a>`}</p>` : ''}</section>
      <section class="card" aria-labelledby="look-h"><header><h2 id="look-h">Answers that need a look</h2><p>Conflicts first, then unknowns; newest first in each</p></header>
        ${dt.check_rows.length ? `<ul class="att flat">${dt.check_rows.map((r) => `<li class="${r.answer === 'CONFLICT' ? 'bad' : 'info'}">${icon(r.answer === 'CONFLICT' ? 'alert' : 'info')}<div><b>${esc(r.subject)}, Arm A, ${dayLabel(r.date)}</b> ${pill(ANSWER[r.answer])}<p>Cited ${esc(r.cited)}; saved response ${r.served ? esc(r.served) : 'can’t say'}. ${esc(r.reason)}</p>${r.evidence && r.evidence.length ? `<p class="muted small">Evidence: ${r.evidence.map(esc).join('; ')}</p>` : ''}</div><a class="go" href="${fid(r.forecast_id)}">Open <span aria-hidden="true">→</span></a></li>`).join('')}</ul>` : '<p class="muted">Every cited value checks out.</p>'}
        <details class="table-alt"><summary>What the answers mean</summary><dl class="kv small" style="margin-top:8px">${Object.keys(ANSWER).map((k) => `<dt>${pill(ANSWER[k])}</dt><dd>${esc(ANSWER[k][3])}.</dd>`).join('')}</dl></details></section>
    </div>
    <section class="card tbl-card section" id="obs" aria-labelledby="obs-h">
      <div class="tbl-head row-between"><div><h2 id="obs-h">Observations on ${dayLabel(day)}</h2><p class="small muted">Newest first. Age is the observed time minus the response’s own time. The last ${dt.observation_days.length} trading days are here; older ones are in the data repository.</p></div>
        <div class="fields"><div class="field"><label for="obs-day">Day</label><select id="obs-day" data-nav="data" data-key="day">${dt.observation_days.map((d) => `<option value="${d}"${d === day ? ' selected' : ''}>${dayLabel(d)}</option>`).join('')}</select></div>
        <div class="views" role="group" aria-label="Show">${[['', 'All'], ['ok', 'Saved'], ['problem', 'Failed or partial']].map(([k, l]) => `<a class="chip" href="${hrefFor('data', { day, status: k })}#obs" aria-current="${(q.status || '') === k}">${l}</a>`).join('')}</div></div></div>
      ${obs.length ? `<div class="scroll"><table class="stack"><caption class="sr">Observations</caption><thead><tr><th scope="col" class="num">#</th><th scope="col">Observed</th><th scope="col">Call</th><th scope="col">Value served</th><th scope="col">Status</th><th scope="col">As of</th><th scope="col" class="num">Age</th><th scope="col">Fingerprint</th></tr></thead><tbody>
      ${obs.map((o) => `<tr><td data-l="#" class="num muted">${o.seq}</td><td data-l="Observed" class="nowrap">${when(o.observed_at, { date: false, seconds: true })}</td><td data-l="Call"><code>${esc(String(o.tool).replace(/^[a-z0-9-]+__/i, ''))}</code> ${esc(o.subject)}${o.capture ? ` <span class="pill outline" title="Part of the reference capture both arms cite">Reference capture</span>` : ''}</td>
        <td data-l="Value served">${o.value ? esc(o.value) : DASH}</td>
        <td data-l="Status">${o.status === 'ok' ? pill(['ok', 'check', 'Saved']) : o.status === 'partial' ? pill(['warn', 'half', 'Partial']) : pill(['bad', 'x', 'Failed'])}${o.error ? `<div class="small muted">${esc(o.error)}</div>` : ''}</td>
        <td data-l="As of" class="nowrap">${o.as_of ? when(o.as_of, { date: false, seconds: true }) : UNKNOWN}</td>
        <td data-l="Age" class="num">${isNum(o.age_s) ? `${o.age_s >= 3600 ? Math.floor(o.age_s / 3600) + 'h ' : ''}${o.age_s >= 60 ? Math.floor((o.age_s % 3600) / 60) + 'm ' : ''}${o.age_s % 60}s${o.age_s > o.limit_s ? ' ' + pill(['warn', 'clock', 'Stale'], `Older than the ${o.limit_s}-second limit`) : ''}` : UNKNOWN}</td>
        <td data-l="Fingerprint" class="fpr">${o.fingerprint ? esc(short(o.fingerprint)) : DASH}</td></tr>`).join('')}
      </tbody></table></div>` : `<div class="empty compact"><h2>No observations match</h2><p>${q.status ? 'Nothing failed or was partial on this day.' : 'Nothing was observed on this day.'}</p></div>`}
    </section>`;
  };

  // Evidence names a file in the data repository: link it there (GitHub shows images and PDFs).
  const evLink = (text, s) => esc(text).replace(/(evidence\/[\w.-]+)/g, (m) => `<a href="https://github.com/${esc(s.project.data_repo || '')}/blob/main/${m}" target="_blank" rel="noopener">${m}<span class="sr"> (opens GitHub)</span></a>`);
  IX.evLink = evLink;

  // ---------------------------------------------------------------- runs and costs
  const runLabel = (x) => `Arm ${x.arm}, ${dayLabel(x.date)}`;
  P.runs = (c) => {
    const s = c.s;
    if (isSimple(s)) return notUsed(s, 'Runs and costs');
    const q = c.r.q, rm = s.runs, mo = (rm.months || []).find((m) => m.ym === q.month) || rm.month;
    const monthLine = (m) => m.finished ? `${money(m.spend)} over ${plural(m.days_so_far, 'trading day')} with runs${m.ym === rm.month.ym && m.days_so_far ? '; no more runs this month' : ''}` : `${money(m.spend)} so far · the most it can cost is ${money(m.cap_month)}, if each of the ${plural(m.days_left, 'trading day')} left reaches the ${money(m.day_cap)} day cap${isNum(m.pace) ? ` · at this pace, about ${money(m.pace)}` : ''}`;
    IX.monthLine = monthLine;
    let list = q.status === 'problem' ? rm.list.filter((x) => x.status !== 'ok') : q.status ? rm.list.filter((x) => x.status === q.status) : rm.list;
    if (q.month) list = list.filter((x) => x.date.startsWith(q.month));
    const total = list.length;
    const open = q.run;
    if (!q.all && !open) list = list.slice(0, 30); else if (!q.all && open) { const i = list.findIndex((x) => x.id === open); list = list.slice(0, Math.max(30, i + 1)); }
    const revOf = (id) => (s.reviews || []).find((v) => v.target === id);
    const attOf = (id) => s.attention.find((a) => a.target === id && a.reviewable);
    const dur = (x) => { const sec = Math.round((Date.parse(x.finished_at) - Date.parse(x.started_at)) / 1000); return `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, '0')}s`; };
    const next = s.stage.name === 'complete' ? 'None: the experiment has finished.' : s.paused ? `None while paused (paused by ${esc(s.paused.by)}).` : when(s.today.next_run);
    return `
    ${head('Runs and costs', `Two scheduled runs each trading day, one per arm. Each records its tool list, model, instructions fingerprint and spend, separately from ${esc(testedPos(s))} own AI budget.`)}
    <div class="grid g3" style="align-items:start">
      <section class="card span2" aria-labelledby="sp-h"><header class="row-between"><div><h2 id="sp-h">Spend in ${esc(mo.label)}</h2><p>${monthLine(mo)}</p></div>${(rm.months || []).length > 1 ? `<div class="field"><label for="run-month">Month</label><select id="run-month" data-nav="runs" data-key="month">${rm.months.map((m) => `<option value="${m.ym}"${m.ym === mo.ym ? ' selected' : ''}>${esc(m.label)}</option>`).join('')}</select></div>` : ''}</header>
        ${mo.near_cap && mo.near_cap.length ? `<p class="note">${icon('alert', 'ic-s')} Within 10% of the run cap: ${mo.near_cap.map((n) => `Arm ${n.arm} on ${dayLabel(n.date)} (${money(n.spend)} of ${money(n.cap)})`).join('; ')}. A run that reaches its cap stops, and the rest of its forecasts are missing.</p>` : ''}
        <div class="fig fig-spend" id="fig-spend" role="img" aria-label="Daily spend by arm against the day cap in force each day"><svg aria-hidden="true"></svg></div>
        <details class="table-alt"><summary>Show as a table</summary><div class="scroll"><table><caption class="sr">Daily spend by arm</caption><thead><tr><th scope="col">Day</th><th scope="col" class="num">Arm A</th><th scope="col" class="num">Arm B</th><th scope="col" class="num">Total</th><th scope="col" class="num">Day cap</th></tr></thead><tbody>${mo.days.map((d) => `<tr><th scope="row">${dayLabel(d.date)}</th><td class="num">${money(d.A)}</td><td class="num">${money(d.B)}</td><td class="num">${money(d.A + d.B)}</td><td class="num">${money(d.cap)}</td></tr>`).join('')}</tbody></table></div></details></section>
      <section class="card" aria-labelledby="cap-h"><header><h2 id="cap-h">Caps</h2></header>
        <dl class="kv small"><dt>Each run</dt><dd>${money(s.settings.caps.run)}, a hard stop</dd><dt>Each trading day</dt><dd>${money(s.settings.caps.day)}</dd>${mo.finished ? `<dt>${esc(mo.label)}</dt><dd>${money(mo.spend)}, finished</dd>` : `<dt>Most ${esc(mo.label)} can cost</dt><dd>${money(mo.cap_month)} (${money(mo.spend)} spent + ${plural(mo.days_left, 'day')} left × the day cap)</dd>${isNum(mo.pace) ? `<dt>At this month’s pace</dt><dd>About ${money(mo.pace)}</dd>` : ''}`}<dt>Next run</dt><dd>${next}</dd><dt>Observer</dt><dd>${int(rm.observer.runs_today)} runs today; no AI cost</dd></dl>
        <p class="help" style="margin-top:10px">A run that reaches its cap stops and saves nothing more; the rest of its forecasts count as missing. <a href="#/settings?section=caps">Change caps</a></p></section>
    </div>
    <section class="card tbl-card section" aria-labelledby="runs-h">
      <div class="tbl-head row-between"><h2 id="runs-h">Runs</h2>
        <div class="views" role="group" aria-label="Show">${[['', 'All'], ['ok', 'Saved all'], ['problem', 'Failed or stopped']].map(([k, l]) => `<a class="chip" href="${hrefFor('runs', { status: k })}" aria-current="${(q.status || '') === k}">${l}</a>`).join('')}</div></div>
      ${list.length ? `<div class="scroll"><table class="stack"><caption class="sr">Runs${q.month ? ` in ${esc(mo.label)}` : ''}, newest first</caption><thead><tr><th scope="col">Day</th><th scope="col">Arm</th><th scope="col">Status</th><th scope="col" class="num">Saved</th><th scope="col" class="num">Late</th><th scope="col" class="num">Contaminated</th><th scope="col" class="num">Spend</th><th scope="col" class="num">Took</th><th scope="col"><span class="sr">Details</span></th></tr></thead><tbody>
      ${list.map((x, i) => `<tr class="row${x.id === open ? ' sel' : ''}" id="run-${esc(x.id)}" data-row="${i}" data-key="${esc(x.id)}" data-href="${hrefFor('runs', Object.assign({}, q, { run: x.id === open ? '' : x.id }))}">
        <th scope="row" data-l="Day" class="nowrap">${dayLabel(x.date)}</th><td data-l="Arm">${armTag(x.arm)}</td>
        <td data-l="Status">${pill(RUN[x.status])}${revOf(x.id) ? ` ${pill(['outline', 'check', 'Reviewed', 'Someone looked into this run and left a note'])}` : ''}</td>
        <td data-l="Saved" class="num">${x.saved} of ${nInst(s)}</td><td data-l="Late" class="num">${x.late}</td><td data-l="Contaminated" class="num">${x.contaminated}</td>
        <td data-l="Spend" class="num">${money(x.spend)} <span class="muted">of ${money(x.cap)}</span></td><td data-l="Took" class="num">${dur(x)}</td>
        <td data-l=""><a class="rowlink" data-key="${esc(x.id)}" href="${hrefFor('runs', Object.assign({}, q, { run: x.id === open ? '' : x.id }))}" aria-expanded="${x.id === open}" aria-label="${x.id === open ? 'Hide' : 'Show'} details for ${esc(runLabel(x).replace(/<[^>]+>/g, ''))}">${x.id === open ? 'Hide' : 'Details'}</a></td></tr>
        ${x.id === open ? `<tr class="detail"><td colspan="9"><div class="grid g2" style="padding:6px 2px">
          <dl class="kv small"><dt>Run</dt><dd class="mono">${esc(x.id)}</dd><dt>Started</dt><dd>${when(x.started_at, { seconds: true, both: true })}</dd><dt>Finished</dt><dd>${when(x.finished_at, { seconds: true, both: true })}</dd><dt>Model</dt><dd>${esc(x.model)}</dd><dt>Release</dt><dd>${esc(x.release)}</dd><dt>Instructions</dt><dd class="fpr">${x.instructions_fingerprint ? esc(short(x.instructions_fingerprint)) : UNKNOWN}</dd><dt>Tools</dt><dd>${x.tools.map((t) => `<code>${esc(t.name)}</code>`).join(', ')}</dd><dt>Cap</dt><dd>${money(x.cap)} (the cap in force that day)</dd>${x.error ? `<dt>What went wrong</dt><dd>${esc(x.error)}</dd>` : ''}${revOf(x.id) ? `<dt>Reviewed</dt><dd>${esc(revOf(x.id).note)} <span class="muted">(${esc(revOf(x.id).by)}, ${when(revOf(x.id).at)})</span></dd>` : ''}</dl>${attOf(x.id) ? `<button class="btn sm" data-act="review" data-id="${esc(attOf(x.id).key)}">Mark reviewed…</button>` : ''}
          <div><h3 style="margin-bottom:6px">Log <span class="small muted">(times in UTC, from the run’s records)</span></h3><pre class="log">${esc(x.log.join('\n'))}</pre>${x.saved ? `<p class="small" style="margin-top:8px"><a href="${hrefFor('forecasts', { date: x.date, arm: x.arm })}">${plural(x.saved, 'forecast')} from this run</a></p>` : ''}</div></div></td></tr>` : ''}`).join('')}
      </tbody></table></div>${total > list.length ? `<p class="help" style="padding:10px 16px">Showing the newest ${list.length} of ${total}. <a href="${hrefFor('runs', Object.assign({}, q, { all: 1 }))}">Show all</a></p>` : ''}` : `<div class="empty compact"><h2>No runs ${q.status ? 'match' : 'yet'}</h2><p>${q.status ? 'No runs failed or stopped early.' : `The first runs start ${when(s.today.next_run)}.`}</p></div>`}
    </section>`;
  };

  // ---------------------------------------------------------------- settings
  P.settings = (c) => {
    const s = c.s, st = s.settings, u = c.usage;
    const simple = isSimple(s);
    const num = (id, key, label, val, unit, attrs) => `<div class="field"><label for="${id}">${label}</label><span class="unit"><input id="${id}" type="number" inputmode="decimal" value="${esc(val)}" ${attrs || ''} data-set="${key}" data-orig="${esc(val)}"><em>${unit}</em></span></div>`;
    const medianFind = u.finds.length ? u.finds.slice().sort((a, b) => a - b)[Math.floor(u.finds.length / 2)] : null;
    const revertable = (x) => x.from != null && ['arm_b_blocked', 'caps.run', 'caps.day', 'freshness_seconds.quotes', 'freshness_seconds.chains', 'freshness_seconds.bars', 'commit_window_minutes', 'horizon_trading_days', 'reference_time'].includes(x.key);
    const pausedScope = s.paused ? { all: 'both arms and the observer', arms: 'both arms (the observer keeps running)', observer: 'the observer only' }[s.paused.scope] : '';
    return `
    ${head('Settings', 'Every setting lives in one file in the data repository and every change is saved as a record with who made it and why. Display choices are kept on this computer only.')}
    <p class="note">${icon('user', 'ic-s')} You’re acting as <b>${esc(s.user)}</b> (from ${esc(s.identity)}). Every change you save is recorded under that name.</p>
    <div class="card">
      ${simple ? '' : `<section class="set-sec" id="sec-instruments" aria-labelledby="s-inst"><div><h2 id="s-inst">Instruments</h2><p>What both arms forecast each day. During the experiment a change here is a change to the pre-registered plan: it needs a reason and saves a new plan version, which every report shows.</p><button class="btn sm ghost" data-act="reset" data-id="instruments" style="margin-top:8px">Reset to defaults…</button></div>
        <div><div class="chips" id="inst">${st.instruments.map((x) => `<span class="chip">${esc(x)}<button class="x" data-act="rm-inst" data-v="${esc(x)}" aria-label="Remove ${esc(x)}">×</button></span>`).join('')}</div>
          <form class="fields" style="margin-top:12px" data-form="add-inst"><div class="field"><label for="add-inst">Add an instrument</label><input id="add-inst" name="sym" placeholder="COST" autocomplete="off" style="width:180px;text-transform:uppercase"></div><button class="btn">Add…</button></form></div></section>
      <section class="set-sec" id="sec-schedule" aria-labelledby="s-sched"><div><h2 id="s-sched">Schedule</h2><p>When the runs start, how far ahead they forecast and how long they have to save. Changes are plan changes. Each one is previewed before it’s saved.</p><button class="btn sm ghost" data-act="reset" data-id="schedule" style="margin-top:8px">Reset to defaults…</button></div>
        <div class="fields"><div class="field"><label for="ref-time">Reference time</label><span class="unit"><input id="ref-time" type="time" value="${esc(st.reference_time)}" data-set="reference_time" data-orig="${esc(st.reference_time)}" style="width:130px"><em>New York</em></span></div>
          ${num('horizon', 'horizon_trading_days', 'Horizon', st.horizon_trading_days, 'trading days', 'min="1" max="20" step="1"')}
          ${num('window', 'commit_window_minutes', 'Commit window', st.commit_window_minutes, 'minutes', 'min="5" max="60" step="1"')}</div></section>
      <section class="set-sec" id="sec-caps" aria-labelledby="s-caps"><div><h2 id="s-caps">Spending caps</h2><p>Hard limits on the Anthropic API spend of the scheduled runs. A run that reaches its cap stops. Every change is previewed first and applies from the next run.</p><button class="btn sm ghost" data-act="reset" data-id="caps" style="margin-top:8px">Reset to defaults…</button></div>
        <div class="fields">${num('cap-run', 'caps.run', 'Each run', st.caps.run.toFixed(2), 'US dollars', 'min="0.1" max="1000" step="0.01" data-cents="1"')}${num('cap-day', 'caps.day', 'Each trading day', st.caps.day.toFixed(2), 'US dollars', 'min="0.1" max="1000" step="0.01" data-cents="1"')}</div></section>
      <section class="set-sec" id="sec-fresh" aria-labelledby="s-fresh"><div><h2 id="s-fresh">Freshness limits</h2><p>How old a value may be before the Inspector marks it stale. Every change is previewed first.</p><button class="btn sm ghost" data-act="reset" data-id="freshness" style="margin-top:8px">Reset to defaults…</button></div>
        <div class="fields">${num('fr-q', 'freshness_seconds.quotes', 'Live quotes', st.freshness_seconds.quotes, 'seconds', 'min="1" max="86400" step="1"')}${num('fr-c', 'freshness_seconds.chains', 'Option chains', st.freshness_seconds.chains / 60, 'minutes', 'min="1" max="1440" step="1" data-scale="60"')}${num('fr-b', 'freshness_seconds.bars', 'Daily bars', st.freshness_seconds.bars / 86400, 'trading days', 'min="1" max="30" step="1" data-scale="86400"')}</div></section>
      <section class="set-sec" id="sec-blocked" aria-labelledby="s-block"><div><h2 id="s-block">Sites Arm B can’t read</h2><p>Arm B’s web tools refuse these sites, so it can’t see ${esc(testedPos(s))} pages. If a forecast is still labelled contaminated, it read one of those pages some other way, usually a copy on another site such as an archive. The forecast shows that page: add the site it came from here so it doesn’t happen again.</p><button class="btn sm ghost" data-act="reset" data-id="blocked" style="margin-top:8px">Reset to defaults…</button></div>
        <div><div class="chips">${(st.arm_b_blocked || []).map((x) => `<span class="chip">${esc(x)}<button class="x" data-act="rm-blocked" data-v="${esc(x)}" aria-label="Unblock ${esc(x)}">×</button></span>`).join('')}</div>
          <form class="fields" style="margin-top:12px" data-form="add-blocked"><div class="field"><label for="add-blocked">Block a site</label><input id="add-blocked" name="site" placeholder="example.com or *.example.com" autocomplete="off" style="width:240px"></div><button class="btn">Add…</button></form></div></section>
      <section class="set-sec" id="sec-runs" aria-labelledby="s-pause"><div><h2 id="s-pause">Scheduled runs</h2><p>Pausing stops runs from the next scheduled time, now or until a time you choose. Who and why is recorded. Days while paused count as missing. The 17:00 settlement keeps running, so forecasts already saved still settle.</p></div>
        <div>${s.paused ? `<p>${icon('pause', 'ic-s')} <b>Paused</b>: ${esc(pausedScope)}, by ${esc(s.paused.by)} ${when(s.paused.at)}${s.paused.until ? `, until ${when(s.paused.until)}` : ', with no end time'}. Reason: ${esc(s.paused.reason)}</p><button class="btn primary" data-act="resume" style="margin-top:10px">Resume runs…</button>` : s.stage && s.stage.name === 'complete' ? '<p>The experiment has finished; no runs are scheduled.</p>' : `<p>Running. Next: ${when(s.today.next_run)}.</p><button class="btn" data-act="pause" style="margin-top:10px">Pause runs…</button>`}</div></section>`}
      <section class="set-sec" id="sec-keys" aria-labelledby="s-keys"><div><h2 id="s-keys">Keys</h2><p>Stored in your keychain and as GitHub Actions secrets. Only the last four characters are ever shown. Arm B never receives the ${esc(tested(s))} key.</p></div>
        <div>${st.keys.map((k) => `<div class="key-row"><div><b>${esc(k.label)}</b> <span class="mono muted">${esc(k.masked)}</span><div class="small muted">${esc(k.where)}. ${k.expires ? `Expires ${when(k.expires, { time: false })}${k.expires_days != null ? ` (in ${plural(k.expires_days, 'day')})` : ''}. ` : 'Doesn’t expire. '}Last test ${k.last_tested ? when(k.last_tested) : 'not yet today'}: <span id="kt-${esc(k.id)}">${k.ok ? '<span class="up">worked</span>' : '<span class="down">failed</span>'}</span></div></div>
          <div class="actions"><button class="btn sm" data-act="test-key" data-id="${esc(k.id)}" aria-label="Test the ${esc(k.label)}">Test</button><button class="btn sm" data-act="rotate" data-id="${esc(k.id)}" aria-label="Rotate the ${esc(k.label)}">Rotate…</button></div></div>`).join('')}</div></section>
      <section class="set-sec" id="sec-display" aria-labelledby="s-disp"><div><h2 id="s-disp">Display</h2><p>Kept on this computer.</p></div>
        <div class="fields" style="gap:18px 28px">
          ${[['theme', 'Theme', [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']]], ['time', 'Show times in', [['ny', 'The project’s time zone'], ['utc', 'UTC']]], ['density', 'Density', [['comfortable', 'Comfortable'], ['compact', 'Compact']]], ['textsize', 'Text size', [['100', 'Normal'], ['112', 'Larger'], ['125', 'Largest']]]].map(([key, legend, opts]) => `<fieldset class="field seg-f"><legend>${legend}</legend><div class="seg">${opts.map(([v, l]) => `<label><input type="radio" name="${key}" value="${v}"${IX.prefs[key] === v ? ' checked' : ''} data-pref="${key}"><span>${l}</span></label>`).join('')}</div></fieldset>`).join('')}
        </div></section>
      <section class="set-sec" id="sec-usage" aria-labelledby="s-use"><div><h2 id="s-use">Usage on this computer</h2><p>Counted so the pilot can show whether the dashboard is used. The counts stay in this browser, and each visit is also passed to the local <code>integrity</code> process, which may keep it with the project’s records. Nothing is sent to any other site.</p></div>
        <div><dl class="kv small"><dt>Visits</dt><dd>${int(u.visits)} (one per time the dashboard is opened)</dd><dt>Forecasts opened</dt><dd>${int(u.opened)} (one per navigation to a forecast page)</dd><dt>Time to find</dt><dd>${medianFind == null ? 'Not measured yet' : `Median ${medianFind} seconds`} (from opening the dashboard, or the last forecast opened, to the next forecast opened)</dd></dl></div></section>
    </div>
    ${(s.reviews || []).length ? `<section class="card section tbl-card" id="sec-history" aria-labelledby="s-rev"><div class="tbl-head"><h2 id="s-rev">Reviewed items</h2><p class="small muted">Attention items someone marked reviewed, with their note. Saved as records; they don’t change any result.</p></div>
      <div class="scroll"><table class="stack"><caption class="sr">Reviewed attention items</caption><thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">Item</th><th scope="col">Note</th></tr></thead><tbody>${s.reviews.slice().reverse().map((x) => `<tr><td data-l="When" class="nowrap">${when(x.at)}</td><td data-l="Who">${esc(x.by)}</td><td data-l="Item" class="mono small">${esc(x.target)}</td><td data-l="Note">${esc(x.note)}</td></tr>`).join('')}</tbody></table></div></section>` : ''}
    <section class="card section tbl-card" aria-labelledby="s-log"${(s.reviews || []).length ? '' : ' id="sec-history"'}><div class="tbl-head"><h2 id="s-log">Change history</h2><p class="small muted">Every settings change, newest first, saved as records in the data repository. Reverting saves a new change; nothing is erased.</p></div>
      <div class="scroll"><table class="stack"><caption class="sr">Settings changes</caption><thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">Change</th><th scope="col"><span class="sr">Revert</span></th></tr></thead><tbody>${s.settings_log.length ? '' : '<tr><td colspan="4" class="muted">No changes yet.</td></tr>'}${s.settings_log.slice().reverse().map((x) => `<tr><td data-l="When" class="nowrap">${when(x.at)}</td><td data-l="Who">${esc(x.by)}</td><td data-l="Change">${esc(x.change)}${x.reason ? `<div class="small muted">Reason: ${esc(x.reason)}</div>` : ''}${x.plan_version ? ` <span class="pill info" title="Saved a new plan version">Plan v${x.plan_version}</span>` : ''}</td><td data-l="">${revertable(x) ? `<button class="btn sm" data-act="revert" data-id="${esc(x.id)}" aria-label="Revert: ${esc(x.change)}">Revert…</button>` : ''}</td></tr>`).join('')}</tbody></table></div></section>`;
  };

  // ---------------------------------------------------------------- recovery
  // A chain problem in words. Not every problem is about one record, and only some name a file or a time.
  const PROBLEM = { missing: 'is missing', gap: 'is missing', unreadable: 'can’t be read', bad_fingerprint: 'was changed after it was saved', bad_prev: 'doesn’t follow the record before it' };
  const problemTitle = (p) => {
    const kind = String(p.kind || 'problem').replace(/_/g, ' ');
    if (!p.stream) return p.kind === 'history_changed' ? 'A saved file was changed or deleted in the data repository' : cap1(kind);
    const what = p.seq == null ? `${cap1(p.stream)} records` : `${cap1(p.stream)} record ${p.seq}`;
    return p.seq != null && PROBLEM[p.kind] ? `${what} ${PROBLEM[p.kind]}` : `${what}: ${kind}`;
  };
  P.recovery = (c) => {
    const s = c.s, ok = s.chain.ok;
    return `
    ${head(ok ? 'Chain check' : 'Restore the data repository', ok ? `The chain check passed ${when(s.chain.checked_at)} across ${int(s.chain.records)} records.` : 'The chain check failed, so results are on hold. Here’s what happened and how to fix it.')}
    ${ok ? '' : `<section class="card" aria-labelledby="what-h"><header><h2 id="what-h">What happened</h2></header>
      <ul class="att flat">${(s.chain.problems || []).map((p) => `<li class="bad">${icon('alert')}<div><b>${esc(problemTitle(p))}</b><p>${esc(p.detail)}</p>${p.file || p.found_at ? `<p class="small muted">${[p.file ? `Expected file: <code>${esc(p.file)}</code>.` : '', p.found_at ? `Found ${when(p.found_at)}.` : ''].filter(Boolean).join(' ')}</p>` : ''}</div></li>`).join('')}</ul>
      <p class="small" style="margin-top:10px">Results and the weekly report are on hold, because a missing record could change them. Counts are still shown, marked “may be missing a record”. Runs keep saving new records. Nothing else is affected.</p></section>`}
    <section class="card section" aria-labelledby="steps-h"><header><h2 id="steps-h">${ok ? 'If it ever fails' : 'How to restore'}</h2></header>
      <ol class="steps">
        <li><b>Don’t edit or delete files in the data repository by hand.</b> Every record is chained to the one before it, so a hand edit makes the problem bigger.</li>
        <li><b>Restore from an export</b> into a new, empty data repository (with its own <code>integrity.config.json</code>): <code>integrity restore &lt;export file&gt; --anchors &lt;anchors file&gt; --data &lt;new folder&gt;</code>, with the copy of the anchors file saved beside that export (a newer anchors file refuses an older export). It checks the whole export first, including that every record the anchors file says was checked is in it unchanged, and writes nothing unless all of it checks out. Add <code>--dry-run</code> to only check.</li>
        <li><b>Then</b> point the scheduled runs at the new repository and start custody again for it. Keep the old repository and the anchors file you used: they are the evidence of what was lost.</li>
        <li><b>Make exports before you need one:</b> <code>integrity export --out &lt;file&gt;</code>, saved outside the data repository with a copy of the anchors file as it is at that moment. An export can’t be made once the chain check fails.</li>
        <li><b>With no good export</b>, leave the records as they are. Results stay on hold, and every count says it may be missing a record. A way to record a lost record so results can come back is planned for a later release, with <code>integrity doctor</code>.</li>
      </ol></section>`;
  };

  // A record that can't be read: the snapshot holds only the chain problem, so every page but Recovery says so.
  P.broken = (s) => {
    const p = s.chain && s.chain.problems && s.chain.problems[0];
    // The trading calendar ends before today: the records are fine, but no date can be worked out.
    if (s.broken === 'calendar') return head('The trading calendar doesn’t cover today') + emptyCard('clock', 'Nothing can be shown until the calendar is extended', `${p && p.detail ? `${esc(cap1(String(p.detail).replace(/[.\s]+$/, '')))}. ` : ''}The records themselves are fine. Add the new year’s holidays and early closes to the project’s trading calendar, then check again.`, '<button class="btn primary" data-act="reload">Check again</button>');
    return head('The records can’t be read') + emptyCard('alert', 'Nothing can be shown until the data repository is restored', `${p ? `${esc(problemTitle(p))}${p.detail ? `: ${esc(p.detail)}` : ''}. ` : ''}The scheduled runs keep saving. The records can’t be repaired in place: the Recovery page says how to restore them from an export into a new data repository.`, '<a class="btn primary" href="#/recovery">How to restore</a>');
  };

  // ---------------------------------------------------------------- app-level states
  P.loading = () => `<div class="page-head"><div><div class="sk" style="width:280px;height:34px"></div><div class="sk" style="width:420px;max-width:80vw;height:16px;margin-top:10px"></div></div></div>
    <div class="figs">${'<div class="stat"><div class="sk" style="height:14px;width:60%"></div><div class="sk" style="height:28px;width:40%"></div></div>'.repeat(4)}</div>
    <div class="card section"><div class="sk" style="height:220px"></div></div><p class="sr" role="status">Loading the data repository…</p>`;
  P.failed = (kind, msg) => kind === 'denied'
    ? emptyCard('lock', 'This page’s session has ended', 'The dashboard only answers the page that <code>integrity open</code> started, and this one’s key no longer matches (the command was stopped or started again). Nothing has been changed. Run <code>integrity open</code> in a terminal to get a fresh page.', '<button class="btn primary" data-act="reload">Try again</button>')
    : kind === 'offline'
      ? emptyCard('plug', 'The dashboard isn’t running', 'This page needs the small local server that <code>integrity open</code> starts, and it isn’t answering. Nothing has been changed. Run <code>integrity open</code> in a terminal, then try again. If it won’t start, <code>integrity doctor</code> says why.', '<button class="btn primary" data-act="reload">Try again</button>')
      : emptyCard('alert', 'Couldn’t read the data repository', `${esc(msg || 'The local server didn’t answer.')} Nothing has been changed. Check that the data repository is reachable, then try again.`, '<button class="btn primary" data-act="reload">Try again</button>');
})();
