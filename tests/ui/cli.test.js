import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { run, widest } from './helpers.js';
import { demoBackend, ledgerBackend } from '../../cli/lib/backend.js';

const SCENARIOS = ['normal', 'main', 'complete', 'empty', 'paused', 'cap', 'partial', 'contaminated', 'chain', 'pastdue'];

test('help and version', async () => {
  const h = await run(['--help']);
  assert.equal(h.code, 0);
  assert.match(h.out, /Usage: integrity <command> \[options\]/);
  assert.equal(widest(h.out) <= 80, true);
  assert.equal((await run([])).code, 2);
  assert.match((await run(['--version'])).out, /^\d+\.\d+\.\d+\n$/);
  const c = await run(['ledger', 'settle', '--help']);
  assert.equal(c.code, 0);
  assert.match(c.out, /--dry-run/);
});

test('usage errors exit 2 and say what to do', async () => {
  const u = await run(['nonsense']);
  assert.equal(u.code, 2);
  assert.match(u.err, /There’s no command “nonsense”/);
  const f = await run(['status', '--demo', '--bogus']);
  assert.equal(f.code, 2);
  assert.match(f.err, /Unknown option --bogus/);
  assert.equal((await run(['runs', '--demo', '--since', '2026-02-30'])).code, 2);
  assert.equal((await run(['status', '--demo', 'nope'])).code, 2);
});

test('commands that arrive with the ledger say so', async () => {
  for (const c of [['setup'], ['doctor'], ['keys', 'rotate'], ['ledger', 'add'], ['inspect', 'X']]) {
    const r = await run(c);
    assert.equal(r.code, 1, c.join(' '));
    assert.match(r.err, /arrives with the Decision Ledger/);
  }
});

test('without --demo and with no data folder, it says what to do', async () => {
  // Before core's ledger is in the copy: NOT_READY. After: this folder isn't a data repository.
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'integrity-none-'));
  const hasLedger = fs.existsSync(new URL('../../core/ledger/index.js', import.meta.url));
  const r = await run(['status'], { cwd: empty, env: {} });
  assert.equal(r.code, hasLedger ? 2 : 1);
  assert.match(r.err, hasLedger ? /isn’t a data repository/ : /Decision Ledger isn’t in this copy/);
  assert.match(r.err, /--demo/);
  await assert.rejects(ledgerBackend({ cwd: empty, env: {} }), { code: hasLedger ? 'NO_DATA' : 'NOT_READY' });
});

