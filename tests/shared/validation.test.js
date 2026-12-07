import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeTradingCalendar, plainCalendar } from '../../core/shared/calendar.js';
import { resolveConfig, loadConfig } from '../../core/shared/config.js';
import { canonicalize, parseStrict } from '../../core/shared/canonical-json.js';
import { ChainedStore, createMemoryBackend } from '../../core/shared/store/index.js';
import { registerFormat } from '../../core/shared/envelope.js';
import { fixedClock } from '../../core/shared/time.js';
import { checkAndAdvanceAnchors, loadAnchors } from '../../core/shared/anchors.js';
import { ValidationError } from '../../core/shared/errors.js';

registerFormat('test.note', 1, () => {});
const note = (t) => () => ({ format: 'test.note', version: 1, body: { text: t }, writer: { kind: 'system', id: 'test' } });

test('canonical JSON errors carry the VALIDATION code', () => {
  for (const f of [() => canonicalize(NaN), () => parseStrict('{"a":1,"a":2}'), () => parseStrict('"\\q"')]) {
    assert.throws(f, (e) => e instanceof ValidationError && e.code === 'VALIDATION');
  }
});

test('calendars refuse bad inputs when built and ambiguous instants when used', () => {
  const base = { name: 'x', timezone: 'America/New_York', closeTime: '16:00' };
  assert.throws(() => makeTradingCalendar({ ...base, earlyCloses: ['2026-11-27'] }), /earlyCloseTime/);
  assert.throws(() => makeTradingCalendar({ ...base, closeTime: '4pm' }), /closeTime/);
  assert.throws(() => makeTradingCalendar({ ...base, timezone: 'Mars/Base' }), /time zone/);
  assert.throws(() => makeTradingCalendar({ ...base, earlyCloseTime: '13:00', holidays: ['2026-11-27'], earlyCloses: ['2026-11-27'] }), /both/);
  assert.throws(() => makeTradingCalendar({ ...base, earlyCloseTime: '13:00', earlyCloses: ['2026-11-28'] }), /weekend/);
  assert.throws(() => makeTradingCalendar({ ...base, earlyCloseTime: '17:00', earlyCloses: ['2026-11-27'] }), /before closeTime/);
  assert.throws(() => makeTradingCalendar({ ...base, coverage: { from: '2026-01-01', to: '2026-12-31' } }), /coverage must be/);
  assert.throws(() => makeTradingCalendar({ ...base, coverage: ['2026-01-01'] }), /coverage must be/);
  assert.throws(() => makeTradingCalendar({ ...base, holidays: ['2027-01-01'], coverage: ['2026-01-01', '2026-12-31'] }), /outside/);
  const cal = plainCalendar({ timezone: 'America/New_York' });
  assert.throws(() => cal.horizonEnd('2026-12-07', 1), /ISO time with a zone/);
  assert.equal(cal.sessionDate(1765120000000), '2025-12-07', 'whole epoch ms are accepted');
  assert.equal(cal.sessionDate('2026-12-07T10:15:00-05:00'), '2026-12-07');
});

test('config refuses unknown keys, prototype keys, bad arms and inverted caps', () => {
  assert.throws(() => resolveConfig({ instrumnets: [] }), /unknown setting "instrumnets"/);
  assert.throws(() => resolveConfig(parseStrict('{"__proto__":{"x":1}}')), /unknown setting|refused key/);
  assert.throws(() => resolveConfig({ arms: { A: { label: 'a', forbidden_tools: [], extra: 1 } } }), /unknown setting "extra"/);
  assert.throws(() => resolveConfig({ arms: { C: null } }), /arms.C/);
  assert.throws(() => resolveConfig({ caps: { run_usd: 5, day_usd: 4 } }), /larger than/);
  assert.throws(() => resolveConfig({ freshness_seconds: null }), /freshness_seconds/);
  assert.throws(() => resolveConfig({ paused: { by: 'MiniMe', at: 'yesterday' } }), /paused.at/);
  assert.throws(() => resolveConfig(null), /JSON object/);
  // Arms are replaced as a whole, so a project can run with a single arm.
  assert.deepEqual(Object.keys(resolveConfig({ arms: { A: { forbidden_tools: [] } } }).arms), ['A']);
  assert.equal(resolveConfig({ caps: { run_usd: 1 } }).caps.day_usd, 4);
});

test('loadConfig reads integrity.config.json strictly', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'icfg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal((await loadConfig(dir)).project, 'default');
  await writeFile(path.join(dir, 'integrity.config.json'), '{"project":"a","project":"b"}');
  await assert.rejects(loadConfig(dir), /duplicate key/);
});

test('a future-dated record never blocks other writers and stays flagged in the chain (Round B3 F2)', async () => {
  const clock = fixedClock('2027-06-01T00:00:00Z');
  const store = new ChainedStore(createMemoryBackend(), { clock });
  await store.append('notes', note('from a clock far ahead'), { requestId: 'future' });
  clock.set('2026-12-07T15:00:00Z');
  assert.deepEqual((await store.verifyChain('notes')).warnings.map((p) => p.kind), ['time_future']);
  const r = await store.append('notes', note('honest'), { requestId: 'h' });
  assert.equal(r.created, true);
  // Long after the future date has passed, the out-of-order pair is still flagged.
  const later = await store.verifyChain('notes', { now: new Date('2028-01-01T00:00:00Z') });
  assert.deepEqual(later.warnings.map((p) => [p.seq, p.kind]), [[1, 'time_backwards']]);
  assert.equal(later.ok, true);
});

