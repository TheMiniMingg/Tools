// The `integrity` command line. Every number it prints comes from the backend's
// snapshot (core computes them); this file only picks and formats.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as F from '../core/ledger/report-format.js';
import { CliError, openBackend, demoScenarios } from './lib/backend.js';
import { parse, date } from './lib/args.js';
import { painter, useColour, pad, padr, wrap, table } from './lib/term.js';
import { startServer } from '../dashboard/server.js';

const { brier, sbrier, pct, spct, money, int, plural, callText, short, isNum } = F;
const here = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8')).version;

const GLOBAL = { values: ['project'], booleans: ['json', 'no-color', 'help', 'version'], optional: ['demo'] };
const SPECS = {
  status: {},
  open: { values: ['port'], booleans: ['no-browser'] },
  runs: { values: ['since', 'arm'] },
  report: { values: ['from', 'to', 'week', 'out'] },
  explore: { values: ['by', 'last'] },
  'ledger list': { values: ['arm', 'status', 'label', 'subject', 'date'] },
  'ledger show': {},
  'ledger dispute': { values: ['reason', 'evidence', 'proposed-close'], booleans: ['yes', 'dry-run'] },
  'ledger settle': { values: ['close', 'evidence'], booleans: ['yes', 'dry-run'] },
  'ledger reject': { values: ['reason', 'evidence'], booleans: ['yes', 'dry-run'] },
  'ledger close': { values: ['reason'], booleans: ['yes', 'dry-run'] },
  review: { values: ['note'], booleans: ['yes', 'dry-run'] },
  pause: { values: ['reason', 'scope', 'until'], booleans: ['yes', 'dry-run'] },
  resume: { values: ['reason'], booleans: ['yes', 'dry-run'] }
};
const LATER = ['setup', 'doctor', 'keys', 'export', 'restore', 'inspect', 'ledger add', 'ledger amend'];

const HELP = (t) => `Integrity Tools ${VERSION}: a write-once forecast ledger and a data inspector.

${t.c('Usage:')} integrity <command> [options]

${t.c('Every day')}
  status                   Today: the answer so far, runs, spend, attention
  open [<page>]            Open the dashboard in your browser, on this computer
  runs [<run>]             Recent runs and spend, or one run’s log
  report                   Write the report for a week or any date range
  explore [<symbol>]       More views of the same pairs (not in the plan)

${t.c('Forecasts and results')}
  ledger list              Filter with --arm --status --label --subject --date
  ledger show <id>         One forecast or result: versions, data, scores
  ledger dispute <result>  Dispute a settled close (both arms at once)
  ledger settle <result>   Settle by hand with evidence (past due or disputed)
  ledger reject <result>   Reject a dispute: the settled close stands
  ledger close <result>    Close a result that will never come, unscored
  review <id>              Mark an attention item reviewed, with a note
                           (an ID, or kind@date for an item with several)

${t.c('Upkeep')}
  pause | resume           Stop or restart scheduled runs (records why)

${t.c('Options for every command')}
  --json             Machine-readable output
  --project <name>   Pick a project
  --demo [<name>]    Use made-up demo data; <name> is one of
                     ${wrap(demoScenarios().map((x) => x.id).join(', '), 78, 21)}
  --no-color         Plain text (or NO_COLOR=1)
  --help             Help for a command
  --version          Print the version

A ${t.c('result')} is one close, named SUBJECT@DATE: ${t.c('AVGO@2026-12-01')} is AVGO’s close on
Tue 1 Dec. Both arms’ forecasts settle on it. A forecast ID such as
F-20261130-A-AVGO also works wherever a result is asked for.

Still to come with the ledger: setup, doctor, keys, inspect, export, restore,
ledger add and ledger amend.`;

const COMMAND_HELP = {
  status: 'integrity status\n  The answer so far, today’s runs and spend, the chain check and what needs attention.',
  open: 'integrity open [<page>] [--port <n>] [--no-browser]\n  Starts the dashboard on 127.0.0.1 and opens it. <page> is a dashboard address such as\n  \'#/forecasts?label=LATE\'. The link carries a key for this session: don’t share it.\n  Press Ctrl+C to stop.',
  runs: 'integrity runs [<run>] [--since <date>] [--arm A|B]\n  Recent runs (the last 10 trading days unless --since), or one run’s log.',
  report: 'integrity report [--week <YYYY-Www> | --from <date> --to <date>] [--out <file>]\n  The report as Markdown, for the last full week unless you name one. Printed, or written\n  to --out. Add --json for the data behind it.',
  explore: 'integrity explore [<symbol>] [--by market|volatility|kind|weekday|event-risk] [--last <n>]\n  More views of the same pairs. Not in the plan, so none of it changes the answer.',
  'ledger list': 'integrity ledger list [--arm A|B] [--status open,settled,…] [--label LATE,…] [--subject SPY] [--date <date>]\n  Forecasts, newest first. Status: open, waiting, settled, disputed, closed.',
  'ledger show': 'integrity ledger show <forecast ID | SUBJECT@DATE>\n  One forecast (call, result, scores, data used, versions), or both arms’ forecasts on one result.',
  'ledger dispute': 'integrity ledger dispute <result> --reason "…" [--evidence <file or link>] [--proposed-close <price>]\n  Holds both arms’ forecasts out of every result until it’s settled or rejected.',
  'ledger settle': 'integrity ledger settle <result> --close <price> --evidence <file or link>\n  Settles a past-due result by hand, or a disputed one with the corrected close.',
  'ledger reject': 'integrity ledger reject <result> --reason "…" [--evidence <file or link>]\n  Rejects the open dispute: the settled close stands and both forecasts count again.',
  'ledger close': 'integrity ledger close <result> --reason "…"\n  Closes a result that will never come. Its forecasts stay counted as “closed, no result”, unscored.',
  review: 'integrity review <id | kind@date> --note "…"\n  Marks an attention item reviewed. Saved once; it can’t be changed.',
  pause: 'integrity pause --reason "…" [--scope all|arms|observer] [--until <date>]\n  Stops scheduled runs from the next one. --until resumes at 09:00 New York time that day.\n  The 17:00 settlement always runs.',
  resume: 'integrity resume [--reason "…"]\n  Restarts scheduled runs from the next one. Missed runs are never redone.'
};
const WRITE_FLAGS = '\n\nEvery save shows the exact record first and asks before saving. --dry-run shows it and saves\nnothing; --yes saves without asking (needed when there’s no terminal to ask in).';

