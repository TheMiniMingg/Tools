import test from 'node:test';
import assert from 'node:assert/strict';
import * as F from '../../core/ledger/report-format.js';
import { demoBackend } from '../../cli/lib/backend.js';

const snap = (scenario = 'normal', project) => demoBackend(scenario).snapshot(project);

test('numbers: signs, rounding and unknowns', () => {
  assert.equal(F.sbrier(-0.00421), '−0.0042');
  assert.equal(F.sbrier(0.00004), '0.0000');
  assert.equal(F.sbrier(0.0042), '+0.0042');
  assert.equal(F.brier(-0.0033), '−0.0033');
  assert.equal(F.brier(null), 'not known');
  assert.equal(F.brier(NaN), 'not known');
  assert.equal(F.money(-1.5), '−$1.50');
  assert.equal(F.pct(0.625), '63%');
  assert.equal(F.int(1960), '1,960');
  assert.equal(F.plural(1, 'day'), '1 day');
  assert.equal(F.plural(2, 'day'), '2 days');
});

test('the data rate is rounded down, never up', () => {
  assert.equal(F.pct1(0.98999), '98.9%');
  assert.equal(F.pct1(0.999), '99.9%');
  assert.equal(F.pct1(0.99), '99.0%');
  assert.equal(F.pct1(1), '100.0%');
  assert.equal(F.pct1(0.1 + 0.2 - 0.3 + 0.123), '12.3%');
});

test('prevWeek follows ISO weeks across years', () => {
  assert.equal(F.prevWeek('2026-W50'), '2026-W49');
  assert.equal(F.prevWeek('2027-W01'), '2026-W53'); // 2026 has 53 ISO weeks
  assert.equal(F.prevWeek('2026-W01'), '2025-W52');
  assert.equal(F.prevWeek('2021-W01'), '2020-W53');
  assert.equal(F.prevWeek('2021-W53'), null); // 2021 has only 52
  assert.equal(F.prevWeek('2026-W00'), null);
  assert.equal(F.prevWeek('soon'), null);
  assert.equal(F.prevWeek(undefined), null);
});

test('Markdown: record text and table cells cannot break the report', () => {
  assert.equal(F.mdText('a *b* [c](d) <img> | x\ny'), 'a \\*b\\* \\[c\\](d) \\<img\\> \\| x y');
  const t = F.mdTable(['a|b', 'c'], [['1', '2\n3']]);
  assert.equal(t.split('\n')[0], '| a\\|b | c |');
  assert.equal(t.split('\n')[2], '| 1 | 2 3 |');
});

test('times use the project time zone; calendar dates never shift', () => {
  assert.equal(F.localTime('2026-12-07T15:15:00Z', false, 'America/New_York'), '10:15');
  assert.equal(F.localTime('2026-07-07T14:15:00Z', false, 'America/New_York'), '10:15'); // daylight saving time
  assert.equal(F.localTime('2026-12-07T15:15:00Z', false, 'Europe/London'), '15:15');
  assert.equal(F.day('2026-12-07'), 'Mon 7 Dec');
  assert.equal(F.day('2026-12-07', true), 'Mon 7 Dec 2026');
  assert.equal(F.zoneLabel('America/New_York'), 'ET');
  assert.equal(F.zoneLabel('UTC'), 'UTC');
});

test('interval wording', () => {
  assert.match(F.ciText({ ci95: [-0.02, 0.01] }), /includes zero/);
  assert.match(F.ciText({ ci95: [-0.03, -0.01] }), /doesn’t include zero/);
  assert.match(F.ciText({ ci95: null }), /at least 2 days/);
  assert.match(F.ciText({ ci95: null, min_days: 5 }), /at least 5 days/);
  assert.equal(F.compare({ mean: -0.0042, a_mean: 0.2282, b_mean: 0.2324 }), 'Arm A’s Brier score is 0.0042 lower than Arm B’s (0.2282 against 0.2324; lower is better)');
  assert.match(F.compare({ mean: 0.00001, a_mean: 0.2, b_mean: 0.2 }), /level with/);
  assert.equal(F.compare(null), 'no comparison yet');
});

test('an interim look never claims a result', async () => {
  for (const sc of ['normal', 'main']) {
    const v = F.verdict(await snap(sc));
    assert.ok(!v.final);
    assert.doesNotMatch(v.title, /more accurate|less accurate/);
    assert.match(v.plain, /so far/);
  }
  const fin = F.verdict(await snap('complete'));
  assert.equal(fin.final, true);
  assert.match(fin.kicker, /^Finished: 60 trading days, /);
});