test('read commands work for every demo scenario and fit 80 columns', async () => {
  for (const sc of SCENARIOS) {
    for (const cmd of [['status'], ['runs'], ['explore'], ['ledger', 'list'], ['report', '--week', '2026-W49']]) {
      const r = await run([...cmd, '--demo', sc]);
      if (cmd[0] === 'explore' && sc === 'chain') { assert.equal(r.code, 1); assert.match(r.err, /on hold/); continue; }
      assert.equal(r.code, 0, `${sc} ${cmd.join(' ')}: ${r.err}`);
      assert.ok(!/undefined|NaN|\[object/.test(r.out), `${sc} ${cmd.join(' ')}`);
      if (cmd[0] !== 'report') assert.ok(widest(r.out) <= 80, `${sc} ${cmd.join(' ')} is ${widest(r.out)} wide`);
    }
  }
});

test('--json gives the data', async () => {
  const r = await run(['status', '--demo', '--json']);
  const j = JSON.parse(r.out);
  assert.equal(j.project.id, 'mingstreet');
  assert.ok(Array.isArray(j.attention));
  const l = JSON.parse((await run(['ledger', 'list', '--demo', '--json', '--status', 'disputed'])).out);
  assert.ok(l.length > 0 && l.every((f) => f.status === 'disputed'));
});

test('status names a next step for every attention item', async () => {
  const s = await demoBackend('normal').snapshot();
  const r = await run(['status', '--demo']);
  assert.match(r.out, new RegExp(`Needs attention \\(${s.attention.length}\\)`));
  for (const a of s.attention) assert.ok(r.out.includes(a.title), a.title);
  assert.match(r.out, /Demo data: nothing here is real/);
});

test('ledger list filters, any letter case', async () => {
  const r = await run(['ledger', 'list', '--demo', '--subject', 'nvda', '--arm', 'a', '--date', '2026-12-01']);
  assert.equal(r.code, 0);
  assert.match(r.out, /F-20261201-A-NVDA/);
  assert.match(r.out, /^1 forecast\.$/m);
  assert.equal((await run(['ledger', 'list', '--demo', '--status', 'happy'])).code, 2);
  assert.match((await run(['ledger', 'list', '--demo', '--subject', 'ZZZZ'])).out, /No forecasts match/);
});

test('ledger show: a forecast, a result, and a helpful miss', async () => {
  const f = await run(['ledger', 'show', 'f-20261201-a-nvda', '--demo']);
  assert.equal(f.code, 0);
  assert.match(f.out, /NVDA, Tue 1 Dec/);
  assert.match(f.out, /✗ CONFLICT/);
  const r = await run(['ledger', 'show', 'avgo@2026-12-01', '--demo']);
  assert.match(r.out, /AVGO close on Tue 1 Dec/);
  assert.match(r.out, /F-20261130-A-AVGO/);
  const miss = await run(['ledger', 'show', 'F-20261301-A-NVDA', '--demo']);
  assert.equal(miss.code, 1);
  assert.match(miss.err, /Did you mean F-20261201-A-NVDA\?/);
});

test('explore one instrument', async () => {
  const r = await run(['explore', 'nvda', '--demo', 'main', '--last', '3']);
  assert.equal(r.code, 0);
  assert.match(r.out, /^NVDA: 28 main experiment pairs/);
  assert.match(r.out, /# 25 more/);
  assert.equal((await run(['explore', 'ZZZZ', '--demo', 'main'])).code, 1);
  assert.equal((await run(['explore', '--demo', 'main', '--by', 'moon'])).code, 2);
  const by = await run(['explore', '--demo', 'main', '--by', 'weekday']);
  assert.match(by.out, /Friday .* too few days \(4\)/);
  assert.doesNotMatch(by.out, /Where the difference comes from/);
});

test('report: the last full week by default, a file with --out', async () => {
  const r = await run(['report', '--demo']);
  assert.equal(r.code, 0);
  assert.match(r.out, /^# Mingstreet: week of 30 Nov to 4 Dec 2026/); // the demo's today is Mon 7 Dec
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integrity-'));
  const file = path.join(dir, 'reports', 'w.md');
  const w = await run(['report', '--demo', '--from', '2026-11-23', '--to', '2026-12-04', '--out', file]);
  assert.equal(w.code, 0);
  assert.match(fs.readFileSync(file, 'utf8'), /## This period/);
  assert.equal((await run(['report', '--demo', '--from', '2026-12-04', '--to', '2026-11-23'])).code, 2);
  assert.equal((await run(['report', '--demo', '--week', '2026-W49', '--from', '2026-12-01'])).code, 2);
  assert.equal((await run(['report', '--demo', '--week', '2021-W53'])).code, 2);
  assert.equal((await run(['report', '--demo', '--project', 'release-dates'])).code, 1);
});

test('a save shows the record first and needs a yes', async () => {
  const dry = await run(['ledger', 'dispute', 'NVDA@2026-12-02', '--reason', 'The close was 191.40 on the exchange', '--demo', '--dry-run']);
  assert.equal(dry.code, 0);
  assert.match(dry.out, /This record would be saved/);
  assert.match(dry.out, /format +"ledger\.dispute"/);
  assert.doesNotMatch(dry.out, /request_id/);
  assert.match(dry.out, /--dry-run: nothing was saved/);
  const noTty = await run(['ledger', 'dispute', 'NVDA@2026-12-02', '--reason', 'x', '--demo']);
  assert.equal(noTty.code, 2);
  assert.match(noTty.err, /Add --yes/);
  const yes = await run(['ledger', 'dispute', 'NVDA@2026-12-02', '--reason', 'x', '--demo', '--yes']);
  assert.equal(yes.code, 0);
  assert.match(yes.out, /✓ Saved the dispute on NVDA@2026-12-02/);
});

test('the server’s refusals come through, and nothing is saved', async () => {
  const again = await run(['ledger', 'dispute', 'AVGO@2026-12-01', '--reason', 'x', '--demo', '--yes']);
  assert.equal(again.code, 1);
  assert.match(again.err, /already has an open dispute/);
  assert.match(again.err, /Nothing was saved/);
  const early = await run(['ledger', 'settle', 'SPY@2026-12-08', '--close', '600', '--evidence', 'x', '--demo', '--yes']);
  assert.equal(early.code, 1);
  assert.match(early.err, /hasn’t happened yet/);
  assert.equal((await run(['ledger', 'settle', 'SPY@2026-12-04', '--close', 'abc', '--evidence', 'x', '--demo'])).code, 2);
  assert.equal((await run(['ledger', 'dispute', 'NVDA@2026-12-02', '--demo'])).code, 2); // --reason missing
});

test('settling a disputed result shows each forecast’s score before and after', async () => {
  const r = await run(['ledger', 'settle', 'avgo@2026-12-01', '--close', '370', '--evidence', 'evidence/x.png', '--demo', '--dry-run']);
  assert.equal(r.code, 0);
  assert.match(r.out, /Arm A .* Brier \d\.\d{4} → \d\.\d{4}/);
  assert.match(r.out, /outcome flips/);
  const rj = await run(['ledger', 'reject', 'AVGO@2026-12-01', '--reason', 'The settled close is right', '--demo', '--yes']);
  assert.equal(rj.code, 0);
});

test('review by record ID or kind@date', async () => {
  const r = await run(['review', 'r-20261202-b', '--note', 'Web search was overloaded', '--demo', '--yes']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /kind +"run_failed"/);
  const s = await demoBackend('normal').snapshot();
  const late = s.attention.find((a) => a.kind === 'late');
  const k = await run(['review', `late@${late.date}`, '--note', 'Checked', '--demo', '--dry-run']);
  assert.equal(k.code, 0, k.err);
  const miss = await run(['review', 'nothing', '--note', 'x', '--demo']);
  assert.equal(miss.code, 1);
  assert.match(miss.err, /These do: /);
});

test('pause until a day, then resume', async () => {
  const p = await run(['pause', '--reason', 'Maintenance', '--scope', 'arms', '--until', '2026-12-09', '--demo', '--dry-run']);
  assert.equal(p.code, 0, p.err);
  assert.match(p.out.replace(/\n +/g, ''), /"until":"2026-12-09T14:00:00Z"/); // 09:00 New York in winter
  assert.match(p.out, /Missed, and never redone: 1 trading day of forecast runs \(30 forecasts\)/);
  assert.equal((await run(['pause', '--reason', 'x', '--scope', 'some', '--demo'])).code, 2);
  assert.equal((await run(['resume', '--demo', '--yes'])).code, 1); // not paused
  assert.equal((await run(['resume', '--demo', 'paused', '--yes'])).code, 0);
});

test('open: a local dashboard that answers with the key', async () => {
  let seen = null;
  const r = await run(['open', '#/runs', '--demo'], {
    onServer: async (srv, url) => {
      const u = new URL(url);
      assert.equal(u.hostname, '127.0.0.1');
      assert.equal(u.hash, '#/runs');
      const res = await fetch(`${u.origin}/api/snapshot`, { headers: { 'x-integrity-key': u.searchParams.get('k') } });
      seen = (await res.json()).format;
    }
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(seen, 'dashboard.snapshot');
  assert.match(r.out, /Dashboard running at http:\/\/127\.0\.0\.1:\d+ \(this computer only\)/);
  assert.match(r.out, /Demo data/);
  assert.match(r.out, /Open this link in your browser/);
  assert.equal((await run(['open', 'javascript:alert(1)', '--demo'])).code, 2);
  assert.equal((await run(['open', '--port', '80', '--demo'])).code, 2);
});

test('--demo takes a scenario only when it names one', async () => {
  const r = await run(['status', '--demo', 'loading']);
  assert.equal(r.code, 2);
  assert.match(r.err, /no demo scenario “loading”/);
  assert.equal((await run(['status', '--demo=loading'])).code, 2);
  assert.match((await run(['status', '--demo=loading'])).err, /There's no demo called "loading"/);
  assert.equal((await run(['status', '--demo='])).code, 2);
  // a positional after --demo stays a positional, and options can come before the command
  assert.equal((await run(['ledger', 'show', '--demo', 'F-20261130-A-AVGO'])).code, 0);
  assert.equal((await run(['--demo', 'main', 'status'])).code, 0);
  assert.equal((await run(['--project', 'mingstreet', 'status', '--demo'])).code, 0);
  assert.equal((await run(['--demo', 'status'])).code, 0);
});

/** A terminal that types `text` once the prompt appears. */
const typing = (text) => { const st = new PassThrough(); st.isTTY = true; setTimeout(() => st.end(text), 50); return st; };

test('typing y at the prompt saves; anything else doesn’t', async () => {
  const y = await run(['ledger', 'dispute', 'NVDA@2026-12-02', '--reason', 'x', '--demo'], { stdin: typing('y\n') });
  assert.equal(y.code, 0, y.err);
  assert.match(y.out, /Save it\? \[y\/N\]/);
  assert.match(y.out, /✓ Saved the dispute/);
  assert.match(y.out, /Saved in the demo only/);
  const n = await run(['ledger', 'dispute', 'NVDA@2026-12-02', '--reason', 'x', '--demo'], { stdin: typing('n\n') });
  assert.equal(n.code, 1);
  assert.match(n.out, /Not saved\./);
  const eof = await run(['ledger', 'dispute', 'NVDA@2026-12-02', '--reason', 'x', '--demo'], { stdin: typing('') });
  assert.equal(eof.code, 1);
});

test('--json on a save prints only JSON', async () => {
  const r = await run(['pause', '--reason', 'test', '--demo', '--yes', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).ok, true);
  assert.match(r.err, /This record will be saved/);
});

test('report --json --out writes the data to the file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integrity-'));
  const file = path.join(dir, 'w.json');
  const r = await run(['report', '--demo', '--week', '2026-W49', '--json', '--out', file]);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).week, '2026-W49');
});

test('bad dates and numbers are usage errors, not crashes', async () => {
  for (const argv of [['runs', '--since', '2026-13-01'], ['ledger', 'list', '--date', '2026-00-10'], ['open', '--port', '0x2328'], ['ledger', 'settle', 'SPY@2026-12-04', '--close', '1e3', '--evidence', 'x'], ['explore', 'NVDA', '--last', '2.5']]) {
    const r = await run([...argv, '--demo', 'main']);
    assert.equal(r.code, 2, argv.join(' ') + ': ' + r.err);
    assert.doesNotMatch(r.err, /Something went wrong/);
  }
});

test('integrity ledger alone lists its commands', async () => {
  const r = await run(['ledger']);
  assert.equal(r.code, 2);
  assert.match(r.err, /integrity ledger <list \| show \| dispute \| settle \| reject \| close>/);
});

test('every suggested next step is a command that exists in this release', async () => {
  const LATER = /integrity (doctor|restore|export|inspect|keys|setup|ledger add|ledger amend)\b/;
  for (const sc of SCENARIOS) {
    for (const cmd of [['status'], ['report', '--week', '2026-W49']]) {
      const r = await run([...cmd, '--demo', sc]);
      assert.doesNotMatch(r.out, LATER, `${sc} ${cmd[0]}`);
    }
  }
  const chain = await run(['status', '--demo', 'chain']);
  assert.match(chain.out, /integrity open '#\/recovery'/);
  const rep = await run(['report', '--demo', 'normal', '--week', '2026-W49']);
  assert.match(rep.out, /integrity ledger reject AVGO@2026-12-01 --reason "…"/);
});

test('a project with Owner forecasts only has no runs to pause or list', async () => {
  for (const c of [['runs'], ['pause', '--reason', 'x'], ['resume']]) {
    const r = await run([...c, '--demo', '--project', 'release-dates']);
    assert.equal(r.code, 1, c[0]);
    assert.match(r.err, /Owner forecasts only/);
  }
  const l = await run(['ledger', 'list', '--demo', '--project', 'release-dates']);
  assert.match(l.out, /↳ /);
  const sh = await run(['ledger', 'show', 'Q-0001', '--demo', '--project', 'release-dates']);
  assert.match(sh.out, /Outcome +yes/);
});

test('status on a finished experiment and a paused one', async () => {
  const c = await run(['status', '--demo', 'complete']);
  assert.match(c.out, /The experiment has finished: no more runs\./);
  assert.doesNotMatch(c.out, /day cap/);
  const p = await run(['status', '--demo', 'paused']);
  assert.match(p.out, /Not run today: paused by/);
  assert.match(p.out, /with no end time/);
});

test('--json with a typed answer: the question goes to stderr, stdout stays JSON', async () => {
  const r = await run(['pause', '--reason', 'test', '--demo', '--json'], { stdin: typing('y\n') });
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).ok, true);
  assert.match(r.err, /Save it\? \[y\/N\]/);
});