test('anchors only move forward and never after a failed check', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ianc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const backend = createMemoryBackend();
  const store = new ChainedStore(backend);
  for (let i = 0; i < 3; i++) await store.append('notes', note(`n${i}`), { requestId: `n${i}` });
  // No anchors file but records exist: refused unless custody is started on purpose (Round C4 M3).
  let r = await checkAndAdvanceAnchors(store, file);
  assert.deepEqual([r.ok, r.reason], [false, 'NO_ANCHORS_FILE']);
  r = await checkAndAdvanceAnchors(store, file, { initialize: true });
  assert.equal(r.ok, true);
  assert.equal(r.check.warnings[0].kind, 'no_anchors');
  assert.equal((await loadAnchors(file)).notes.seq, 2);
  backend._delete('streams/notes/00000/00000002.json');
  r = await checkAndAdvanceAnchors(new ChainedStore(backend), file);
  assert.equal(r.ok, false);
  assert.deepEqual(r.check.problems.map((p) => p.kind), ['truncated']);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).heads.notes.seq, 2);
});

test('clock flags and OS junk are warnings: anchors keep moving and still catch truncation (Round A4 M4, B4 H1)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ianc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const backend = createMemoryBackend();
  const clock = fixedClock('2026-12-07T15:00:00Z');
  const store = new ChainedStore(backend, { clock });
  await store.append('notes', note('n0'), { requestId: 'n0' });
  assert.equal((await checkAndAdvanceAnchors(store, file, { initialize: true })).ok, true);
  clock.set('2026-12-07T15:10:00Z'); // a laptop 10 minutes fast
  await store.append('notes', note('n1'), { requestId: 'n1' });
  clock.set('2026-12-07T15:01:00Z');
  await store.append('notes', note('n2'), { requestId: 'n2' });
  backend.files.set('streams/notes/00000/.DS_Store', Buffer.from('junk'));
  await store.append('other', note('o0'), { requestId: 'o0' });
  // Anchors always move to what was checked; new clock warnings wait in `unreviewed` until someone looks (Round A8 M1).
  let r = await checkAndAdvanceAnchors(store, file);
  assert.equal(r.ok, true, JSON.stringify(r.check.problems));
  assert.deepEqual(r.check.warnings.map((w) => w.kind).sort(), ['new_stream', 'os_junk', 'time_backwards', 'time_future']);
  assert.deepEqual(r.unreviewed.map((h) => [h.seq, h.kind]), [[1, 'time_future'], [2, 'time_backwards']]);
  assert.deepEqual([r.anchors.notes.seq, r.anchors.other.seq], [2, 0]);
  assert.equal(parseStrict(await readFile(file, 'utf8')).unreviewed.length, 2, 'kept in the file across runs');
  r = await checkAndAdvanceAnchors(store, file);
  assert.equal(r.unreviewed.length, 2, 'still waiting');
  r = await checkAndAdvanceAnchors(store, file, { acknowledge: [{ stream: 'notes', through: 2 }] });
  assert.deepEqual([r.ok, r.unreviewed.length, r.anchors.notes.seq], [true, 0, 2]);
  // Once anchored, old warnings never block again (the clock has caught up by now).
  clock.set('2026-12-07T15:20:00Z');
  await store.append('notes', note('n3'), { requestId: 'n3' });
  assert.equal((await checkAndAdvanceAnchors(store, file)).anchors.notes.seq, 3);
  // Removing the newest record is still caught.
  backend._delete('streams/notes/00000/00000003.json');
  r = await checkAndAdvanceAnchors(new ChainedStore(backend, { clock }), file);
  assert.equal(r.ok, false);
  assert.deepEqual(r.check.problems.map((p) => p.kind), ['truncated']);
});

test('an emptied anchors file, or a lost stream anchor, is refused like a missing file (Round A5 M3)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ianc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const backend = createMemoryBackend();
  const clock = fixedClock('2026-12-07T15:00:00Z');
  const store = new ChainedStore(backend, { clock });
  await store.append('a', note('a0'), { requestId: 'a0' });
  clock.advance(600_000);
  await store.append('b', note('b0'), { requestId: 'b0' });
  assert.equal((await checkAndAdvanceAnchors(store, file, { initialize: true })).ok, true);
  await writeFile(file, '{}\n');
  assert.equal((await checkAndAdvanceAnchors(store, file)).reason, 'NO_ANCHORS_FILE');
  // The anchors lost stream a, which is older than the anchored head of b.
  await writeFile(file, JSON.stringify({ b: (await store.anchors()).b }));
  assert.equal((await checkAndAdvanceAnchors(store, file)).reason, 'UNANCHORED_STREAM');
  // A stream that really is new (started after the newest anchored record) is fine.
  await writeFile(file, JSON.stringify(await store.anchors()));
  clock.advance(60_000);
  await store.append('c', note('c0'), { requestId: 'c0' });
  const r = await checkAndAdvanceAnchors(store, file);
  assert.deepEqual([r.ok, r.anchors.c.seq], [true, 0]);
});

test('anchors never move to records that are not published yet (Round B4 M1)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ianc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const backend = createMemoryBackend();
  let pending = 0;
  backend.unpublished = async () => pending;
  backend.flush = async () => {};
  const store = new ChainedStore(backend);
  await store.append('notes', note('n0'), { requestId: 'n0' });
  assert.equal((await checkAndAdvanceAnchors(store, file, { initialize: true })).ok, true);
  await store.append('notes', note('n1'), { requestId: 'n1' });
  pending = 1; // the push failed
  const r = await checkAndAdvanceAnchors(store, file);
  assert.deepEqual([r.ok, r.reason, r.anchors.notes.seq], [false, 'UNPUBLISHED', 0]);
  assert.equal((await loadAnchors(file)).notes.seq, 0);
});

