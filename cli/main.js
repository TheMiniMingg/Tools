// The `integrity` command line. Every number it prints comes from the backend's
// snapshot (core computes them); this file only picks and formats.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as F from '../core/ledger/report-format.js';
import { CliError, openBackend, openDataStore, loadFormats, demoScenarios } from './lib/backend.js';
import { parse, words as commandWords, date, decimal } from './lib/args.js';
import { painter, useColour, pad, padr, wrap, table, clean, cleanDeep } from './lib/term.js';
import { startServer, DEFAULT_PORT } from '../dashboard/server.js';

const { brier, sbrier, pct, spct, money, int, plural, callText, short, isNum } = F;
const here = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8')).version;

const isScenario = (w) => demoScenarios().some((x) => x.id === w);
const GLOBAL = { values: ['project', 'data'], booleans: ['json', 'no-color', 'help', 'version'], optional: { demo: isScenario } };
const SPECS = {
  status: {},
  open: { values: ['port'], booleans: ['no-browser'] },
  runs: { values: ['since', 'arm'] },
  report: { values: ['from', 'to', 'week', 'out'] },
  explore: { values: ['by', 'last'] },
  'ledger list': { values: ['arm', 'status', 'label', 'subject', 'date'] },
  'ledger show': {},
  'ledger dispute': { values: ['reason', 'evidence', 'proposed-close', 'request-id'], booleans: ['yes', 'dry-run', 'accept-warnings'] },
  'ledger settle': { values: ['close', 'evidence', 'request-id'], booleans: ['yes', 'dry-run', 'accept-warnings'] },
  'ledger reject': { values: ['reason', 'evidence', 'request-id'], booleans: ['yes', 'dry-run', 'accept-warnings'] },
  'ledger close': { values: ['reason', 'request-id'], booleans: ['yes', 'dry-run', 'accept-warnings'] },
  review: { values: ['note', 'request-id'], booleans: ['yes', 'dry-run', 'accept-warnings'] },
  pause: { values: ['reason', 'scope', 'until', 'request-id'], booleans: ['yes', 'dry-run', 'accept-warnings'] },
  resume: { values: ['reason', 'request-id'], booleans: ['yes', 'dry-run', 'accept-warnings'] },
  export: { values: ['out', 'streams', 'missing-blob-ok'] },
  restore: { values: ['anchors', 'missing-blob-ok'], booleans: ['no-anchors', 'yes', 'dry-run'] }
};
/** Commands that work on the data repository's store itself, not on the dashboard backend. */
const STORE_COMMANDS = ['export', 'restore'];
const LATER = ['setup', 'doctor', 'keys', 'inspect', 'ledger add', 'ledger amend'];
/** Commands that take no positional words. */
const NO_POSITIONALS = ['status', 'report', 'ledger list', 'pause', 'resume', 'export'];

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
  export                   Save every record and blob to one checked file
  restore <file>           Check an export, then restore it into an empty
                           data repository (--dry-run only checks it)

${t.c('Every save')} shows the exact record and asks first. --dry-run only shows it;
--yes saves without asking (add --accept-warnings if the preview warns).

${t.c('Options for every command')}
  --json             Machine-readable output
  --project <name>   Pick a project
  --data <folder>    The data repository (else INTEGRITY_DATA, else this folder)
  --demo [<name>]    Use made-up demo data; <name> is one of
                     ${wrap(demoScenarios().map((x) => x.id).join(', '), 78, 21)}
                     (each command starts the demo afresh)
  --no-color         Plain text (or NO_COLOR=1)
  --help             Help for a command
  --version          Print the version

A ${t.c('result')} is one close, named SUBJECT@DATE: ${t.c('AVGO@2026-12-01')} is AVGO’s close on
Tue 1 Dec. Both arms’ forecasts settle on it. A forecast ID such as
F-20261130-A-AVGO also works wherever a result is asked for.

Still to come: setup, doctor, keys, inspect, ledger add and ledger amend.`;

const COMMAND_HELP = {
  status: ['integrity status', 'The answer so far, today’s runs and spend, the chain check and what needs attention.'],
  open: ['integrity open [<page>] [--port <n>] [--no-browser]', `Starts the dashboard on 127.0.0.1 (port ${DEFAULT_PORT}, or a free one if that’s taken) and opens it. <page> is a dashboard address such as '#/forecasts?label=LATE'. The link carries a key for this session: don’t share it. Press Ctrl+C to stop.`],
  runs: ['integrity runs [<run>] [--since <date>] [--arm A|B]', 'Recent runs (the last 10 days with runs, unless --since), or one run’s log.'],
  report: ['integrity report [--week <YYYY-Www> | --from <date> --to <date>] [--out <file>]', 'The report as Markdown, for the last full week unless you name one. Printed, or written to --out. Add --json for the data behind it (written to --out too, if given).'],
  explore: ['integrity explore [<symbol>] [--by <group>] [--last <n>]', 'More views of the same pairs. Not in the plan, so none of it changes the answer. --by is market, volatility, kind, weekday or event-risk; --last shows that many days for one <symbol>.'],
  'ledger list': ['integrity ledger list [--arm A|B] [--status <s>,…] [--label <l>,…] [--subject <symbol>] [--date <date>]', 'Forecasts, newest first. Status: open, waiting, settled, disputed, closed. Labels: LATE, ARM_CONTAMINATED, AMENDED, AMENDED_LATE, REVISED.'],
  'ledger show': ['integrity ledger show <forecast ID | SUBJECT@DATE>', 'One forecast (call, result, scores, data used, versions), or both arms’ forecasts on one result.'],
  'ledger dispute': ['integrity ledger dispute <result> --reason "…" [--evidence <file or link>] [--proposed-close <price>]', 'Holds both arms’ forecasts out of every result until it’s settled or rejected.'],
  'ledger settle': ['integrity ledger settle <result> --close <price> --evidence <file or link>', 'Settles a past-due result by hand, or a disputed one with the corrected close.'],
  'ledger reject': ['integrity ledger reject <result> --reason "…" [--evidence <file or link>]', 'Rejects the open dispute: the settled close stands and both forecasts count again.'],
  'ledger close': ['integrity ledger close <result> --reason "…"', 'Closes a result that will never come. Its forecasts stay counted as “closed, no result”, unscored.'],
  review: ['integrity review <id | kind@date> --note "…"', 'Marks an attention item reviewed. Saved once; it can’t be changed. `integrity status` shows what to pass for each item.'],
  pause: ['integrity pause --reason "…" [--scope all|arms|observer] [--until <date>]', 'Stops scheduled runs from the next one. --until resumes at 09:00 that day, in the project’s time zone. The daily settlement always runs.'],
  resume: ['integrity resume [--reason "…"]', 'Restarts scheduled runs from the next one. Missed runs are never redone.'],
  export: ['integrity export [--out <file>] [--streams <name>,…] [--missing-blob-ok <fingerprint>,…]', 'Saves every record of every stream, and every blob they name, to one file of checked JSON lines (or only the --streams named). Save it outside the data repository; the default name is integrity-export-<project>-<date>.jsonl in this folder. A git checkout is fetched first, and records not yet pushed are refused (with INTEGRITY_OFFLINE=1 nothing is fetched, so the export holds only what this copy has). Save a copy of the anchors file beside it, as it is now: restore checks the export against that copy. Prefer the whole store: --streams is for a store too big for one file, and each part is then checked only against its own streams’ anchors. Nothing in the data repository changes.'],
  restore: ['integrity restore <file> (--anchors <anchors file> | --no-anchors) [--dry-run] [--yes] [--missing-blob-ok <fingerprint>,…]', 'Checks the whole export first: every fingerprint and chain link, every blob, and that every record the anchors file says was checked is in it unchanged (that is what shows it wasn’t forged; records past the anchors are checked for damage only, and it says so). Then restores it into the data repository, which must be empty (or hold a restore of this same export that stopped part way: running it again resumes). --dry-run only checks, and needs no data repository. Pass the copy of the anchors file saved with the export (or an older one): a newer anchors file refuses an older export. --no-anchors checks for damage only: use it only if there has never been an anchors file. Into a git checkout, restore needs GitHub: it is refused there with INTEGRITY_OFFLINE=1.']
};
const WRITE_FLAGS = 'Every save shows the exact record first and asks before saving. --dry-run shows it and saves nothing; --yes saves without asking (needed when there’s no terminal to ask in), unless the preview has a warning: then add --accept-warnings too. If a save may or may not have gone through, the command prints itself again with --request-id: running that is safe, because the same request is never saved twice.';
const helpFor = (name) => { const [usage, text] = COMMAND_HELP[name]; return [wrap(usage, 78, 4), '', '  ' + wrap(text, 78, 2), ...(SPECS[name].booleans || []).includes('accept-warnings') ? ['', '  ' + wrap(WRITE_FLAGS, 78, 2)] : []].join('\n'); }; // restore has --dry-run but no record preview
const LEDGER_HELP = `integrity ledger <list | show | dispute | settle | reject | close> …\n\n  Run integrity ledger <command> --help for one of them.`;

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
/** A sentence from core for the terminal: Markdown code marks dropped. */
const plainText = (x) => String(x || '').replace(/`/g, '');
/**
 * A command too long for the line, broken with a trailing backslash so it still pastes as one
 * command; never broken inside quotes. `indent` is where the first line starts.
 */