test('pause --until a September day keeps that day, and shows the year', async () => {
  const r = await run(['pause', '--reason', 'x', '--until', '2027-09-14', '--demo', 'main', '--dry-run']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out.replace(/\s+/g, " "), /until Tue 14 Sep 2027 09:00 ET/);
  assert.match(r.out.replace(/\n +/g, ''), /2027-09-14T13:00:00Z/);
  assert.match(r.out, /past the experiment’s last day/);
});

test('a finished experiment has nothing to pause', async () => {
  const r = await run(['pause', '--reason', 'x', '--demo', 'complete', '--yes']);
  assert.equal(r.code, 1);
  assert.match(r.err, /has finished/);
});

test('suggested commands keep --project and --demo, and a bad label or port is named', async () => {
  const sh = await run(['ledger', 'show', 'Q-0003', '--project', 'release-dates', '--demo']);
  assert.match(sh.out, /integrity open '#\/forecast\/Q-0003' --project release-dates --demo/);
  const st = await run(['status', '--demo', 'pastdue']);
  assert.match(st.out, /--demo pastdue/);
  assert.match((await run(['ledger', 'list', '--label', 'FOO', '--demo'])).err, /--label takes/);
  assert.match((await run(['open', '--port', '80', '--demo', '--no-browser'])).err, /from 1024 to 65535, like 4317/);
  assert.match((await run(['ledger', 'settle', 'MSFT@2026-12-04', '--close', '1' + '0'.repeat(400), '--evidence', 'x', '--demo', 'pastdue', '--dry-run'])).err, /needs a number/);
  const bad = await run(['ledger', 'bogus', '--demo']);
  assert.equal(bad.code, 2);
  assert.equal(bad.out, '');
  assert.match(bad.err, /no command “ledger bogus”/);
});