// ---------------------------------------------------------------- shared helpers
const RESULT = /^([A-Za-z0-9.^_-]{1,20})@(\d{4}-\d{2}-\d{2})$/;
/** A result ID (SUBJECT@DATE, any letter case) or a forecast ID, as the snapshot names it. */
const findResult = (s, arg) => {
  const a = String(arg || '').trim();
  const m = RESULT.exec(a);
  const fs = m ? s.forecasts.filter((f) => f.outcome_id && f.outcome_id.toUpperCase() === `${m[1].toUpperCase()}@${m[2]}`) : (() => { const f = s.forecasts.find((x) => x.id.toUpperCase() === a.toUpperCase()); return f && f.outcome_id ? s.forecasts.filter((x) => x.outcome_id === f.outcome_id) : []; })();
  if (!fs.length) {
    const hint = m ? `Search with ${'integrity ledger list --subject ' + m[1].toUpperCase()}.` : 'A result looks like AVGO@2026-12-01; a forecast ID like F-20261130-A-AVGO.';
    throw new CliError('NOT_FOUND', `No result matches ${a || '(nothing given)'}. ${hint}`);
  }
  return { outcome_id: fs[0].outcome_id, forecasts: fs.slice().sort((p, q) => (p.arm < q.arm ? -1 : 1)) };
};
/** The ID nearest to a mistyped one (at most 2 characters different), or null. */
const closest = (word, ids) => {
  const dist = (a, b) => { let prev = Array.from({ length: b.length + 1 }, (_, i) => i); for (let i = 1; i <= a.length; i++) { const cur = [i]; for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = cur; } return prev[b.length]; };
  let best = null, bd = 3;
  for (const id of ids) { const d = dist(word, id.toUpperCase()); if (d < bd) { bd = d; best = id; } }
  return best;
};
const tzOf = (s) => (s.project && s.project.timezone) || (s.settings && s.settings.tz) || F.DEFAULT_TZ;

export const main = async (argv, io = {}) => {
  const stdout = io.stdout || process.stdout, stderr = io.stderr || process.stderr, stdin = io.stdin || process.stdin;
  const env = io.env || process.env;
  const lines = [];
  const out = (s = '') => { stdout.write(s + '\n'); };
  let t = painter(false);
  try {
    // The command is the first one or two words that aren't options.
    const words = argv.filter((a) => !a.startsWith('-'));
    const two = words.slice(0, 2).join(' ');
    const name = SPECS[two] || LATER.includes(two) ? two : words[0] || '';
    if (LATER.includes(name)) throw new CliError('NOT_READY', `\`integrity ${name}\` arrives with the Decision Ledger; it isn’t in this release yet.`);
    const spec = SPECS[name] || {};
    const merge = (k) => [...(GLOBAL[k] || []), ...(spec[k] || [])];
    const args = parse(argv, { values: merge('values'), booleans: merge('booleans'), optional: merge('optional') });
    const pos = args._.slice(name ? name.split(' ').length : 0);
    const flags = args.flags;
    t = painter(useColour(stdout, env, flags));
    if (flags.version) { out(VERSION); return 0; }
    if (!name || flags.help) {
      if (name && !SPECS[name]) throw new CliError('UNKNOWN_COMMAND', `There’s no command “${words.join(' ')}”. Run integrity --help for the list.`, 2);
      out(name ? COMMAND_HELP[name] + (spec.booleans && spec.booleans.includes('dry-run') ? WRITE_FLAGS : '') : HELP(t));
      return name || flags.help ? 0 : 2;
    }
    if (!SPECS[name]) throw new CliError('UNKNOWN_COMMAND', `There’s no command “${words.slice(0, 2).join(' ')}”. Run integrity --help for the list.`, 2);
    const backend = await openBackend({ demo: flags.demo });
    const ctx = { out, t, flags, pos, backend, project: flags.project, stdin, stderr, env, io, lines };
    return await COMMANDS[name](ctx);
  } catch (e) {
    if (e instanceof CliError) {
      stderr.write(`${t.r('✗')} ${wrap(e.message, 78, 2)}\n`);
      return e.exitCode;
    }
    stderr.write(`${t.r('✗')} Something went wrong: ${e && e.message ? e.message : e}\n`);
    if (env.INTEGRITY_DEBUG) stderr.write(String(e && e.stack) + '\n');
    return 1;
  }
};

const snapshot = async (ctx) => {
  const s = await ctx.backend.snapshot(ctx.project);
  if (ctx.project && s.project && s.project.id !== ctx.project) throw new CliError('NO_PROJECT', `There’s no project called “${ctx.project}”. Projects: ${(s.projects || []).map((p) => p.id).join(', ') || 'none'}.`, 2);
  return s;
};
const json = (ctx, x) => { ctx.out(JSON.stringify(x, null, 2)); return 0; };