export const cmdWrap = (cmd, indent = 0, cols = 80) => {
  if (indent + cmd.length <= cols) return cmd;
  // Words split on spaces outside balanced quotes; a lone quote character stays part of its word.
  const words = cmd.match(/(?:"[^"]*"|'[^']*'|[^\s"']+|["'])+/g) || [cmd];
  const lines = []; let cur = '';
  for (const w of words) {
    const room = cols - (lines.length ? indent + 2 : indent) - 2; // leave space for " \"
    if (cur && (cur + ' ' + w).length > room) { lines.push(cur); cur = w; } else cur = cur ? cur + ' ' + w : w;
  }
  lines.push(cur);
  return lines.join(' \\\n' + ' '.repeat(indent + 2));
};
/** A suggested command with the same --project and --demo as this one, so it can be pasted as is. */
const again = (ctx, cmd) => {
  if (!/^integrity /.test(cmd)) return cmd;
  const q = (v) => (/^[\w@%+=:,./-]+$/.test(v) ? v : `'${String(v).replace(/'/g, `'\\''`)}'`);
  const extra = `${ctx.flags.data ? ` --data ${q(ctx.flags.data)}` : ''}${ctx.project ? ` --project ${ctx.project}` : ''}${ctx.flags.demo ? (ctx.flags.demo === true ? ' --demo' : ` --demo ${ctx.flags.demo}`) : ''}`;
  return cmd + extra;
};
const tzOf = (s) => (s.project && s.project.timezone) || (s.settings && s.settings.tz) || F.DEFAULT_TZ;

export const main = async (argv, io = {}) => {
  const stdout = io.stdout || process.stdout, stderr = io.stderr || process.stderr, stdin = io.stdin || process.stdin;
  const env = io.env || process.env;
  const lines = [];
  const out = (s = '') => { stdout.write(s + '\n'); };
  let t = painter(false);
  try {
    // The command is the first one or two words that aren't options or option values.
    const allValues = [...new Set([...GLOBAL.values, ...Object.values(SPECS).flatMap((x) => x.values || [])])];
    const ws = commandWords(argv, { values: allValues, optional: GLOBAL.optional });
    const two = ws.slice(0, 2).join(' ');
    const name = SPECS[two] || LATER.includes(two) ? two : ws[0] || '';
    if (LATER.includes(name)) throw new CliError('NOT_READY', `\`integrity ${name}\` isn’t in this release yet; it comes in a later one.`);
    const spec = SPECS[name] || {};
    const merge = (k) => [...(GLOBAL[k] || []), ...(spec[k] || [])];
    const args = parse(argv, { values: merge('values'), booleans: merge('booleans'), optional: GLOBAL.optional });
    const pos = args._.slice(name ? name.split(' ').length : 0);
    const flags = args.flags;
    t = painter(useColour(stdout, env, flags));
    if (flags.version) { out(VERSION); return 0; }
    if (name === 'ledger') {
      if (flags.help && !ws[1]) { out(LEDGER_HELP); return 0; }
      if (ws[1]) stderr.write(`${t.r('✗')} There’s no command “ledger ${ws[1]}”.\n`);
      stderr.write(LEDGER_HELP + '\n');
      return 2;
    }
    if (!name || flags.help) {
      if (name && !SPECS[name]) throw new CliError('UNKNOWN_COMMAND', `There’s no command “${ws.slice(0, 2).join(' ')}”. Run integrity --help for the list.`, 2);
      const help = name ? helpFor(name) : HELP(t);
      if (!name && !flags.help) { stderr.write(help + '\n'); return 2; }
      out(help);
      return 0;
    }
    if (!SPECS[name]) throw new CliError('UNKNOWN_COMMAND', `There’s no command “${ws.slice(0, 2).join(' ')}”. Run integrity --help for the list.`, 2);
    const di = argv.indexOf('--demo');
    if (NO_POSITIONALS.includes(name) && di >= 0 && argv[di + 1] && pos.includes(argv[di + 1])) throw new CliError('BAD_SCENARIO', `There’s no demo scenario “${argv[di + 1]}”. Scenarios: ${demoScenarios().map((x) => x.id).join(', ')}.`, 2);
    if (NO_POSITIONALS.includes(name) && pos.length) throw new CliError('EXTRA_WORDS', `\`integrity ${name}\` doesn’t take “${pos.join(' ')}”. Run integrity ${name} --help.`, 2);
    const storeCommand = STORE_COMMANDS.includes(name);
    if (storeCommand && flags.demo) throw new CliError('DEMO_ONLY', `\`integrity ${name}\` works on a real data repository; the demo has no records to ${name === 'export' ? 'export' : 'restore into'}.`, 2);
    const backend = storeCommand ? null : io.backend || await openBackend({ demo: flags.demo, data: flags.data, env, cwd: io.cwd || process.cwd() }); // io.backend: a backend given by the caller (tests, scripts)
    // Export and restore open only the store, and only when they need it (restore --dry-run never does).
    const openStore = (o = {}) => (io.openDataStore || openDataStore)({ data: flags.data, env, cwd: io.cwd || process.cwd(), anchors: o.anchors || null });
    const ctx = { argv, openStore, out, t, flags, pos, backend, project: flags.project, stdin, stderr, env, io, lines, writing: (spec.booleans || []).includes('dry-run') };
    const code = await COMMANDS[name](ctx);
    if (flags.demo && !flags.json && !['status', 'report', 'open'].includes(name)) stderr.write(t.y('Demo data: nothing here is real.') + '\n');
    return code;
  } catch (e) {
    if (e instanceof CliError) {
      stderr.write(`${t.r('✗')} ${wrap(clean(e.message), 78, 2)}\n`);
      if ((argv.includes('--demo') || argv.some((a) => a.startsWith('--demo=') || a.startsWith('--project'))) && /integrity /.test(e.message)) stderr.write(`  ${wrap('Add the same --demo and --project to the command above.', 78, 2)}\n`);
      return e.exitCode;
    }
    stderr.write(`${t.r('✗')} Something went wrong: ${e && e.message ? e.message : e}\n`);
    if (env.INTEGRITY_DEBUG) stderr.write(String(e && e.stack) + '\n');
    return 1;
  }
};

const snapshot = async (ctx) => {
  const raw = await ctx.backend.snapshot(ctx.project);
  const held = F.holdView(raw); // while the chain check fails, no score of any kind is shown
  const s = ctx.flags.json && !ctx.writing ? held : cleanDeep(held); // --json on a read prints the data as it is
  if (ctx.project && s.project && s.project.id !== ctx.project) throw new CliError('NO_PROJECT', `There’s no project called “${ctx.project}”. Projects: ${(s.projects || []).map((p) => p.id).join(', ') || 'none'}.`, 2);
  // A store with a record that can't be read gives only the chain problem: only status shows it.
  if (s.broken === 'calendar' && !ctx.allowBroken) throw new CliError('NO_CALENDAR', `${calendarWhy(s)} Nothing else can be shown until it does. Run ${again(ctx, 'integrity status')} for what to do.`);
  if (s.broken && !ctx.allowBroken) throw new CliError('BROKEN', `The records can’t be read, so there’s nothing to show: ${brokenWhy(s)} Run ${again(ctx, 'integrity status')} for what to do.`);
  return s;
};
const brokenWhy = (s) => { const p = s.chain && s.chain.problems && s.chain.problems[0]; return p ? `${p.stream ? `${p.stream} record ${p.seq} is ${p.kind}` : p.kind}${p.detail ? ` (${String(p.detail).replace(/[.\s]+$/, '')})` : ''}.` : 'the chain check failed.'; };
// The trading calendar ends before today (core's broken: 'calendar'): the records are fine, the dates can't be worked out.
const calendarWhy = (s) => { const p = s.chain && s.chain.problems && s.chain.problems[0]; return `The trading calendar doesn’t cover today${p && p.detail ? ` (${String(p.detail).replace(/[.\s]+$/, '')})` : ''}.`; };
const json = (ctx, x) => { ctx.out(JSON.stringify(x, null, 2)); return 0; };