test('the verdict is on hold while the chain check fails', async () => {
  const v = F.verdict(await snap('chain'));
  assert.equal(v.on_hold, true);
  assert.equal(v.plain, '');
});

test('the weekly report: answer first, every attention item has a next step', async () => {
  const s = await snap('normal');
  const d = F.reportDataFromSnapshot(s, { from: '2026-11-30', to: '2026-12-04', week: '2026-W49' });
  const md = F.renderReport(d);
  const lines = md.split('\n');
  assert.match(lines[0], /^# Mingstreet: week of 30 Nov to 4 Dec 2026$/);
  assert.match(lines[2], /^\*\*Pilot under way: no answer yet\.\*\*/);
  for (const a of s.attention) assert.ok(md.includes(F.mdText(a.title)), a.title);
  assert.equal((md.match(/ Next: `integrity /g) || []).length, s.attention.length);
  assert.match(md, /Last week’s report: \[2026-W48\]\(2026-W48\.md\)/);
  assert.match(md, /## This week \(\d+ days? with runs\)/);
  assert.match(md, /These are \*\*pilot\*\* pairs/);
  assert.ok(!md.includes('undefined') && !md.includes('NaN') && !md.includes('[object'));
});

test('a report with a failed chain check shows no result', async () => {
  const s = await snap('chain');
  const md = F.renderReport(F.reportDataFromSnapshot(s, { from: '2026-11-30', to: '2026-12-04', week: '2026-W49' }));
  assert.match(md, /Chain check failed: results are on hold/);
  assert.match(md, /No result, benchmark or sensitivity check is shown while the chain check fails/);
  assert.doesNotMatch(md, /A minus B \(95% interval\)/);
});

test('reports render for every demo scenario without gaps', async () => {
  for (const sc of ['normal', 'main', 'complete', 'empty', 'paused', 'cap', 'partial', 'contaminated', 'chain', 'pastdue']) {
    const s = await snap(sc);
    const md = F.renderReport(F.reportDataFromSnapshot(s, { from: '2026-11-30', to: '2026-12-04' }));
    assert.match(md, /## This period/, sc);
    assert.ok(!/undefined|NaN|\[object/.test(md), sc);
  }
});

test('the explore pointer appears only when Explore has something to show', async () => {
  const has = F.reportDataFromSnapshot(await snap('main'), { from: '2026-11-30', to: '2026-12-04' });
  assert.equal(has.explore_available, true);
  assert.match(F.renderReport(has), /More views, not in the plan/);
  const none = F.reportDataFromSnapshot(await snap('chain'), { from: '2026-11-30', to: '2026-12-04' });
  assert.equal(none.explore_available, false);
});

test('the run summary', async () => {
  const s = await snap('normal');
  const r = s.runs.list.find((x) => x.id === 'R-20261203-B');
  const fs = s.forecasts.filter((f) => f.run_id === r.id);
  const md = F.renderRunSummary(r, fs, { instruments: 15, window_minutes: 15, repo: 'example/data', timezone: 'America/New_York', tested: 'Mingstreet' });
  assert.match(md, /^# Arm B · Thu 3 Dec · saved 15 of 15/);
  assert.match(md, /◷ \*\*Late:\*\*/);
  assert.match(md, /after the 15-minute commit window/);
  assert.match(md, /Started 10:15:00 ET/);
  assert.match(md, /No Mingstreet tools and no Mingstreet key in this job/);
  const bare = F.renderRunSummary(r, fs, {});
  assert.ok(!/undefined|NaN/.test(bare));
  assert.doesNotMatch(bare, /Mingstreet/);
  const failed = s.runs.list.find((x) => x.status === 'failed');
  const fmd = F.renderRunSummary(failed, [], { instruments: 15, window_minutes: 15, repo: 'example/data' });
  assert.match(fmd, /saved nothing/);
  assert.match(fmd, /✗ \*\*/);
});

test('attention commands and review arguments', async () => {
  const s = await snap('normal');
  for (const a of s.attention) {
    assert.match(F.commandFor(a, s), /^integrity /);
    if (a.reviewable) assert.ok(F.reviewArg(a));
    else assert.equal(F.reviewArg(a), null);
  }
  assert.equal(F.reviewArg({ reviewable: true, target: 'F-1,F-2', review_kind: 'late', date: '2026-12-03' }), 'late@2026-12-03');
  assert.equal(F.recordFile('ledger', 211), 'streams/ledger/00000/00000211.json');
  assert.equal(F.recordFile('inspector', 123456), 'streams/inspector/00123/00123456.json');
});

test('zonedTime: 09:00 on a calendar day, in any zone, either season', () => {
  assert.equal(F.zonedTime('2026-12-09', 9, 0, 'America/New_York'), '2026-12-09T14:00:00Z');
  assert.equal(F.zonedTime('2026-07-09', 9, 0, 'America/New_York'), '2026-07-09T13:00:00Z');
  assert.equal(F.zonedTime('2026-03-08', 9, 0, 'America/New_York'), '2026-03-08T13:00:00Z'); // the day clocks change
  assert.equal(F.zonedTime('2026-12-09', 9, 0, 'Pacific/Auckland'), '2026-12-08T20:00:00Z');
  assert.equal(F.zonedTime('2026-12-09', 9, 0, 'Asia/Kolkata'), '2026-12-09T03:30:00Z');
  assert.equal(F.zonedTime('2026-12-09', 9, 0, 'UTC'), '2026-12-09T09:00:00Z');
});

test('weekDays and isoWeekOf', () => {
  assert.deepEqual(F.weekDays('2026-W49'), { from: '2026-11-30', to: '2026-12-04' });
  assert.deepEqual(F.weekDays('2027-W01'), { from: '2027-01-04', to: '2027-01-08' });
  assert.equal(F.weekDays('2021-W53'), null);
  assert.equal(F.isoWeekOf('2026-12-12'), '2026-W50');
  assert.equal(F.isoWeekOf('2027-01-01'), '2026-W53');
});

test('the finished and on-hold reports say why', async () => {
  const fin = F.renderReport(F.reportDataFromSnapshot(await snap('complete'), { from: '2027-03-15', to: '2027-03-19', week: '2027-W11' }));
  assert.match(fin.split('\n')[2], /Arm A’s Brier score is .* matched pairs on \d+ days\. The 95% interval/);
  assert.doesNotMatch(fin.split('\n').filter((l) => !l.startsWith('|')).join('\n'), / {2}/);
  const hold = F.renderReport(F.reportDataFromSnapshot(await snap('chain'), { from: '2026-11-30', to: '2026-12-04' }));
  assert.match(hold.split('\n')[2], /may be missing that record/);
});

test('core names no project: the tested tool and the arms come from the data', async () => {
  const s = await snap('complete');
  const named = F.verdict(s).title;
  delete s.project.tested;
  const neutral = F.verdict(s).title;
  assert.match(named, /^With Mingstreet, forecasts were/);
  assert.match(neutral, /^Arm A’s forecasts were (more|less) accurate than Arm B’s$/);
  const fs2 = await import('node:fs');
  for (const f of ['core/ledger/report-format.js', 'core/ledger/explore.js']) {
    const src = fs2.readFileSync(new URL('../../' + f, import.meta.url), 'utf8').replace(/^\s*(\/\/|\*).*$/gm, '');
    assert.doesNotMatch(src, /Mingstreet|America\/New_York'(?!\) return)/, f);
  }
});

test('an interim main-experiment report is labelled as one', async () => {
  const md = F.renderReport(F.reportDataFromSnapshot(await snap('main'), { from: '2027-01-25', to: '2027-01-29' }));
  assert.match(md, /This is an interim look, for information only/);
  assert.match(md, /## Since the main experiment started/);
  assert.doesNotMatch(md, /\*\*Main result/);
});

test('zonedTime and day names: every month, including September', () => {
  for (let m = 1; m <= 12; m++) {
    const ymd = `2027-${String(m).padStart(2, '0')}-14`;
    const dst = m >= 3 && m <= 10; // 14 Mar 2027 is the first daylight day in New York
    assert.equal(F.zonedTime(ymd, 9, 30, 'America/New_York'), `${ymd}T${dst ? '13' : '14'}:30:00Z`, ymd);
    assert.equal(F.zonedTime(ymd, 9, 0, 'UTC'), `${ymd}T09:00:00Z`, ymd);
    assert.match(F.day(ymd), /^\w{3} 14 (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)$/, ymd);
  }
  assert.equal(F.day('2027-09-14'), 'Tue 14 Sep');
  assert.equal(F.localDay('2027-09-14T15:00:00Z', true, 'America/New_York'), 'Tue 14 Sep 2027');
});

test('no negative zero: tiny negatives round to plain zero', () => {
  assert.equal(F.money(-0.004), '$0.00');
  assert.equal(F.brier(-0.00004), '0.0000');
  assert.equal(F.money(-1.5), '−$1.50');
});

test('the dashboard’s number formats agree with these', async () => {
  const vm = await import('node:vm'), fs = await import('node:fs');
  const w = {};
  vm.runInNewContext(fs.readFileSync(new URL('../../dashboard/public/util.js', import.meta.url), 'utf8'), { window: w, document: { documentElement: { dataset: {} } }, localStorage: { getItem: () => null, setItem() {} }, navigator: {}, matchMedia: () => ({ matches: false, addEventListener() {} }) });
  for (const x of [0, 0.25, -0.0033, 0.00004, -0.00004, 0.123456, -1.5, 1234.5, -0.004]) {
    for (const f of ['brier', 'sbrier', 'money', 'pct']) assert.equal(w.IX[f](x), F[f](x), `${f}(${x})`);
  }
});

test('a report heading spans the new year with both years, and the period says when it fell', async () => {
  const s = await snap('main');
  const md = F.renderReport(F.reportDataFromSnapshot(s, { from: '2026-12-28', to: '2027-01-01', week: '2026-W53' }));
  assert.match(md.split('\n')[0], /week of 28 Dec 2026 to 1 Jan 2027$/);
  const fut = F.renderReport(F.reportDataFromSnapshot(s, { from: '2027-06-07', to: '2027-06-11', week: '2027-W23' }));
  assert.match(fut, /This week hasn’t happened yet/);
  const pil = F.renderReport(F.reportDataFromSnapshot(s, { from: '2026-11-23', to: '2026-11-27', week: '2026-W48' }));
  assert.match(pil, /This week was part of the pilot/);
});

test('zonedTime: a skipped time moves forward, a repeated time takes the earlier one, in either hemisphere', () => {
  assert.equal(F.zonedTime('2026-03-08', 2, 30, 'America/New_York'), '2026-03-08T07:30:00Z'); // 03:30 EDT
  assert.equal(F.zonedTime('2026-03-29', 1, 30, 'Europe/London'), '2026-03-29T01:30:00Z'); // 02:30 BST
  assert.equal(F.zonedTime('2026-10-04', 2, 30, 'Australia/Sydney'), '2026-10-03T16:30:00Z'); // 03:30 AEDT
  assert.equal(F.zonedTime('2026-11-01', 1, 30, 'America/New_York'), '2026-11-01T05:30:00Z'); // first 01:30 (EDT)
  assert.equal(F.zonedTime('2026-04-05', 2, 30, 'Australia/Sydney'), '2026-04-04T15:30:00Z'); // first 02:30 (AEDT)
});

test('bad dates read as not known, and table rows can’t break the table', () => {
  assert.equal(F.isoWeekOf(''), null);
  assert.equal(F.localTime(undefined), 'not known');
  assert.equal(F.day('2026-13-01'), 'not known');
  assert.equal(F.mdTable(['a', 'b'], [['x|y', 1]]).split('\n')[2], '| x\\|y | 1 |');
  assert.equal(F.pct(0.285), '29%');
});

test('the verdict judges the interval as shown', () => {
  const s = { stage: { name: 'complete', main_days: 60, main_start: '2026-12-22', end_date: '2027-03-19' }, summary: { diff: { mean: 0.00001, a_mean: 0.25, b_mean: 0.24999, ci95: [0.00001, 0.02], pairs: 100, days: 60 } }, project: {} };
  assert.equal(F.verdict(s).title, 'No clear difference between the arms');
});

test('days that don’t exist, signs that don’t flip, and a week still running', async () => {
  assert.equal(F.day('2026-02-30'), 'not known');
  assert.equal(F.isoWeekOf('2026-02-30'), null);
  assert.equal(F.int(-0), '0');
  assert.equal(F.pct(-0.015), '−2%'.replace('−', '-'));
  assert.equal(F.pct(0.015), '2%');
  assert.equal(F.ciText({ ci95: [NaN, 0.01], min_days: 5 }), 'There’s no interval yet: it needs pairs on at least 5 days');
  const s = await snap('normal');
  const md = F.renderReport(F.reportDataFromSnapshot(s, { from: '2026-12-07', to: '2026-12-11', week: '2026-W50' }));
  assert.match(md, /isn’t over yet/);
  assert.doesNotMatch(md, /Last week’s report/);
});

test('record links follow the store’s own layout', async () => {
  const { recordPath } = await import('../../core/shared/index.js');
  assert.equal(F.recordFile('ledger', 1234), recordPath('ledger', 1234));
});