// ---------------------------------------------------------------- status
const status = async (ctx) => {
  const s = await snapshot(ctx), { t, out } = ctx, tz = tzOf(s), zl = F.zoneLabel(tz);
  if (ctx.flags.json) return json(ctx, { project: s.project, now: s.now, stage: s.stage, verdict: s.stage ? F.verdict(s) : null, summary: s.summary, today: s.today, paused: s.paused, chain: s.chain, attention: s.attention });
  const when = `${F.localDay(s.now, false, tz)}, ${F.localTime(s.now, false, tz)} ${zl}`;
  if (!s.stage) { // a simple project: Owner forecasts only
    const sm = s.summary.simple || {};
    out(`${t.c(s.project.name)} · ${when}`);
    out(`  ${plural(sm.n, 'forecast')}, ${int(sm.settled)} settled. Average Brier ${brier(sm.brier)} (lower is better; 0.25 is a coin flip).`);
    out(`\nOpen the dashboard: ${t.c('integrity open')}`);
    return 0;
  }
  const v = F.verdict(s);
  out(`${t.c(s.project.name)} · ${when} · ${v.kicker.toLowerCase()}`);
  if (s.demo) out(t.y('Demo data: nothing here is real.'));
  out('');
  out(t.c(v.title));
  for (const para of [v.sub, v.look, v.plain.replace(/^In plain words: /, '').replace(/^./, (c) => c.toUpperCase())].filter(Boolean)) out('  ' + wrap(para, 78, 2));
  if (s.stage.day != null && s.stage.days) {
    const k = Math.max(0, Math.min(20, Math.round((s.stage.day / s.stage.days) * 20)));
    out(`  ${s.stage.day} of ${s.stage.days} trading days run  ${t.a('█'.repeat(k))}${t.d('░'.repeat(20 - k))}`);
  }
  if (s.paused) {
    out('');
    out(`${t.y('!')} ${wrap(`Scheduled runs are paused (${{ all: 'both arms and the observer', arms: 'both arms', observer: 'the observer' }[s.paused.scope] || s.paused.scope}) by ${s.paused.by} at ${F.localTime(s.paused.at, false, tz)} ${zl}${s.paused.until ? `, until ${F.localDay(s.paused.until, false, tz)} ${F.localTime(s.paused.until, false, tz)} ${zl}` : ''}: ${s.paused.reason}`, 78, 2)}`);
    out(`  Restart them with ${t.c('integrity resume')}.`);
  }
  const n = s.settings && s.settings.instruments ? s.settings.instruments.length : null;
  out('');
  out(t.c('Today'));
  if (!s.today.runs.length) out(`  ${s.today.trading ? 'No runs yet today.' : 'Not a trading day: no runs.'}`);
  for (const r of s.today.runs) {
    const ok = r.status === 'ok';
    const mark = ok ? t.g('✓') : r.status === 'failed' ? t.r('✗') : t.y('!');
    out(`  ${t.arm(r.arm)}   ${mark} saved ${r.saved}${n ? ` of ${n}` : ''}${r.finished_at ? `, finished ${F.localTime(r.finished_at, false, tz)} ${zl}` : ', still running'}   ${money(r.spend)} of ${money(r.cap)}`);
  }
  if (s.today.spend) out(`  ${pad('Spend', 11)}${money(s.today.spend.day)} of ${money(s.today.spend.cap_day)} day cap`);
  if (s.runs && s.runs.month && s.runs.month.label) out(`  ${pad(s.runs.month.label.split(' ')[0], 11)}${wrap(F.monthLine(s.runs.month).replace(/ · /g, '; '), 78, 13)}`);
  const open = s.forecasts.filter((f) => f.status === 'open').length;
  out(`  ${pad('Open', 11)}${plural(open, 'forecast')}${isNum(s.today.due_today) && open ? `: ${int(s.today.due_today)} settle after today’s close` : ''}`);
  if (s.chain) out(`  ${pad('Chain', 11)}${s.chain.ok ? `${t.g('✓')} passed` : `${t.r('✗')} failed: results are on hold`} at ${F.localTime(s.chain.checked_at, false, tz)} ${zl}, ${int(s.chain.records)} records`);
  if (s.today.next_run) out(`  ${pad('Next run', 11)}${F.localDay(s.today.next_run, false, tz)}, ${F.localTime(s.today.next_run, false, tz)} ${zl}`);
  out('');
  out(t.c(`Needs attention (${s.attention.length})`));
  if (!s.attention.length) out('  Nothing needs attention.');
  const SYM = { bad: t.r('✗'), warn: t.y('!'), info: t.bl('i') };
  for (const [lvl, label] of F.LEVELS) {
    const items = s.attention.filter((a) => a.level === lvl);
    if (!items.length) continue;
    out(`  ${t.c(label)}`);
    for (const a of items) out(`  ${SYM[lvl]} ${wrap(a.title, 78, 4)}\n      ${t.d(F.commandFor(a, s))}`);
  }
  if (s.attention.some((a) => a.reviewable)) {
    out(`  ${t.d('After looking into one: integrity review <id> --note "…"')}`);
    out(`  ${t.d('(for an item that covers several records, use kind@date, e.g. late@2026-12-03)')}`);
  }
  out('');
  out(`Open the dashboard: ${t.c('integrity open')}`);
  return 0;
};

// ---------------------------------------------------------------- runs
const RUN_WORD = { ok: ['g', '✓ Saved all'], failed: ['r', '✗ Failed'], cap: ['y', '! Cap'], partial: ['y', '! Partial'], running: ['bl', '◷ Running'] };
const runs = async (ctx) => {
  const s = await snapshot(ctx), { t, out, flags, pos } = ctx, tz = tzOf(s);
  const list = (s.runs && s.runs.list) || [];
  if (pos[0]) {
    const r = list.find((x) => x.id.toUpperCase() === pos[0].toUpperCase());
    if (!r) throw new CliError('NOT_FOUND', `No run has the ID ${pos[0]}. List them with integrity runs.`);
    if (flags.json) return json(ctx, r);
    const [col, word] = RUN_WORD[r.status] || ['d', r.status];
    out(`Arm ${r.arm} · ${F.day(r.date)} · ${t[col](word)}, saved ${r.saved}, spend ${money(r.spend)} of ${money(r.cap)}`);
    if (r.error) out('  ' + wrap(r.error, 78, 2));
    out(`  Model ${r.model}${r.instructions_fingerprint ? `, instructions ${short(r.instructions_fingerprint)}` : ''}${r.release ? `, release ${r.release}` : ''}`);
    for (const l of r.log || []) out('  ' + t.d(l.slice(0, 10)) + l.slice(10));
    if ((r.log || []).length) out(`  ${t.d('Times are UTC, as in the Actions log.')}`);
    return 0;
  }
  if (flags.arm && !['A', 'B'].includes(flags.arm.toUpperCase())) throw new CliError('BAD_ARM', '--arm is A or B.', 2);
  let rows = list.filter((r) => !flags.arm || r.arm === flags.arm.toUpperCase());
  if (flags.since) { const d = date(flags.since, 'since'); rows = rows.filter((r) => r.date >= d); } else { const days = [...new Set(rows.map((r) => r.date))].sort().reverse().slice(0, 10); rows = rows.filter((r) => days.includes(r.date)); }
  rows = rows.slice().sort((p, q) => (p.date === q.date ? (p.arm < q.arm ? -1 : 1) : p.date < q.date ? 1 : -1));
  if (flags.json) return json(ctx, rows);
  if (!rows.length) { out('No runs in that range.'); return 0; }
  out(table(['DAY', 'RUN', 'ARM', 'RESULT', 'SAVED', 'LATE', 'SPEND'], rows.map((r) => { const [col, word] = RUN_WORD[r.status] || ['d', r.status]; return [F.day(r.date), r.id, r.arm === 'A' ? t.a('A') : t.bl('B'), t[col](word), String(r.saved), String(r.late || 0), money(r.spend)]; }), [4, 5, 6]));
  if (s.runs.month && s.runs.month.label) out(`${s.runs.month.label}:\n  ${wrap(F.monthLine(s.runs.month).replace(/ · /g, '; '), 78, 2)}.`);
  return 0;
};