test('tool patterns ignore case and match anywhere a glob says; same-named tools from two servers are kept (Round B4 L5)', async () => {
  const { toolMatches, normalizeTools } = await import('../../core/shared/session.js');
  assert.equal(toolMatches({ name: 'mcp__Mingstreet__get_stock' }, ['*mingstreet*']), true);
  assert.equal(toolMatches({ name: 'Mingstreet__get_stock' }, ['mingstreet__*']), true);
  assert.equal(toolMatches({ name: 'search', source: 'Mingstreet' }, [{ source: 'mingstreet' }]), true);
  assert.equal(toolMatches({ name: 'web_search' }, ['mingstreet__*', { source: '' }]), false);
  assert.equal(toolMatches({ name: 'axb' }, ['a.b']), false);
  assert.deepEqual(normalizeTools([{ name: 'search', source: 'b' }, { name: 'search', source: 'a' }]).map((t) => t.source), ['a', 'b']);
  assert.throws(() => normalizeTools(['x', 'x']), /duplicate tool/);
});

test('a close time skipped by a daylight-saving change stays on its own date (Round A4 L7, B4 L6)', () => {
  const cal = plainCalendar({ timezone: 'America/Santiago', closeTime: '00:30' });
  const t = cal.closeTime('2026-09-06');
  assert.equal(cal.sessionDate(t), '2026-09-06');
  assert.equal(plainCalendar({ timezone: 'America/New_York', closeTime: '02:30' }).closeTime('2026-03-08').toISOString(), '2026-03-08T07:30:00.000Z');
  assert.throws(() => cal.sessionDate(new Date('nope')), (e) => e.code === 'VALIDATION');
  assert.throws(() => cal.horizonEnd('2026-12-07T15:15:00Z', 1e9), (e) => e.code === 'VALIDATION');
});

test('config refuses padded instrument names, a bare "*" or empty source, and non-canonical zone case (Round A4 L8)', () => {
  assert.throws(() => resolveConfig({ instruments: [' SPY'] }), /instruments/);
  assert.throws(() => resolveConfig({ arms: { B: { label: 'B', forbidden_tools: ['*'] } } }), /forbidden_tools/);
  assert.throws(() => resolveConfig({ arms: { B: { label: 'B', forbidden_tools: [{ source: '' }] } } }), /forbidden_tools/);
  assert.throws(() => resolveConfig({ timezone: 'america/new_york' }), /America\/New_York/);
  assert.equal(resolveConfig({ arms: { B: { label: 'B', forbidden_tools: ['*mingstreet*'] } } }).arms.B.forbidden_tools[0], '*mingstreet*');
});

test('tool patterns cannot be dodged with line breaks or accented capitals (Round A5 L4, B5 L10, C5 L5)', async () => {
  const { toolMatches } = await import('../../core/shared/session.js');
  assert.equal(toolMatches({ name: 'web\nmcp__mingstreet__get_stock' }, ['*mingstreet*']), true);
  assert.equal(toolMatches({ name: 'x mingstreet' }, ['*mingstreet*']), true);
  assert.equal(toolMatches({ name: 'MİNGSTREET__get_stock' }, ['mingstreet__*']), true);
});

test('a skipped close time late in the evening stays on its own date (Round B5 L9)', () => {
  for (const tz of ['America/Nuuk', 'America/Scoresbysund']) {
    for (const d of ['2025-03-29', '2026-03-28', '2027-03-27']) {
      const cal = plainCalendar({ timezone: tz });
      assert.equal(cal.sessionDate(cal.closeTime(d)), d, `${tz} ${d}`);
    }
  }
});

test('a new deployment that starts custody on an empty store keeps going; a blank file counts as missing (Round A6 M2, L6)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ianc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const store = new ChainedStore(createMemoryBackend());
  assert.equal((await checkAndAdvanceAnchors(store, file, { initialize: true })).ok, true);
  await store.append('notes', note('n0'), { requestId: 'n0' });
  const r = await checkAndAdvanceAnchors(store, file);
  assert.deepEqual([r.ok, r.anchors.notes.seq], [true, 0]);
  await writeFile(file, '');
  assert.equal((await checkAndAdvanceAnchors(store, file)).reason, 'NO_ANCHORS_FILE');
});

test('a stream started just after the anchors, within clock tolerance, is not mistaken for a lost one (Round A6 L3)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ianc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const clock = fixedClock('2026-12-07T15:00:00Z');
  const store = new ChainedStore(createMemoryBackend(), { clock });
  await store.append('a', note('a0'), { requestId: 'a0' });
  assert.equal((await checkAndAdvanceAnchors(store, file, { initialize: true })).ok, true);
  clock.set('2026-12-07T14:59:30Z'); // a writer 30 s slow
  await store.append('b', note('b0'), { requestId: 'b0' });
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
});

test('a tool glob also matches the tool source, and ignores invisible characters (Round B6 M4, C6 L5)', async () => {
  const { toolMatches } = await import('../../core/shared/session.js');
  assert.equal(toolMatches({ name: 'get_stock', source: 'mingstreet-mcp' }, ['*mingstreet*']), true);
  assert.equal(toolMatches({ name: 'get_stock', source: 'https://mingstreet.app/mcp' }, ['*mingstreet*']), true);
  assert.equal(toolMatches({ name: 'ming​street__get_stock' }, ['*mingstreet*']), true);
  assert.equal(toolMatches({ name: 'web_search', source: 'anthropic' }, ['*mingstreet*']), false);
});