// ---------------------------------------------------------------- status
const status = async (ctx) => {
  const s = await snapshot(Object.assign(ctx, { allowBroken: true })), { t, out } = ctx, tz = tzOf(s);
  if (s.broken) {
    if (ctx.flags.json) return json(ctx, { project: s.project, demo: !!s.demo, now: s.now, broken: s.broken, chain: s.chain, attention: s.attention });
    out(`${t.c(s.project ? s.project.name : 'Integrity Tools')} · ${F.localDay(s.now || s.generated_at, false, tz)}, ${F.localTime(s.now || s.generated_at, false, tz)} ${F.zoneLabel(tz, s.now || s.generated_at)}`);
    if (s.broken === 'calendar') {
      out(`${t.r('✗')} ${wrap(`${calendarWhy(s)} No dates can be worked out, so nothing else is shown. The records themselves are fine. Add the new year’s holidays and early closes to the project’s trading calendar, then run this again.`, 78, 2)}`);
      return 1;
    }
    out(`${t.r('✗')} ${wrap(`The records can’t be read, so nothing else is shown: ${brokenWhy(s)} Runs keep saving. See what’s wrong and how to restore:`, 78, 2)}`);
    out(`    ${t.c(cmdWrap(again(ctx, "integrity open '#/recovery'"), 4))}`);
    return 1;
  }
  const hold = !!(s.summary && s.summary.on_hold);
  if (ctx.flags.json) return json(ctx, { project: s.project, demo: !!s.demo, now: s.now, stage: s.stage, verdict: s.stage ? F.verdict(s) : null, summary: hold ? Object.assign({}, s.summary, { diff: null, pilot: null, byArm: null }) : s.summary, today: s.today, paused: s.paused, chain: s.chain, attention: s.attention });
  const when = `${F.localDay(s.now, false, tz)}, ${F.localTime(s.now, false, tz)} ${F.zoneLabel(tz, s.now)}`;
  if (!s.stage) { // a simple project: Owner forecasts only
    const sm = s.summary.simple || {};
    out(`${t.c(s.project.name)} · ${when}`);
    if (s.demo) out(t.y('Demo data: nothing here is real.'));
    if (s.held) { out(`${t.r('✗')} ${wrap('The chain check failed, so results are on hold: a record may be missing. See what’s wrong with:', 78, 2)}`); out(`    ${t.c(cmdWrap(again(ctx, "integrity open '#/recovery'"), 4))}`); }
    out('  ' + wrap(`${plural(sm.n, 'forecast')}, ${int(sm.settled)} settled.${s.held ? '' : ` Average Brier ${brier(sm.brier)} (lower is better; 0.25 is a coin flip).`}`, 78, 2));
    out(`\nOpen the dashboard: ${t.c(again(ctx, 'integrity open'))}`);
    return 0;
  }
  const v = F.verdict(s);
  out(`${t.c(s.project.name)} · ${when}`);
  out(v.kicker);
  if (s.demo) out(t.y('Demo data: nothing here is real.'));
  out('');
  out(t.c(v.title));
  for (const para of [v.sub, v.look, v.plain.replace(/^In plain words: /, '').replace(/^./, (c) => c.toUpperCase())].filter(Boolean)) out('  ' + wrap(plainText(para), 78, 2));
  if (v.command) out(`  See what’s wrong with:\n    ${t.c(cmdWrap(again(ctx, v.command), 4))}`);
  if (s.stage.day != null && s.stage.days) {
    const k = Math.max(0, Math.min(20, Math.round((s.stage.day / s.stage.days) * 20)));
    out(`  ${s.stage.day} of ${s.stage.days} trading days run  ${t.a('█'.repeat(k))}${t.d('░'.repeat(20 - k))}`);
  }
  if (s.paused) {
    out('');
    out(`${t.y('!')} ${wrap(`Scheduled runs are paused (${SCOPE_WORDS[s.paused.scope] || s.paused.scope}) by ${s.paused.by} on ${F.localDay(s.paused.at, false, tz)} at ${F.localTime(s.paused.at, false, tz)} ${F.zoneLabel(tz, s.paused.at)}, ${s.paused.until ? `until ${F.localDay(s.paused.until, false, tz)} ${F.localTime(s.paused.until, false, tz)} ${F.zoneLabel(tz, s.paused.until)}` : 'with no end time'}. Reason: ${s.paused.reason}`, 78, 2)}`);
    out(`  Restart them with ${t.c(again(ctx, 'integrity resume'))}`);
  }
  const n = s.settings && s.settings.instruments ? s.settings.instruments.length : null;
  out('');
  out(t.c('Today'));
  const finished = s.stage.name === 'complete';
  if (!s.today.runs.length) {
    const nextToday = s.today.next_run && F.localDay(s.today.next_run, true, tz) === F.localDay(s.now, true, tz);
    out('  ' + wrap(finished ? 'The experiment has finished: no more runs.'
      : s.paused ? `Not run today: paused by ${s.paused.by}. Missed days count as missing.`
        : !s.today.trading ? 'Not a trading day: no runs.'
          : nextToday ? 'No runs yet today.' : 'No runs today.', 78, 2));
  }
  for (const r of s.today.runs) {
    const ok = r.status === 'ok';
    const mark = ok ? t.g('✓') : r.status === 'failed' ? t.r('✗') : t.y('!');
    out(`  ${t.arm(r.arm)}   ${mark} saved ${r.saved}${n ? ` of ${n}` : ''}${r.finished_at ? `, finished ${F.localTime(r.finished_at, false, tz)} ${F.zoneLabel(tz, r.finished_at)}` : ', still running'}   ${money(r.spend)} of ${money(r.cap)}`);
  }
  if (s.today.spend && !finished) out(`  ${pad('Spend', 11)}${money(s.today.spend.day)} of ${money(s.today.spend.cap_day)} day cap`);
  if (s.runs && s.runs.month && s.runs.month.label) out(`  ${pad(s.runs.month.label.split(' ')[0], 11)}${wrap(F.monthLine(s.runs.month).replace(/ · /g, '; '), 78, 13)}`);
  const open = s.forecasts.filter((f) => f.status === 'open').length;
  out(`  ${pad('Open', 11)}${plural(open, 'forecast')}${isNum(s.today.due_today) && open ? `: ${int(s.today.due_today)} settle after today’s close` : ''}`);
  if (s.chain) out(`  ${pad('Chain', 11)}${s.chain.ok ? t.g('✓') + ' passed' : t.r('✗') + ' failed'} at ${F.localTime(s.chain.checked_at, false, tz)} ${F.zoneLabel(tz, s.chain.checked_at)} (${int(s.chain.records)} records)${s.chain.ok ? '' : ': results are on hold'}`);
  if (s.today.next_run && !finished) out(`  ${pad('Next run', 11)}${F.localDay(s.today.next_run, false, tz)}, ${F.localTime(s.today.next_run, false, tz)} ${F.zoneLabel(tz, s.today.next_run)}`);
  out('');
  out(t.c(`Needs attention (${s.attention.length})`));
  if (!s.attention.length) out('  Nothing needs attention.');
  const SYM = { bad: t.r('✗'), warn: t.y('!'), info: t.bl('i') };
  for (const [lvl, label] of F.LEVELS) {
    const items = s.attention.filter((a) => a.level === lvl);
    if (!items.length) continue;
    out(`  ${t.c(label)}`);
    for (const a of items) {
      const th = a.reviewable || a.kind === 'dispute' || a.kind === 'waiting' ? null : F.thenFor(a, s);
      out(`  ${SYM[lvl]} ${wrap(a.title, 78, 4)}`);
      out(`      ${t.d(cmdWrap(again(ctx, F.commandFor(a, s)), 6))}`);
      if (a.kind === 'dispute') out(`      ${t.d('then settle it or reject it: the command above shows how')}`);
      if (a.kind === 'waiting') {
        const o = F.waitingResult(s);
        out(`      ${t.d(`then settle ${o === 'RESULT' ? 'each' : 'it'} by hand (PRICE and FILE are yours to fill in):`)}\n        ${t.d(cmdWrap(again(ctx, `integrity ledger settle ${o} --close PRICE --evidence FILE`), 8))}`);
        out(`      ${t.d('or, if no close will ever exist:')}\n        ${t.d(cmdWrap(again(ctx, `integrity ledger close ${o} --reason "…"`), 8))}`);
      }
      if (th) out(`      ${t.d(wrap('then: ' + plainText(th), 78, 8))}`);
      if (a.reviewable) out(`      ${t.d('then:')} ${t.d(cmdWrap(again(ctx, `integrity review ${F.reviewArg(a)} --note "…"`), 12))}`);
    }
  }
  out('');
  out(`Open the dashboard: ${t.c(again(ctx, 'integrity open'))}`);
  return 0;
};

const SCOPE_WORDS = { all: 'both arms and the observer', arms: 'both arms', observer: 'the observer' };

// ---------------------------------------------------------------- runs
// The same words as the dashboard's Runs page.
const RUN_WORD = { ok: ['g', '✓ Saved all'], failed: ['r', '✗ Failed'], cap: ['y', '! Stopped at cap'], partial: ['y', '! Partly saved'], running: ['bl', '◷ Running'] };
const simpleOnly = (s) => { if (!s.stage) throw new CliError('SIMPLE_PROJECT', `${s.project.name} has Owner forecasts only: no arms and no scheduled runs.`); };
const runs = async (ctx) => {
  const s = await snapshot(ctx), { t, out, flags, pos } = ctx;
  simpleOnly(s);
  const list = (s.runs && s.runs.list) || [];
  if (pos.length > 1) throw new CliError('EXTRA_WORDS', 'Name one run at a time.', 2);
  if (pos[0]) {
    const r = list.find((x) => x.id.toUpperCase() === pos[0].toUpperCase());
    if (!r) throw new CliError('NOT_FOUND', `No run has the ID ${pos[0]}. List them with ${again(ctx, 'integrity runs')}.`);
    if (flags.json) return json(ctx, r);
    const [col, word] = RUN_WORD[r.status] || ['d', r.status];
    out(`Arm ${r.arm} · ${F.day(r.date)} · ${t[col](word)}, saved ${r.saved}, spend ${money(r.spend)} of ${money(r.cap)}`);
    if (r.error) out('  ' + wrap(r.error, 78, 2));
    out(`  Model ${r.model}${r.instructions_fingerprint ? `, instructions ${short(r.instructions_fingerprint)}` : ''}${r.release ? `, release ${r.release}` : ''}`);
    for (const l of r.log || []) out('  ' + t.d(l.slice(0, 10)) + wrap(l.slice(10), 78, 12));
    if ((r.log || []).length) out(`  ${t.d('Times are UTC, as in the Actions log.')}`);
    return 0;
  }
  if (flags.arm && !['A', 'B'].includes(flags.arm.toUpperCase())) throw new CliError('BAD_ARM', '--arm is A or B.', 2);
  let rows = list.filter((r) => !flags.arm || r.arm === flags.arm.toUpperCase());
  if (flags.since) { const d = date(flags.since, 'since'); rows = rows.filter((r) => r.date >= d); } else { const days = [...new Set(rows.map((r) => r.date))].sort().reverse().slice(0, 10); rows = rows.filter((r) => days.includes(r.date)); }
  rows = rows.slice().sort((p, q) => (p.date === q.date ? (p.arm < q.arm ? -1 : 1) : p.date < q.date ? 1 : -1));
  if (flags.json) return json(ctx, rows);
  if (!rows.length) { out(flags.since || flags.arm ? 'No runs match.' : 'No runs yet.'); return 0; }
  out(table(['DAY', 'RUN', 'ARM', 'RESULT', 'SAVED', 'LATE', 'SPEND'], rows.map((r) => { const [col, word] = RUN_WORD[r.status] || ['d', r.status]; return [F.day(r.date), r.id, r.arm === 'A' ? t.a('A') : t.bl('B'), t[col](word), String(r.saved), String(r.late || 0), money(r.spend)]; }), [4, 5, 6]));
  if (s.runs && s.runs.month && s.runs.month.label) out(`${s.runs.month.label}:\n  ${wrap(F.monthLine(s.runs.month).replace(/ · /g, '; '), 78, 2)}.`);
  return 0;
};

// ---------------------------------------------------------------- report
const isoWeekRange = (w) => {
  const r = F.weekDays(w);
  if (!r) throw new CliError('BAD_WEEK', '--week needs an ISO week like 2026-W49.', 2);
  return r;
};
const report = async (ctx) => {
  const s = await snapshot(ctx), { t, out, flags } = ctx;
  if (!s.stage) throw new CliError('NO_REPORT', 'Reports are for experiment projects; this one has Owner forecasts only. See them with integrity ledger list.');
  let from, to, week = null;
  if (flags.week && (flags.from || flags.to)) throw new CliError('BAD_RANGE', 'Use --week or --from and --to, not both.', 2);
  if (flags.week) { week = flags.week; ({ from, to } = isoWeekRange(week)); } else if (flags.from || flags.to) {
    if (!flags.from || !flags.to) throw new CliError('BAD_RANGE', 'Give both --from and --to.', 2);
    from = date(flags.from, 'from'); to = date(flags.to, 'to');
    if (from > to) throw new CliError('BAD_RANGE', '--from must be on or before --to.', 2);
  } else { // the last full trading week: this one on a weekend, else the one before
    const today = s.today.date, dow = new Date(today + 'T12:00:00Z').getUTCDay();
    week = dow === 0 || dow === 6 ? F.isoWeekOf(today) : F.prevWeek(F.isoWeekOf(today));
    ({ from, to } = isoWeekRange(week));
  }
  const data = ctx.backend.reportData ? await ctx.backend.reportData({ project: ctx.project, from, to, week }) : F.reportDataFromSnapshot(s, { from, to, week });
  const md = flags.json ? JSON.stringify(data, null, 2) + '\n' : F.renderReport(data);
  if (flags.out) {
    if (/[\\/]$/.test(flags.out) || (fs.existsSync(flags.out) && fs.statSync(flags.out).isDirectory())) throw new CliError('BAD_OUT', `--out needs a file name, not a folder: ${flags.out}`, 2);
    fs.mkdirSync(path.dirname(path.resolve(flags.out)), { recursive: true });
    fs.writeFileSync(flags.out, md);
    (flags.json ? (s2) => ctx.stderr.write(s2 + '\n') : out)(`${t.g('✓')} Wrote ${flags.out}${week ? ` (week ${week}, ${F.day(from)} to ${F.day(to)})` : ` (${F.day(from)} to ${F.day(to)})`}.`);
  } else (ctx.io.stdout || process.stdout).write(md);
  return 0;
};