// ---------------------------------------------------------------- report
const isoWeekRange = (w) => {
  const m = /^(\d{4})-W(\d{2})$/.exec(String(w));
  if (!m || !F.prevWeek(w)) throw new CliError('BAD_WEEK', '--week needs an ISO week like 2026-W49.', 2);
  const jan4 = Date.UTC(+m[1], 0, 4), dow = (new Date(jan4).getUTCDay() + 6) % 7;
  const mon = new Date(jan4 + ((+m[2] - 1) * 7 - dow) * 86400000);
  const fri = new Date(mon.getTime() + 4 * 86400000);
  return { from: mon.toISOString().slice(0, 10), to: fri.toISOString().slice(0, 10) };
};
const weekOf = (ymd) => { const d = new Date(ymd + 'T12:00:00Z'); const thu = new Date(d.getTime() + (3 - ((d.getUTCDay() + 6) % 7)) * 86400000); const y = thu.getUTCFullYear(); return `${y}-W${String(1 + Math.floor((thu - Date.UTC(y, 0, 1)) / 86400000 / 7)).padStart(2, '0')}`; };
const report = async (ctx) => {
  const s = await snapshot(ctx), { t, out, flags } = ctx;
  if (!s.stage) throw new CliError('NO_REPORT', 'Reports are for experiment projects; this one has Owner forecasts only. See them with integrity ledger list.');
  let from, to, week = null;
  if (flags.week && (flags.from || flags.to)) throw new CliError('BAD_RANGE', 'Use --week or --from and --to, not both.', 2);
  if (flags.week) { week = flags.week; ({ from, to } = isoWeekRange(week)); } else if (flags.from || flags.to) {
    if (!flags.from || !flags.to) throw new CliError('BAD_RANGE', 'Give both --from and --to.', 2);
    from = date(flags.from, 'from'); to = date(flags.to, 'to');
    if (from > to) throw new CliError('BAD_RANGE', '--from must be on or before --to.', 2);
  } else { // the last full week before today
    const today = s.today.date;
    const lastWeek = F.prevWeek(weekOf(today));
    week = lastWeek; ({ from, to } = isoWeekRange(lastWeek));
  }
  const data = ctx.backend.reportData ? await ctx.backend.reportData({ project: ctx.project, from, to, week }) : F.reportDataFromSnapshot(s, { from, to, week });
  if (flags.json) return json(ctx, data);
  const md = F.renderReport(data);
  if (flags.out) {
    fs.mkdirSync(path.dirname(path.resolve(flags.out)), { recursive: true });
    fs.writeFileSync(flags.out, md);
    out(`${t.g('✓')} Wrote ${flags.out}${week ? ` (week ${week}, ${F.day(from)} to ${F.day(to)})` : ` (${F.day(from)} to ${F.day(to)})`}.`);
  } else ctx.io.stdout ? ctx.io.stdout.write(md) : process.stdout.write(md);
  return 0;
};