test('backdating in small steps is still flagged: times are compared with the latest so far (Round B7 M3)', async () => {
  const clock = fixedClock('2026-12-07T15:00:00Z');
  const store = new ChainedStore(createMemoryBackend(), { clock });
  for (let i = 0; i < 4; i++) {
    clock.set(new Date(Date.parse('2026-12-07T15:00:00Z') - i * 100_000)); // each step 100 s back, inside the 120 s tolerance
    await store.append('s', note(`n${i}`), { requestId: `n${i}` });
  }
  clock.set('2026-12-07T15:00:00Z');
  const v = await store.verifyChain('s');
  assert.deepEqual(v.warnings.filter((w) => w.kind === 'time_backwards').map((w) => w.seq), [2]);
});

test('one record from a clock far ahead is flagged once, not every honest record after it (Rounds A8 M1, C8 M1)', async () => {
  const clock = fixedClock('2026-12-07T15:00:00Z');
  const store = new ChainedStore(createMemoryBackend(), { clock });
  await store.append('s', note('n0'), { requestId: 'n0' });
  clock.set('2026-12-08T15:00:00Z'); // a laptop a day ahead
  await store.append('s', note('n1'), { requestId: 'n1' });
  for (let i = 2; i < 6; i++) {
    clock.set(new Date(Date.parse('2026-12-07T15:00:00Z') + i * 60_000));
    await store.append('s', note(`n${i}`), { requestId: `n${i}` });
  }
  const v = await store.verifyChain('s', { now: new Date('2026-12-07T16:00:00Z') });
  assert.deepEqual(v.warnings.map((w) => [w.seq, w.kind]), [[1, 'time_future'], [2, 'time_backwards']]);
});

test('a huge run of missing records is one gap problem (Round C8 L1)', async () => {
  const backend = createMemoryBackend();
  const store = new ChainedStore(backend);
  await store.append('s', note('n0'), { requestId: 'n0' });
  const text = backend.files.get('streams/s/00000/00000000.json');
  backend.files.set('streams/s/20000/20000000.json', text);
  const v = await store.verifyChain('s');
  assert.equal(v.problems.filter((p) => p.kind === 'gap').length, 1);
  assert.match(v.problems.find((p) => p.kind === 'gap').detail, /#1 to #19999999/);
});

test('custody remembers the newest anchored time: emptying the heads cannot make old streams look new (Round C7 M1, A7 L6)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ianc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const clock = fixedClock('2026-12-07T15:00:00Z');
  const store = new ChainedStore(createMemoryBackend(), { clock });
  // Custody starts on an empty store.
  let r = await checkAndAdvanceAnchors(store, file);
  assert.equal(r.ok, true);
  assert.deepEqual(parseStrict(await readFile(file, 'utf8')), { custody: 1, started_at: '2026-12-07T15:00:00.000Z', checked_at: '2026-12-07T15:00:00.000Z', generation: 1, heads: {}, unreviewed: [], accepted_commits: [], accepted_duplicates: [] });
  clock.set('2026-12-07T16:00:00Z');
  await store.append('a', note('a0'), { requestId: 'a0' });
  clock.set('2026-12-07T16:30:00Z');
  await store.append('b', note('b0'), { requestId: 'b0' });
  clock.set('2026-12-07T16:35:00Z');
  r = await checkAndAdvanceAnchors(store, file);
  assert.equal(r.ok, true);
  const saved = parseStrict(await readFile(file, 'utf8'));
  assert.equal(saved.started_at, '2026-12-07T15:00:00.000Z', 'kept once set');
  assert.equal(saved.newest_at, '2026-12-07T16:30:00.000Z', 'taken from the records, not the clock');
  // The heads are emptied (custody and times kept): the old streams are still caught.
  await writeFile(file, canonicalize({ ...saved, heads: {} }));
  r = await checkAndAdvanceAnchors(store, file);
  assert.deepEqual([r.ok, r.reason], [false, 'UNANCHORED_STREAM']);
  // A person who has checked the streams can accept them by name.
  r = await checkAndAdvanceAnchors(store, file, { acknowledgeStreams: ['a', 'b'] });
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(r.anchors).sort(), ['a', 'b']);
  await assert.rejects(checkAndAdvanceAnchors(store, file, { acknowledgeStreams: 'a' }), ValidationError);
  // A truly new stream started later is fine.
  clock.set('2026-12-07T17:00:00Z');
  await store.append('c', note('c0'), { requestId: 'c0' });
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  // An old-style file gets the times on its next write; bad times are refused.
  await writeFile(file, canonicalize({ custody: 1, heads: (await loadAnchors(file)) }));
  await checkAndAdvanceAnchors(store, file);
  assert.equal(parseStrict(await readFile(file, 'utf8')).newest_at, '2026-12-07T17:00:00.000Z');
  await writeFile(file, canonicalize({ custody: 1, started_at: 'yesterday', heads: {} }));
  await assert.rejects(loadAnchors(file), ValidationError);
});

test('removing records after a clock warning is caught: the warning no longer stops the anchor (Round A8 M1)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ianc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const clock = fixedClock('2026-12-07T15:00:00Z');
  const backend = createMemoryBackend();
  const store = new ChainedStore(backend, { clock });
  await store.append('s', note('n0'), { requestId: 'n0' });
  assert.equal((await checkAndAdvanceAnchors(store, file, { initialize: true })).ok, true);
  clock.set('2026-12-08T15:00:00Z'); // a day ahead
  await store.append('s', note('n1'), { requestId: 'n1' });
  clock.set('2026-12-07T15:05:00Z');
  await store.append('s', note('n2'), { requestId: 'n2' });
  let r = await checkAndAdvanceAnchors(store, file);
  assert.deepEqual([r.ok, r.anchors.s.seq, r.unreviewed.map((u) => u.kind)], [true, 2, ['time_future', 'time_backwards']]);
  backend._delete('streams/s/00000/00000002.json');
  backend._delete('streams/s/00000/00000001.json');
  r = await checkAndAdvanceAnchors(new ChainedStore(backend, { clock }), file);
  assert.deepEqual([r.ok, r.check.problems.map((p) => p.kind)], [false, ['truncated']]);
});

