/* Made-up demo data for the Integrity dashboard (fixtures v2).
   build(scenario) creates a small raw store (forecasts, outcomes, disputes,
   closures, runs, observations, settings history) in causal order, and
   compute(raw) turns it into a complete "dashboard.snapshot" v1, the same
   shape the local server returns from /api/snapshot. post() plays the part
   of the server's write endpoints, so actions really change the data and the
   page re-fetches it. Every price, forecast and run below is invented. */
(function () {
  'use strict';

  // ---- seeded random ------------------------------------------------------
  let seed = 1;
  const reseed = (s) => { seed = s; };
  const rnd = () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = () => { const u = Math.max(rnd(), 1e-9), v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  const r2 = (x) => Math.round(x * 100) / 100;
  const r4 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10000) / 10000 + 0); // unknown stays unknown, never 0; no negative zero
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
  const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
  const hex = (n) => { let s = ''; for (let i = 0; i < n; i++) s += '0123456789abcdef'[Math.floor(rnd() * 16)]; return s; };
  const fp = () => 'sha256:' + hex(64);
  const fpd = (str) => { let h = 2166136261, out = ''; for (let r = 0; r < 8; r++) { for (const ch of str + '#' + r) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } out += (h >>> 0).toString(16).padStart(8, '0'); } return 'sha256:' + out; };
  const compact = (ymd) => ymd.replace(/-/g, '');
  const DN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], MN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const dl = (ymd) => { const d = new Date(ymd + 'T12:00:00Z'); return `${DN[d.getUTCDay()]} ${d.getUTCDate()} ${MN[d.getUTCMonth()]}`; };

  // ---- calendar (US equity market, made-up use) ----------------------------
  const HOLIDAYS = new Set(['2026-11-26', '2026-12-25', '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26']);
  const HALF = new Set(['2026-11-27', '2026-12-24']);
  const addDays = (ymd, n) => { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const dow = (ymd) => new Date(ymd + 'T12:00:00Z').getUTCDay();
  const isTrading = (ymd) => dow(ymd) !== 0 && dow(ymd) !== 6 && !HOLIDAYS.has(ymd);
  const tradingDays = (from, to) => { const out = []; for (let d = from; d <= to; d = addDays(d, 1)) if (isTrading(d)) out.push(d); return out; };
  const nextTrading = (ymd) => { let d = addDays(ymd, 1); while (!isTrading(d)) d = addDays(d, 1); return d; };
  const tradingInMonth = (ym) => tradingDays(ym + '-01', addDays(ym + '-28', 4)).filter((d) => d.startsWith(ym)).length;
  // New York offset from UTC: EST (5 h) except daylight time from 14 Mar 2027.
  const offset = (ymd) => (ymd >= '2027-03-14' && ymd < '2027-11-07' ? 4 : 5);
  const et = (ymd, h, m, s) => { const [Y, M, D] = ymd.split('-').map(Number); return new Date(Date.UTC(Y, M - 1, D, h + offset(ymd), m, s || 0)).toISOString().replace(/\.\d+Z$/, 'Z'); };
  const closeTime = (ymd) => (HALF.has(ymd) ? et(ymd, 13, 0) : et(ymd, 16, 0));
  const nyDate = (iso) => { const d = new Date(Date.parse(iso) - 5 * 3600e3); const ymd = d.toISOString().slice(0, 10); return offset(ymd) === 4 ? new Date(Date.parse(iso) - 4 * 3600e3).toISOString().slice(0, 10) : ymd; };
  const addSec = (iso, s) => new Date(Date.parse(iso) + s * 1000).toISOString().replace(/\.\d+Z$/, 'Z');

  const OBS_START = '2026-11-16';
  const START = '2026-11-23';
  const PILOT_DAYS = 20, MAIN_DAYS = 60;
  const EXP = tradingDays(START, '2027-04-30').slice(0, PILOT_DAYS + MAIN_DAYS + 1); // 80 forecast days + the last horizon
  const ALL = tradingDays(OBS_START, EXP[EXP.length - 1]);

  const INSTRUMENTS = ['SPY', 'QQQ', 'IWM', 'AAPL', 'MSFT', 'NVDA', 'AMZN', 'META', 'GOOGL', 'TSLA', 'AVGO', 'AMD', 'JPM', 'LLY', 'PLTR'];
  const START_PX = { SPY: 600.1, QQQ: 521.4, IWM: 231.8, AAPL: 236.2, MSFT: 431.5, NVDA: 180.3, AMZN: 214.9, META: 611.0, GOOGL: 191.2, TSLA: 341.7, AVGO: 362.4, AMD: 151.6, JPM: 249.8, LLY: 822.5, PLTR: 174.9 };
  const VOL = { SPY: 0.8, QQQ: 1.0, IWM: 1.2, AAPL: 1.3, MSFT: 1.2, NVDA: 2.4, AMZN: 1.6, META: 1.8, GOOGL: 1.5, TSLA: 3.0, AVGO: 2.2, AMD: 2.6, JPM: 1.1, LLY: 1.7, PLTR: 3.2 };
  const MODEL = 'claude-sonnet-5-5';
  const RELEASE = 'v0.4.0';
  const TOOLS = {
    A: [['mingstreet__get_stock', 'Mingstreet'], ['mingstreet__get_option_chain', 'Mingstreet'], ['mingstreet__get_price_history', 'Mingstreet'], ['mingstreet__get_live_quotes', 'Mingstreet'], ['mingstreet__get_event_risk', 'Mingstreet'], ['commit_forecast', 'runner']],
    B: [['web_search', 'Anthropic'], ['web_fetch', 'Anthropic'], ['commit_forecast', 'runner']]
  };
  const PAGES_B = ['finance.yahoo.com/quote/{s}', 'www.reuters.com/markets/us', 'www.cnbc.com/quotes/{s}', 'www.marketwatch.com/investing/stock/{s}', 'www.investing.com/equities/{s}'];

  const SCENARIOS = [
    { id: 'normal', label: 'Normal day: pilot, day 10 of 20' },
    { id: 'main', label: 'Main experiment, day 30 of 60' },
    { id: 'complete', label: 'Experiment finished (20-day pilot + 60-day main)' },
    { id: 'empty', label: 'New project: nothing saved yet' },
    { id: 'paused', label: 'Scheduled runs paused' },
    { id: 'cap', label: 'A run stopped at its spending cap' },
    { id: 'partial', label: 'A run saved only some forecasts' },
    { id: 'contaminated', label: 'Arm B read Mingstreet pages' },
    { id: 'chain', label: 'Chain check failed' },
    { id: 'pastdue', label: 'A close is past due with no result' },
    { id: 'loading', label: 'Loading', app: true },
    { id: 'stale', label: 'Showing older data (repository unreachable)', app: true },
    { id: 'offline', label: 'Local server not running', app: true },
    { id: 'denied', label: 'Session ended (page opened without its key)', app: true }
  ];

  // =========================================================================
  // build: the raw store, in the order things happened
  // =========================================================================
  const build = (scenario, opts) => {
    reseed(20261207);
    const complete = scenario === 'complete';
    const midMain = scenario === 'main';
    const late = complete || midMain; // the pilot is over and the plan has its v2 sample size
    const empty = scenario === 'empty';
    // opts.asOf moves the clock (the weekly report is generated at 07:00 ET on Monday).
    const asOf = (opts && opts.asOf) || (complete ? et(EXP[80], 18, 30, 5) : midMain ? et(EXP[PILOT_DAYS + 29], 11, 2, 14) : empty ? et('2026-11-13', 16, 5, 0) : et('2026-12-07', 11, 2, 14));
    const today = nyDate(asOf);
    const nDays = empty ? 0 : complete ? 80 : EXP.filter((d) => et(d, 10, 15, 0) <= asOf).length; // forecast days with runs so far

    // Prices: ref = 10:15 ET price on EXP[i]; close[i] = close on EXP[i].
    const ref = {}, close = {}, hist = {}, opt = {};
    for (const s of INSTRUMENTS) {
      ref[s] = []; close[s] = []; hist[s] = []; opt[s] = [];
      let prev = START_PX[s];
      for (let i = 0; i < EXP.length; i++) {
        const open = prev * (1 + normal() * VOL[s] * 0.003);
        ref[s][i] = r2(open);
        const c = open * (1 + normal() * VOL[s] / 100 + 0.0004);
        close[s][i] = r2(c);
        prev = c;
        hist[s][i] = r2(0.47 + rnd() * 0.12);
        opt[s][i] = r2(0.45 + rnd() * 0.09);
      }
    }

    const raw = {
      scenario, asOf, today, rev: 1, user: 'MiniMe', identity: 'git config user.name in the data repository',
      forecasts: [], outcomes: {}, disputes: [], closures: [], runs: [], observations: [], coverage: {},
      settingsLog: [], capHistory: [], plans: [], paused: null, chainProblems: [], reviews: [],
      prices: { ref, close, hist, opt }, nDays,
      settings: {
        instruments: INSTRUMENTS.slice(), default_instruments: INSTRUMENTS.slice(),
        reference_time: '10:15', tz: 'America/New_York', horizon_trading_days: 1, commit_window_minutes: 15,
        caps: { run: 2, day: 4 }, freshness_seconds: { quotes: 60, chains: 1200, bars: 86400 },
        arm_b_blocked: ['mingstreet.app', '*.mingstreet.app']
      },
      keys: [
        { id: 'anthropic', label: 'Anthropic API key', masked: 'sk-ant-…a1F9', where: 'Your keychain and the Actions secret ANTHROPIC_API_KEY', last_tested: null, ok: true },
        { id: 'mingstreet', label: 'Mingstreet owner key', masked: 'msk_…3f9a', where: 'Your keychain and the Actions secret MCP_OWNER_KEY (Arm A and the observer only). Mingstreet checks it against the MCP_OWNER_KEY value in its Vercel settings, so a new key goes there too', last_tested: null, ok: true },
        { id: 'github', label: 'GitHub token (data repository)', masked: 'ghp_…Q7xk', where: 'Your keychain', last_tested: null, ok: true }
      ]
    };

    // Settings history and the pre-registered plan, before the first run.
    const log = (at, by, key, from, to, change, extra) => raw.settingsLog.push(Object.assign({ id: 'S-' + String(raw.settingsLog.length + 1).padStart(4, '0'), at, by, key, from, to, change }, extra || {}));
    log(et('2026-11-13', 15, 10, 0), 'MiniMe', 'instruments', null, INSTRUMENTS.length, 'Instruments set to the default list (15)');
    log(et('2026-11-13', 15, 11, 0), 'MiniMe', 'schedule', null, '10:15 ET, 1 day, 15 min', 'Reference time 10:15 ET, horizon 1 trading day, commit window 15 minutes');
    raw.capHistory.push({ from: et('2026-11-13', 15, 11, 30), run: 1.5, day: 3 });
    log(et('2026-11-13', 15, 11, 30), 'MiniMe', 'caps', null, '$1.50 / $3.00', 'Caps set: $1.50 a run, $3.00 a trading day');
    raw.plans.push({
      id: 'P-0001', version: 1, saved_at: et('2026-11-13', 15, 12, 0), saved_by: 'MiniMe', fingerprint: fp(),
      start_date: START, pilot_days: PILOT_DAYS, main_days: MAIN_DAYS,
      sample_size: 196, sample_note: 'Starting estimate: standard deviation of the pair differences 0.15, smallest difference worth finding 0.03, 80% power, 5% significance: (2.80 × 0.15 ÷ 0.03)² = 196 pairs. Replaced with the pilot’s own figure before the main experiment starts.',
      change: 'Original plan'
    });
    log(et('2026-11-13', 15, 12, 0), 'MiniMe', 'plan', null, 'P-0001 v1', 'Experiment plan P-0001 v1 saved (pre-registered)', { plan_version: 1 });
    if (!empty) {
      raw.capHistory.push({ from: et('2026-11-24', 19, 2, 0), run: 2, day: 4 });
      log(et('2026-11-24', 19, 2, 0), 'LilSean', 'caps.run', 1.5, 2, 'Run cap changed from $1.50 to $2.00', { reason: 'Arm A ran close to the cap on both days' });
      log(et('2026-11-24', 19, 2, 0), 'LilSean', 'caps.day', 3, 4, 'Day cap changed from $3.00 to $4.00', { reason: 'Matches the new run cap' });
      log(et('2026-12-01', 21, 40, 0), 'MiniMe', 'freshness_seconds.chains', 900, 1200, 'Freshness limit for option chains changed from 15 to 20 minutes', { reason: 'Mingstreet’s chains refresh every 15 minutes, so 15 flagged good data as stale' });
    } else { raw.settings.caps = { run: 1.5, day: 3 }; raw.settings.freshness_seconds.chains = 900; }
    if (late) {
      // The figures are filled in by compute() from the pilot's own pairs ({N}, {SD}).
      const pilotEnd = EXP[PILOT_DAYS - 1];
      raw.plans.push(Object.assign({}, raw.plans[0], { version: 2, saved_at: et(nextTrading(pilotEnd), 8, 30, 0), fingerprint: fp(), sample_size: '{N}', sample_note: 'Set from the pilot: the pilot’s pair differences had a standard deviation of {SD} (saved to three decimals, and the sample size uses that saved value); smallest difference worth finding 0.010; 80% power, 5% significance: (2.80 × {SD} ÷ 0.010)² = {N} pairs. Pairs from the same day move together, so treat this as a minimum. 60 trading days give up to 900 pairs.', change: 'Sample size set from the pilot, as the plan said. The smallest difference worth finding was also lowered from 0.03 to 0.010, which the plan didn’t provide for: a change to the plan, recorded here' }));
      log(et(nextTrading(pilotEnd), 8, 30, 0), 'MiniMe', 'plan', 'P-0001 v1', 'P-0001 v2', 'Plan P-0001 v2: sample size set from the pilot (196 → {N} pairs)', { plan_version: 2 });
    }
    const capAt = (iso) => { let c = raw.capHistory[0]; for (const h of raw.capHistory) if (h.from <= iso) c = h; return c; };

    // ---- runs and forecasts, day by day ----
    const failedRun = { 'B@2026-12-02': 'Web search returned errors from 10:15 to 10:21 ET (HTTP 529, overloaded), and the run couldn’t finish a forecast before the commit window closed. It stopped at 10:29 ET without saving, so 2 Dec counts as a missing day for Arm B.' };
    const contaminatedDay = scenario === 'contaminated' ? '2026-12-04' : null;
    for (let i = 0; i < nDays; i++) {
      const date = EXP[i], hdate = EXP[i + 1];
      const isToday = date === today;
      if (scenario === 'paused' && isToday) continue; // paused before today's runs
      for (const arm of ['A', 'B']) {
        const key = `${arm}@${date}`;
        const failed = !!failedRun[key];
        const cap = capAt(et(date, 10, 15, 0)).run;
        const started = et(date, 10, 15, 0);
        let stopAfter = 15, status = failed ? 'failed' : 'ok', error = failed ? failedRun[key] : null;
        if (scenario === 'cap' && isToday && arm === 'A') { stopAfter = 9; status = 'cap'; error = `The run reached its $${cap.toFixed(2)} cap after saving 9 of 15 forecasts (see the log for the time). The other 6 count as missing for Arm A today.`; }
        if (scenario === 'partial' && isToday && arm === 'B') { stopAfter = 11; status = 'partial'; error = 'The model stopped answering after 11 forecasts (API error 500, 3 retries). The other 4 count as missing for Arm B today.'; }
        const run = {
          id: `R-${compact(date)}-${arm}`, arm, date, status, started_at: started, finished_at: null,
          cap, spend: 0, model: MODEL, instructions_fingerprint: arm === 'A' ? 'sha256:4c1f0e9a7b2d3c5e6f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6' : 'sha256:9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a291807f6e5d4c3b2a1908f7e6d5c4b', release: RELEASE, trigger: 'schedule',
          tools: TOOLS[arm].map(([name, source]) => ({ name, source })), error, events: []
        };
        run.events.push([started, `run started (Arm ${arm}, release ${RELEASE}, model ${MODEL})`]);
        run.events.push([addSec(started, 2), `tools: ${run.tools.map((t) => t.name).join(', ')}`]);
        run.events.push([addSec(started, 3), `reference capture C-${compact(date)}-1015 loaded (15 instruments)`]);
        raw.runs.push(run);
        if (failed) {
          run.events.push([et(date, 10, 15, 40), 'web_search failed: 529 overloaded (retry 1 of 5)']);
          run.events.push([et(date, 10, 21, 13), 'web_search failed: 529 overloaded (retry 5 of 5); no forecast could be finished']);
          run.finished_at = et(date, 10, 29, 12);
          run.spend = 0.34;
          run.events.push([addSec(started, 4), 'no Mingstreet calls in Arm B']);
          run.events.push([run.finished_at, 'stopped: no forecast saved inside the commit window']);
          continue;
        }
        let t = arm === 'A' ? 40 : 95; // seconds after 10:15:00 of the first save
        let calls = 0, pagesRead = 0;
        INSTRUMENTS.forEach((s, k) => {
          if (k >= stopAfter) return;
          t += arm === 'A' ? 9 + Math.floor(rnd() * 8) : 18 + Math.floor(rnd() * 14);
          let savedAt = addSec(started, t);
          if (date === '2026-12-03' && arm === 'B' && (s === 'LLY' || s === 'PLTR')) savedAt = s === 'LLY' ? et(date, 10, 31, 2) : et(date, 10, 31, 40);
          const p0 = ref[s][i], c1 = close[s][i + 1];
          const y = c1 > p0 ? 1 : 0;
          const skill = late ? (arm === 'A' ? 0.07 : 0.03) : (arm === 'A' ? 0.06 : 0.03);
          const p = r2(clamp(0.5 + skill * (y - 0.5) + normal() * 0.07, 0.22, 0.8));
          const call = p >= 0.56 ? 'CALL' : p <= 0.44 ? 'PUT' : 'NO_ACTION';
          const move = r2((p - 0.5) * VOL[s] * 2.2 + normal() * 0.1);
          const id = `F-${compact(date)}-${arm}-${s}`;
          const f = {
            id, arm, subject: s, date, horizon_date: hdate, outcome_id: `${s}@${hdate}`, stage: i < PILOT_DAYS ? 'pilot' : 'main',
            ref_time: et(date, 10, 15), ref_price: p0, capture_id: `C-${compact(date)}-1015`, horizon_end: closeTime(hdate),
            window_end: et(date, 10, 30, 0), run_id: run.id, contaminated: false,
            versions: [], data_used: [], pages: [], option: null, reasoning: '', bench: { history_p: hist[s][i], options_p: opt[s][i] }
          };
          const dir = p > 0.5 ? 'higher' : 'lower';
          f.reasoning = arm === 'A'
            ? `Mingstreet’s event risk and 20-day trend for ${s} lean ${p >= 0.5 ? 'positive' : 'negative'}; the option chain prices a ${(VOL[s] * 0.8).toFixed(1)}% daily move. ${p === 0.5 ? `No clear direction for ${s} by the next close: 50%.` : `Expect ${s} to finish ${dir} than $${p0.toFixed(2)} by the next close, with probability ${Math.round(Math.max(p, 1 - p) * 100)}%.`}`
            : `News and analyst notes read this morning are ${p >= 0.5 ? 'mildly supportive' : 'mildly cautious'} for ${s}, and futures were ${normal() > 0 ? 'firm' : 'soft'} before the open. ${p === 0.5 ? `No clear direction for ${s} by the next close: 50%.` : `Expect ${s} to finish ${dir} than $${p0.toFixed(2)} by the next close, with probability ${Math.round(Math.max(p, 1 - p) * 100)}%.`}`;
          if (arm === 'A') {
            const at = (sec) => addSec(started, Math.max(4, t - 30 + sec));
            const live = r2(p0 * (1 + normal() * 0.0005));
            f.data_used = [
              { tool: 'mingstreet__get_stock', args: { symbol: s }, at: at(0), fingerprint: fp(), path: 'price', cited: `$${p0.toFixed(2)}`, served: `$${p0.toFixed(2)}`, answer: 'VERIFIED', reason: `Matches capture C-${compact(date)}-1015 and the saved response.`, evidence: [`capture C-${compact(date)}-1015, row ${s}`] },
              { tool: 'mingstreet__get_option_chain', args: { symbol: s }, at: at(4), fingerprint: fp(), path: 'atm_iv', cited: `ATM implied volatility ${(VOL[s] * 16).toFixed(1)}%`, served: `${(VOL[s] * 16).toFixed(1)}%`, answer: 'VERIFIED', reason: 'Matches the saved response.', evidence: ['saved response'] },
              { tool: 'mingstreet__get_price_history', args: { symbol: s, days: 252 }, at: at(9), fingerprint: fp(), path: 'trend_20d', cited: '20-day trend', served: '20-day trend', answer: 'VERIFIED', reason: 'Matches the saved response and the 09:45 observation.', evidence: ['saved response', '09:45 observation'] },
              { tool: 'mingstreet__get_live_quotes', args: { symbols: [s] }, at: at(14), fingerprint: fp(), path: 'last', cited: `last $${live.toFixed(2)}`, served: `$${live.toFixed(2)}`, answer: 'LIVE', reason: 'A live value: kept as cited and not checked against observations.', evidence: [] }
            ];
            const risk = ['low', 'moderate', 'elevated'][(k + i) % 3];
            f.data_used.push({ tool: 'mingstreet__get_event_risk', args: { symbol: s }, at: at(18), fingerprint: fpd(`${date}${s}risk`), path: 'next_2_days', cited: `event risk ${risk}`, served: risk, answer: 'VERIFIED', reason: 'Matches the saved response.', evidence: ['saved response'] });
            rnd(); // keeps the demo's random stream as it was
            if (call !== 'NO_ACTION' && rnd() < 0.4) {
              const stepK = p0 > 300 ? 5 : 1;
              const strike = Math.round(p0 / stepK) * stepK;
              const right = call === 'CALL' ? 'call' : 'put';
              const intrinsicNow = right === 'call' ? Math.max(0, p0 - strike) : Math.max(0, strike - p0);
              const entry = r2(intrinsicNow + p0 * VOL[s] * 0.0072);
              f.option = { right, strike, expiry: hdate, entry, spread: r2(entry * 0.03 + 0.02) };
            }
          } else {
            const n = 2 + Math.floor(rnd() * 3);
            for (let j = 0; j < n; j++) f.pages.push({ url: 'https://' + PAGES_B[(j + i) % PAGES_B.length].replace('{s}', s.toLowerCase()), at: addSec(started, Math.max(6, t - 20 - (n - j) * 4)) });
            if (date === contaminatedDay && (s === 'NVDA' || s === 'AMD' || s === 'TSLA')) {
              f.pages.push({ url: `https://web.archive.org/web/20261203/https://mingstreet.app/stock/${s}`, at: addSec(savedAt, -8) }); // a copy on another site: the block list covers mingstreet.app itself
              f.contaminated = true;
            }
            pagesRead += f.pages.length;
          }
          f.versions.push({ version: 1, saved_at: savedAt, author: `scheduled run (Arm ${arm})`, p, call, move, note: 'Original', fingerprint: fp() });
          f.prev_fingerprint = fp();
          raw.forecasts.push(f);
        });
        // Spend, inside the cap in force for this run.
        const base = arm === 'A' ? 1.15 + rnd() * 0.5 : 0.72 + rnd() * 0.4;
        run.spend = status === 'cap' ? cap : r2(Math.min(cap - 0.03, status === 'partial' ? base * 0.7 : base));
        const mine = raw.forecasts.filter((f) => f.run_id === run.id);
        const lastSave = mine.reduce((m, f) => (f.versions[0].saved_at > m ? f.versions[0].saved_at : m), started);
        run.finished_at = addSec(lastSave, 6 + Math.floor(rnd() * 20));
        // Counted from the records, stamped when the last one happened.
        const callTimes = arm === 'A' ? mine.flatMap((f) => f.data_used.map((u) => u.at)) : mine.flatMap((f) => f.pages.map((pg) => pg.at));
        calls = callTimes.length; pagesRead = calls;
        const lastCall = callTimes.reduce((m, x) => (x > m ? x : m), addSec(started, 4));
        run.events.push([lastCall, arm === 'A' ? `${calls} Mingstreet calls so far, each response saved with its fingerprint` : `${pagesRead} web pages read so far, each saved with its time`]);
        for (const f of mine) if (f.versions[0].saved_at > f.window_end) run.events.push([f.versions[0].saved_at, `forecast ${f.subject} saved after the commit window (LATE)`]);
        if (status === 'cap') run.events.push([addSec(lastSave, 3), `stopped: spend reached the $${cap.toFixed(2)} cap`]);
        if (status === 'partial') run.events.push([addSec(lastSave, 4), 'stopped: API error 500 after 3 retries']);
        run.events.push([run.finished_at, `${mine.length} forecasts saved`]);
        run.events.push([run.finished_at, `spend $${run.spend.toFixed(2)} of $${cap.toFixed(2)} cap`]);
      }
    }
    const find = (id) => raw.forecasts.find((f) => f.id === id);

    // An amendment by hand after the reference time (TSLA, Arm A, 1 Dec).
    const tsla = find('F-20261201-A-TSLA');
    if (tsla) tsla.versions.push({ version: 2, saved_at: et('2026-12-01', 10, 41, 7), author: 'MiniMe (integrity ledger amend)', p: r2(clamp(tsla.versions[0].p + 0.08, 0.1, 0.9)), call: tsla.versions[0].call, move: tsla.versions[0].move, note: 'Raised the chance after reading the 10:30 news. Saved after the reference time, so only version 1 counts.', fingerprint: fp() });
    // A data conflict (NVDA, Arm A, 1 Dec).
    const nv = find('F-20261201-A-NVDA');
    if (nv) Object.assign(nv.data_used[0], { cited: '$181.20', answer: 'CONFLICT', reason: `The forecast says it used $181.20 from capture C-20261201-1015, but the capture and the saved response both show $${nv.ref_price.toFixed(2)}.`, evidence: ['capture C-20261201-1015, row NVDA', 'response ' + nv.data_used[0].fingerprint.slice(7, 15)] });
    // Partial option chains in the 3 Dec capture.
    for (const s of ['AMD', 'LLY']) {
      const f = find(`F-20261203-A-${s}`);
      if (f) Object.assign(f.data_used[1], { answer: 'UNKNOWN', served: null, reason: 'The 10:15 option chain response was partial (the option fields were missing), so this value can’t be checked either way.', evidence: ['observation of 10:15:31, status partial'] });
    }

    // ---- outcomes: one close per subject and horizon day, shared by both arms ----
    for (const f of raw.forecasts) {
      if (!raw.outcomes[f.outcome_id]) {
        const i = EXP.indexOf(f.horizon_date);
        raw.outcomes[f.outcome_id] = { id: f.outcome_id, subject: f.subject, date: f.horizon_date, due_at: closeTime(f.horizon_date), value_true: close[f.subject][i], settlements: [] };
      }
    }
    const settle = (o, value, at, extra) => o.settlements.push(Object.assign({ id: 'T-' + hex(6), value, at, source: 'Mingstreet get_price_history, daily close', automatic: true, by: 'settlement job', evidence: 'response ' + hex(8) }, extra || {}));
    for (const o of Object.values(raw.outcomes)) {
      const at = addSec(et(o.date, 17, 0, 0), 3 + Math.floor(rnd() * 50));
      if (at > asOf) continue;
      if (o.id === 'PLTR@2026-11-27') continue; // never published
      if (scenario === 'pastdue' && o.id === 'MSFT@2026-12-04') continue; // the bar for 4 Dec never arrived
      let v = o.value_true;
      if (o.id === 'JPM@2026-11-25') v = r2(o.value_true * 1.016);
      if (o.id === 'AVGO@2026-12-01') v = r2(o.value_true * 1.014);
      settle(o, v, at);
    }
    // Dispute 1: resolved with a corrected close (both arms).
    const jpm = raw.outcomes['JPM@2026-11-25'];
    if (jpm && jpm.settlements.length) {
      raw.disputes.push({ id: 'D-0001', outcome_id: jpm.id, opened_at: et('2026-11-25', 19, 10, 0), by: 'LilSean', reason: 'The settled close is 1.6% above the exchange’s official close. Mingstreet’s daily bar looks wrong.', evidence: 'NYSE official close for 25 Nov (evidence/D-0001.png in the data repository)', proposed_close: jpm.value_true, resolved_at: et('2026-11-27', 10, 2, 0), resolved_by: 'MiniMe', resolution: 'Settled with the official close.' });
      settle(jpm, jpm.value_true, et('2026-11-27', 10, 2, 0), { automatic: false, by: 'MiniMe', source: 'Hand settlement from the NYSE official close', evidence: 'evidence/D-0001.png', dispute_id: 'D-0001', revises: jpm.settlements[0].id });
    }
    // Dispute 2: AVGO close on 1 Dec, open (resolved in the finished experiment).
    const avgo = raw.outcomes['AVGO@2026-12-01'];
    if (avgo && avgo.settlements.length) {
      const d = { id: 'D-0002', outcome_id: avgo.id, opened_at: et('2026-12-01', 18, 4, 0), by: 'LilSean', reason: 'The settled close is 1.4% away from the official close. Mingstreet’s daily bar may have been corrected after 17:00 ET.', evidence: 'Nasdaq official close for 1 Dec (evidence/D-0002.png in the data repository)', proposed_close: avgo.value_true };
      raw.disputes.push(d);
      if (late) { d.resolved_at = et('2026-12-08', 9, 40, 0); d.resolved_by = 'MiniMe'; d.resolution = 'Settled with the official close.'; settle(avgo, avgo.value_true, d.resolved_at, { automatic: false, by: 'MiniMe', source: 'Hand settlement from the Nasdaq official close', evidence: 'evidence/D-0002.png', dispute_id: 'D-0002', revises: avgo.settlements[0].id }); }
    }
    // Closed without a result: PLTR close on 27 Nov (half day) never published.
    if (raw.outcomes['PLTR@2026-11-27'] && asOf > et('2026-12-04', 17, 30, 0)) raw.closures.push({ id: 'X-0001', outcome_id: 'PLTR@2026-11-27', at: et('2026-12-04', 17, 30, 0), by: 'MiniMe', reason: 'The outcome source never published a close for PLTR on 27 Nov (half day), after 5 trading days of tries. Closed without a result; both forecasts stay in every count.' });

    // ---- observer: coverage for every day since it started, records for the last 6 ----
    const SLOTS = [['09:45', 'quotes'], ['10:15', 'quotes'], ['10:15', 'chains'], ['10:15', 'signals'], ['12:30', 'quotes'], ['16:15', 'quotes'], ['17:00', 'bars']];
    const TOOL = { quotes: 'mingstreet__get_live_quotes', chains: 'mingstreet__get_option_chain', signals: 'mingstreet__get_stock', bars: 'mingstreet__get_price_history' };
    const LIMIT = { quotes: 60, chains: 1200, signals: 3600, bars: 86400 };
    const obsDays = ALL.filter((d) => d <= today && (scenario !== 'empty'));
    const recordDays = new Set(obsDays.slice(-6));
    let seq = 1000;
    for (const day of obsDays) {
      const cov = { quotes: { scheduled: 0, ok: 0, partial: 0, failed: 0, missed: 0, pending: 0 }, chains: { scheduled: 0, ok: 0, partial: 0, failed: 0, missed: 0, pending: 0 }, signals: { scheduled: 0, ok: 0, partial: 0, failed: 0, missed: 0, pending: 0 }, bars: { scheduled: 0, ok: 0, partial: 0, failed: 0, missed: 0, pending: 0 } };
      raw.coverage[day] = cov;
      const idx = EXP.indexOf(day);
      const paused = scenario === 'paused' && day === today;
      for (const [slot, kind] of SLOTS) {
        const [h, m] = slot.split(':').map(Number);
        for (const s of INSTRUMENTS) {
          cov[kind].scheduled++;
          const at = addSec(et(day, h, m, 0), 1 + Math.floor(rnd() * 25));
          if (at > asOf) { cov[kind].pending++; continue; }
          if (paused) { cov[kind].missed++; continue; } // paused at 08:40: due but never taken
          let status = 'ok', error = null;
          if (day === '2026-11-27' && slot === '12:30' && s === 'IWM') { status = 'failed'; error = 'Timed out after 20 seconds, 3 tries'; }
          if (day === '2026-12-03' && kind === 'chains' && (s === 'AMD' || s === 'LLY')) { status = 'partial'; error = 'Option fields missing from the response'; }
          if (day === '2026-12-07' && slot === '09:45' && (s === 'NVDA' || s === 'AMD')) { status = 'failed'; error = 'Mingstreet answered HTTP 503 (Service Unavailable) after 3 tries'; }
          if (complete && rnd() < 0.002) { status = 'failed'; error = 'Mingstreet answered HTTP 503 (Service Unavailable) after 3 tries'; }
          cov[kind][status]++;
          if (!recordDays.has(day)) continue;
          const lag = kind === 'quotes' ? 4 + Math.floor(rnd() * (rnd() < 0.08 ? 90 : 40)) : kind === 'chains' ? 120 + Math.floor(rnd() * 600) : kind === 'signals' ? 300 + Math.floor(rnd() * 1200) : 3600;
          const asof = status === 'failed' ? null : addSec(at, -lag);
          const px = idx >= 0 ? ref[s][idx] : START_PX[s];
          const value = status === 'failed' ? null : kind === 'quotes' ? `$${r2(px * (1 + normal() * 0.002)).toFixed(2)}` : kind === 'chains' ? (status === 'partial' ? 'chain without option fields' : `ATM IV ${(VOL[s] * 16).toFixed(1)}%`) : kind === 'signals' ? `grade ${['A', 'B+', 'B', 'B−', 'C+'][Math.floor(rnd() * 5)]}` : `close $${(idx >= 0 ? close[s][idx] : px).toFixed(2)}`;
          raw.observations.push({ seq: ++seq, id: `O-${compact(day)}-${slot.replace(':', '')}`, day, slot, kind, observed_at: at, tool: TOOL[kind], subject: s, status, as_of: asof, age_s: asof ? Math.round((Date.parse(at) - Date.parse(asof)) / 1000) : null, limit_s: LIMIT[kind], fingerprint: status === 'failed' ? null : fp(), error, value, capture: slot === '10:15' && kind !== 'signals' ? `C-${compact(day)}-1015` : null });
        }
      }
    }

    // Sequence numbers follow the time each observation was taken.
    raw.observations.sort((x, y) => (x.observed_at < y.observed_at ? -1 : x.observed_at > y.observed_at ? 1 : 0)).forEach((o, k) => { o.seq = 1001 + k; });

    // ---- scenario states ----
    if (scenario === 'paused') {
      raw.paused = { by: 'MiniMe', at: et('2026-12-07', 8, 40, 0), reason: 'Mingstreet maintenance this morning (LilSean’s notice). Resume after it’s done.', scope: 'all' };
      log(raw.paused.at, 'MiniMe', 'paused', 'running', 'paused (both arms and the observer)', `Paused scheduled runs (both arms and the observer): ${raw.paused.reason}`);
    }
    if (scenario === 'chain') raw.chainProblems.push({ stream: 'ledger', seq: 211, kind: 'missing', detail: 'Record 211 is missing: record 212 names a previous fingerprint that no record has.', found_at: et('2026-12-07', 11, 0, 3), file: 'streams/ledger/0000/00000211.json' });
    // Fine-grained GitHub tokens expire; the other two keys don't.
    const gh = raw.keys.find((k) => k.id === 'github'); gh.expires = et('2027-02-20', 0, 0, 0); gh.expires_days = Math.round((Date.parse(gh.expires) - Date.parse(asOf)) / 86400e3);
    for (const k of raw.keys) { const t = k.id === 'github' ? et(today, 11, 0, 3) : et(today, 10, 15, 1); k.last_tested = !empty && t <= asOf ? t : null; } // a new project: setup tested them, no run has yet
    return raw;
  };

  // =========================================================================
  // compute: the snapshot core would return (stand-in for summary() etc.)
  // =========================================================================
  const TT = [NaN, 12.706205, 4.302653, 3.182446, 2.776445, 2.570582, 2.446912, 2.364624, 2.306004, 2.262157, 2.228139, 2.200985, 2.178813, 2.160369, 2.144787, 2.131450, 2.119905, 2.109816, 2.100922, 2.093024, 2.085963, 2.079614, 2.073873, 2.068658, 2.063899, 2.059539, 2.055529, 2.051831, 2.048407, 2.045230, 2.042272]; // t(0.975, df), 6 decimals
  const T975 = (df) => { const z = 1.959964; if (df < 1) return NaN; if (df <= 30) return TT[df]; return z + (z ** 3 + z) / (4 * df) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * df * df) + (3 * z ** 7 + 19 * z ** 5 + 17 * z ** 3 - 15 * z) / (384 * df ** 3); };
  // Mean difference with a day-clustered (cluster-robust) 95% interval.
  const clustered = (pairs) => {
    const N = pairs.length;
    if (!N) return { mean: null, ci95: null, pairs: 0, days: 0, se: null, a_mean: null, b_mean: null };
    const m = mean(pairs.map((p) => p.diff));
    const g = {};
    for (const p of pairs) g[p.date] = (g[p.date] || 0) + (p.diff - m);
    const G = Object.keys(g).length;
    if (G < 2) return { mean: r4(m), ci95: null, pairs: N, days: G, se: null, a_mean: r4(mean(pairs.map((p) => p.a))), b_mean: r4(mean(pairs.map((p) => p.b))) };
    const se = Math.sqrt(G / (G - 1) * Object.values(g).reduce((s, x) => s + x * x, 0)) / N;
    const t = T975(G - 1);
    return { mean: r4(m), ci95: [r4(m - t * se), r4(m + t * se)], pairs: N, days: G, se: r4(se), a_mean: r4(mean(pairs.map((p) => p.a))), b_mean: r4(mean(pairs.map((p) => p.b))) };
  };

  const compute = (raw) => {
    const asOf = raw.asOf, today = raw.today;
    const disputesOpen = raw.disputes.filter((d) => !d.resolved_at);
    // ---- forecast views ----
    const forecasts = raw.forecasts.map((rf) => {
      const v1 = rf.versions[0], latest = rf.versions[rf.versions.length - 1];
      const o = raw.outcomes[rf.outcome_id];
      const closure = raw.closures.find((c) => c.outcome_id === rf.outcome_id) || null;
      const dispute = raw.disputes.filter((d) => d.outcome_id === rf.outcome_id).slice(-1)[0] || null;
      const st = o.settlements.length ? o.settlements[o.settlements.length - 1] : null;
      const labels = [];
      if (v1.saved_at > rf.window_end) labels.push('LATE');
      if (rf.contaminated) labels.push('ARM_CONTAMINATED');
      if (rf.versions.length > 1) labels.push(rf.versions.slice(1).some((v) => v.saved_at > rf.ref_time) ? 'AMENDED_LATE' : 'AMENDED');
      if (o.settlements.length > 1) labels.push('REVISED');
      let status;
      if (closure) status = 'closed';
      else if (dispute && !dispute.resolved_at) status = 'disputed';
      else if (st) status = 'settled';
      else if (asOf >= o.due_at) status = 'waiting';
      else status = 'open';
      let scores = null, settlement = null;
      if (st && !closure) {
        const y = st.value > rf.ref_price ? 1 : 0;
        const actual = r2((st.value / rf.ref_price - 1) * 100);
        settlement = { id: st.id, close: st.value, y, actual_move: actual, settled_at: st.at, source: st.source, automatic: st.automatic, by: st.by, evidence: st.evidence };
        scores = { brier: r4((v1.p - y) ** 2), coin: 0.25, history: r4((rf.bench.history_p - y) ** 2), options: r4((rf.bench.options_p - y) ** 2), history_p: rf.bench.history_p, options_p: rf.bench.options_p, move_err: r2(v1.move - actual), abs_move_err: r2(Math.abs(v1.move - actual)) };
      }
      let option = null;
      if (rf.option) {
        option = Object.assign({}, rf.option);
        if (settlement && status === 'settled') { const intrinsic = option.right === 'call' ? Math.max(0, settlement.close - option.strike) : Math.max(0, option.strike - settlement.close); option.value_at_expiry = r2(intrinsic); option.result = r2(intrinsic - option.entry); }
      }
      const worst = ['CONFLICT', 'UNKNOWN', 'ABSENT', 'NOT_RECORDED'].find((a) => rf.data_used.some((u) => u.answer === a)) || null;
      const settlements = o.settlements.map((x, i) => Object.assign({}, x, { revised: i < o.settlements.length - 1 }));
      const due = status === 'open' ? (o.date === today ? 'Due at today’s close; settles after 17:00 ET' : `Due at the close on ${dl(o.date)}`) : status === 'waiting' ? 'The close is past and no result has arrived yet' : null;
      return {
        id: rf.id, version: latest.version, arm: rf.arm, subject: rf.subject, date: rf.date, stage: rf.stage,
        call: v1.call, p: v1.p, move: v1.move, ref_time: rf.ref_time, ref_price: rf.ref_price, capture_id: rf.capture_id,
        horizon_end: rf.horizon_end, horizon_date: rf.horizon_date, window_end: rf.window_end, saved_at: v1.saved_at, run_id: rf.run_id, author: v1.author,
        outcome_id: rf.outcome_id, status, labels, check: worst, due_label: due,
        reasoning: rf.reasoning, option, settlement, settlements, scores: status === 'settled' ? scores : null, held_score: status === 'disputed' ? scores : null,
        data_used: rf.data_used, pages: rf.pages, tools: raw.runs.find((r) => r.id === rf.run_id).tools,
        versions: rf.versions.map((v, i) => Object.assign({}, v, { counts: i === 0, late: v.saved_at > (i === 0 ? rf.window_end : rf.ref_time) })),
        dispute: dispute ? Object.assign({}, dispute, { open: !dispute.resolved_at }) : null, closure,
        fingerprint: v1.fingerprint, prev_fingerprint: rf.prev_fingerprint
      };
    });
    const byKey = {};
    for (const f of forecasts) byKey[`${f.date}|${f.subject}|${f.arm}`] = f;

    // ---- matched pairs ----
    const onTime = (f) => !f.labels.includes('LATE') && !f.labels.includes('ARM_CONTAMINATED');
    const pairsFor = (rule, stage) => {
      const out = [];
      for (const a of forecasts) {
        if (a.arm !== 'A' || (stage && a.stage !== stage)) continue;
        const b = byKey[`${a.date}|${a.subject}|B`];
        if (!b || !rule(a) || !rule(b)) continue;
        const sa = a.scores || a.held_score, sb = b.scores || b.held_score;
        if (!sa || !sb) continue;
        out.push({ date: a.date, subject: a.subject, a: sa.brier, b: sb.brier, diff: sa.brier - sb.brier, fa: a, fb: b });
      }
      return out;
    };
    const main = (f) => f.status === 'settled' && onTime(f);
    const ex = forecasts.length ? forecasts.reduce((m, f) => (f.date > m ? f.date : m), '') : null;
    const daysRun = raw.nDays;
    const stage = daysRun >= PILOT_DAYS + MAIN_DAYS && !forecasts.some((f) => f.stage === 'main' && (f.status === 'open' || f.status === 'waiting')) ? 'complete' : daysRun > PILOT_DAYS ? 'main' : 'pilot';
    let plan = raw.plans[raw.plans.length - 1];
    const pilotPairs = pairsFor(main, 'pilot'), mainPairs = pairsFor(main, 'main');
    const pilotCI = clustered(pilotPairs), mainCI = clustered(mainPairs);
    // Plan v2: sample size from the pilot (paired, normal approximation): (2.80 × SD ÷ 0.010)², with 2.80 = 1.96 + 0.84.
    const pd = pilotPairs.map((x) => x.diff), pm = mean(pd) || 0;
    const pilotSD = pd.length > 1 ? Math.sqrt(pd.reduce((t, x) => t + (x - pm) ** 2, 0) / (pd.length - 1)) : null;
    const planN = pilotSD ? Math.ceil((2.80 * Number(pilotSD.toFixed(3)) / 0.01) ** 2 - 1e-9) : null;
    const fill = (x) => (typeof x === 'string' && pilotSD ? x.replace(/\{N\}/g, String(planN)).replace(/\{SD\}/g, pilotSD.toFixed(3)) : x);
    plan = Object.assign({}, plan, { sample_size: plan.sample_size === '{N}' ? planN : plan.sample_size, sample_note: fill(plan.sample_note) });
    const conflictFree = (f) => main(f) && f.check !== 'CONFLICT';
    const measureStage = stage === 'pilot' ? 'pilot' : 'main';
    const sens = [
      ['Main result (on time, not contaminated, not disputed)', main],
      ['Including late forecasts', (f) => f.status === 'settled' && !f.labels.includes('ARM_CONTAMINATED')],
      ['Including late and contaminated', (f) => f.status === 'settled'],
      ['Including disputed (their held scores)', (f) => (f.status === 'settled' || f.status === 'disputed') && onTime(f)],
      ['Leaving out forecasts with a data conflict', conflictFree]
    ].map(([label, rule]) => Object.assign({ label }, clustered(pairsFor(rule, measureStage))));
    const mainRow = sens[0];
    for (const r of sens.slice(1)) if (r.pairs === mainRow.pairs && r.mean === mainRow.mean) r.note = raw.scenario === 'complete' ? 'Same pairs as the main result' : 'Same pairs as the main result so far';

    const counts = {
      total: forecasts.length,
      open: forecasts.filter((f) => f.status === 'open').length,
      settled: forecasts.filter((f) => f.status === 'settled').length,
      waiting: forecasts.filter((f) => f.status === 'waiting').length,
      disputed: forecasts.filter((f) => f.status === 'disputed').length,
      closed: forecasts.filter((f) => f.status === 'closed').length,
      late: forecasts.filter((f) => f.labels.includes('LATE')).length,
      contaminated: forecasts.filter((f) => f.labels.includes('ARM_CONTAMINATED')).length,
      conflict: forecasts.filter((f) => f.check === 'CONFLICT').length,
      missing_runs: raw.runs.filter((r) => r.status === 'failed').length,
      missing_by: { failed: raw.runs.filter((r) => r.status === 'failed').length, cap: raw.runs.filter((r) => r.status === 'cap').length, partial: raw.runs.filter((r) => r.status === 'partial').length, paused: raw.paused && raw.nDays && EXP[raw.nDays - 1] === today ? 1 : 0 },
      by_stage: { pilot: forecasts.filter((f) => f.stage === 'pilot').length, main: forecasts.filter((f) => f.stage === 'main').length },
      missing_forecasts: raw.runs.reduce((n, r) => n + (r.status === 'failed' ? 15 : r.status === 'cap' || r.status === 'partial' ? 15 - forecasts.filter((f) => f.run_id === r.id).length : 0), 0) + (raw.paused && raw.nDays && EXP[raw.nDays - 1] === today ? 30 : 0)
    };
    const settledAll = (arm) => forecasts.filter((f) => f.arm === arm && f.status === 'settled');
    const byArm = {};
    for (const arm of ['A', 'B']) { const s = settledAll(arm); byArm[arm] = { n: s.length, brier: s.length ? r4(mean(s.map((f) => f.scores.brier))) : null, abs_move_err: s.length ? r2(mean(s.map((f) => f.scores.abs_move_err))) : null }; }

    // ---- series, calibration, benchmarks (matched set) ----
    const allMeasure = stage === 'pilot' ? pilotPairs : mainPairs;
    const days = Array.from(new Set(allMeasure.map((p) => p.date))).sort();
    const series = days.map((d) => {
      const upto = allMeasure.filter((p) => p.date <= d);
      return { date: d, pairs: upto.length, A: r4(mean(upto.map((p) => p.a))), B: r4(mean(upto.map((p) => p.b))), coin: 0.25, history: r4(mean(upto.map((p) => p.fa.scores.history))), options: r4(mean(upto.map((p) => p.fa.scores.options))) };
    });
    // Days with no pairs at all (a failed run): shown as gaps, not hidden.
    const gapDays = EXP.slice(stage === 'pilot' ? 0 : PILOT_DAYS, raw.nDays).filter((d) => !days.includes(d) && forecasts.some((f) => f.date === d && (f.status === 'settled' || f.status === 'disputed' || f.status === 'closed')) || (raw.runs.some((r) => r.date === d && r.status === 'failed')));
    const BINS = [[0, 0.3], [0.3, 0.4], [0.4, 0.5], [0.5, 0.6], [0.6, 0.7], [0.7, 1.0001]];
    const calibration = {};
    for (const arm of ['A', 'B']) {
      const s = allMeasure.map((p) => (arm === 'A' ? p.fa : p.fb));
      calibration[arm] = BINS.map(([lo, hi]) => { const inBin = s.filter((f) => f.p >= lo && f.p < hi); return { lo, hi: Math.min(hi, 1), n: inBin.length, mean_p: inBin.length ? r4(mean(inBin.map((f) => f.p))) : null, freq: inBin.length ? r4(mean(inBin.map((f) => f.settlement.y))) : null }; });
    }
    const benchmarks = {
      matched: { n: allMeasure.length, A: r4(mean(allMeasure.map((p) => p.a))), B: r4(mean(allMeasure.map((p) => p.b))), history: r4(mean(allMeasure.map((p) => p.fa.scores.history))), options: r4(mean(allMeasure.map((p) => p.fa.scores.options))), coin: 0.25 },
      all: ['A', 'B'].map((arm) => { const s = settledAll(arm).filter((f) => f.stage === measureStage); return { arm, n: s.length, brier: r4(mean(s.map((f) => f.scores.brier))), history: r4(mean(s.map((f) => f.scores.history))), options: r4(mean(s.map((f) => f.scores.options))) }; })
    };
    const by_instrument = INSTRUMENTS.map((s) => { const ps = allMeasure.filter((p) => p.subject === s); return { subject: s, pairs: ps.length, A: ps.length ? r4(mean(ps.map((p) => p.a))) : null, B: ps.length ? r4(mean(ps.map((p) => p.b))) : null, diff: ps.length ? r4(mean(ps.map((p) => p.diff))) : null }; });
    const noAction = {};
    // Both on the stage's matched set, like everything else on the Experiment page.
    const matchedOf = (arm) => allMeasure.map((p) => (arm === 'A' ? p.fa : p.fb));
    for (const arm of ['A', 'B']) { const s = matchedOf(arm).filter((f) => f.call === 'NO_ACTION'); noAction[arm] = { n: s.length, of: allMeasure.length, call_right: s.filter((f) => f.settlement.y === 1).length, put_right: s.filter((f) => f.settlement.y === 0).length }; }
    const opts = matchedOf('A').concat(matchedOf('B')).filter((f) => f.option && f.option.result != null);
    const moveErr = {}; for (const arm of ['A', 'B']) { const s = allMeasure.map((p) => (arm === 'A' ? p.fa : p.fb)); moveErr[arm] = s.length ? r2(mean(s.map((f) => f.scores.abs_move_err))) : null; }

    // ---- explore: exploratory cuts of the same matched pairs (not in the plan; core computes, the page only shows) ----
    const explore = (() => {
      const P0 = allMeasure, N = P0.length;
      const out = { scope: measureStage, pairs: N, days: days.length, instruments_planned: INSTRUMENTS.slice() };
      if (!N) return Object.assign(out, { empty: true });
      const MIN_DAYS = 5; // fewer days than this: the interval isn't shown (too few clusters to trust)
      const pctOf = (k, n) => (n ? Math.round(Number((k / n * 100).toPrecision(12))) : null);
      const up = (f) => f.settlement.y === 1; // the price ended higher: from the settled close, not a rounded move
      // Brier decomposition (Murphy), bands of 0.1 on the forecast chance.
      const ybar = mean(P0.map((p) => p.fa.settlement.y));
      const unc = ybar * (1 - ybar);
      const raw2 = {};
      out.decomposition = {};
      for (const arm of ['A', 'B']) {
        const fs = P0.map((p) => (arm === 'A' ? p.fa : p.fb));
        const bands = {};
        for (const f of fs) { const k = Math.min(9, Math.floor(f.p * 10 + 1e-9)); (bands[k] = bands[k] || []).push(f); }
        let rel = 0, res = 0;
        for (const g of Object.values(bands)) { const pk = mean(g.map((f) => f.p)), ok = mean(g.map((f) => f.settlement.y)); rel += g.length * (pk - ok) ** 2; res += g.length * (ok - ybar) ** 2; }
        rel /= N; res /= N;
        const br = mean(fs.map((f) => f.scores.brier));
        raw2[arm] = { br, rel, res, band: br - (rel - res + unc), used: Object.keys(bands).length };
        out.decomposition[arm] = { n: N, brier: r4(br), reliability: r4(rel), resolution: r4(res), uncertainty: r4(unc), within_band: r4(raw2[arm].band), bands_used: raw2[arm].used, sharpness: r4(mean(fs.map((f) => Math.abs(f.p - 0.5)))), ended_higher: r4(ybar) };
      }
      // Contributions to A minus B, from unrounded values, rounded so they add up to the total shown.
      const total = r4(r4(raw2.A.br) - r4(raw2.B.br)), // from the scores as shown, so the sentence matches the table
       cRel = r4(r4(raw2.A.rel) - r4(raw2.B.rel)), cRes = r4(-(r4(raw2.A.res) - r4(raw2.B.res)));
      out.decomposition.diff = { total, reliability: cRel, resolution: cRes, within_band: r4(total - cRel - cRes) };
      // Sampling noise in the banded parts: about (bands − 1) × uncertainty ÷ pairs, per arm.
      out.decomposition.noise = r4((Math.max(raw2.A.used, raw2.B.used) - 1) * unc / N);
      // Agreement: Arm A's call against Arm B's call on the same pair.
      const CALLS = ['CALL', 'PUT', 'NO_ACTION'];
      out.agreement = { cells: [], calls: CALLS };
      for (const ca of CALLS) for (const cb of CALLS) {
        const ps = P0.filter((p) => p.fa.call === ca && p.fb.call === cb);
        out.agreement.cells.push({ a: ca, b: cb, n: ps.length, mean: ps.length ? r4(mean(ps.map((p) => p.diff))) : null });
      }
      const opposite = P0.filter((p) => (p.fa.call === 'CALL' && p.fb.call === 'PUT') || (p.fa.call === 'PUT' && p.fb.call === 'CALL'));
      const rightCall = (f) => (f.call === 'CALL' ? up(f) : !up(f));
      const oA = opposite.filter((p) => rightCall(p.fa)).length, oB = opposite.filter((p) => rightCall(p.fb)).length;
      const few = opposite.length < 20, aPct = few ? null : pctOf(oA, opposite.length);
      out.agreement.opposite = { n: opposite.length, a_right: oA, b_right: oB, a_pct: aPct, b_pct: few ? null : oA + oB === opposite.length ? 100 - aPct : pctOf(oB, opposite.length), few, min_pairs: 20 };
      const same = P0.filter((p) => p.fa.call === p.fb.call && (p.fa.call === 'CALL' || p.fa.call === 'PUT'));
      out.agreement.same = { n: same.length, right: same.filter((p) => rightCall(p.fa)).length };
      // Conditions. The market that day comes from SPY's own settled result: known only after the close.
      out.overall = clustered(P0);
      const spyUp = {}, spyMove = {};
      for (const p of P0) if (p.subject === 'SPY') { spyUp[p.date] = up(p.fa); spyMove[p.date] = Math.abs(p.fa.settlement.close / p.fa.ref_price - 1) * 100; }
      const absMoves = Object.values(spyMove).sort((x, y) => x - y);
      const med = absMoves.length ? (absMoves.length % 2 ? absMoves[(absMoves.length - 1) / 2] : (absMoves[absMoves.length / 2 - 1] + absMoves[absMoves.length / 2]) / 2) : null;
      const WD = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
      const wd = (d) => new Date(d + 'T12:00:00Z').getUTCDay();
      const riskOf = (p) => { const u = p.fa.data_used.find((x) => x.tool === 'mingstreet__get_event_risk'); return u ? u.served : null; };
      const ETF = ['SPY', 'QQQ', 'IWM']; // the plan's instruments that are funds
      const riskRows = ['low', 'moderate', 'elevated'].map((r) => [`Event risk ${r}`, (p) => riskOf(p) === r]);
      if (P0.some((p) => !['low', 'moderate', 'elevated'].includes(riskOf(p)))) riskRows.push(['No event-risk reading saved', (p) => !['low', 'moderate', 'elevated'].includes(riskOf(p))]);
      const groups = [
        ['market', 'Whether the market rose', 'By SPY from the 10:15 ET reference to the next close. This is known only after the close, so it describes what happened, not something either arm could see. SPY’s own pairs are included', [['SPY ended higher', (p) => spyUp[p.date] === true], ['SPY ended lower or flat', (p) => spyUp[p.date] === false]]],
        ['volatility', 'How much the market moved', med == null ? 'Known only after the close' : `SPY’s move either way, split at its median of ${med.toFixed(2)}%. Also known only after the close`, [['Quiet day (smaller SPY move)', (p) => p.date in spyMove && spyMove[p.date] <= med], ['Busy day (bigger SPY move)', (p) => p.date in spyMove && spyMove[p.date] > med]]],
        ['kind', 'Kind of instrument', 'Funds are SPY, QQQ and IWM', [['Funds (ETFs)', (p) => ETF.includes(p.subject)], ['Single stocks', (p) => !ETF.includes(p.subject)]]],
        ['weekday', 'Day of the week', 'The day the forecast was made', [1, 2, 3, 4, 5].map((n) => [WD[n], (p) => wd(p.date) === n])],
        ['event-risk', 'Mingstreet’s event-risk reading', 'What Arm A read from Mingstreet that morning. The arms differ in more than this one reading, so a gap here describes the pairs; it doesn’t show the reading helped', riskRows]
      ];
      out.min_days = MIN_DAYS;
      out.conditions = groups.map(([key, label, note, rows]) => ({ key, label, note, rows: rows.map(([l, fn]) => { const r = Object.assign({ label: l }, clustered(P0.filter(fn))); r.few_days = r.days < MIN_DAYS; return r; }) }));
      const shown = out.conditions.flatMap((g) => g.rows).filter((r) => r.ci95 && !r.few_days);
      out.cuts = shown.length;
      out.chance_any = r2(1 - 0.95 ** out.cuts); // a rough guide: rows share data, so this isn't exact
      // Instrument × day: every pair's difference, for the heat map; days with no pairs at all are kept as gaps.
      out.grid = { subjects: INSTRUMENTS.slice(), days: Array.from(new Set(days.concat(gapDays))).sort(), gaps: gapDays.slice(), cells: P0.map((p) => ({ date: p.date, subject: p.subject, a: r4(p.a), b: r4(p.b), diff: r4(p.diff), fa: p.fa.id, fb: p.fb.id })) };
      out.instruments = INSTRUMENTS.map((sym) => { const ps = P0.filter((p) => p.subject === sym); return Object.assign({ subject: sym, a_better: ps.filter((p) => p.diff < 0).length, b_better: ps.filter((p) => p.diff > 0).length, tied: ps.filter((p) => p.diff === 0).length }, clustered(ps)); });
      // Forecasts in this stage that aren't in the pairs, with the reason (same rule as the pairs above).
      const inPairs = new Set(P0.flatMap((p) => [p.fa.id, p.fb.id]));
      const reasonOf = (f) => (f.labels.includes('LATE') ? 'late' : f.labels.includes('ARM_CONTAMINATED') ? 'contaminated' : f.status === 'settled' ? 'the other arm has no counted forecast for this day' : { open: 'open', waiting: 'waiting for its result', disputed: 'disputed', closed: 'closed without a result' }[f.status] || f.status);
      out.excluded = forecasts.filter((f) => f.stage === measureStage && f.arm !== 'Owner' && !inPairs.has(f.id) && INSTRUMENTS.includes(f.subject)).map((f) => ({ id: f.id, subject: f.subject, date: f.date, arm: f.arm, reason: reasonOf(f) }));
      // Rolling: the last 10 days that have pairs, ending on each day (days with no pairs are skipped).
      out.rolling = days.map((d, i) => { const win = days.slice(Math.max(0, i - 9), i + 1); return Object.assign({ date: d, from: win[0], window_days: win.length }, clustered(P0.filter((p) => win.includes(p.date)))); });
      // How sure each arm was: forecast chances in bands of 5 points, with open ends.
      const EDGES = [0].concat(Array.from({ length: 13 }, (_, k) => r2(0.2 + k * 0.05))).concat([1.0001]);
      out.confidence = {};
      for (const arm of ['A', 'B']) {
        const fs = P0.map((p) => (arm === 'A' ? p.fa : p.fb));
        out.confidence[arm] = EDGES.slice(0, -1).map((lo, k) => { const hi = EDGES[k + 1]; return { lo, hi: Math.min(1, hi), n: fs.filter((f) => f.p >= lo - 1e-9 && f.p < hi - 1e-9).length }; });
        if (out.confidence[arm].reduce((t, b) => t + b.n, 0) !== N) throw new Error('confidence bands lost forecasts');
      }
      // Size of move: forecast move against the actual move, per arm.
      out.moves = {};
      const MB = [['Down more than 0.5%', (x) => x < -0.5], ['Down 0.5% or less', (x) => x >= -0.5 && x < 0], ['No move', (x) => x === 0], ['Up 0.5% or less', (x) => x > 0 && x <= 0.5], ['Up more than 0.5%', (x) => x > 0.5]];
      for (const arm of ['A', 'B']) {
        const pts = P0.map((p) => { const f = arm === 'A' ? p.fa : p.fb; return { id: f.id, subject: f.subject, date: f.date, forecast: f.move, actual: f.settlement.actual_move, up: up(f) }; });
        const mx = mean(pts.map((q) => q.forecast)), my = mean(pts.map((q) => q.actual));
        const sxy = pts.reduce((t, q) => t + (q.forecast - mx) * (q.actual - my), 0), sxx = pts.reduce((t, q) => t + (q.forecast - mx) ** 2, 0), syy = pts.reduce((t, q) => t + (q.actual - my) ** 2, 0);
        const signed = pts.filter((q) => q.forecast !== 0);
        const right = signed.filter((q) => (q.forecast > 0) === q.up).length;
        out.moves[arm] = {
          n: pts.length, corr: sxx && syy ? r4(sxy / Math.sqrt(sxx * syy)) : null, direction_right: right, direction_of: signed.length, direction_pct: pctOf(right, signed.length), points: pts,
          bands: MB.map(([label, inBand]) => { const q = pts.filter((x) => inBand(x.forecast)); return { label, n: q.length, avg_actual: q.length ? r2(mean(q.map((x) => x.actual))) : null, ended_higher: q.length ? pctOf(q.filter((x) => x.up).length, q.length) : null }; }).filter((b) => b.n)
        };
      }
      // Cost: what each arm's runs in this stage spent, per forecast saved (failed runs included).
      const stageOf = (d) => (EXP.indexOf(d) < PILOT_DAYS ? 'pilot' : 'main');
      out.cost = ['A', 'B'].map((arm) => { const rs = raw.runs.filter((r) => r.arm === arm && stageOf(r.date) === measureStage); const saved = forecasts.filter((f) => f.arm === arm && rs.some((r) => r.id === f.run_id)).length; const spend = rs.reduce((t, r) => t + r.spend, 0); return { arm, runs: rs.length, spend: r2(spend), saved, per_forecast: saved ? Math.round(spend / saved * 1000) / 1000 : null, _raw: saved ? spend / saved : null }; });
      const [cA, cB] = out.cost;
      out.cost_diff = cA._raw != null && cB._raw != null ? Math.round((cA._raw - cB._raw) * 1000) / 1000 : null;
      for (const c of out.cost) delete c._raw;
      return out;
    })();

    // ---- data checks ----
    const covDays = Object.keys(raw.coverage).sort();
    const sum = { scheduled: 0, due: 0, ok: 0, partial: 0, failed: 0, missed: 0, pending: 0 };
    for (const d of covDays) { if (d < START) continue; for (const v of Object.values(raw.coverage[d])) { sum.scheduled += v.scheduled; sum.ok += v.ok; sum.partial += v.partial; sum.failed += v.failed; sum.missed += v.missed; sum.pending += v.pending; } }
    sum.due = sum.scheduled - sum.pending;
    sum.rate = sum.due ? Math.floor((sum.ok / sum.due) * 10000) / 10000 : null; // rounded down: never shows better than it is
    sum.rate_rule = 'rounded down to 0.1%';
    sum.from = START;
    const checks = { VERIFIED: 0, ABSENT: 0, UNKNOWN: 0, CONFLICT: 0, LIVE: 0, NOT_RECORDED: 0 };
    const checkRows = [];
    for (const f of forecasts) for (const u of f.data_used) { checks[u.answer]++; if (u.answer !== 'VERIFIED' && u.answer !== 'LIVE') checkRows.push({ forecast_id: f.id, subject: f.subject, date: f.date, tool: u.tool, cited: u.cited, served: u.served, answer: u.answer, reason: u.reason, evidence: u.evidence }); }
    checkRows.sort((a, b) => (a.answer === 'CONFLICT' ? 0 : 1) - (b.answer === 'CONFLICT' ? 0 : 1) || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0) || (a.subject < b.subject ? -1 : 1));
    const armA = forecasts.filter((f) => f.arm === 'A');

    // ---- runs and money ----
    const runs = raw.runs.map((r) => {
      const mine = forecasts.filter((f) => f.run_id === r.id);
      return Object.assign({}, r, { saved: mine.length, late: mine.filter((f) => f.labels.includes('LATE')).length, contaminated: mine.filter((f) => f.labels.includes('ARM_CONTAMINATED')).length, log: r.events.slice().sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([t, msg]) => `${t.slice(11, 19)}Z  ${msg}`) });
    }).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.arm < b.arm ? -1 : 1));
    const ym = today.slice(0, 7);
    const monthDays = Array.from(new Set(raw.runs.filter((r) => r.date.startsWith(ym)).map((r) => r.date))).sort().map((d) => { const a = raw.runs.find((r) => r.date === d && r.arm === 'A'), b = raw.runs.find((r) => r.date === d && r.arm === 'B'); const capRec = raw.capHistory.filter((h) => h.from <= et(d, 10, 15)).slice(-1)[0]; return { date: d, A: a ? a.spend : 0, B: b ? b.spend : 0, cap: capRec.day }; });
    const tdm = tradingInMonth(ym);
    const monthOf = (m) => {
      const ds = Array.from(new Set(raw.runs.filter((r) => r.date.startsWith(m)).map((r) => r.date))).sort().map((d) => { const a = raw.runs.find((r) => r.date === d && r.arm === 'A'), b = raw.runs.find((r) => r.date === d && r.arm === 'B'); const capRec = raw.capHistory.filter((h) => h.from <= et(d, 10, 15)).slice(-1)[0]; return { date: d, A: a ? a.spend : 0, B: b ? b.spend : 0, cap: capRec.day, A_cap: a ? a.cap : capRec.run, B_cap: b ? b.cap : capRec.run }; });
      const n = tradingInMonth(m), spent = r2(ds.reduce((t, d) => t + d.A + d.B, 0));
      const capNow = raw.capHistory.filter((h) => h.from <= asOf).slice(-1)[0] || { day: raw.settings.caps.day };
      const label = new Date(m + '-15T12:00:00Z').toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
      const finished = m < ym;
      // Trading days still to run this month: after the last run day, not past the experiment's last day, and not today once today's runs are done.
      const lastRun = ds.length ? ds[ds.length - 1].date : '';
      const expLast = EXP[PILOT_DAYS + MAIN_DAYS - 1];
      const left = finished || raw.scenario === 'complete' ? 0 : tradingDays(m + '-01', addDays(m + '-28', 4)).filter((d) => d.startsWith(m) && d > lastRun && d >= START && d <= expLast && (d > today || (d === today && asOf < et(today, 10, 15)))).length;
      // The most it can cost: what's spent, plus every day left hitting today's day cap.
      return { ym: m, label, spend: spent, trading_days: n, days_so_far: ds.length, days_left: left, day_cap: capNow.day, days: ds, cap_month: r2(spent + left * capNow.day), allowed_so_far: r2(ds.reduce((t, d) => t + d.cap, 0)), pace: ds.length && left ? r2((spent / ds.length) * (ds.length + left)) : null, finished: finished || !left, near_cap: ds.flatMap((d) => [['A', d.A, d.A_cap], ['B', d.B, d.B_cap]].filter(([, v, c]) => v >= 0.9 * c).map(([arm, v, c]) => ({ date: d.date, arm, spend: v, cap: c }))) };
    };
    const months = Array.from(new Set(raw.runs.map((r) => r.date.slice(0, 7)))).sort().reverse().map(monthOf);
    const todayRuns = runs.filter((r) => r.date === today);
    const nextRunDay0 = raw.paused || raw.scenario === 'complete' ? null : (asOf < et(today, 10, 15) && isTrading(today) ? today : nextTrading(today));
    const nextRunDay = nextRunDay0 && nextRunDay0 < START ? START : nextRunDay0; // the arms start on the plan's first day
    // Next time each job runs after now; settlement and the 17:00 bars keep running while paused.
    const OBS_SLOTS = [[9, 45], [10, 15], [12, 30], [16, 15], [17, 0]];
    const nextAt = (slots, from) => { for (let d = isTrading(nyDate(from)) ? nyDate(from) : nextTrading(nyDate(from)), n = 0; n < 10; d = nextTrading(d), n++) for (const [h, m] of slots) { const t = et(d, h, m, 0); if (t > from) return t; } return null; };
    const schedule = raw.scenario === 'complete' ? null : {
      arms: nextAt([[10, 15]], asOf < et(START, 0, 0) ? et(START, 0, 0) : asOf), observer: nextAt(OBS_SLOTS, asOf), settlement: nextAt([[17, 0]], asOf),
      observer_today: OBS_SLOTS.map(([h, m]) => et(today, h, m, 0)).filter((t) => t > asOf && isTrading(today)),
      note: 'Pausing never stops the 17:00 settlement job: forecasts already saved still settle.'
    };
    const stageDay = stage === 'pilot' ? daysRun : stage === 'main' ? daysRun - PILOT_DAYS : MAIN_DAYS;

    // ---- attention: one severity rule (bad = results blocked or wrong now;
    //      warn = affects results or needs a decision; info = recorded, no action) ----
    const att = [];
    if (raw.chainProblems.length) { const p = raw.chainProblems[0]; att.push({ level: 'bad', kind: 'chain_break', title: `Chain check failed: ${p.stream} record ${p.seq} is ${p.kind}`, detail: `${p.detail} Results are on hold until it’s restored.`, href: '#/recovery', action: 'How to restore', at: p.found_at }); }
    if (raw.paused) att.push({ level: 'warn', kind: 'paused', title: 'Scheduled runs are paused', detail: `Paused by ${raw.paused.by}${raw.paused.until ? ` until ${dl(nyDate(raw.paused.until))}, 09:00 ET` : ', with no end time'}. Each trading day while paused is missing for ${raw.paused.scope === 'observer' ? 'the observer' : 'both arms'}.`, href: '#/settings?section=runs', action: 'Resume runs', at: raw.paused.at });
    for (const r of runs.filter((x) => x.status !== 'ok' && EXP.indexOf(x.date) >= raw.nDays - 5)) {
      const missing = 15 - r.saved;
      att.push({ level: 'warn', kind: 'run_' + r.status, title: r.status === 'failed' ? `Arm ${r.arm} saved nothing on ${dl(r.date)}` : r.status === 'cap' ? `Arm ${r.arm} stopped at its cap on ${dl(r.date)}` : `Arm ${r.arm} saved ${r.saved} of 15 on ${dl(r.date)}`, detail: `${missing} forecasts are missing for Arm ${r.arm}, so their pairs are left out. ${r.status === 'cap' ? 'Raise the run cap in Settings if this keeps happening.' : 'A missed run can’t be redone later. Check the log for the cause, then mark it reviewed.'}`, href: `#/runs?run=${r.id}`, action: 'Open run', at: r.finished_at, target: r.id, date: r.date });
    }
    for (const d of disputesOpen) {
      const n = tradingDays(nyDate(d.opened_at), today).length - 1;
      const o = raw.outcomes[d.outcome_id];
      att.push({ level: 'warn', kind: 'dispute', title: `A result is disputed: ${o.subject} close on ${dl(o.date)}`, detail: `Opened by ${d.by} ${n === 0 ? 'today' : `${n} trading day${n === 1 ? '' : 's'} ago`}. Both arms’ forecasts are held out until someone settles it with a corrected close or rejects the dispute.`, href: `#/forecast/${forecasts.find((f) => f.outcome_id === d.outcome_id).id}`, action: 'Review dispute', at: d.opened_at });
    }
    for (const f of forecasts.filter((x) => x.check === 'CONFLICT')) att.push({ level: 'warn', kind: 'conflict', title: `Data conflict: ${f.subject}, Arm ${f.arm}, ${dl(f.date)}`, detail: 'The forecast cites a value that doesn’t match the saved response. It still counts, and the sensitivity check shows the result without it. Look at the evidence, then mark it reviewed with what you found.', href: `#/forecast/${f.id}`, action: 'Open forecast', at: f.saved_at, target: f.id, date: f.date });
    const contam = forecasts.filter((f) => f.labels.includes('ARM_CONTAMINATED'));
    if (contam.length) att.push({ level: 'warn', kind: 'contaminated', title: `${contam.length} Arm B forecasts read Mingstreet pages`, detail: `On ${dl(contam[0].date)}, Arm B read archived copies of Mingstreet pages on web.archive.org. The block list stops mingstreet.app itself, not copies on other sites. Those forecasts are labelled contaminated and left out of the pairs. To stop it happening again, add web.archive.org to the sites Arm B can’t read.`, href: '#/forecasts?label=ARM_CONTAMINATED', action: 'Show them', at: contam[0].saved_at, target: contam.map((f) => f.id).join(','), date: contam[0].date });
    const waitingLong = forecasts.filter((f) => f.status === 'waiting');
    if (waitingLong.length) { const outs = Array.from(new Set(waitingLong.map((f) => f.outcome_id))); att.push({ level: 'warn', kind: 'waiting', title: `${outs.length} close${outs.length === 1 ? '' : 's'} past due with no result`, detail: `${outs.map((x) => { const [sub, d] = x.split('@'); return `${sub} close on ${dl(d)}`; }).join(', ')}. Settle by hand with evidence, or close without a result if it will never come.`, href: '#/forecasts?status=waiting', action: 'Show them', at: asOf }); }
    const late = forecasts.filter((f) => f.labels.includes('LATE'));
    if (late.length) att.push({ level: 'info', kind: 'late', title: `${late.length} late forecast${late.length === 1 ? '' : 's'}`, detail: `${late.map((f) => `${f.subject} (Arm ${f.arm}, ${dl(f.date)})`).join(', ')}: saved after the commit window. Recorded and left out of the pairs.`, href: '#/forecasts?label=LATE', action: 'Show them', at: late[0].saved_at, target: late.map((f) => f.id).join(','), date: late[late.length - 1].date });
    const unknown = forecasts.filter((f) => f.check === 'UNKNOWN');
    if (unknown.length) att.push({ level: 'info', kind: 'unknown', title: `${unknown.length} forecast${unknown.length === 1 ? '' : 's'} with a value that can’t be checked`, detail: `${unknown.map((f) => `${f.subject} (Arm ${f.arm}, ${dl(f.date)})`).join(', ')}: the saved response was partial, so the cited value is UNKNOWN. They still count.`, href: '#/data?status=problem', action: 'See them', at: unknown[0].saved_at, target: unknown.map((f) => f.id).join(','), date: unknown[unknown.length - 1].date });
    const failedToday = raw.observations.filter((o) => o.day === today && o.status === 'failed');
    if (failedToday.length) att.push({ level: failedToday.some((o) => o.capture) ? 'warn' : 'info', kind: 'failed_obs', target: failedToday.map((o) => o.id + ':' + o.subject).join(','), date: today, title: `${failedToday.length} observation${failedToday.length === 1 ? '' : 's'} failed today`, detail: `${failedToday.map((o) => `${o.subject} at ${o.slot}`).join(', ')}: ${failedToday[0].error}. ${failedToday.some((o) => o.capture) ? 'The reference capture is affected.' : 'The 10:15 reference capture wasn’t affected.'}`, href: `#/data?day=${today}&status=failed`, action: 'See them', at: failedToday[0].observed_at });
    // Items someone marked reviewed drop off (never "Act now" ones), and so do
    // pilot-only items once the main experiment starts: the pilot record keeps them.
    // Core's summary().attention keeps reviewed items with .reviewed set; this
    // dashboard server drops them from the list and shows them in Settings.
    // Review kinds are core's: run_failed (any run that didn't save everything),
    // conflict, late, failed_obs, contaminated, unknown. Write-once per target and kind.
    const reviewed = new Set(raw.reviews.map((x) => `${x.kind}:${x.target}`));
    const REVIEW_KIND = { run_failed: 'run_failed', run_cap: 'run_failed', run_partial: 'run_failed', conflict: 'conflict', late: 'late', failed_obs: 'failed_obs', contaminated: 'contaminated', unknown: 'unknown' };
    for (const a of att) { a.target = a.target || a.kind; a.key = `${a.kind}:${a.target}`; a.review_kind = REVIEW_KIND[a.kind] || null; a.reviewable = a.level !== 'bad' && !!a.review_kind; }
    const pilotEnd = EXP[PILOT_DAYS - 1];
    for (let k = att.length - 1; k >= 0; k--) { const a = att[k]; if ((a.reviewable && reviewed.has(`${a.review_kind}:${a.target}`)) || (stage !== 'pilot' && a.date && a.date <= pilotEnd && a.reviewable)) att.splice(k, 1); }
    const rank = { bad: 0, warn: 1, info: 2 };
    att.sort((a, b) => rank[a.level] - rank[b.level] || (a.at < b.at ? 1 : -1));

    const chainOk = !raw.chainProblems.length;
    const planView = Object.assign({}, plan, {
      versions: raw.plans.map((p) => ({ version: p.version, saved_at: p.saved_at, saved_by: p.saved_by, change: p.change, fingerprint: p.fingerprint })),
      instruments: raw.settings.instruments.slice(), reference_time: `${raw.settings.reference_time} ET`, horizon: `${raw.settings.horizon_trading_days} trading day${raw.settings.horizon_trading_days === 1 ? '' : 's'}`, commit_window: `${raw.settings.commit_window_minutes} minutes`,
      measure: 'Average difference in Brier score, Arm A minus Arm B, on matched forecasts (same instrument and day) that are settled, on time and not contaminated. Main-experiment days only.',
      other_measures: ['Each arm against coin flip, history and the options market', 'Size-of-move error (percentage points)', 'Option result per share for named options', 'Calibration by probability band'],
      stop_rule: 'The main experiment ends after 60 trading days whatever the result. Looks before then are for information only.',
      main_start: EXP[PILOT_DAYS], end_date: EXP[PILOT_DAYS + MAIN_DAYS - 1], pilot_end: EXP[PILOT_DAYS - 1]
    });

    return {
      format: 'dashboard.snapshot', version: 1, demo: true, scenario: raw.scenario, rev: raw.rev,
      generated_at: asOf, now: asOf,
      project: { id: 'mingstreet', name: 'Mingstreet', kind: 'market', data_repo: 'TheMiniMingg/Tools-Data', release: RELEASE, timezone: 'America/New_York', tested: 'Mingstreet', arms: { A: 'with Mingstreet', B: 'web search only' } },
      projects: [{ id: 'mingstreet', name: 'Mingstreet', kind: 'market' }, { id: 'release-dates', name: 'Release dates', kind: 'simple' }],
      user: raw.user, identity: raw.identity,
      paused: raw.paused ? Object.assign({}, raw.paused, { missed: (() => {
        const out = [], sc = raw.paused.scope;
        for (const d of tradingDays(nyDate(raw.paused.at), today)) {
          if (sc !== 'observer') { const t = et(d, 10, 15, 0); if (t > raw.paused.at && t <= asOf) out.push({ job: 'Arm A and Arm B', at: t }); }
          if (sc !== 'arms') for (const [h, m] of [[9, 45], [10, 15], [12, 30], [16, 15], [17, 0]]) { const t = et(d, h, m, 0); if (t > raw.paused.at && t <= asOf) out.push({ job: 'the observer', at: t }); }
        }
        return out.sort((x, y) => (x.at < y.at ? -1 : 1));
      })() }) : null,
      chain: { ok: chainOk, checked_at: chainOk ? (raw.scenario === 'complete' ? addSec(asOf, -131) : et(today, 11, 0, 3)) : raw.chainProblems[0].found_at, records: (raw.scenario === 'empty' ? 5 : 1180) + raw.forecasts.length + raw.observations.length, streams: 2, problems: raw.chainProblems },
      stage: { name: stage, day: stageDay, days: stage === 'pilot' ? PILOT_DAYS : MAIN_DAYS, pilot_days: PILOT_DAYS, main_days: MAIN_DAYS, main_start: planView.main_start, end_date: planView.end_date },
      summary: {
        diff: Object.assign({}, mainCI, { needed: plan.sample_size, stage: 'main' }),
        pilot: Object.assign({}, pilotCI, { stage: 'pilot' }),
        byArm, counts, on_hold: !chainOk,
        warnings: (counts.waiting ? [`${counts.waiting} forecasts are past their close with no result yet. Missing results could skew the comparison.`] : []).concat(disputesOpen.length ? [`${counts.disputed} forecasts are held out while a dispute is open.`] : [])
      },
      schedule,
      today: { date: today, trading: isTrading(today), runs: todayRuns, spend: { day: r2(todayRuns.reduce((s, r) => s + r.spend, 0)), cap_day: (todayRuns.length ? (raw.capHistory.filter((h) => h.from <= et(today, 10, 15)).slice(-1)[0] || raw.settings.caps) : raw.settings.caps).day, cap_run: raw.settings.caps.run }, due_today: forecasts.filter((f) => f.horizon_date === today && f.status === 'open').length, next_run: nextRunDay ? et(nextRunDay, 10, 15, 0) : null },
      attention: att,
      forecasts,
      experiment: {
        plan: planView, series, gaps: gapDays, calibration, by_instrument, benchmarks, no_action: noAction, move: moveErr,
        options: { n: opts.length, mean_result: opts.length ? r2(mean(opts.map((f) => f.option.result))) : null, right_direction_but_lost: opts.filter((f) => f.settlement.y === (f.option.right === 'call' ? 1 : 0) && f.option.result < 0).length },
        sensitivity: sens, measure_stage: measureStage
      },
      // On hold: no exploratory numbers either, like the Experiment page.
      explore: chainOk ? explore : { scope: explore.scope, on_hold: true, instruments_planned: INSTRUMENTS.slice() },
      data: {
        summary: sum, arm_a: { forecasts: armA.length, clean: armA.filter((f) => !f.check).length },
        checks, check_rows: checkRows,
        coverage: covDays.map((d) => ({ date: d, kinds: raw.coverage[d] })),
        observations: raw.observations.slice().sort((a, b) => b.seq - a.seq),
        observation_days: Array.from(new Set(raw.observations.map((o) => o.day))).sort().reverse(),
        first_observation: covDays.length ? et(covDays[0], 9, 45, 2) : null,
        slots: '09:45, 10:15 (the reference capture), 12:30 and 16:15 ET for quotes; 10:15 for option chains and Mingstreet grades; 17:00 for daily bars'
      },
      runs: {
        list: runs,
        month: months.find((m) => m.ym === ym) || monthOf(ym), months,
        observer: { runs_today: raw.observations.filter((o) => o.day === today).reduce((s, o) => s.add(o.slot), new Set()).size, runs_total: Object.keys(raw.coverage).length * 5, spend: 0 }
      },
      settings: Object.assign({}, JSON.parse(JSON.stringify(raw.settings)), { keys: raw.keys.map((k) => Object.assign({}, k)) }),
      settings_log: raw.settingsLog.map((x) => Object.assign({}, x, { change: fill(x.change), to: fill(x.to) })),
      reviews: raw.reviews.slice()
    };
  };

  // ---- a second, simple project: generic Owner forecasts ----------------------
  const simpleProject = (asOf) => {
    const items = [
      ['Q-0001', 'Mingstreet 2.4 is released by Fri 27 Nov', 'MiniMe', '2026-11-18', 0.7, '2026-11-27', 1],
      ['Q-0002', 'The options scanner rewrite is merged by Mon 30 Nov', 'LilSean', '2026-11-19', 0.55, '2026-11-30', 0],
      ['Q-0003', 'Daily build time is under 9 minutes all week of 30 Nov', 'MiniMe', '2026-11-27', 0.4, '2026-12-04', 1],
      ['Q-0004', 'Mingstreet 2.5 is released by Fri 11 Dec', 'MiniMe', '2026-12-02', 0.6, '2026-12-11', null],
      ['Q-0005', 'The sports section has its first paid user by 31 Dec', 'LilSean', '2026-12-03', 0.25, '2026-12-31', null]
    ];
    return items.map(([id, q, by, made, p, due, y]) => {
      const settled = y != null;
      return { id, version: 1, arm: null, subject: q, question: q, date: made, stage: null, call: null, p, move: null, ref_time: et(made, 12, 0, 0), saved_at: et(made, 12, 0, 0), author: by, horizon_end: et(due, 23, 59, 0), horizon_date: due, status: settled ? 'settled' : 'open', labels: [], check: null, settlement: settled ? { y, settled_at: et(due, 23, 59, 0), source: `Settled by hand by ${by === 'MiniMe' ? 'LilSean' : 'MiniMe'}`, automatic: false, by: by === 'MiniMe' ? 'LilSean' : 'MiniMe', evidence: 'Release notes in the Mingstreet repository' } : null, settlements: [], scores: settled ? { brier: r4((p - y) ** 2) } : null, held_score: null, reasoning: '', data_used: [], pages: [], versions: [{ version: 1, saved_at: et(made, 12, 0, 0), author: by, p, call: null, note: 'Original', fingerprint: 'sha256:' + id.toLowerCase().replace('-', '') + 'a'.repeat(58), counts: true, late: false }], dispute: null, closure: null, fingerprint: 'sha256:' + id.toLowerCase().replace('-', '') + 'a'.repeat(58), due_label: settled ? null : `Resolves by ${due}` };
    });
  };

  // =========================================================================
  // make: one demo "server" per scenario
  // =========================================================================
  const make = (scenario, opts) => {
    const raw = build(scenario, opts);
    const err = (status, code, error) => ({ status, ok: false, code, error });
    const outcomeOf = (id) => raw.outcomes[id];
    const stamp = () => raw.asOf;
    return {
      snapshot(project) {
        const s = compute(raw);
        if (project === 'release-dates') {
          const f = simpleProject(raw.asOf);
          const settled = f.filter((x) => x.status === 'settled');
          return Object.assign({}, s, { settings_log: [], explore: null, project: { id: 'release-dates', name: 'Release dates', kind: 'simple', data_repo: 'TheMiniMingg/Tools-Data' }, forecasts: f, attention: [], stage: null, experiment: null, data: null, paused: null, summary: { simple: { n: f.length, settled: settled.length, brier: r4(mean(settled.map((x) => x.scores.brier))) }, counts: { total: f.length, settled: settled.length, open: f.length - settled.length, waiting: 0, disputed: 0, closed: 0, late: 0, contaminated: 0, conflict: 0, missing_runs: 0, missing_forecasts: 0 }, warnings: [] } });
        }
        return s;
      },
      // Read-only: a saved response (by fingerprint) or a reference capture.
      get(path) {
        const m = /^\/api\/(responses|captures)\/(.+)$/.exec(path);
        if (!m) return err(404, 'NOT_FOUND', 'Nothing at that address.');
        m[2] = decodeURIComponent(m[2]);
        if (m[1] === 'responses') {
          for (const f of raw.forecasts) for (const u of f.data_used) if (u.fingerprint === m[2] || u.fingerprint.slice(7, 15) === m[2]) {
            const served = u.answer === 'CONFLICT' ? `$${f.ref_price.toFixed(2)}` : u.served;
            const body = { symbol: f.subject, as_of: addSec(u.at, -42) }; body[u.path] = served == null ? '(missing from the response)' : served;
            if (u.answer === 'UNKNOWN') body.note = 'Partial response: the server returned some fields only.';
            return { status: 200, ok: true, kind: 'response', fingerprint: u.fingerprint, tool: u.tool, args: u.args, saved_at: u.at, forecast_id: f.id, highlight: u.path, cited: u.cited, answer: u.answer, json: body };
          }
          return err(404, 'NOT_FOUND', 'No saved response has that fingerprint.');
        }
        const cm = /^C-(\d{4})(\d{2})(\d{2})-1015$/.exec(m[2]);
        const i = cm ? EXP.indexOf(`${cm[1]}-${cm[2]}-${cm[3]}`) : -1;
        if (i < 0) return err(404, 'NOT_FOUND', 'No capture has that ID.');
        const d = EXP[i];
        return { status: 200, ok: true, kind: 'capture', id: m[2], taken_at: et(d, 10, 15, 2), rows: INSTRUMENTS.map((x) => ({ symbol: x, price: raw.prices.ref[x][i] })) };
      },
      // The write endpoints. body.preview = true returns the record without saving
      // (core's ledger.prepare.X); body.rev must match the snapshot the page shows.
      post(path, body) {
        body = body || {};
        // Lowering a cap mid-experiment can stop one arm more often than the other. Measure it on each arm's last 10 runs.
        const capImpact = (run, day) => {
          if (!raw.forecasts.length || raw.scenario === 'complete') return null;
          const last = (a) => raw.runs.filter((r) => r.arm === a && r.status !== 'failed').sort((p, q) => (p.date < q.date ? 1 : -1)).slice(0, 10);
          const A = last('A'), B = last('B');
          const over = (rs) => rs.filter((r) => r.spend > run).length;
          const dates = Array.from(new Set(A.concat(B).map((r) => r.date))).sort().reverse().slice(0, 10);
          const daysOver = dates.filter((d) => raw.runs.filter((r) => r.date === d).reduce((t, r) => t + r.spend, 0) > day).length;
          const res = { run, day, A: over(A), B: over(B), of: Math.min(A.length, B.length), days: daysOver, of_days: dates.length };
          if (!res.A && !res.B && !res.days) return null;
          res.text = `Arm A spent more than $${run.toFixed(2)} in ${res.A} of its last ${A.length} runs, and Arm B in ${res.B} of its last ${B.length}${res.days ? `; both together spent more than $${day.toFixed(2)} on ${res.days} of ${res.of_days} days` : ''}. Under these caps those runs would have stopped early and their remaining forecasts would be missing. ${res.A !== res.B ? `That falls harder on Arm ${res.A > res.B ? 'A' : 'B'}, so it changes the comparison, not just the bill.` : 'Missing forecasts shrink the matched pairs.'}`;
          return res;
        };
        if (body.rev !== raw.rev) return err(409, 'STALE_PAGE', 'Someone saved a change since this page loaded, so nothing was saved. The page has the new data now: check it and try again.');
        const by = raw.user, at = stamp();
        const done = (record, apply) => { if (body.preview) return { status: 200, ok: true, preview: true, record }; apply(); raw.rev++; return { status: 200, ok: true, record }; };
        if (path === '/api/disputes') {
          const o = outcomeOf(body.outcome_id);
          if (!o) return err(404, 'NOT_FOUND', 'No result with that ID.');
          if (raw.closures.some((c) => c.outcome_id === o.id)) return err(409, 'CLOSED', 'This result was closed without a close, so there’s nothing to dispute. Nothing was saved.');
          if (!o.settlements.length) return err(409, 'NOT_SETTLED', 'This result hasn’t been settled yet, so there’s nothing to dispute.');
          if (raw.disputes.some((d) => d.outcome_id === o.id && !d.resolved_at)) return err(409, 'ALREADY_DISPUTED', 'This result already has an open dispute.');
          if (!String(body.reason || '').trim()) return err(400, 'REASON_REQUIRED', 'Say why the result is wrong.');
          const fs = raw.forecasts.filter((f) => f.outcome_id === o.id).map((f) => f.id);
          const rec = { format: 'ledger.dispute', version: 1, outcome_id: o.id, forecasts: fs, settlement_id: o.settlements[o.settlements.length - 1].id, reason: body.reason.trim(), evidence: String(body.evidence || '').trim() || null, proposed_close: Number.isFinite(body.proposed_close) && body.proposed_close > 0 ? body.proposed_close : null, author: by, request_id: body.request_id || null };
          return done(rec, () => raw.disputes.push({ id: 'D-' + String(raw.disputes.length + 1).padStart(4, '0'), outcome_id: o.id, opened_at: at, by, reason: rec.reason, evidence: rec.evidence || null, proposed_close: rec.proposed_close }));
        }
        if (path === '/api/settlements') {
          const o = outcomeOf(body.outcome_id);
          if (!o) return err(404, 'NOT_FOUND', 'No result with that ID.');
          const open = raw.disputes.find((d) => d.outcome_id === o.id && !d.resolved_at);
          if (raw.asOf < o.due_at) return err(409, 'NOT_DUE', `The close for ${o.subject} on ${dl(o.date)} hasn’t happened yet, so it can’t be settled. It settles automatically after 17:00 ET that day.`);
          if (o.settlements.length && !open) return err(409, 'ALREADY_SETTLED', 'This result is already settled. To correct it, open a dispute first, then settle the dispute.');
          if (raw.closures.some((c) => c.outcome_id === o.id)) return err(409, 'CLOSED', 'This result was closed without a result.');
          const v = Number(body.close);
          if (!Number.isFinite(v) || v <= 0) return err(400, 'BAD_VALUE', 'Enter the closing price as a number above zero.');
          if (!String(body.evidence || '').trim()) return err(400, 'EVIDENCE_REQUIRED', 'Say where the close comes from.');
          const ref = raw.forecasts.find((f) => f.outcome_id === o.id).ref_price;
          const settledNow = o.settlements.length ? o.settlements[o.settlements.length - 1].value : null;
          if (open && settledNow != null && Math.abs(v - settledNow) < 0.005) return err(409, 'SAME_CLOSE', `That’s the close already settled ($${settledNow.toFixed(2)}). If it’s right, reject the dispute instead; nothing was saved.`);
          const warnings = Math.abs(v / ref - 1) > 0.1 ? [`That’s ${Math.round(Math.abs(v / ref - 1) * 100)}% away from the reference price of $${ref.toFixed(2)}. Check the number.`] : [];
          const rec = { format: 'ledger.settlement', version: 1, outcome_id: o.id, forecasts: raw.forecasts.filter((f) => f.outcome_id === o.id).map((f) => f.id), value: v, source_time: body.source_time || o.date, evidence: body.evidence.trim(), manual: true, resolves_dispute: open ? open.id : null, revises: o.settlements.length ? o.settlements[o.settlements.length - 1].id : null, author: by, request_id: body.request_id || null };
          // What changes, worked out by the server (core), never by the page.
          const cur = o.settlements.length ? o.settlements[o.settlements.length - 1].value : null;
          const effects = raw.forecasts.filter((f) => f.outcome_id === o.id).map((f) => {
            const p = f.versions[0].p, yb = cur == null ? null : (cur > f.ref_price ? 1 : 0), ya = v > f.ref_price ? 1 : 0;
            // While the chain check fails the server leaves the scores out too (the front ends also filter).
            const held = raw.chainProblems.length > 0, sc = (y) => (held ? null : r4((p - y) ** 2));
            return { forecast_id: f.id, arm: f.arm, p, before: cur == null ? null : { close: cur, y: yb, brier: sc(yb) }, after: { close: v, y: ya, brier: sc(ya) } };
          });
          const out = done(rec, () => { o.settlements.push({ id: 'T-' + hex(6), value: v, at, source: `Hand settlement: ${rec.evidence}`, automatic: false, by, evidence: rec.evidence, dispute_id: open ? open.id : null, revises: rec.revises }); if (open) { open.resolved_at = at; open.resolved_by = by; open.resolution = 'Settled with a corrected close.'; } });
          out.warnings = warnings; out.effects = effects; return out;
        }
        if (path === '/api/disputes/reject') {
          const d = raw.disputes.find((x) => x.outcome_id === body.outcome_id && !x.resolved_at);
          if (!d) return err(409, 'NO_OPEN_DISPUTE', 'This result has no open dispute.');
          if (!String(body.reason || '').trim()) return err(400, 'REASON_REQUIRED', 'Say why the settled close is right.');
          const o = outcomeOf(d.outcome_id), stl = o.settlements[o.settlements.length - 1];
          const rec = { format: 'ledger.dispute_resolution', version: 1, dispute_id: d.id, outcome_id: d.outcome_id, outcome: 'rejected', keeps_settlement: stl.id, reason: body.reason.trim(), evidence: String(body.evidence || '').trim() || null, author: by, request_id: body.request_id || null };
          return done(rec, () => { d.resolved_at = at; d.resolved_by = by; d.rejected = true; d.resolution = `The settled close of $${stl.value.toFixed(2)} stands. ${rec.reason}`; });
        }
        if (path === '/api/reviews') {
          if (!body.target || !body.kind) return err(400, 'BAD_TARGET', 'Nothing to mark.');
          if (!['run_failed', 'conflict', 'late', 'failed_obs', 'contaminated', 'unknown'].includes(body.kind)) return err(400, 'BAD_KIND', 'That kind of item can’t be marked reviewed.');
          const prior = raw.reviews.find((x) => x.kind === body.kind && x.target === body.target);
          if (prior) return err(409, 'ALREADY_REVIEWED', `${prior.by} already marked this reviewed (${prior.id}). A review is saved once and can’t be changed.`);
          if (!String(body.note || '').trim()) return err(400, 'NOTE_REQUIRED', 'Say what you checked; it’s recorded.');
          const rec = { format: 'ledger.review', version: 1, kind: body.kind, target: body.target, note: body.note.trim(), author: by };
          return done(rec, () => raw.reviews.push({ id: 'V-' + String(raw.reviews.length + 1).padStart(4, '0'), kind: body.kind, target: body.target, note: rec.note, by, at }));
        }
        if (path === '/api/closures') {
          const o = outcomeOf(body.outcome_id);
          if (!o) return err(404, 'NOT_FOUND', 'No result with that ID.');
          if (raw.asOf < o.due_at) return err(409, 'NOT_DUE', 'The close hasn’t happened yet.');
          if (raw.disputes.some((d) => d.outcome_id === o.id && !d.resolved_at)) return err(409, 'ALREADY_DISPUTED', 'This result has an open dispute: settle it with the corrected close, or reject the dispute. Nothing was saved.');
          if (o.settlements.length) return err(409, 'ALREADY_SETTLED', 'This result is settled. Dispute it instead.');
          if (!String(body.reason || '').trim()) return err(400, 'REASON_REQUIRED', 'Say why no result can be found.');
          const rec = { format: 'ledger.closure', version: 1, outcome_id: o.id, forecasts: raw.forecasts.filter((f) => f.outcome_id === o.id).map((f) => f.id), reason: body.reason.trim(), author: by };
          return done(rec, () => raw.closures.push({ id: 'X-' + String(raw.closures.length + 1).padStart(4, '0'), outcome_id: o.id, at, by, reason: rec.reason }));
        }
        if (path === '/api/pause') {
          if (raw.scenario === 'complete') return err(409, 'FINISHED', 'The experiment has finished: there are no scheduled runs to pause. Nothing was saved.');
          if (raw.paused) return err(409, 'ALREADY_PAUSED', 'Runs are already paused.');
          if (!String(body.reason || '').trim()) return err(400, 'REASON_REQUIRED', 'Give a reason; it’s recorded.');
          const scope = ['all', 'arms', 'observer'].includes(body.scope) ? body.scope : 'all';
          const words = { all: 'both arms and the observer', arms: 'both arms (the observer keeps running)', observer: 'the observer only' }[scope];
          const until = body.until ? String(body.until) : null;
          if (until && until <= at) return err(400, 'BAD_UNTIL', 'The end time has to be in the future.');
          const rec = { format: 'ledger.settings', version: 1, changes: [{ key: 'paused', from: false, to: { scope, until } }], reason: body.reason.trim(), author: by };
          // What the pause will cost: scheduled jobs between now and the end time (or per trading day without one).
          const lastDay = EXP[PILOT_DAYS + MAIN_DAYS - 1], mainStart = EXP[PILOT_DAYS];
          const est = { arm_days: [], observer_runs: 0, per_day: { forecasts: scope === 'observer' ? 0 : 2 * INSTRUMENTS.length, observer_runs: scope === 'arms' ? 0 : 5 } };
          if (until) for (let d = (raw.today < START ? START : isTrading(raw.today) ? raw.today : nextTrading(raw.today)), n = 0; n < 80 && d <= lastDay && et(d, 0, 0, 0) < until; d = nextTrading(d), n++) {
            const t = et(d, 10, 15, 0); if (scope !== 'observer' && t > at && t < until) est.arm_days.push(d);
            if (scope !== 'arms') for (const [h, m] of [[9, 45], [10, 15], [12, 30], [16, 15], [17, 0]]) { const u = et(d, h, m, 0); if (u > at && u < until) est.observer_runs++; }
          }
          est.forecasts = est.arm_days.length * 2 * INSTRUMENTS.length;
          est.crosses_end = !!until && scope !== 'observer' && et(lastDay, 10, 15, 0) < until;
          est.end_date = lastDay;
          est.crosses_main_start = !!until && raw.today < mainStart && et(mainStart, 10, 15, 0) < until && scope !== 'observer';
          const outP = done(rec, () => { raw.paused = { by, at, reason: rec.reason, scope, until }; raw.settingsLog.push({ id: 'S-' + String(raw.settingsLog.length + 1).padStart(4, '0'), at, by, key: 'paused', from: 'running', to: 'paused', change: `Paused ${words}${until ? ` until ${dl(nyDate(until))}, 09:00 ET` : ''}: ${rec.reason}` }); });
          outP.estimate = est; return outP;
        }
        if (path === '/api/resume') {
          if (!raw.paused) return err(409, 'NOT_PAUSED', 'Runs aren’t paused.');
          const rec = { format: 'ledger.settings', version: 1, changes: [{ key: 'paused', from: { scope: raw.paused.scope }, to: false }], reason: String(body.reason || '').trim() || null, author: by };
          return done(rec, () => { raw.settingsLog.push({ id: 'S-' + String(raw.settingsLog.length + 1).padStart(4, '0'), at, by, key: 'paused', from: 'paused', to: 'running', change: `Resumed scheduled runs${rec.reason ? `: ${rec.reason}` : ''}` }); raw.paused = null; });
        }
        if (path === '/api/settings') {
          const st = raw.settings;
          const PLAN_KEYS = { instruments: 1, reference_time: 1, horizon_trading_days: 1, commit_window_minutes: 1 };
          const get = (k) => String(k).split('.').reduce((o, p) => (o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, p) ? o[p] : undefined), st);
          const set = (k, v) => { const ps = k.split('.'); const last = ps.pop(); ps.reduce((o, p) => o[p], st)[last] = v; };
          let cur; try { cur = get(body.key); } catch (e) { return err(400, 'UNKNOWN_SETTING', 'There is no setting with that name.'); }
          if (cur === undefined) return err(400, 'UNKNOWN_SETTING', 'There is no setting with that name.');
          const value = body.value;
          if (typeof cur === 'number' && !(Number.isFinite(value) && value > 0)) return err(400, 'BAD_VALUE', 'Enter a number above zero. Nothing was saved.');
          if (JSON.stringify(cur) === JSON.stringify(value)) return err(409, 'NO_CHANGE', 'That’s already the value. Nothing was saved.');
          const plan = !!PLAN_KEYS[body.key] && raw.forecasts.length > 0;
          const last = raw.plans[raw.plans.length - 1];
          const impact = body.key.startsWith('caps.') && value < cur ? capImpact(body.key === 'caps.run' ? value : st.caps.run, body.key === 'caps.day' ? value : st.caps.day) : null;
          if (body.key === 'reference_time' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(value))) return err(400, 'BAD_VALUE', 'Enter a time as HH:MM, like 10:15. Nothing was saved.');
          const rec = { format: 'ledger.settings', version: 1, changes: [{ key: body.key, from: cur, to: value, description: String(body.label || `${body.key} changed`) }], reason: String(body.reason || '').trim() || null, author: by, plan: plan ? { id: last.id, from_version: last.version, to_version: last.version + 1 } : null, affects_comparison: impact ? { A: impact.A, B: impact.B, of: impact.of, days: impact.days } : undefined };
          if (plan && !rec.reason) return Object.assign(err(400, 'REASON_REQUIRED', 'This changes the pre-registered plan, so a reason is required.'), { record: rec, plan_change: true });
          if (impact && !rec.reason) return Object.assign(err(400, 'REASON_REQUIRED', `${impact.text} A reason is required, and every report lists the change.`), { record: rec, plan_change: true });
          const unblocked = body.key === 'arm_b_blocked' ? cur.filter((x) => !value.includes(x)) : [];
          const unblockText = unblocked.length ? `Arm B could read ${unblocked.join(' and ')} again from the next run. ${unblocked.some((x) => /mingstreet/.test(x)) ? 'That reopens the main way Arm B sees Mingstreet; its forecasts would be labelled contaminated and left out of the pairs.' : 'If that site copies Mingstreet pages, Arm B’s forecasts that read it would be labelled contaminated.'}` : '';
          if (unblocked.length && raw.forecasts.length && raw.scenario !== 'complete' && !rec.reason) return Object.assign(err(400, 'REASON_REQUIRED', `${unblockText} A reason is required.`), { record: rec, plan_change: true });
          const out = done(rec, () => {
            set(body.key, value);
            if (body.key.startsWith('caps')) raw.capHistory.push({ from: at, run: st.caps.run, day: st.caps.day });
            raw.settingsLog.push({ id: 'S-' + String(raw.settingsLog.length + 1).padStart(4, '0'), at, by, key: body.key, from: cur, to: value, change: body.label || `${body.key} changed from ${JSON.stringify(cur)} to ${JSON.stringify(value)}`, reason: rec.reason, plan_version: plan ? last.version + 1 : null });
            if (plan) raw.plans.push(Object.assign({}, last, { version: last.version + 1, saved_at: at, saved_by: by, fingerprint: fp(), change: `${body.label || body.key}. Reason: ${rec.reason}` }));
          });
          out.plan_change = plan; if (impact) out.warnings = [impact.text]; if (unblockText) out.warnings = [unblockText]; return out;
        }
        if (path === '/api/settings/reset') {
          const D = { caps: { 'caps.run': 1.5, 'caps.day': 3 }, freshness: { 'freshness_seconds.quotes': 60, 'freshness_seconds.chains': 900, 'freshness_seconds.bars': 86400 }, schedule: { reference_time: '10:15', horizon_trading_days: 1, commit_window_minutes: 15 }, instruments: { instruments: raw.settings.default_instruments.slice() }, blocked: { arm_b_blocked: ['mingstreet.app', '*.mingstreet.app'] } }[body.section];
          if (!D) return err(400, 'UNKNOWN_SECTION', 'There is no settings section with that name.');
          const get = (k) => k.split('.').reduce((x, q) => x[q], raw.settings);
          const changes = Object.entries(D).filter(([k, v]) => JSON.stringify(get(k)) !== JSON.stringify(v)).map(([k, v]) => ({ key: k, from: get(k), to: v }));
          if (!changes.length) return err(409, 'NO_CHANGE', 'These settings are already at their defaults. Nothing was saved.');
          const plan = (body.section === 'schedule' || body.section === 'instruments') && raw.forecasts.length > 0;
          const last = raw.plans[raw.plans.length - 1];
          const impact = body.section === 'caps' && (D['caps.run'] < raw.settings.caps.run || D['caps.day'] < raw.settings.caps.day) ? capImpact(D['caps.run'], D['caps.day']) : null;
          const rec = { format: 'ledger.settings', version: 1, changes, reason: String(body.reason || '').trim() || null, author: by, plan: plan ? { id: last.id, from_version: last.version, to_version: last.version + 1 } : null, affects_comparison: impact ? { A: impact.A, B: impact.B, of: impact.of, days: impact.days } : undefined };
          if (plan && !rec.reason) return Object.assign(err(400, 'REASON_REQUIRED', 'This changes the pre-registered plan, so a reason is required.'), { record: rec, plan_change: true });
          if (impact && !rec.reason) return Object.assign(err(400, 'REASON_REQUIRED', `${impact.text} A reason is required, and every report lists the change.`), { record: rec, plan_change: true });
          const out = done(rec, () => {
            for (const c of changes) { const ps = c.key.split('.'); const lastK = ps.pop(); ps.reduce((x, q) => x[q], raw.settings)[lastK] = c.to; }
            if (body.section === 'caps') raw.capHistory.push({ from: at, run: raw.settings.caps.run, day: raw.settings.caps.day });
            raw.settingsLog.push({ id: 'S-' + String(raw.settingsLog.length + 1).padStart(4, '0'), at, by, key: 'reset.' + body.section, from: null, to: null, change: `Reset ${body.section} to the defaults (${changes.map((c) => c.key).join(', ')})`, reason: rec.reason, plan_version: plan ? last.version + 1 : null });
            if (plan) raw.plans.push(Object.assign({}, last, { version: last.version + 1, saved_at: at, saved_by: by, fingerprint: fp(), change: `Reset ${body.section} to the defaults. Reason: ${rec.reason}` }));
          });
          out.plan_change = plan; if (impact) out.warnings = [impact.text]; return out;
        }
        if (path === '/api/keys/new') return { status: 200, ok: true, key: 'msk_' + Array.from({ length: 40 }, () => 'abcdefghijkmnpqrstuvwxyz23456789'[Math.floor(Math.random() * 32)]).join('') };
        if (path === '/api/keys/test') return { status: 200, ok: true, ms: 180 + Math.floor(Math.random() * 120) };
        if (path === '/api/keys/rotate') {
          const k = raw.keys.find((x) => x.id === body.id);
          if (!k) return err(404, 'NOT_FOUND', 'No key with that name.');
          if (String(body.key || '').length < 12) return err(400, 'BAD_KEY', k.id === 'mingstreet' ? 'That doesn’t look like a full key, so nothing here changed. If Mingstreet already has the new key, Arm A and the observer will fail until a working key is stored here.' : 'That doesn’t look like a full key. The old key is still in use.');
          return done({ format: 'ledger.settings', version: 1, changes: [{ key: `keys.${k.id}`, from: k.masked, to: k.masked.split('…')[0] + '…' + body.key.slice(-4) }], author: by }, () => { k.masked = k.masked.split('…')[0] + '…' + body.key.slice(-4); k.last_tested = at; raw.settingsLog.push({ id: 'S-' + String(raw.settingsLog.length + 1).padStart(4, '0'), at, by, key: `keys.${k.id}`, from: null, to: null, change: `Rotated the ${k.label} (new key ends ${body.key.slice(-4)})` }); });
        }
        if (path === '/api/usage') return { status: 200, ok: true };
        return err(404, 'NOT_FOUND', 'No such action.');
      }
    };
  };

  window.INTEGRITY_DEMO = { scenarios: SCENARIOS, dl, make, tradingInMonth, tradingDays, et, EXP, START, PILOT_DAYS, MAIN_DAYS, _build: build, _compute: compute };
})();