// ---------------------------------------------------------------- explore
const BY = ['market', 'volatility', 'kind', 'weekday', 'event-risk'];
const explore = async (ctx) => {
  const s = await snapshot(ctx), { t, out, flags, pos } = ctx, tz = tzOf(s);
  const x = s.explore;
  if (!x) throw new CliError('NO_EXPLORE', 'Explore is for experiment projects; this one has Owner forecasts only.');
  if (x.on_hold) throw new CliError('ON_HOLD', 'Explore is on hold while the chain check fails, like every result. Run integrity status for the details.');
  if (flags.by && !BY.includes(flags.by)) throw new CliError('BAD_BY', `--by is one of ${BY.join(', ')}.`, 2);
  if (flags.by && pos[0]) throw new CliError('BAD_BY', '--by is for the groups; for one instrument, leave it out.', 2);
  if (flags.last != null && !pos[0]) throw new CliError('BAD_LAST', '--last goes with one instrument, for example integrity explore NVDA --last 5.', 2);
  if (flags.last != null) decimal(flags.last, 'last', { integer: true, min: 1 });
  if (x.empty || !x.pairs) { if (flags.json) return json(ctx, x); out(`No settled ${x.scope === 'pilot' ? 'pilot' : 'main experiment'} pairs yet, so there’s nothing to explore.`); return 0; }
  const ivlT = (q) => (q.ci95 && q.days >= x.min_days ? `${sbrier(q.ci95[0])} to ${sbrier(q.ci95[1])}` : `too few days (${q.days})`);
  if (pos.length > 1) throw new CliError('EXTRA_WORDS', 'Name one instrument at a time.', 2);
  const scopeWord = x.scope === 'pilot' ? 'pilot' : 'main experiment';
  // Interim until the experiment has finished, as on the dashboard.
  const lookWord = x.scope === 'pilot' ? 'Pilot pairs are for information only; they never count toward the answer.' : s.stage && s.stage.name === 'complete' ? '' : 'This is an interim look, for information only: the answer is read once, at the end.';
  if (pos[0]) {
    const sym = pos[0].toUpperCase();
    const q = x.instruments.find((i) => i.subject.toUpperCase() === sym);
    if (!q) throw new CliError('NOT_FOUND', `${sym} has no ${scopeWord} pairs. Instruments with pairs: ${x.instruments.map((i) => i.subject).join(', ')}.`);
    const cells = x.grid.cells.filter((c) => c.subject === q.subject).sort((a, b) => (a.date < b.date ? 1 : -1));
    if (flags.json) return json(ctx, { instrument: q, cells });
    let last = cells.length;
    if (flags.last != null) last = decimal(flags.last, 'last', { integer: true, min: 1 });
    const byId = Object.fromEntries(s.forecasts.map((f) => [f.id, f]));
    out(`${q.subject}: ${plural(q.pairs, `${scopeWord} pair`)} on ${plural(q.days, 'day')}. One instrument is a small sample.`);
    if (lookWord) out(wrap(lookWord, 78, 0));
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
  const groups = flags.by ? x.conditions.filter((g) => g.key === flags.by) : x.conditions;
  if (flags.by && !groups.length) throw new CliError('NO_GROUP', `This project has no ${flags.by} group: it needs project details (see docs/UI-DATA.md).`);
  out(`Explore: more views of the ${int(x.pairs)} ${scopeWord} pairs (${int(x.days)} days with pairs).`);
  if (lookWord) out(wrap(lookWord, 78, 0));
  out(`${t.y('!')} ${wrap(`For spotting leads, not for conclusions. Not in the plan, so none of this changes the answer. When the overall result is clear, most rows miss zero too; a lead is a row whose interval doesn’t reach the overall ${sbrier(x.overall.mean)}. ${x.cuts ? `With ${x.cuts} rows with an interval across all groups, the chance at least one looks different by luck is roughly ${pct(x.chance_any)} (a rough guide: the rows share pairs).` : `No row has an interval yet: each needs pairs on at least ${x.min_days} days.`}`, 78, 2)}`);
  const cm = (text) => wrap(text, 78, 4).split('\n').map((l) => '  ' + t.d('# ' + l.trim())).join('\n');
  if (!flags.by) {
    const A = x.decomposition.A, B = x.decomposition.B, d = x.decomposition.diff;
    out('');
    out(`${pad(t.c('Where the difference comes from'), 40)}${t.armA()}    ${t.armB()}`);
    for (const [l, k] of [['Reliability (lower is better)', 'reliability'], ['Resolution (higher is better)', 'resolution'], ['Uncertainty (same outcomes)', 'uncertainty'], ['Left over from banding', 'within_band'], ['Brier score (lower is better)', 'brier']]) {
      const f = k === 'within_band' ? sbrier : brier;
      out(`  ${pad(l, 36)}${padr(f(A[k]), 9)}  ${padr(f(B[k]), 9)}`);
    }
    out(cm(`A minus B ${sbrier(d.total)}, made of: reliability ${sbrier(d.reliability)}, resolution ${sbrier(d.resolution)}, banding ${sbrier(d.within_band)} (each part below zero favours Arm A)`));
    out(cm('These parts have no interval of their own, so a difference between them can be chance; only the overall interval above says how sure the difference is'));
    const o = x.agreement.opposite;
    out('');
    out(`${t.c('When they called opposite directions')} (${plural(o.n, 'pair')})`);
    out('  ' + wrap(`${o.n ? `Arm A right ${int(o.a_right)} times, Arm B right ${int(o.b_right)} times${o.few ? `: ${plural(o.n, 'pair')} is too few to compare` : ` (${o.a_pct}% against ${o.b_pct}%; one count, no interval)`}` : 'They never called opposite directions'}`, 78, 2));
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
    out(cm(`Per forecast saved, not per pair${(cA.saved || 0) > x.pairs || (cB.saved || 0) > x.pairs ? `: an arm saved more than the ${int(x.pairs)} pairs because some aren’t settled yet or aren’t counted` : ''}. Model use only; not a judgement of value.`));
    out('');
    out(`${t.d('More:')} ${t.c('--by')} ${BY.join('|')} for one group,`);
    out(`      ${t.c(again(ctx, 'integrity explore <symbol>'))} for one instrument,`);
    out(`      ${t.c('--json')} for everything. The dashboard’s Explore page has the charts:`);
    out(`      ${t.c(cmdWrap(again(ctx, "integrity open '#/explore'"), 6))}`);
  }
  void tz;
  return 0;
};

// ---------------------------------------------------------------- ledger list and show
// The same words as the dashboard.
const STATUS_WORD = { open: ['d', '◷ Open'], waiting: ['y', '! Past due'], settled: ['g', '✓ Settled'], disputed: ['y', '⚑ Disputed'], closed: ['d', '– Closed'] }; // closed with no result
const LABEL_WORD = { LATE: 'Late', ARM_CONTAMINATED: 'Contaminated', AMENDED: 'Amended', AMENDED_LATE: 'Amended late', REVISED: 'Result revised' };
const labelWords = (ls) => ls.map((l) => LABEL_WORD[l] || l).join(', ');
const list = async (ctx) => {
  const s = await snapshot(ctx), { t, out, flags } = ctx;
  const csv = (v) => String(v).split(',').map((x) => x.trim()).filter(Boolean);
  if (flags.arm && !['A', 'B'].includes(flags.arm.toUpperCase())) throw new CliError('BAD_ARM', '--arm is A or B.', 2);
  const st = flags.status ? csv(flags.status).map((x) => x.toLowerCase()) : null;
  if (st && st.some((x) => !STATUS_WORD[x])) throw new CliError('BAD_STATUS', `--status takes ${Object.keys(STATUS_WORD).join(', ')}.`, 2);
  const lb = flags.label ? csv(flags.label).map((x) => x.toUpperCase()) : null;
  if (lb && lb.some((x) => !LABEL_WORD[x])) throw new CliError('BAD_LABEL', `--label takes ${Object.keys(LABEL_WORD).join(', ')}.`, 2);
  const subj = flags.subject ? csv(flags.subject).map((x) => x.toUpperCase()) : null;
  const d = flags.date ? date(flags.date, 'date') : null;
  const rows = s.forecasts.filter((f) => (!flags.arm || f.arm === flags.arm.toUpperCase()) && (!st || st.includes(f.status)) && (!lb || lb.some((l) => f.labels.includes(l))) && (!subj || subj.includes(String(f.subject).toUpperCase())) && (!d || f.date === d))
    .sort((p, q) => (p.date === q.date ? (String(p.subject) < String(q.subject) ? -1 : String(p.subject) > String(q.subject) ? 1 : p.arm < q.arm ? -1 : 1) : p.date < q.date ? 1 : -1));
  if (flags.json) return json(ctx, rows);
  if (!rows.length) { out('No forecasts match.'); return 0; }
  const score = (f) => (f.scores ? brier(f.scores.brier) : f.held_score ? t.d(`(${brier(f.held_score.brier)})`) : t.d('–'));
  const sw = (f) => { const [col, word] = STATUS_WORD[f.status] || ['d', f.status]; return t[col](word); };
  if (!s.stage) { // Owner forecasts: a question, not an arm and a call
    const lines = table(['DAY', 'ID', 'P', 'STATUS', 'BRIER'], rows.map((f) => [F.day(f.date), f.id, pct(f.p), sw(f), score(f)]), [2, 4]).split('\n');
    out(lines[0]);
    rows.forEach((f, i) => { out(lines[i + 1]); out('  ' + t.d('↳ ' + wrap(String(f.question || f.subject), 76, 4))); });
  } else {
    // Instrument and arm get columns of their own: real IDs don't name them. Labels go on a line of their own.
    const lines = table(['DAY', 'INSTR', 'ARM', 'CALL', 'P', 'STATUS', 'BRIER', 'ID'], rows.map((f) => [F.day(f.date).slice(4), String(f.subject), f.arm === 'A' ? t.a('A') : t.bl('B'), f.call ? callText(f.call) : '–', pct(f.p), sw(f), score(f), f.id]), [4, 6]).split('\n');
    out(lines[0]);
    rows.forEach((f, i) => { out(lines[i + 1]); if (f.labels.length) out('  ' + t.d('↳ ' + wrap(labelWords(f.labels), 76, 4))); });
  }
  out(wrap(`${plural(rows.length, 'forecast')}.${rows.some((f) => f.held_score) ? ' Held scores (in brackets) are left out of the main result until the dispute is settled.' : ''}`, 78, 0));
  return 0;
};
const ANSWER = { VERIFIED: ['g', '✓ VERIFIED'], CONFLICT: ['r', '✗ CONFLICT'], LIVE: ['bl', '◷ LIVE'], UNKNOWN: ['y', '? UNKNOWN'], ABSENT: ['y', '– ABSENT'], NOT_RECORDED: ['d', '– NOT RECORDED'] };
const show = async (ctx) => {
  const s = await snapshot(ctx), { t, out, flags, pos } = ctx, tz = tzOf(s);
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
    if (r.forecasts.some((x) => x.status === 'disputed')) {
      const dsp = r.forecasts.find((x) => x.dispute) || {};
      const pc = dsp.dispute && isNum(dsp.dispute.proposed_close) ? money(dsp.dispute.proposed_close).replace(/^\$/, '') : 'PRICE';
      out(wrap(`Disputed${dsp.dispute ? ` by ${dsp.dispute.by}: ${String(dsp.dispute.reason).replace(/[.\s]+$/, '')}` : ''}.`, 78, 2));
      out(`  Settle it:\n    ${t.c(cmdWrap(again(ctx, `integrity ledger settle ${r.outcome_id} --close ${pc} --evidence FILE`), 4))}`);
      out(`  Or reject it:\n    ${t.c(cmdWrap(again(ctx, `integrity ledger reject ${r.outcome_id} --reason "…"`), 4))}`);
    }
    out(`See one with:\n  ${t.c(cmdWrap(again(ctx, `integrity ledger show ${r.forecasts[0].id}`), 2))}`);
    return 0;
  }
  if (flags.json) return json(ctx, f);
  const [col, word] = STATUS_WORD[f.status] || ['d', f.status];
  const conflicts = (f.data_used || []).filter((u) => u.answer === 'CONFLICT').length;
  out(`${t.c(`${f.subject}, ${F.day(f.date)}`)}  ·  ${t.arm(f.arm)}  ·  ${t[col](word)}${conflicts ? `  ·  ${t.r(`✗ ${plural(conflicts, 'data conflict')}`)}` : ''}`);
  const kv = (k, v) => out(`  ${pad(k, 16)}${wrap(v, 78, 18)}`);
  const simple = !f.arm;
  if (f.question && f.question !== f.subject) kv('Question', f.question);
  if (f.call) kv('Call', `${callText(f.call)}, ${pct(f.p)} chance higher${isNum(f.move) ? `, predicted move ${spct(f.move)}` : ''}`); else kv('Chance', pct(f.p));
  if (isNum(f.ref_price)) kv('Reference', `${money(f.ref_price)}${f.capture_id ? ` from capture ${f.capture_id}` : ''} at ${F.localTime(f.ref_time, false, tz)} ${F.zoneLabel(tz, f.ref_time)}`);
  kv('Saved', `${F.localDay(f.saved_at, false, tz)} ${F.localTime(f.saved_at, true, tz)} ${F.zoneLabel(tz, f.saved_at)}${f.window_end ? (Date.parse(f.saved_at) <= Date.parse(f.window_end) && !f.labels.includes('LATE') ? `, inside the commit window (to ${F.localTime(f.window_end, false, tz)} ${F.zoneLabel(tz, f.window_end)})` : `, after the commit window (to ${F.localTime(f.window_end, false, tz)} ${F.zoneLabel(tz, f.window_end)})`) : ''}`);
  const st = f.settlement;
  if (st) {
    kv(simple ? 'Outcome' : 'Result', simple ? (st.y ? 'yes' : 'no') : `${f.outcome_id ? f.outcome_id + ': ' : ''}${isNum(st.close) ? `closed ${money(st.close)} (${spct(st.actual_move)}), ` : ''}${st.y ? 'higher' : 'not higher'}`);
    kv('', `settled ${F.localDay(st.settled_at, false, tz)} ${F.localTime(st.settled_at, false, tz)} ${F.zoneLabel(tz, st.settled_at)} by ${st.by}`);
  } else kv(simple ? 'Outcome' : 'Result', f.status === 'closed' && f.closure ? `closed without a result: ${f.closure.reason}` : f.status === 'waiting' ? `past due: the close on ${F.day(f.horizon_date)} hasn’t been settled yet` : simple ? `not yet: resolves by ${F.day(f.horizon_date)}` : `not yet: settles after the close on ${F.day(f.horizon_date)}`);
  if (f.dispute) kv('Dispute', `${f.dispute.id || ''} opened by ${f.dispute.by}: ${f.dispute.reason}${f.dispute.resolved_at ? ' (resolved)' : ''}`);
  const sc = f.scores || f.held_score;
  if (sc) {
    const beat = (b) => { const k = Number((b - sc.brier).toFixed(4)); return k === 0 ? 'level with it' : k > 0 ? `beat it by ${k.toFixed(4)}` : `behind by ${Math.abs(k).toFixed(4)}`; };
    kv('Brier', `${t.c(brier(sc.brier))}${f.scores ? '' : ' (held out while disputed)'}${isNum(sc.coin) ? `   coin flip ${brier(sc.coin)} (${beat(sc.coin)})` : ''}`);
    if (isNum(sc.history)) kv('', `         history   ${brier(sc.history)} (${beat(sc.history)})`);
    if (isNum(sc.options)) kv('', `         options   ${brier(sc.options)} (${beat(sc.options)})`);
    if (isNum(sc.move_err)) kv('Move error', `${F.signed(sc.move_err, 2)} points`);
  }
  // The same words as the dashboard: only the first version is scored, and late or contaminated ones stay out of the pairs.
  const v1Words = f.labels.includes('LATE') ? 'scored; not in the pairs (late)' : f.labels.includes('ARM_CONTAMINATED') ? 'scored; not in the pairs (contaminated)' : 'counts';
  kv('Versions', (f.versions || [{ version: 1 }]).map((v) => `v${v.version} ${v.version === 1 ? `original, ${v1Words}` : `${v.late ? 'amended late' : 'amended'}, doesn’t count`}`).join('; '));
  if (f.labels.length) kv('Labels', labelWords(f.labels));
  (f.data_used || []).forEach((u, i) => { const [c2, w2] = ANSWER[u.answer] || ['d', u.answer || '']; kv(i ? '' : 'Data used', `${pad(t[c2](w2), 15)} ${pad(String(u.tool).replace(/^[a-z0-9-]+__/i, ''), 19)}${u.answer === 'CONFLICT' ? `cites ${u.cited}, saved ${u.served}` : u.cited}`); });
  if (f.fingerprint) kv('Fingerprint', short(f.fingerprint));
  out(`Open in the dashboard:\n  ${t.c(cmdWrap(again(ctx, `integrity open '#/forecast/${f.id}'`), 2))}`);
  return 0;
};