test('a record published after a check that it predates is flagged late (Round A8 M2)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ianc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const clock = fixedClock('2026-12-07T15:15:00Z');
  const backend = createMemoryBackend();
  const store = new ChainedStore(backend, { clock });
  await store.append('s', note('n0'), { requestId: 'n0' });
  assert.equal((await checkAndAdvanceAnchors(store, file, { initialize: true })).ok, true);
  // Another writer writes #1 at 15:15 but only publishes it after the 15:22 check.
  const hidden = createMemoryBackend();
  for (const [k, v] of backend.files) hidden.files.set(k, v);
  await new ChainedStore(hidden, { clock }).append('s', note('late'), { requestId: 'late' });
  clock.set('2026-12-07T15:22:00Z');
  assert.equal((await checkAndAdvanceAnchors(store, file)).unreviewed.length, 0);
  backend.files.set('streams/s/00000/00000001.json', hidden.files.get('streams/s/00000/00000001.json'));
  clock.set('2026-12-07T21:00:00Z');
  const r = await checkAndAdvanceAnchors(new ChainedStore(backend, { clock }), file);
  assert.equal(r.ok, true);
  assert.deepEqual(r.unreviewed.map((u) => [u.seq, u.kind]), [[1, 'late_publish']]);
  assert.equal(parseStrict(await readFile(file, 'utf8')).checked_at, '2026-12-07T21:00:00.000Z');
});

test('configWarnings flags arms that do not differ (Round C7 M3)', async () => {
  const { configWarnings } = await import('../../core/shared/config.js');
  assert.equal(configWarnings(resolveConfig({})).length, 1);
  assert.deepEqual(configWarnings(resolveConfig({ arms: { A: { label: 'A', forbidden_tools: [] }, B: { label: 'B', forbidden_tools: ['*mingstreet*'] } } })), []);
  assert.equal(configWarnings(resolveConfig({ arms: { A: { label: 'A', forbidden_tools: ['x__*'] }, B: { label: 'B', forbidden_tools: ['x__*'] } } })).length, 1);
});

test('initialize after custody started still flags late and clock-warned records (Round A9 M3)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ianc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const clock = fixedClock('2026-12-07T15:00:00Z');
  const store = new ChainedStore(createMemoryBackend(), { clock });
  await store.append('s', note('n0'), { requestId: 'n0' });
  assert.equal((await checkAndAdvanceAnchors(store, file, { initialize: true })).ok, true);
  clock.set('2026-12-08T15:00:00Z');
  await store.append('s', note('n1'), { requestId: 'n1' });
  clock.set('2026-12-07T15:10:00Z');
  const r = await checkAndAdvanceAnchors(store, file, { initialize: true });
  assert.deepEqual(r.unreviewed.map((u) => u.kind), ['time_future']);
});

test('backdating in many small steps is flagged again each time it sinks a further tolerance (Round A9 M5)', async () => {
  const clock = fixedClock('2026-12-07T15:00:00Z');
  const store = new ChainedStore(createMemoryBackend(), { clock });
  for (let i = 0; i < 13; i++) {
    clock.set(new Date(Date.parse('2026-12-07T15:00:00Z') - i * 100_000));
    await store.append('s', note(`n${i}`), { requestId: `n${i}` });
  }
  clock.set('2026-12-07T15:00:00Z');
  const seqs = (await store.verifyChain('s')).warnings.filter((w) => w.kind === 'time_backwards').map((w) => w.seq);
  assert.deepEqual(seqs, [2, 4, 6, 8, 10, 12]);
});

test('toolMatches ignores spacing, punctuation and lookalike letters; patterns need a letter or digit (Round B9 L2)', async () => {
  const { toolMatches } = await import('../../core/shared/session.js');
  for (const name of ['ming_street', 'Ming Street quotes', 'mіngstreet', 'MİNGSTREET__x', 'mingstreet__get_stock']) assert.equal(toolMatches({ name }, ['*mingstreet*']), true, name);
  assert.equal(toolMatches({ name: 'web_search' }, ['*mingstreet*']), false);
  assert.equal(toolMatches({ name: 'anything' }, ['__*']), false);
  assert.throws(() => resolveConfig({ arms: { A: { label: 'A', forbidden_tools: [] }, B: { label: 'B', forbidden_tools: ['__*'] } } }), ValidationError);
});

test('parseStrict refuses numbers it cannot keep exactly (Round C9 L6)', () => {
  assert.throws(() => parseStrict('{"a":1e400}'), ValidationError);
  assert.throws(() => parseStrict('{"a":12345678901234567890}'), ValidationError);
  assert.deepEqual(parseStrict('{"a":9007199254740991,"b":1.5e3}'), { a: 9007199254740991, b: 1500 });
});

test('a future-dated anchored head does not make an honest new stream look lost (Rounds C10 M1, B10 L1)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ianc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const clock = fixedClock('2026-12-07T15:00:00Z');
  const store = new ChainedStore(createMemoryBackend(), { clock });
  await store.append('ledger', note('n0'), { requestId: 'n0' });
  assert.equal((await checkAndAdvanceAnchors(store, file, { initialize: true })).ok, true);
  clock.set('2026-12-08T15:00:00Z');
  await store.append('ledger', note('ahead'), { requestId: 'ahead' });
  clock.set('2026-12-07T15:10:00Z');
  assert.equal((await checkAndAdvanceAnchors(store, file)).ok, true);
  clock.set('2026-12-07T15:20:00Z');
  await store.append('inspector', note('i0'), { requestId: 'i0' });
  const r = await checkAndAdvanceAnchors(store, file);
  assert.equal(r.ok, true, r.detail);
});