test('--json stays JSON: explore with no pairs, and nothing from the results while on hold', async () => {
  const e = await run(['explore', '--json', '--demo', 'empty']);
  assert.equal(JSON.parse(e.out).empty, true);
  const st = JSON.parse((await run(['status', '--json', '--demo', 'chain'])).out);
  assert.equal(st.summary.diff, null);
  assert.equal(st.summary.pilot, null);
  const rp = JSON.parse((await run(['report', '--json', '--demo', 'chain', '--week', '2026-W49'])).out);
  assert.deepEqual(rp.sensitivity, []);
  assert.equal(rp.benchmarks, null);
  assert.equal(rp.demo, true);
  assert.match((await run(['report', '--demo', 'normal', '--week', '2026-W49'])).out, /\*\*Demo data\.\*\*/);
});

test('long suggested commands break with a backslash, so they still paste as one', async () => {
  const r = await run(['status', '--demo', 'contaminated']);
  for (const l of r.out.split('\n')) if (/^\s+(then: )?integrity /.test(l) && l.length > 80) assert.fail(`too wide: ${l}`);
  const broken = r.out.split('\n').filter((l) => / \\$/.test(l));
  assert.ok(broken.length > 0);
});

test('a save with a warning needs --accept-warnings as well as --yes', async () => {
  const r = await run(['ledger', 'settle', 'MSFT@2026-12-04', '--close', '38210', '--evidence', 'x', '--demo', 'pastdue', '--yes']);
  assert.match(r.out, /^! .*away from the reference price/m); // the fixture's preview must warn, or this test proves nothing
  assert.equal(r.code, 2);
  assert.match(r.err, /--accept-warnings/);
  const ok = await run(['ledger', 'settle', 'MSFT@2026-12-04', '--close', '38210', '--evidence', 'x', '--demo', 'pastdue', '--yes', '--accept-warnings']);
  assert.equal(ok.code, 0, ok.err);
});