// ---------------------------------------------------------------- writes
const ask = (ctx, q) => new Promise((resolve) => {
  // With --json, stdout carries only JSON, so the question goes to stderr.
  const rl = readline.createInterface({ input: ctx.stdin, output: ctx.flags.json ? ctx.stderr : ctx.io.stdout || process.stdout, terminal: false });
  let answered = false;
  rl.question(q, (a) => { answered = true; resolve(String(a || '').trim()); rl.close(); });
  rl.once('close', () => { if (!answered) resolve(''); }); // input ended without an answer: that's a no
});
const showValue = (v) => (v == null ? '–' : typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v));
const HIDDEN_KEYS = ['request_id']; // set when saving; not part of what the reader checks
const nothingSaved = (msg) => `${msg || 'The server refused it.'}${/nothing was saved/i.test(msg || '') ? '' : ' Nothing was saved.'}`;
// A store or network failure (maybe_saved) or a write of several records that stopped part way (partial):
// never "nothing was saved". The same request ID finishes it, and is never saved twice.
const unsure = (res) => !!(res && (res.maybe_saved || res.partial));
const RID = /^[A-Za-z0-9._-]{1,64}$/;
const retryCommand = (ctx, rid) => {
  const q = (v) => (/^[\w@%+=:,./-]+$/.test(v) ? v : `'${String(v).replace(/'/g, `'\\''`)}'`);
  const words = []; const a = ctx.argv || [];
  for (let i = 0; i < a.length; i++) { if (a[i] === '--request-id') { i++; continue; } if (a[i].startsWith('--request-id=')) continue; words.push(a[i]); }
  return ['integrity', ...words.map(q), '--request-id', rid].join(' ');
};
/**
 * Preview, show the exact record, ask, save. The same server preview the dashboard
 * uses (core's ledger.prepare.X), so both say the same thing. With --json, stdout gets
 * only JSON and the human text goes to stderr.
 */
const write = async (ctx, { path: p, body, intro, done, after, snap }) => {
  const { t, flags } = ctx;
  const say = flags.json ? (x = '') => ctx.stderr.write(x + '\n') : ctx.out;
  const s = snap || await snapshot(ctx);
  if (flags['request-id'] != null && !RID.test(String(flags['request-id']))) throw new CliError('BAD_REQUEST_ID', '--request-id takes the ID an earlier save printed: letters, digits, dots, dashes and underscores (no colons), at most 64.', 2);
  const rid = flags['request-id'] != null ? String(flags['request-id']) : `cli-${crypto.randomBytes(6).toString('hex')}`; // no ':' (core keeps them for its own)
  const pv0 = await ctx.backend.post(p, Object.assign({}, body, { rev: s.rev, preview: true, request_id: rid }));
  // A preview never writes, so a store failure here saved nothing (core's wording covers saves).
  if (!pv0.ok && pv0.maybe_saved) throw new CliError(pv0.code || 'REMOTE_UNAVAILABLE', 'The data repository didn’t answer, so there’s no preview. Nothing was saved. Try again in a moment.');
  if (!pv0.ok) throw new CliError(pv0.code || 'REFUSED', nothingSaved(pv0.error));
  const pv = s.held ? F.holdAnswer(pv0) : pv0;
  if (flags.json && flags['dry-run']) return json(ctx, pv);
  const asking = !flags['dry-run'] && !flags.yes;
  if (asking && !ctx.stdin.isTTY) throw new CliError('NEEDS_YES', 'There’s no terminal to ask in, so nothing was saved. Add --yes to save without asking, or --dry-run to only look.', 2);
  // An earlier settle saved its result but not the dispute's closing: saving now only finishes that.
  if (pv.code === 'FINISHES_EARLIER_RESULT') say(`${t.y('!')} ${wrap(`${clean(pv.message || 'An earlier save is finished instead.')} The values you typed aren’t saved.`, 78, 2)}`);
  else if (intro) for (const l of intro(pv, s)) say(wrap(l, 78, 2));
  if (pv.note) say(`${t.y('!')} ${wrap(clean(pv.note), 78, 2)}`);
  say(wrap(flags['dry-run'] ? 'This record would be saved (text in quotes is exactly as it would be stored; long values continue on the next line):' : 'This record will be saved (text in quotes is exactly as it will be stored; long values continue on the next line):', 78, 0));
  // When the server gives the stored body as well as a flattened copy, show the body: that's what is saved.
  const stored = pv.record && pv.record.body && typeof pv.record.body === 'object' && !Array.isArray(pv.record.body) ? Object.assign({ format: pv.record.format }, pv.record.body) : pv.record;
  const rec = Object.fromEntries(Object.entries(stored || {}).filter(([k, v]) => v !== undefined && !HIDDEN_KEYS.includes(k)));
  const keyW = Math.max(0, ...Object.keys(rec).map((k) => k.length)) + 2;
  const hard = (str, w, ind) => { const parts = []; for (let i = 0; i < str.length; i += w) parts.push(str.slice(i, i + w)); return parts.join('\n' + ' '.repeat(ind)); };
  for (const [k, v] of Object.entries(rec)) say(`  ${t.d(pad(k, keyW))}${hard(showValue(v), Math.max(20, 78 - keyW - 2), keyW + 2)}`);
  for (const w of (pv.warnings || []).map(clean)) say(`${t.y('!')} ${wrap(w, 78, 2)}`);
  if (flags['dry-run']) { say(`${t.d('--dry-run:')} nothing was saved.`); return 0; }
  if (flags.yes && (pv.warnings || []).length && !flags['accept-warnings']) throw new CliError('CHECK_WARNING', 'The preview has a warning (above), so nothing was saved. Check it; then run again with --accept-warnings as well as --yes, or without --yes to answer at the prompt.', 2);
  if (asking) {
    const a = await ask(ctx, 'Save it? [y/N] ');
    if (!/^y(es)?$/i.test(a)) { say('Not saved.'); return 1; }
  }
  const res = await ctx.backend.post(p, Object.assign({}, body, { rev: s.rev, preview: false, request_id: rid }));
  if (!res.ok && unsure(res)) {
    if (flags.json) ctx.out(JSON.stringify(res, null, 2));
    say(`${t.y('!')} ${wrap(`${clean(F.unsureText(res))} Run the same command again with its request ID; that is safe, because the same request is never saved twice:`, 78, 2)}`);
    say(`  ${t.c(cmdWrap(retryCommand(ctx, rid), 2))}`);
    return 1;
  }
  if (!res.ok) throw new CliError(res.code || 'REFUSED', nothingSaved(res.error));
  if (flags.json) return json(ctx, s.held ? F.holdAnswer(res) : res);
  say(`${t.g('✓')} ${wrap(res.code === 'FINISHED_EARLIER_RESULT' ? clean(res.message || 'Finished the earlier save; the values you typed weren’t saved.') : res.note ? clean(res.note) : done(res, s), 78, 2)}`);
  for (const c of after ? after() : []) say('  ' + c);
  if (ctx.backend.demo) say(`  ${wrap('Saved in the demo only. The demo starts afresh with every command, so the next one won’t show it.', 78, 2)}`);
  return 0;
};
const need = (v, flag, why) => { if (!String(v || '').trim()) throw new CliError('MISSING', `${flag} is required: ${why}`, 2); return String(v).trim(); };

const dispute = async (ctx) => {
  const s = await snapshot(ctx), r = findResult(s, ctx.pos[0]), { t, flags } = ctx;
  const body = { outcome_id: r.outcome_id, reason: need(flags.reason, '--reason', 'say why the settled close is wrong.'), evidence: flags.evidence || null };
  if (flags['proposed-close'] != null) body.proposed_close = decimal(flags['proposed-close'], 'proposed-close', { above: 0 });
  return write(ctx, {
    snap: s, path: '/api/disputes', body,
    intro: () => [`${t.c(`${r.forecasts[0].subject} close on ${F.day(r.outcome_id.split('@')[1])}`)}: disputing it holds ${r.forecasts.map((f) => f.id).join(' and ')} out of every result until it’s settled or rejected.`],
    done: () => `Saved the dispute on ${r.outcome_id}. Settle it, or keep the close, with:`,
    after: () => [cmdWrap(again(ctx, `integrity ledger settle ${r.outcome_id} --close PRICE --evidence FILE`), 2), cmdWrap(again(ctx, `integrity ledger reject ${r.outcome_id} --reason "…"`), 2)]
  });
};
const settle = async (ctx) => {
  const s = await snapshot(ctx), r = findResult(s, ctx.pos[0]), { t, flags } = ctx;
  const close = decimal(need(flags.close, '--close', 'the closing price, as a number.'), 'close', { above: 0 });
  return write(ctx, {
    snap: s, path: '/api/settlements', body: { outcome_id: r.outcome_id, close, evidence: need(flags.evidence, '--evidence', 'say where the close comes from (a file in the data repository, or a link).') },
    intro: (pv) => [`${t.c(`${r.forecasts[0].subject} close on ${F.day(r.outcome_id.split('@')[1])}`)}${r.forecasts[0].status === 'disputed' ? ' · disputed' : ''}`, ...(pv.effects || []).map((e) => `  ${t.arm(e.arm)}  ${pct(e.p)} higher   ${s.held ? `outcome ${e.before ? `${e.before.y ? 'Higher' : 'Not higher'} → ` : ''}${t.c(e.after.y ? 'Higher' : 'Not higher')}` : `Brier ${e.before ? brier(e.before.brier) : 'none yet'} → ${t.c(brier(e.after.brier))}`}${e.before && e.before.y !== e.after.y ? t.y('  (outcome flips)') : ''}`), ...(s.held ? ['  Brier scores are on hold while the chain check fails.'] : [])],
    done: () => `Saved. ${r.outcome_id} is settled at ${money(close)}${r.forecasts[0].status === 'disputed' ? '; the dispute is resolved and both forecasts are scored again' : ''}.`
  });
};
const reject = async (ctx) => {
  const s = await snapshot(ctx), r = findResult(s, ctx.pos[0]), { t, flags } = ctx;
  return write(ctx, {
    snap: s, path: '/api/disputes/reject', body: { outcome_id: r.outcome_id, reason: need(flags.reason, '--reason', 'say why the settled close is right.'), evidence: flags.evidence || null },
    intro: () => [`${t.c(`${r.forecasts[0].subject} close on ${F.day(r.outcome_id.split('@')[1])}`)}: rejecting keeps the settled close, and both forecasts count again as they are.`],
    done: () => `Saved. The dispute on ${r.outcome_id} is rejected and the settled close stands.`
  });
};
const closeResult = async (ctx) => {
  const s = await snapshot(ctx), r = findResult(s, ctx.pos[0]), { t, flags } = ctx;
  return write(ctx, {
    snap: s, path: '/api/closures', body: { outcome_id: r.outcome_id, reason: need(flags.reason, '--reason', 'say why the result will never come.') },
    intro: () => [`${t.c(`${r.forecasts[0].subject} close on ${F.day(r.outcome_id.split('@')[1])}`)}: it closes ${r.forecasts.map((f) => f.id).join(' and ')}.`, `Note: closing can’t be undone. Both forecasts stay in every count as “closed, no result”, unscored.`],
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
    snap: s, path: '/api/reviews', body: { target: a.target, kind: a.review_kind, note: need(flags.note, '--note', 'say what you checked; it’s recorded.') },
    intro: () => [`${ctx.t.c(a.title)} ${ctx.t.d(`(${a.review_kind.replace(/_/g, ' ')})`)}`],
    done: () => 'Saved. It leaves the attention list; the weekly report lists it under “Reviewed”, with your note.'
  });
};
const pause = async (ctx) => {
  const s = await snapshot(ctx), { flags } = ctx, tz = tzOf(s);
  simpleOnly(s);
  if (s.stage.name === 'complete') throw new CliError('FINISHED', 'The experiment has finished: there are no scheduled runs to pause.');
  const scope = flags.scope || 'all';
  if (!['all', 'arms', 'observer'].includes(scope)) throw new CliError('BAD_SCOPE', '--scope is all, arms or observer.', 2);
  // --until: 09:00 on that day in the project's time zone, as an exact time.
  const until = flags.until ? F.zonedTime(date(flags.until, 'until'), 9, 0, tz) : null;
  const at = (iso) => `${F.localDay(iso, true, tz)} ${F.localTime(iso, false, tz)} ${F.zoneLabel(tz, iso)}`;
  return write(ctx, {
    snap: s, path: '/api/pause', body: { reason: need(flags.reason, '--reason', 'it’s recorded with the pause.'), scope, until },
    intro: (pv) => {
      const e = pv.estimate;
      const lines = [`Pauses ${SCOPE_WORDS[scope]} from the next scheduled run, ${until ? `until ${at(until)}` : 'until you run integrity resume'}.`];
      if (e && until) lines.push(`Missed, and never redone: ${e.arm_days.length || e.observer_runs ? [e.arm_days.length ? `${plural(e.arm_days.length, 'trading day')} of forecast runs (${int(e.forecasts)} forecasts)` : '', e.observer_runs ? plural(e.observer_runs, 'observer run') : ''].filter(Boolean).join(' and ') : 'nothing'}.`);
      else if (e) lines.push(`Each trading day while paused misses ${[e.per_day.forecasts ? `${e.per_day.forecasts} forecasts` : '', e.per_day.observer_runs ? `${e.per_day.observer_runs} observer runs` : ''].filter(Boolean).join(' and ')}; they’re never redone.`);
      if (e && e.crosses_end) lines.push(`${ctx.t.y('!')} This runs past the experiment’s last day (${F.day(e.end_date || s.stage.end_date, true)}): every remaining day would be missing, and the plan doesn’t extend it.`);
      else if (e && e.crosses_main_start) lines.push(`${ctx.t.y('!')} This runs past the start of the main experiment; its first days would be missing.`);
      lines.push('The daily settlement still runs, so forecasts already saved still settle.');
      return lines;
    },
    done: () => `Paused${until ? ` until ${at(until)}` : ''}. Restart with:`,
    after: () => [cmdWrap(again(ctx, 'integrity resume'), 2)]
  });
};
const resume = async (ctx) => {
  const s = await snapshot(ctx);
  simpleOnly(s);
  const tz = tzOf(s), next = s.schedule && [s.schedule.observer, s.schedule.arms].filter(Boolean).sort()[0];
  return write(ctx, {
    snap: s, path: '/api/resume', body: { reason: ctx.flags.reason || null },
    intro: () => [`Restarts scheduled runs from the next one${next ? ` (${F.localDay(next, false, tz)} ${F.localTime(next, false, tz)} ${F.zoneLabel(tz, next)})` : ''}. Runs missed while paused are never redone.`],
    done: () => 'Resumed from the next scheduled run. Runs missed while paused stay missing.'
  });
};

// ---------------------------------------------------------------- open
/**
 * Open a link in the default browser, without a shell (the link is never parsed as a command).
 * True only when the opener ran and exited without an error.
 */
export const openBrowser = (url, platform = process.platform) => {
  const [cmd, args] = platform === 'darwin' ? ['open', [url]] : platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  return new Promise((resolve) => {
    try {
      const c = spawn(cmd, args, { stdio: 'ignore', detached: true });
      const timer = setTimeout(() => { c.unref(); resolve(true); }, 5000); // still running after 5 s: it's showing the page
      c.on('error', () => { clearTimeout(timer); resolve(false); });
      c.on('exit', (code) => { clearTimeout(timer); resolve(code === 0); });
    } catch (e) { resolve(false); }
  });
};
const open = async (ctx) => {
  const { t, out, flags, pos } = ctx;
  // Fail early, before a server starts, if the data can't be opened. Damaged records still open:
  // the pages say what's wrong, and Recovery (where `integrity status` sends the reader) how to restore them.
  const s = await snapshot(Object.assign(ctx, { allowBroken: true }));
  const port = flags.port != null ? decimal(flags.port, 'port', { integer: true, min: 1024, max: 65535, example: String(DEFAULT_PORT) }) : DEFAULT_PORT;
  if (port > 65535) throw new CliError('BAD_PORT', '--port needs a number from 1024 to 65535.', 2);
  if (pos.length > 1) throw new CliError('EXTRA_WORDS', 'Name one page at a time.', 2);
  const page = pos[0] ? String(pos[0]) : '';
  if (page && !/^#?\/[\w\-/@.%?=&,]*$/.test(page)) throw new CliError('BAD_PAGE', 'The page is a dashboard address such as \'#/forecasts?label=LATE\'.', 2);
  const log = (m) => ctx.stderr.write(m + '\n');
  let srv;
  try { srv = await startServer({ backend: ctx.backend, port, log }); } catch (e) {
    if (!(e && e.code === 'EADDRINUSE')) throw e;
    if (flags.port != null) throw new CliError('PORT_IN_USE', `Port ${port} is in use. Pick another with --port, or leave it out.`);
    srv = await startServer({ backend: ctx.backend, port: 0, log }); // the usual port is taken: any free one
    out(`${t.y('!')} ${wrap(`Port ${DEFAULT_PORT} is in use, so this runs on ${srv.port}. The page’s own settings (theme, saved views) are kept per port, so they start fresh here.`, 78, 2)}`);
  }
  try {
    const url = srv.url(page, ctx.project);
    out(`Dashboard running at ${t.u(srv.origin)} (this computer only).`);
    if (ctx.backend.demo) out(`${t.y('!')} Demo data (${ctx.backend.scenario}): nothing here is real, and saves last only until this stops.`);
    else if (s.broken === 'calendar') out(`${t.r('✗')} ${wrap(`${calendarWhy(s)} The dashboard shows only what to do about it.`, 78, 2)}`);
    else if (s.broken) out(`${t.r('✗')} ${wrap(`The records can’t be read: ${brokenWhy(s)} The dashboard shows only what’s wrong and how to restore them.`, 78, 2)}`);
    else if (s.chain) out(`Reading ${s.project.data_repo || 'the data repository'} (${int(s.chain.records)} records).`);
    const opened = !flags['no-browser'] && ctx.io.openBrowser !== false && await (ctx.io.openBrowser || openBrowser)(url);
    out(opened ? 'Opened it in your browser. If it didn’t appear, open this link (it carries a key for this session: don’t share it):' : 'Open this link in your browser (it carries a key for this session: don’t share it):');
    out(`  ${url}`);
    out('Press Ctrl+C to stop.');
    if (ctx.io.onServer) { await ctx.io.onServer(srv, url); return 0; }
    await new Promise((resolve) => { const stop = () => { process.off('SIGINT', stop); process.off('SIGTERM', stop); resolve(); }; process.on('SIGINT', stop); process.on('SIGTERM', stop); });
    out('Stopped.');
    return 0;
  } finally { await srv.close(); }
};

// ---------------------------------------------------------------- export and restore
const listFlag = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);
const human = (n) => (n < 1024 ? `${n} bytes` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const shortFp = (fp) => String(fp || '').slice(0, 19);
/** Is `file` inside `dir`? Compared after following links, so a link into the data repository counts. */
const inside = (file, dir) => {
  // realpath.native also gives the letter case on disk; macOS and Windows disks ignore case, so compare without it there.
  const real = (p) => { try { return fs.realpathSync.native(p); } catch (e) { return path.resolve(p); } };
  const fold = process.platform === 'darwin' || process.platform === 'win32' ? (x) => x.toLowerCase() : (x) => x;
  const d = fold(real(dir)), f = fold(path.join(real(path.dirname(file)), path.basename(file)));
  const rel = path.relative(d, f);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
};
const streamLines = (streams) => Object.entries(streams || {}).sort(([a], [b]) => a.localeCompare(b)).map(([name, x]) => `  ${pad(name, 12)}${padr(plural(x.count, 'record'), 14)}${x.head ? `   head #${x.head.seq} ${shortFp(x.head.fingerprint)}…` : ''}`);
/** Core's errors from exporting or restoring, in words, with what to do. Nothing else is guessed. */
const storeError = (e, what) => {
  const msg = clean(String((e && e.message) || e)).replace(/[.\s]+$/, '');
  const code = e && e.code;
  if (code === 'RESTORE_NONEMPTY') return new CliError(code, `The data repository holds records that aren’t this export’s (${msg}). Restore only into a new, empty data repository (with its integrity.config.json), or into one where a restore of this same export stopped part way.`);
  if (code === 'RESTORE_CHANGED') return new CliError(code, `The export file changed while it was being restored, so no records were written (only blobs from the checked file may have been). Copy the file somewhere nobody is writing to and run the same command again.`);
  if (code === 'CONFLICT' && what === 'restore') return new CliError(code, `The restore stopped: the data repository has records that aren’t on GitHub yet (${msg}). Some of this export may already be in it. Push them first (in the data repository: git status, then git push), then run the same command again: it adds only what’s missing.`);
  if (code === 'CONFLICT') return new CliError(code, `The data repository has records that aren’t on GitHub yet (${msg}). Let them be pushed first (any save, or a run, pushes them; check with git status in the data repository), then ${what} again.`);
  if (code === 'INTEGRITY' && /missingBlobsOk/.test(msg)) {
    const fp = (/blob ([0-9a-z:_-]+)/i.exec(msg) || [])[1];
    return new CliError('MISSING_BLOB', `${msg.replace(/\s*If a person confirms.*$/i, '').replace(/[;.\s]+$/, '')}. If a person has checked that this field is free text and not a link to a blob, run again with --missing-blob-ok ${fp || '<fingerprint>'}.`);
  }
  // Only the check before anything is written may say the file is bad and nothing was restored.
  if (code === 'VALIDATION' && what === 'check') {
    const fp = (/names blob (\S+), which is not in this export/.exec(msg) || [])[1];
    const newer = /anchors file was checked at/.test(msg);
    return new CliError('BAD_EXPORT', `The export doesn’t check out, so nothing was restored: ${msg}.${fp ? ` If the export was made with --missing-blob-ok, pass the same list here: --missing-blob-ok ${fp}.` : ''}${newer ? ' If this anchors file is newer than the export, pass the copy that was saved with the export instead.' : ''}`);
  }
  if (what === 'restore') return new CliError(code || 'FAILED', `The restore stopped: ${msg}. Some records or blobs may already be in the data repository. Running the same command again is safe: it adds only what is missing, from this same export.`);
  return new CliError(code || 'FAILED', `Couldn’t ${what}: ${msg}.`);
};

/** --missing-blob-ok and --streams, checked before anything is read: a bad value is a usage error, not a bad export. */
const blobList = (shared, flags) => {
  if (flags['missing-blob-ok'] == null) return undefined;
  const l = listFlag(flags['missing-blob-ok']);
  const bad = l.find((x) => !shared.isFingerprint(x));
  if (!l.length || bad != null) throw new CliError('BAD_FLAG', `--missing-blob-ok takes blob fingerprints such as sha256:<64 hex digits>, separated by commas${bad != null ? `; “${bad}” isn’t one` : ''}.`, 2);
  return l;
};
const exportCmd = async (ctx) => {
  const { t, flags, out } = ctx;
  const shared = await loadFormats();
  const missingBlobsOk = blobList(shared, flags);
  const streams = flags.streams != null ? listFlag(flags.streams) : undefined;
  if (streams && !streams.length) throw new CliError('BAD_FLAG', '--streams takes stream names separated by commas, such as ledger,inspector.', 2);
  const ds = await ctx.openStore();
  if (streams) { const have = await ds.store.streams(); const miss = streams.filter((x) => !have.includes(x)); if (miss.length) throw new CliError('BAD_FLAG', `There’s no stream ${miss.join(', ')} in this data repository. Streams: ${have.join(', ') || 'none'}.`, 2); }
  const day = new Date().toISOString().slice(0, 10);
  const file = path.resolve(ctx.io.cwd || process.cwd(), flags.out || `integrity-export-${ds.project}-${day}.jsonl`);
  // A file left in the checkout is an uncommitted file there, which the chain check reports.
  if (inside(file, ds.dir)) throw new CliError('INSIDE_DATA', `${file} is inside the data repository. Save the export somewhere else with --out <file>.`, 2);
  let ex = null; try { ex = fs.statSync(file); } catch (e) { /* not there: good */ }
  if (ex && ex.isDirectory()) throw new CliError('IS_FOLDER', `${file} is a folder. Give --out a file name, such as ${path.join(file, `integrity-export-${ds.project}-${day}.jsonl`)}.`, 2);
  if (ex) throw new CliError('EXISTS', `${file} already exists. Pick another name with --out, or move the old export first.`, 2);
  if (!fs.existsSync(path.dirname(file))) throw new CliError('NO_FOLDER', `There’s no folder ${path.dirname(file)} to save the export in.`, 2);
  let res;
  try { res = await shared.writeExport(ds.store, file, { streams, missingBlobsOk }); } catch (e) { throw storeError(e, 'export'); }
  const notFetched = ds.isGit && ds.offline;
  if (flags.json) return json(ctx, Object.assign({}, res, notFetched ? { not_fetched: true } : {}));
  out(`${t.g('✓')} ${wrap(`Exported ${plural(res.records, 'record')} in ${plural(Object.keys(res.streams).length, 'stream')} and ${plural(res.blobs, 'blob')} (${human(res.bytes)}) to:`, 78, 2)}`);
  out(`  ${t.c(res.file)}`);
  for (const l of streamLines(res.streams)) out(l);
  out(`  sha256 ${res.sha256}`);
  if (notFetched) out(`${t.y('!')} ${wrap('INTEGRITY_OFFLINE is set, so nothing was fetched: records already on GitHub but not in this copy aren’t in the export.', 78, 2)}`);
  out('');
  out(wrap('Keep it outside the data repository, with a copy of the anchors file as it is now (a later anchors file refuses this export). Check it any time against that copy (nothing is written):', 78, 0));
  out(`  ${t.c(cmdWrap(`integrity restore ${shellQ(res.file)} --dry-run --anchors <anchors file>${missingBlobsOk ? ` --missing-blob-ok ${missingBlobsOk.join(',')}` : ''}`, 2))}`); // needs no data repository
  return 0;
};
const shellQ = (v) => (/^[\w@%+=:,./-]+$/.test(v) ? v : `'${String(v).replace(/'/g, `'\\''`)}'`);