test('backdating in small steps is caught even after a record from a clock far ahead (Round B11 M3)', async () => {
  const clock = fixedClock('2026-12-07T10:00:00Z');
  const store = new ChainedStore(createMemoryBackend(), { clock });
  await store.append('s', note('n0'), { requestId: 'n0' });
  clock.set('2099-01-01T00:00:00Z');
  await store.append('s', note('glitch'), { requestId: 'g' });
  for (let i = 0; i < 6; i++) {
    clock.set(new Date(Date.parse('2026-12-07T16:00:00Z') - i * 100_000));
    await store.append('s', note(`b${i}`), { requestId: `b${i}` });
  }
  clock.set('2026-12-07T16:00:00Z');
  const back = (await store.verifyChain('s')).warnings.filter((w) => w.kind === 'time_backwards').map((w) => w.seq);
  assert.ok(back.length >= 3, JSON.stringify(back)); // #2 after the glitch, then the sinking steps
});

test('re-adopting a stream does not flood unreviewed with old records (Round A11 L1)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ianc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const clock = fixedClock('2026-12-07T15:00:00Z');
  const store = new ChainedStore(createMemoryBackend(), { clock });
  for (let i = 0; i < 20; i++) {
    clock.set(new Date(Date.parse('2026-12-07T15:00:00Z') + i * 60_000));
    await store.append('ledger', note(`n${i}`), { requestId: `n${i}` });
  }
  clock.set('2026-12-07T16:00:00Z');
  assert.equal((await checkAndAdvanceAnchors(store, file, { initialize: true })).ok, true);
  const saved = parseStrict(await readFile(file, 'utf8'));
  await writeFile(file, canonicalize({ ...saved, heads: {} }));
  clock.set('2026-12-07T17:00:00Z');
  const r = await checkAndAdvanceAnchors(store, file, { acknowledgeStreams: ['ledger'] });
  assert.deepEqual([r.ok, r.unreviewed.length], [true, 0]);
});

test('a custody file carried without its check time is reported (Round B11 M4)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ianc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const store = new ChainedStore(createMemoryBackend(), { clock: fixedClock('2026-12-07T15:00:00Z') });
  await store.append('s', note('n0'), { requestId: 'n0' });
  await checkAndAdvanceAnchors(store, file, { initialize: true });
  await writeFile(file, canonicalize({ custody: 1, heads: await loadAnchors(file) }));
  const r = await checkAndAdvanceAnchors(store, file);
  assert.ok(r.check.warnings.some((w) => w.kind === 'no_check_time'));
});

test('restore costs the same per record at any length (Rounds C11 M2, B11 M2)', async () => {
  const src = new ChainedStore(createMemoryBackend(), { clock: fixedClock('2026-12-07T15:00:00Z') });
  for (let i = 0; i < 1500; i++) await src.append('s', note(`n${i}`), { requestId: `n${i}` });
  const records = await src.read('s');
  const dst = new ChainedStore(createMemoryBackend());
  const { importRecord } = await dst.beginRestore();
  const t0 = performance.now();
  for (const r of records) assert.equal(await importRecord(structuredClone(r)), 'created');
  assert.ok(performance.now() - t0 < 30_000);
  assert.equal((await dst.verifyChain('s')).ok, true);
  const again = await dst.beginRestore();
  assert.equal(await again.importRecord(structuredClone(records[10])), 'exists');
});

test('a late record dated just before a check is caught by a check that starts SETTLE_MS after the window (Round B12 H2)', async (t) => {
  const { SETTLE_MS } = await import('../../core/shared/anchors.js');
  assert.equal(SETTLE_MS, 6 * 60_000);
  const dir = await mkdtemp(path.join(tmpdir(), 'settle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const clock = fixedClock('2026-12-07T15:15:00Z');
  const store = new ChainedStore(createMemoryBackend(), { clock });
  await store.append('ledger', note('arm-a'), { requestId: 'a' });
  clock.set('2026-12-07T15:15:40Z');
  let r = await checkAndAdvanceAnchors(store, file, { initialize: true });
  // A check seconds after the writes covers only records dated two minutes before it.
  assert.equal(r.covered_through, '2026-12-07T15:09:40.000Z');
  clock.set('2026-12-07T15:21:30Z'); // the settle check: window close + SETTLE_MS
  r = await checkAndAdvanceAnchors(store, file);
  assert.equal(r.covered_through, '2026-12-07T15:15:30.000Z');
  // Hours later someone adds a record dated inside the window.
  clock.set('2026-12-07T15:15:10Z');
  await store.append('ledger', note('arm-b forged'), { requestId: 'b' });
  clock.set('2026-12-07T21:05:00Z');
  r = await checkAndAdvanceAnchors(store, file);
  assert.deepEqual(r.unreviewed.map((u) => [u.seq, u.kind]), [[1, 'late_publish']]);
});

test('acknowledge clears only warnings a person has already seen (Round B12 L1)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ack-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const clock = fixedClock('2026-12-07T15:00:00Z');
  const store = new ChainedStore(createMemoryBackend(), { clock });
  await store.append('notes', note('n0'), { requestId: 'n0' });
  clock.set('2026-12-07T15:30:00Z');
  await checkAndAdvanceAnchors(store, file, { initialize: true });
  clock.set('2026-12-07T15:01:00Z'); // backdated past the last check
  await store.append('notes', note('n1'), { requestId: 'n1' });
  clock.set('2026-12-07T16:00:00Z');
  let r = await checkAndAdvanceAnchors(store, file, { acknowledge: [{ stream: 'notes', through: 99 }] });
  assert.deepEqual(r.unreviewed.map((u) => [u.seq, u.kind]), [[1, 'late_publish']], 'not waved through unseen');
  r = await checkAndAdvanceAnchors(store, file, { acknowledge: [{ stream: 'notes', through: 1 }] });
  assert.equal(r.unreviewed.length, 0);
});

test('a check time left in the future by a fast clock is reported, not used to flag honest records (Round A12 L4)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fut-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const clock = fixedClock('2026-12-08T15:00:00Z'); // a day ahead
  const store = new ChainedStore(createMemoryBackend(), { clock });
  await store.append('notes', note('n0'), { requestId: 'n0' });
  await checkAndAdvanceAnchors(store, file, { initialize: true });
  clock.set('2026-12-07T15:00:00Z');
  const honest = new ChainedStore(store.backend, { clock });
  await honest.append('notes', note('n1'), { requestId: 'n1' });
  clock.set('2026-12-07T15:10:00Z');
  const r = await checkAndAdvanceAnchors(honest, file, { acknowledge: [{ stream: 'notes', seq: 1 }] });
  assert.equal(r.ok, true);
  assert.ok(r.check.warnings.some((w) => w.kind === 'checked_at_future'));
  assert.ok(!r.unreviewed.some((u) => u.kind === 'late_publish'));
});