test('while on hold no score of any kind is shown, in either project', async () => {
  const simple = await run(['status', '--project', 'release-dates', '--demo', 'chain']);
  assert.match(simple.out, /results are on hold/);
  assert.doesNotMatch(simple.out, /Average Brier/);
  const sj = JSON.parse((await run(['status', '--project', 'release-dates', '--demo', 'chain', '--json'])).out);
  assert.equal(sj.summary.simple.brier, null);
  const show = await run(['ledger', 'show', 'F-20261127-A-AVGO', '--demo', 'chain']);
  assert.doesNotMatch(show.out, /Brier|coin flip|beat it/);
  assert.equal(JSON.parse((await run(['ledger', 'show', 'F-20261127-A-AVGO', '--demo', 'chain', '--json'])).out).scores, null);
  const list = await run(['ledger', 'list', '--status', 'settled', '--demo', 'chain']);
  assert.doesNotMatch(list.out, /0\.\d{4}/);
});

test('a command broken across lines joins back to the same command', async () => {
  const r = await run(['status', '--demo', 'contaminated', '--project', 'mingstreet']);
  const lines = r.out.split('\n');
  let joined = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!/ \\$/.test(lines[i])) continue;
    let cmd = lines[i].replace(/ \\$/, '').replace(/^\s*(then: )?/, '');
    while (/ \\$/.test(lines[i])) { i++; cmd += ' ' + lines[i].trim().replace(/ \\$/, ''); }
    assert.match(cmd, /^integrity \S.* --project mingstreet --demo contaminated$/, cmd);
    joined++;
  }
  assert.ok(joined > 0);
});