// ---------------------------------------------------------------- explore
const BY = ['market', 'volatility', 'kind', 'weekday', 'event-risk'];
const explore = async (ctx) => {
  const s = await snapshot(ctx), { t, out, flags, pos } = ctx, tz = tzOf(s);
  const x = s.explore;
  if (!x) throw new CliError('NO_EXPLORE', 'Explore is for experiment projects; this one has Owner forecasts only.');
  if (x.on_hold) throw new CliError('ON_HOLD', 'Explore is on hold while the chain check fails, like every result. Run integrity status for the details.');
  if (x.empty || !x.pairs) { out(`No settled ${x.scope === 'pilot' ? 'pilot' : 'main experiment'} pairs yet, so there’s nothing to explore.`); return 0; }
  const ivlT = (q) => (q.ci95 && q.days >= x.min_days ? `${sbrier(q.ci95[0])} to ${sbrier(q.ci95[1])}` : q.days < 2 ? 'needs 2+ days' : `too few days (${q.days})`);
  const scopeWord = x.scope === 'pilot' ? 'pilot' : 'main experiment';
  if (pos[0]) {
    const sym = pos[0].toUpperCase();
    const q = x.instruments.find((i) => i.subject.toUpperCase() === sym);
    if (!q) throw new CliError('NOT_FOUND', `${sym} has no ${scopeWord} pairs. Instruments with pairs: ${x.instruments.map((i) => i.subject).join(', ')}.`);
    const cells = x.grid.cells.filter((c) => c.subject === q.subject).sort((a, b) => (a.date < b.date ? 1 : -1));
    if (flags.json) return json(ctx, { instrument: q, cells });
    let last = cells.length;
    if (flags.last) { last = Number(flags.last); if (!Number.isInteger(last) || last < 1) throw new CliError('BAD_LAST', '--last needs a whole number above zero.', 2); }
    const byId = Object.fromEntries(s.forecasts.map((f) => [f.id, f]));
    out(`${q.subject}: ${plural(q.pairs, `${scopeWord} pair`)} on ${plural(q.days, 'day')}. One instrument is a small sample.`);
    out(`  Arm A ${brier(q.a_mean)}   Arm B ${brier(q.b_mean)}   A minus B ${sbrier(q.mean)}`);
    out(`  95% interval ${ivlT(q)}`);
    out(`  Arm A more accurate on ${plural(q.a_better, 'day')}, Arm B on ${plural(q.b_better, 'day')}${q.tied ? `, tied on ${plural(q.tied, 'day')}` : ''}.`);
    out('');
    const pr = (f) => (f ? `${padr(pct(f.p), 4)} ${pad(callText(f.call), 10)}` : pad('–', 16));
    out(`  ${pad('Day', 13)}${pad('Arm A', 16)}${pad('Arm B', 16)}${pad('Result', 19)}A minus B`);
    for (const c of cells.slice(0, last)) {
      const fa = byId[c.fa], fb = byId[c.fb], st = (fa || fb || {}).settlement;
      out(`  ${pad(F.day(c.date), 13)}${pr(fa)} ${pr(fb)} ${pad(st ? `${st.y ? 'Higher' : 'Not higher'} ${spct(st.actual_move)}` : '–', 19)}${padr(sbrier(c.diff), 9)}`);
    }
    if (cells.length > last) out(`  ${t.d(`# ${cells.length - last} more: drop --last, or add --json`)}`);
    return 0;
  }
  if (flags.json) return json(ctx, x);
  if (flags.by && !BY.includes(flags.by)) throw new CliError('BAD_BY', `--by is one of ${BY.join(', ')}.`, 2);
  const groups = flags.by ? x.conditions.filter((g) => g.key === flags.by) : x.conditions;
  out(`Explore: more views of the ${int(x.pairs)} ${scopeWord} pairs (${int(x.days)} days with pairs).`);
  out(`${t.y('!')} ${wrap(`Not in the plan, so none of this changes the answer. When the overall result is clear, most rows miss zero too; a lead is a row whose interval doesn’t reach the overall ${sbrier(x.overall.mean)}. With ${x.cuts} rows, the chance at least one looks different by luck is roughly ${pct(x.chance_any)} (a rough guide: the rows share pairs).`, 78, 2)}`);
  const cm = (text) => wrap(text, 78, 4).split('\n').map((l) => '  ' + t.d('# ' + l.trim())).join('\n');
  if (!flags.by) {
    const A = x.decomposition.A, B = x.decomposition.B, d = x.decomposition.diff;
    out('');
    out(`${pad(t.c('Where the difference comes from'), 40)}${t.armA()}    ${t.armB()}`);
    for (const [l, k] of [['Reliability (lower is better)', 'reliability'], ['Resolution (higher is better)', 'resolution'], ['Uncertainty (same outcomes)', 'uncertainty'], ['Left over from banding', 'within_band'], ['Brier score (lower is better)', 'brier']]) {
      const f = k === 'within_band' ? sbrier : brier;
      out(`  ${pad(l, 36)}${padr(f(A[k]), 9)}  ${padr(f(B[k]), 9)}`);
    }
    out(cm(`A minus B ${sbrier(d.total)}: reliability ${sbrier(d.reliability)}, resolution ${sbrier(d.resolution)}, banding ${sbrier(d.within_band)}`));
    out(cm(`Noisy: differences under about ${brier(x.decomposition.noise)} can be chance alone`));
    const o = x.agreement.opposite;
    out('');
    out(`${t.c('When they called opposite directions')} (${plural(o.n, 'pair')})`);
    out(`  ${o.n ? `Arm A right ${int(o.a_right)} times (${o.a_pct == null ? 'not known' : o.a_pct + '%'}), Arm B right ${int(o.b_right)} times (${o.b_pct == null ? 'not known' : o.b_pct + '%'})` : 'They never called opposite directions'}`);
  }
  out('');
  out(`${pad(t.c('By condition'), 34)}Pairs  Days A minus B  95% interval`);
  out(`  ${pad('All pairs (the overall line)', 32)}${padr(int(x.overall.pairs), 5)}${padr(int(x.overall.days), 6)}${padr(sbrier(x.overall.mean), 10)}  ${ivlT(x.overall)}`);
  for (const g of groups) {
    out(`  ${t.c(g.label)}`);
    if (g.note) out(cm(g.note + '.'));
    for (const q of g.rows) out(`    ${pad(q.label, 30)}${padr(int(q.pairs), 5)}${padr(int(q.days), 6)}${padr(sbrier(q.mean), 10)}  ${ivlT(q)}`);
  }
  out(cm(`Intervals allow for forecasts on the same day moving together; with under ${x.min_days} days, none is shown.`));
  if (!flags.by) {
    const cA = x.cost.find((q) => q.arm === 'A') || {}, cB = x.cost.find((q) => q.arm === 'B') || {};
    const perF = (q) => (q && isNum(q.per_forecast) ? `$${q.per_forecast.toFixed(3)}` : 'not known');
    out('');
    out(`${t.c('Cost per forecast saved')} (${scopeWord} runs, failed runs included)`);
    out(`  ${t.armA()} ${perF(cA)} (${int(cA.saved)} saved, ${int(cA.runs)} runs)   ${t.armB()} ${perF(cB)} (${int(cB.saved)} saved, ${int(cB.runs)} runs)`);
    out(cm(`Per forecast saved, not per pair: each arm saved more than the ${int(x.pairs)} pairs because some aren’t settled yet or aren’t counted. Model use only; not a judgement of value.`));
    out('');
    out(`${t.d('More:')} ${t.c('--by')} ${BY.join('|')} for one group,`);
    out(`      ${t.c('integrity explore <symbol>')} for one instrument, ${t.c('--json')} for everything.`);
    out(`      The dashboard’s Explore page has the charts: ${t.c("integrity open '#/explore'")}`);
  }
  void tz;
  return 0;
};

// ---------------------------------------------------------------- ledger list and show
const STATUS_WORD = { open: ['d', '◷ Open'], waiting: ['y', '! Waiting'], settled: ['g', '✓ Settled'], disputed: ['y', '⚑ Disputed'], closed: ['d', '– Closed'] };
const list = async (ctx) => {
  const s = await snapshot(ctx), { t, out, flags } = ctx;
  const csv = (v) => String(v).split(',').map((x) => x.trim()).filter(Boolean);
  if (flags.arm && !['A', 'B'].includes(flags.arm.toUpperCase())) throw new CliError('BAD_ARM', '--arm is A or B.', 2);
  const st = flags.status ? csv(flags.status).map((x) => x.toLowerCase()) : null;
  if (st && st.some((x) => !STATUS_WORD[x])) throw new CliError('BAD_STATUS', `--status takes ${Object.keys(STATUS_WORD).join(', ')}.`, 2);
  const lb = flags.label ? csv(flags.label).map((x) => x.toUpperCase()) : null;
  const subj = flags.subject ? csv(flags.subject).map((x) => x.toUpperCase()) : null;
  const d = flags.date ? date(flags.date, 'date') : null;
  const rows = s.forecasts.filter((f) => (!flags.arm || f.arm === flags.arm.toUpperCase()) && (!st || st.includes(f.status)) && (!lb || lb.some((l) => f.labels.includes(l))) && (!subj || subj.includes(String(f.subject).toUpperCase())) && (!d || f.date === d))
    .sort((p, q) => (p.date === q.date ? (String(p.subject) < String(q.subject) ? -1 : String(p.subject) > String(q.subject) ? 1 : p.arm < q.arm ? -1 : 1) : p.date < q.date ? 1 : -1));
  if (flags.json) return json(ctx, rows);
  if (!rows.length) { out('No forecasts match.'); return 0; }
  const labels = rows.some((f) => f.labels.length);
  out(table(['DAY', 'ID', 'ARM', 'CALL', 'P', 'STATUS', 'BRIER', ...(labels ? ['LABELS'] : [])], rows.map((f) => {
    const [col, word] = STATUS_WORD[f.status] || ['d', f.status];
    const score = f.scores ? brier(f.scores.brier) : f.held_score ? t.d(`(${brier(f.held_score.brier)})`) : t.d('–');
    return [F.day(f.date), f.id, f.arm ? (f.arm === 'A' ? t.a('A') : t.bl('B')) : '–', f.call ? callText(f.call) : '–', pct(f.p), t[col](word), score, ...(labels ? [t.d(f.labels.join(' '))] : [])];
  }), [4, 6]));
  out(`${plural(rows.length, 'forecast')}.${rows.some((f) => f.held_score) ? ' Held scores (in brackets) are left out of every result.' : ''}${rows.some((f) => f.status === 'closed') ? ' Closed means closed without a result.' : ''}`);
  return 0;
};
const ANSWER = { VERIFIED: ['g', '✓ VERIFIED'], CONFLICT: ['r', '✗ CONFLICT'], LIVE: ['bl', '◷ LIVE'], UNKNOWN: ['y', '? UNKNOWN'], ABSENT: ['y', '– ABSENT'], NOT_RECORDED: ['d', '– NOT RECORDED'] };
const show = async (ctx) => {
  const s = await snapshot(ctx), { t, out, flags, pos } = ctx, tz = tzOf(s), zl = F.zoneLabel(tz);
  if (!pos[0]) throw new CliError('NO_ID', 'Name a forecast or a result, for example integrity ledger show F-20261130-A-AVGO.', 2);
  let f = s.forecasts.find((x) => x.id.toUpperCase() === pos[0].toUpperCase());
  if (!f) {
    if (!RESULT.test(pos[0])) {
      const near = closest(pos[0].toUpperCase(), s.forecasts.map((x) => x.id));
      throw new CliError('NOT_FOUND', `No forecast has the ID ${pos[0]}.${near ? ` Did you mean ${near}?` : ''} Search with integrity ledger list.`);
    }
    const r = findResult(s, pos[0]);
    if (flags.json) return json(ctx, r);
    const st = r.forecasts[0].settlement;
    out(`${t.c(`${r.forecasts[0].subject} close on ${F.day(r.outcome_id.split('@')[1])}`)}${st ? ` · settled ${money(st.close)} (${spct(st.actual_move)}), ${st.y ? 'higher' : 'not higher'}` : ''}`);
    for (const x of r.forecasts) out(`  ${t.arm(x.arm)}  ${pad(x.id, 20)} ${pad(pct(x.p) + ' higher', 11)} ${(STATUS_WORD[x.status] || ['d', x.status])[1]}${x.scores ? `, Brier ${brier(x.scores.brier)}` : x.held_score ? `, Brier ${brier(x.held_score.brier)} (held)` : ''}`);
    out(`See one with ${t.c(`integrity ledger show ${r.forecasts[0].id}`)}.`);
    return 0;
  }
  if (flags.json) return json(ctx, f);
  const [col, word] = STATUS_WORD[f.status] || ['d', f.status];
  const conflicts = (f.data_used || []).filter((u) => u.answer === 'CONFLICT').length;
  out(`${t.c(`${f.subject}, ${F.day(f.date)}`)}  ·  ${t.arm(f.arm)}  ·  ${t[col](word)}${conflicts ? `  ·  ${t.r(`✗ ${plural(conflicts, 'data conflict')}`)}` : ''}${f.labels.length ? `  ·  ${f.labels.join(' ')}` : ''}`);
  const kv = (k, v) => out(`  ${pad(k, 16)}${v}`);
  if (f.question && f.question !== f.subject) kv('Question', f.question);
  if (f.call) kv('Call', `${callText(f.call)}, ${pct(f.p)} chance higher${isNum(f.move) ? `, predicted move ${spct(f.move)}` : ''}`); else kv('Chance', pct(f.p));
  if (isNum(f.ref_price)) kv('Reference', `${money(f.ref_price)}${f.capture_id ? ` from capture ${f.capture_id}` : ''} at ${F.localTime(f.ref_time, false, tz)} ${zl}`);
  kv('Saved', `${F.localDay(f.saved_at, false, tz)} ${F.localTime(f.saved_at, true, tz)} ${zl}${f.window_end ? (f.saved_at <= f.window_end ? `, inside the commit window (to ${F.localTime(f.window_end, false, tz)} ${zl})` : `, after the commit window (to ${F.localTime(f.window_end, false, tz)} ${zl})`) : ''}`);
  const st = f.settlement;
  if (st) {
    kv('Result', `${f.outcome_id ? f.outcome_id + ': ' : ''}${isNum(st.close) ? `closed ${money(st.close)} (${spct(st.actual_move)}), ` : ''}${st.y ? 'higher' : 'not higher'}`);
    kv('', `settled ${F.localDay(st.settled_at, false, tz)} ${F.localTime(st.settled_at, false, tz)} ${zl} by ${st.by}`);
  } else kv('Result', f.status === 'closed' && f.closure ? `closed without a result: ${f.closure.reason}` : `not yet: settles after the close on ${F.day(f.horizon_date)}`);
  if (f.dispute) kv('Dispute', `${f.dispute.id || ''} opened by ${f.dispute.by}: ${f.dispute.reason}${f.dispute.resolved_at ? ' (resolved)' : ''}`);
  const sc = f.scores || f.held_score;
  if (sc) {
    const beat = (b) => { const k = Number((b - sc.brier).toFixed(4)); return k === 0 ? 'level with it' : k > 0 ? `beat it by ${k.toFixed(4)}` : `behind by ${Math.abs(k).toFixed(4)}`; };
    kv('Brier', `${t.c(brier(sc.brier))}${f.scores ? '' : ' (held out while disputed)'}${isNum(sc.coin) ? `   coin flip ${brier(sc.coin)} (${beat(sc.coin)})` : ''}`);
    if (isNum(sc.history)) kv('', `         history   ${brier(sc.history)} (${beat(sc.history)})`);
    if (isNum(sc.options)) kv('', `         options   ${brier(sc.options)} (${beat(sc.options)})`);
    if (isNum(sc.move_err)) kv('Move error', `${F.signed(sc.move_err, 2)} points`);
  }
  kv('Versions', (f.versions || []).map((v) => `v${v.version} ${v.version === 1 ? 'original, counts' : v.late ? 'amended late' : 'amended'}`).join('; ') || 'v1 original, counts');
  (f.data_used || []).forEach((u, i) => { const [c2, w2] = ANSWER[u.answer] || ['d', u.answer || '']; kv(i ? '' : 'Data used', `${pad(t[c2](w2), 15)} ${pad(String(u.tool).replace(/^mingstreet__/, ''), 19)}${u.answer === 'CONFLICT' ? `cites ${u.cited}, saved ${u.served}` : u.cited}`); });
  if (f.fingerprint) kv('Fingerprint', short(f.fingerprint));
  out(`Open in the dashboard: ${t.c(`integrity open '#/forecast/${f.id}'`)}`);
  return 0;
};

// ---------------------------------------------------------------- writes
const ask = (ctx, q) => new Promise((resolve) => {
  const rl = readline.createInterface({ input: ctx.stdin, output: ctx.io.stdout || process.stdout, terminal: false });
  rl.question(q, (a) => { rl.close(); resolve(String(a || '').trim()); });
  rl.once('close', () => resolve(''));
});
const showValue = (v) => (v == null ? '–' : typeof v === 'object' ? JSON.stringify(v) : String(v));
/**
 * Preview, show the exact record, ask, save. The same server preview the dashboard
 * uses (core's ledger.prepare.X), so both say the same thing.
 */
const write = async (ctx, { path: p, body, intro, done }) => {
  const { t, out, flags } = ctx;
  const s = await snapshot(ctx);
  const pv = await ctx.backend.post(p, Object.assign({}, body, { rev: s.rev, preview: true, request_id: null }));
  if (!pv.ok) throw new CliError(pv.code || 'REFUSED', `${pv.error}${/Nothing was saved/.test(pv.error || '') ? '' : ' Nothing was saved.'}`);
  if (flags.json && flags['dry-run']) return json(ctx, pv);
  if (intro) for (const l of intro(pv, s)) out(l);
  out(flags['dry-run'] ? 'This record would be saved:' : 'This record will be saved:');
  const rec = pv.record || {};
  const keyW = Math.max(...Object.keys(rec).map((k) => k.length)) + 2;
  for (const [k, v] of Object.entries(rec)) if (v !== undefined) out(`  ${t.d(pad(k, keyW))}${wrap(showValue(v), 78, keyW + 2)}`);
  for (const w of pv.warnings || []) out(`${t.y('!')} ${wrap(w, 78, 2)}`);
  if (flags['dry-run']) { out(`${t.d('--dry-run:')} nothing was saved.`); return 0; }
  if (!flags.yes) {
    if (!ctx.stdin.isTTY) throw new CliError('NEEDS_YES', 'There’s no terminal to ask in, so nothing was saved. Add --yes to save without asking, or --dry-run to only look.', 2);
    const a = await ask(ctx, 'Save it? [y/N] ');
    if (!/^y(es)?$/i.test(a)) { out('Not saved.'); return 1; }
  }
  const res = await ctx.backend.post(p, Object.assign({}, body, { rev: s.rev, preview: false, request_id: `cli-${crypto.randomBytes(6).toString('hex')}` }));
  if (!res.ok) throw new CliError(res.code || 'REFUSED', `${res.error}${/Nothing was saved/.test(res.error || '') ? '' : ' Nothing was saved.'}`);
  if (flags.json) return json(ctx, res);
  out(`${t.g('✓')} ${done(res, s)}`);
  return 0;
};
const need = (v, flag, why) => { if (!String(v || '').trim()) throw new CliError('MISSING', `${flag} is required: ${why}`, 2); return String(v).trim(); };

const dispute = async (ctx) => {
  const s = await snapshot(ctx), r = findResult(s, ctx.pos[0]), { t, flags } = ctx;
  const body = { outcome_id: r.outcome_id, reason: need(flags.reason, '--reason', 'say why the settled close is wrong.'), evidence: flags.evidence || null };
  if (flags['proposed-close'] != null) { const v = Number(flags['proposed-close']); if (!isNum(v) || v <= 0) throw new CliError('BAD_VALUE', '--proposed-close needs a price above zero.', 2); body.proposed_close = v; }
  return write(ctx, {
    path: '/api/disputes', body,
    intro: () => [`${t.c(`${r.forecasts[0].subject} close on ${F.day(r.outcome_id.split('@')[1])}`)}: disputing it holds ${r.forecasts.map((f) => f.id).join(' and ')} out of every result until it’s settled or rejected.`],
    done: () => `Saved the dispute on ${r.outcome_id}. Settle it with integrity ledger settle ${r.outcome_id} --close <price> --evidence <file>, or keep the close with integrity ledger reject ${r.outcome_id} --reason "…".`
  });
};
const settle = async (ctx) => {
  const s = await snapshot(ctx), r = findResult(s, ctx.pos[0]), { t, flags } = ctx;
  const close = Number(need(flags.close, '--close', 'the closing price, as a number.'));
  if (!isNum(close) || close <= 0) throw new CliError('BAD_VALUE', '--close needs a price above zero.', 2);
  return write(ctx, {
    path: '/api/settlements', body: { outcome_id: r.outcome_id, close, evidence: need(flags.evidence, '--evidence', 'say where the close comes from (a file in the data repository, or a link).') },
    intro: (pv) => [`${t.c(`${r.forecasts[0].subject} close on ${F.day(r.outcome_id.split('@')[1])}`)}${r.forecasts[0].status === 'disputed' ? ' · disputed' : ''}`, ...(pv.effects || []).map((e) => `  ${t.arm(e.arm)}  ${pct(e.p)} higher   Brier ${e.before ? brier(e.before.brier) : 'none yet'} → ${t.c(brier(e.after.brier))}${e.before && e.before.y !== e.after.y ? t.y('  (outcome flips)') : ''}`)],
    done: () => `Saved. ${r.outcome_id} is settled at ${money(close)}${r.forecasts[0].status === 'disputed' ? '; the dispute is resolved and both forecasts are scored again' : ''}.`
  });
};
const reject = async (ctx) => {
  const s = await snapshot(ctx), r = findResult(s, ctx.pos[0]), { t, flags } = ctx;
  return write(ctx, {
    path: '/api/disputes/reject', body: { outcome_id: r.outcome_id, reason: need(flags.reason, '--reason', 'say why the settled close is right.'), evidence: flags.evidence || null },
    intro: () => [`${t.c(`${r.forecasts[0].subject} close on ${F.day(r.outcome_id.split('@')[1])}`)}: rejecting keeps the settled close, and both forecasts count again as they are.`],
    done: () => `Saved. The dispute on ${r.outcome_id} is rejected and the settled close stands.`
  });
};
const closeResult = async (ctx) => {
  const s = await snapshot(ctx), r = findResult(s, ctx.pos[0]), { t, flags } = ctx;
  return write(ctx, {
    path: '/api/closures', body: { outcome_id: r.outcome_id, reason: need(flags.reason, '--reason', 'say why the result will never come.') },
    intro: () => [`${t.c(`${r.forecasts[0].subject} close on ${F.day(r.outcome_id.split('@')[1])}`)}: it closes ${r.forecasts.map((f) => f.id).join(' and ')}.`, `${t.y('!')} Closing can’t be undone. Both forecasts stay in every count as “closed, no result”, unscored.`],
    done: () => `Saved. ${r.outcome_id} is closed without a result.`
  });
};
const review = async (ctx) => {
  const s = await snapshot(ctx), { flags, pos } = ctx;
  const arg = need(pos[0], '<id>', 'name the item, by its record ID or kind@date (see integrity status).');
  const items = s.attention.filter((a) => a.reviewable);
  const a = items.find((x) => String(F.reviewArg(x)).toUpperCase() === arg.toUpperCase());
  if (!a) throw new CliError('NOT_FOUND', `Nothing that needs a review matches ${arg}.${items.length ? ` These do: ${items.map(F.reviewArg).join(', ')}.` : ' Nothing needs a review right now.'}`);
  return write(ctx, {
    path: '/api/reviews', body: { target: a.target, kind: a.review_kind, note: need(flags.note, '--note', 'say what you checked; it’s recorded.') },
    intro: () => [`${ctx.t.c(a.title)} ${ctx.t.d(`(${a.review_kind.replace(/_/g, ' ')})`)}`],
    done: () => 'Saved. It leaves the attention list; the weekly report lists it under “Reviewed”, with your note.'
  });
};
const pause = async (ctx) => {
  const s = await snapshot(ctx), { flags } = ctx;
  const scope = flags.scope || 'all';
  if (!['all', 'arms', 'observer'].includes(scope)) throw new CliError('BAD_SCOPE', '--scope is all, arms or observer.', 2);
  let until = null;
  if (flags.until) {
    const d = date(flags.until, 'until');
    // 09:00 in the project's zone on that day, as an exact time.
    const tz = tzOf(s), guess = Date.parse(d + 'T14:00:00Z');
    const hourThere = Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(new Date(guess)));
    until = new Date(guess - (hourThere - 9) * 3600e3).toISOString().replace(/\.\d+Z$/, 'Z');
  }
  return write(ctx, {
    path: '/api/pause', body: { reason: need(flags.reason, '--reason', 'it’s recorded with the pause.'), scope, until },
    intro: (pv) => {
      const e = pv.estimate;
      if (!e) return [];
      const lines = [];
      if (until) lines.push(`Missed, and never redone: ${e.arm_days.length || e.observer_runs ? [e.arm_days.length ? `${plural(e.arm_days.length, 'trading day')} of forecast runs (${int(e.forecasts)} forecasts)` : '', e.observer_runs ? plural(e.observer_runs, 'observer run') : ''].filter(Boolean).join(' and ') : 'nothing'}.`);
      else lines.push(`Each trading day while paused misses ${[e.per_day.forecasts ? `${e.per_day.forecasts} forecasts` : '', e.per_day.observer_runs ? `${e.per_day.observer_runs} observer runs` : ''].filter(Boolean).join(' and ')}; they’re never redone.`);
      if (e.crosses_main_start) lines.push(`${ctx.t.y('!')} This runs past the start of the main experiment; its first days would be missing.`);
      lines.push('The 17:00 settlement still runs, so forecasts already saved still settle.');
      return lines.map((l) => wrap(l, 78, 2));
    },
    done: () => `Paused${until ? ` until ${F.localDay(until, false, tzOf(s))} 09:00 ${F.zoneLabel(tzOf(s))}` : ''}. Restart with integrity resume.`
  });
};
const resume = async (ctx) => write(ctx, {
  path: '/api/resume', body: { reason: ctx.flags.reason || null },
  done: () => 'Resumed from the next scheduled run. Runs missed while paused stay missing.'
});