test('a retry that finds its request ID taken by another writer says so (Round B12 M1)', async () => {
  const store = new ChainedStore(createMemoryBackend());
  const by = (id) => () => ({ format: 'test.note', version: 1, body: { text: 'x' }, writer: { kind: 'run', id } });
  assert.equal((await store.append('ledger', by('intruder'), { requestId: 'arm-a:2026-12-07:SPY' })).foreign, false, 'a fresh write is never foreign (Rounds A13 L4, B13 L1)');
  const mine = await store.append('ledger', by('arm-a'), { requestId: 'arm-a:2026-12-07:SPY' });
  assert.deepEqual([mine.created, mine.mismatch, mine.foreign], [false, false, true]);
  const again = await store.append('ledger', by('intruder'), { requestId: 'arm-a:2026-12-07:SPY' });
  assert.equal(again.foreign, false);
  const refused = await store.append('ledger', () => { throw new ValidationError('one per day'); }, { requestId: 'arm-a:2026-12-07:SPY' });
  assert.equal(refused.foreign, null);
});

test('numbers: whatever canonicalize writes reads back; digits a number cannot hold are refused; nesting is bounded (Rounds A12 M1, C12 L1, L2)', () => {
  for (const v of [1702000000000000000, 1e20, 1e21, 1.5e300, -12, 2 ** 53 + 2]) assert.equal(parseStrict(canonicalize(v)), v);
  assert.throws(() => parseStrict('9007199254740993'), (e) => e.code === 'VALIDATION' && /exactly/.test(e.message));
  assert.throws(() => parseStrict('{"ts":1702000000000000001}'), /exactly/);
  let deep = {};
  for (let i = 0, c = deep; i < 20000; i++) c = c.a = {};
  assert.throws(() => canonicalize(deep), (e) => e.code === 'VALIDATION' && /nesting/.test(e.message));
});

test('times without a zone, and junk, are refused wherever a time is read (Round C12 M1, L5)', async () => {
  const { toIso, addDays, dayOfWeek } = await import('../../core/shared/time.js');
  assert.equal(toIso('2026-12-07T15:15:00Z'), '2026-12-07T15:15:00.000Z');
  assert.equal(toIso('2026-12-07T10:15:00-05:00'), '2026-12-07T15:15:00.000Z');
  assert.equal(toIso(0), '1970-01-01T00:00:00.000Z');
  for (const bad of ['2026-12-07T15:15:00', '2026-12-07 15:15', null, true, '12', undefined, NaN, '2026-02-30T00:00:00Z']) assert.throws(() => toIso(bad), (e) => e.code === 'VALIDATION', String(bad));
  assert.throws(() => addDays('2026-13-40', 1), ValidationError);
  assert.throws(() => dayOfWeek('garbage'), ValidationError);
  assert.throws(() => makeTradingCalendar({ name: 'x', timezone: 'America/New_York', closeTime: '16:00', earlyCloseTime: '1pm' }), /earlyCloseTime/);
});

test('config: forbidden-tool patterns use the same rule as matching; duplicate instruments and fixed offsets are refused (Rounds C12 M2, L5, B12 L2)', async () => {
  const { toolMatches } = await import('../../core/shared/session.js');
  const arms = (p) => ({ arms: { A: { label: 'A', forbidden_tools: [] }, B: { label: 'B', forbidden_tools: [p] } } });
  assert.doesNotThrow(() => resolveConfig(arms('工具*')));
  assert.equal(toolMatches({ name: '工具_查询' }, ['工具*']), true);
  assert.throws(() => resolveConfig(arms('ꓟ*')), /letter or digit/);
  assert.doesNotThrow(() => resolveConfig(arms('λ*')), 'a Greek letter is compared as itself');
  for (const n of ['mɪngstreet__get_stock', 'miոgstreet_x', 'mingstreeᴛ_x', 'MINGꜱTREET_x']) assert.equal(toolMatches({ name: n }, ['*mingstreet*']), true, n);
  assert.equal(toolMatches({ name: 'web_search' }, ['*mingstreet*']), false);
  assert.equal(toolMatches({ name: '工具_查询_ab_cd_ef_gh' }, ['*mingstreet*']), false, 'other scripts are not wildcards');
  assert.throws(() => resolveConfig({ instruments: ['SPY', 'spy'] }), /duplicates/);
  assert.throws(() => resolveConfig({ timezone: '+05:00' }), /IANA/);
});