/** The streams an export's header names (its first line), read before the full check; a bad header is the check's to report. */
const exportStreams = async (file) => {
  const rl = readline.createInterface({ input: fs.createReadStream(file, { end: 4 * 1048576 }), crlfDelay: Infinity });
  try { for await (const line of rl) { try { const h = JSON.parse(line.replace(/^\uFEFF/, '')); return h && h.streams && typeof h.streams === 'object' ? h.streams : {}; } catch (e) { return {}; } } } finally { rl.close(); }
  return {};
};
const restoreCmd = async (ctx) => {
  const { t, flags } = ctx;
  const say = flags.json ? (x = '') => ctx.stderr.write(x + '\n') : ctx.out;
  if (ctx.pos.length !== 1) throw new CliError('MISSING', 'Name the export file: integrity restore <file> --anchors <anchors file>.', 2);
  const file = path.resolve(ctx.io.cwd || process.cwd(), ctx.pos[0]);
  let st = null; try { st = fs.statSync(file); } catch (e) { /* reported below */ }
  if (!st || !st.isFile()) throw new CliError('NO_FILE', `There’s no export file at ${file}.`, 2);
  if (flags.anchors && flags['no-anchors']) throw new CliError('BAD_FLAGS', 'Give --anchors or --no-anchors, not both.', 2);
  if (!flags.anchors && !flags['no-anchors']) throw new CliError('NEEDS_ANCHORS', 'Give --anchors <file>: the anchors file kept outside the data repository (the copy on the tools repository’s custody branch). It is what shows the export holds the records that were checked, unchanged, and wasn’t forged. Only if there has never been one, pass --no-anchors.', 2);
  const shared = await loadFormats();
  const missingBlobsOk = blobList(shared, flags);
  let anchors = null, acceptedDuplicates = [], af = null;
  if (flags.anchors) {
    af = path.resolve(ctx.io.cwd || process.cwd(), String(flags.anchors));
    // loadAnchorFile reads a missing, blank or emptied file as "no anchors": none of those may turn the check off.
    let ast = null; try { ast = fs.statSync(af); } catch (e) { /* reported below */ }
    if (!ast || !ast.isFile()) throw new CliError('NO_ANCHORS_FILE', `There’s no anchors file at ${af}.`, 2);
    let a; try { a = await shared.loadAnchorFile(af); } catch (e) { throw new CliError('BAD_ANCHORS', `${af} can’t be read as an anchors file: ${clean(String(e.message || e))}`, 2); }
    if (!Object.keys(a.heads).length) throw new CliError('EMPTY_ANCHORS', `${af} holds no anchors (it is blank, emptied, or custody never started), so it can’t show the export wasn’t forged. Check it’s the right file. Only if there have never been anchors, run again with --no-anchors instead.`, 2);
    anchors = a.heads;
    // Waivers go by position, so they are only passed with the anchors that pin those positions (INTERFACES.md).
    acceptedDuplicates = a.acceptedDuplicates.map((d) => ({ stream: d.stream, seq: d.seq }));
  }
  // An export of some streams (--streams) is checked against those streams' anchors; the others are named below.
  let notIn = [];
  if (anchors) {
    const inFile = Object.keys(await exportStreams(file));
    notIn = Object.keys(anchors).filter((k) => !inFile.includes(k)).sort();
    anchors = Object.fromEntries(Object.entries(anchors).filter(([k]) => inFile.includes(k)));
    acceptedDuplicates = acceptedDuplicates.filter((d) => inFile.includes(d.stream));
    if (!Object.keys(anchors).length) { anchors = null; acceptedDuplicates = []; }
  }
  const opts = { anchors, acceptedDuplicates, missingBlobsOk };
  let chk;
  try { chk = await shared.checkExportFile(file, opts); } catch (e) { throw storeError(e, 'check'); }
  const h = chk.header, records = Object.values(h.streams).reduce((k, x) => k + x.count, 0);
  // What the anchors cover: records up to each anchored head. The rest is checked for damage only.
  const past = anchors ? Object.entries(h.streams).map(([name, x]) => (anchors[name] ? (x.count - 1 > anchors[name].seq ? `${name} #${anchors[name].seq + 1}–#${x.count - 1}` : null) : `all of ${name}`)).filter(Boolean) : [];
  if (flags.json && flags['dry-run']) return json(ctx, { file, ok: true, exported_at: h.exported_at, records, streams: h.streams, blobs: h.blobs, anchors_checked: !!anchors, past_anchors: past, anchored_streams_not_in_export: notIn });
  say(`${t.g('✓')} ${wrap(`The export checks out: ${plural(records, 'record')} in ${plural(Object.keys(h.streams).length, 'stream')} and ${plural(h.blobs, 'blob')}, exported ${F.localDay(h.exported_at, true, 'UTC')} ${F.localTime(h.exported_at, false, 'UTC')} UTC.`, 78, 2)}`);
  for (const l of streamLines(h.streams)) say(l);
  if (anchors) {
    say(`  ${wrap(`Every record the anchors file says was checked is in it, unchanged (${Object.entries(anchors).map(([k, v]) => `${k} through #${v.seq}`).join(', ')}).`, 78, 2)}`);
    if (past.length) say(`${t.y('!')} ${wrap(`Newer than the anchors, so checked for damage only, not forgery: ${past.join('; ')}.`, 78, 2)}`);
  } else say(`${t.y('!')} ${wrap(`${flags['no-anchors'] ? 'You passed --no-anchors' : 'None of the streams the anchors file names is in this export'}, so this checked the file for damage only. It can’t show the file wasn’t forged: someone who rewrote records and recomputed every fingerprint would pass.`, 78, 2)}`);
  if (notIn.length) say(`${t.y('!')} ${wrap(`Not in this export, though the anchors file names them: ${notIn.join(', ')}. Restore their export too, or they stay missing.`, 78, 2)}`);
  if (flags['dry-run']) { say(`${t.d('--dry-run:')} nothing was restored.`); return 0; }
  const ds = await ctx.openStore({ anchors: af }); // the same file's accepted commits and duplicates
  // Core opens an offline git store read only, so the restore would be refused part way in.
  if (ds.isGit && ds.offline) throw new CliError('OFFLINE', 'INTEGRITY_OFFLINE is set, which opens the data repository read only, so nothing was restored. Restore needs to push to GitHub: unset it and run again.', 2);
  const asking = !flags.yes;
  if (asking && !ctx.stdin.isTTY) throw new CliError('NEEDS_YES', 'There’s no terminal to ask in, so nothing was restored. Add --yes to restore without asking, or --dry-run to only check.', 2);
  // What the data repository already holds: an empty one is a new copy; one holding the start of this export is
  // either a restore that stopped part way or the very repository the export came from.
  let held = 0;
  try { for (const x of await ds.store.streams()) held += (await ds.store.read(x, { fresh: true })).length; } catch (e) { throw storeError(e, 'check'); }
  if (held) say(`${t.y('!')} ${wrap(`${ds.dir} already holds ${plural(held, 'record')}. Restore takes them only if they are the start of this export, and then adds only the rest. If this is the repository the export came from, there is nothing to restore.`, 78, 2)}`);
  say(wrap(`It will be restored into ${ds.dir}${ds.isGit ? ' (committed and pushed to GitHub)' : ''}. Only an empty data repository, or one holding the start of this same export, takes it.`, 78, 0));
  if (asking) {
    const ans = await ask(ctx, 'Restore it? [y/N] ');
    if (!/^y(es)?$/i.test(ans)) { say('Not restored.'); return 1; }
  }
  let res;
  try { res = await shared.restoreFile(ds.store, file, opts); } catch (e) { throw storeError(e, 'restore'); }
  if (flags.json) return json(ctx, Object.assign({ file, dir: ds.dir, anchors_checked: !!anchors, past_anchors: past }, res));
  if (!res.created) { say(`${t.g('✓')} ${wrap(`Nothing to add: ${ds.dir} already holds every record of this export.`, 78, 2)}`); return 0; }
  say(`${t.g('✓')} ${wrap(`Restored ${plural(res.created, 'record')}${res.exists ? ` (${int(res.exists)} more were already there)` : ''} and ${plural(res.blobs, 'blob')} into ${ds.dir}.`, 78, 2)}`);
  if (!held) say(`  ${wrap(`${anchors ? 'Keep the anchors file you used as evidence. ' : ''}The anchor check sees a new repository, so custody has to be started again for it, on purpose (see “Export and restore” in docs/UI-DATA.md).`, 78, 2)}`);
  return 0;
};

const COMMANDS = { export: exportCmd, restore: restoreCmd, status, open, runs, report, explore, 'ledger list': list, 'ledger show': show, 'ledger dispute': dispute, 'ledger settle': settle, 'ledger reject': reject, 'ledger close': closeResult, review, pause, resume };