// ---------------------------------------------------------------- open
/** Open a link in the default browser, without a shell (the link is never parsed as a command). */
export const openBrowser = (url, platform = process.platform) => {
  const [cmd, args] = platform === 'darwin' ? ['open', [url]] : platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  return new Promise((resolve) => {
    try {
      const c = spawn(cmd, args, { stdio: 'ignore', detached: true });
      c.on('error', () => resolve(false));
      c.on('spawn', () => { c.unref(); resolve(true); });
    } catch (e) { resolve(false); }
  });
};
const open = async (ctx) => {
  const { t, out, flags, pos } = ctx;
  const s = await snapshot(ctx); // fail early, before a server starts, if there's nothing to show
  let port = 0;
  if (flags.port != null) { port = Number(flags.port); if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new CliError('BAD_PORT', '--port needs a number from 1024 to 65535.', 2); }
  const page = pos[0] ? String(pos[0]) : '';
  if (page && !/^#?\/[\w\-/@.%?=&,]*$/.test(page)) throw new CliError('BAD_PAGE', 'The page is a dashboard address such as \'#/forecasts?label=LATE\'.', 2);
  let srv;
  try { srv = await startServer({ backend: ctx.backend, port, log: (m) => ctx.stderr.write(m + '\n') }); } catch (e) {
    if (e && e.code === 'EADDRINUSE') throw new CliError('PORT_IN_USE', `Port ${port} is in use. Pick another with --port, or leave it out for a free one.`);
    throw e;
  }
  const url = srv.url(page);
  out(`Dashboard running at ${t.u(srv.origin)} (this computer only).`);
  if (ctx.backend.demo) out(`${t.y('!')} Demo data (${ctx.backend.scenario}): nothing here is real, and saves last only until this stops.`);
  else if (s.chain) out(`Reading ${s.project.data_repo || 'the data repository'} (${int(s.chain.records)} records).`);
  const opened = !flags['no-browser'] && !(ctx.io.openBrowser === false) && await (ctx.io.openBrowser || openBrowser)(url);
  out(opened ? 'Opened it in your browser. The link carries a key for this session: don’t share it.' : `Open this link in your browser (it carries a key for this session: don’t share it):\n  ${url}`);
  out('Press Ctrl+C to stop.');
  if (ctx.io.onServer) { await ctx.io.onServer(srv, url); await srv.close(); return 0; }
  await new Promise((resolve) => { const stop = () => { process.off('SIGINT', stop); process.off('SIGTERM', stop); resolve(); }; process.on('SIGINT', stop); process.on('SIGTERM', stop); });
  await srv.close();
  out('Stopped.');
  return 0;
};

const COMMANDS = { status, open, runs, report, explore, 'ledger list': list, 'ledger show': show, 'ledger dispute': dispute, 'ledger settle': settle, 'ledger reject': reject, 'ledger close': closeResult, review, pause, resume };