test('while the stored check time is ahead, new records go to a person and nothing counts as covered; a person can reset it (Rounds A13 M2, C13 M1)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fut2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const clock = fixedClock('2026-12-07T16:00:00Z'); // an hour ahead
  const store = new ChainedStore(createMemoryBackend(), { clock });
  await store.append('notes', note('n0'), { requestId: 'n0' });
  await checkAndAdvanceAnchors(store, file, { initialize: true });
  clock.set('2026-12-07T15:05:00Z');
  await store.append('notes', note('n1'), { requestId: 'n1' });
  clock.set('2026-12-07T15:10:00Z');
  let r = await checkAndAdvanceAnchors(store, file);
  assert.equal(r.covered_through, null);
  assert.deepEqual(r.unreviewed.map((u) => [u.seq, u.kind]).sort(), [[1, 'late_unjudged'], [1, 'time_backwards']]);
  r = await checkAndAdvanceAnchors(store, file, { resetCheckTime: true });
  assert.equal(r.covered_through, '2026-12-07T15:04:00.000Z');
  assert.equal(parseStrict(await readFile(file, 'utf8')).checked_at, '2026-12-07T15:10:00.000Z');
  assert.ok(r.generation >= 3, 'every write counts');
});

test('re-adopting a stream does not bring back its old clock warnings (Round A13 L3)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'readopt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const clock = fixedClock('2026-12-07T15:00:00Z');
  const store = new ChainedStore(createMemoryBackend(), { clock });
  await store.append('notes', note('n0'), { requestId: 'n0' });
  clock.set('2026-12-07T14:00:00Z'); // backdated an hour
  await store.append('notes', note('n1'), { requestId: 'n1' });
  clock.set('2026-12-07T15:30:00Z');
  await store.append('notes', note('n2'), { requestId: 'n2' });
  let r = await checkAndAdvanceAnchors(store, file, { initialize: true });
  const saved = parseStrict(await readFile(file, 'utf8'));
  await writeFile(file, canonicalize({ ...saved, heads: {}, unreviewed: [] }));
  r = await checkAndAdvanceAnchors(store, file, { acknowledgeStreams: ['notes'] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.unreviewed, []);
});

test('a restore lets through the reused request IDs a person accepted, and only those (Round B14 M2)', async () => {
  const { sealRecord } = await import('../../core/shared/envelope.js');
  const { recordPath, serializeRecord } = await import('../../core/shared/store/index.js');
  const W = { kind: 'run', id: 'arm-a' };
  const recs = [];
  let prev = null;
  for (const [i, rid] of [[0, 'x'], [1, 'x'], [2, 'y']]) {
    const r = sealRecord({ format: 'test.note', version: 1, stream: 'ledger', seq: i, prev, request_id: rid, written_at: `2026-12-07T15:1${i}:00.000Z`, writer: W, body: { text: String(i) } });
    recs.push(r);
    prev = r.fingerprint;
  }
  const refused = await new ChainedStore(createMemoryBackend()).beginRestore();
  await refused.importRecord(recs[0]);
  await assert.rejects(refused.importRecord(recs[1]), (e) => e.code === 'IMPORT_DUPLICATE_REQUEST');
  const dst = new ChainedStore(createMemoryBackend());
  const rs = await dst.beginRestore({ acceptedDuplicates: [{ stream: 'ledger', seq: 1 }] });
  for (const r of recs) assert.equal(await rs.importRecord(r), 'created');
  assert.equal((await dst.view('ledger')).byRequestId.get('x').seq, 0, 'the earlier record keeps the request ID');
  assert.equal(recordPath('ledger', 2), 'streams/ledger/00000/00000002.json');
  assert.ok(serializeRecord(recs[2]));
});

test('custody: an older copy of the anchors file is refused with minGeneration; settleMs follows the network timeout (Rounds B14 H1, L3)', async (t) => {
  const { settleMs, SETTLE_MS } = await import('../../core/shared/anchors.js');
  assert.equal(settleMs(), SETTLE_MS);
  assert.equal(settleMs({ networkTimeoutMs: 300_000 }), SETTLE_MS + 180_000);
  const dir = await mkdtemp(path.join(tmpdir(), 'gen-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const store = new ChainedStore(createMemoryBackend(), { clock: fixedClock('2026-12-07T15:00:00Z') });
  await store.append('notes', note('n0'), { requestId: 'n0' });
  const first = await checkAndAdvanceAnchors(store, file, { initialize: true });
  const old = await readFile(file, 'utf8');
  const second = await checkAndAdvanceAnchors(store, file, { minGeneration: first.generation });
  assert.equal(second.generation, first.generation + 1);
  await writeFile(file, old); // a fallback restore brings back the older copy
  const r = await checkAndAdvanceAnchors(store, file, { minGeneration: second.generation });
  assert.deepEqual([r.ok, r.reason], [false, 'CUSTODY_ROLLED_BACK']);
});

test('tool matching: capital Greek and Cyrillic lookalikes in a Latin name are caught (Round A14 M2)', async () => {
  const { toolMatches } = await import('../../core/shared/session.js');
  for (const n of ['MIΝGSTREET', 'ΜΙΝGSTRΕΕΤ_get', 'MINGSТREET']) assert.equal(toolMatches({ name: n }, ['*mingstreet*']), true, n);
  assert.equal(toolMatches({ name: 'сервер_поиска_данных' }, ['*mingstreet*']), false, 'an honest Cyrillic name is compared as itself');
});

test('times: fractional epoch ms are accepted (fraction dropped) (Round C14 M3)', async () => {
  const { toIso } = await import('../../core/shared/time.js');
  assert.equal(toIso(1000.7), '1970-01-01T00:00:01.000Z');
  assert.throws(() => toIso(1e20), (e) => e.code === 'VALIDATION');
});
