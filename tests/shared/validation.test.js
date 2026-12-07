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
  assert.throws(() => cal.sessionDate(1765120000000), /ISO time with a zone/);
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

test('a future-dated record is flagged and an Owner can write past it deliberately', async () => {
  const clock = fixedClock('2027-06-01T00:00:00Z');
  const store = new ChainedStore(createMemoryBackend(), { clock });
  await store.append('notes', note('from a clock far ahead'), { requestId: 'future' });
  clock.set('2026-12-07T15:00:00Z');
  const v = await store.verifyChain('notes');
  assert.deepEqual(v.problems.map((p) => p.kind), ['time_future']);
  await assert.rejects(store.append('notes', note('honest'), { requestId: 'h' }), (e) => e.code === 'CLOCK_BEHIND');
  const r = await store.append('notes', note('honest'), { requestId: 'h', acknowledgeClockSkew: true });
  assert.equal(r.created, true);
  assert.deepEqual((await store.verifyChain('notes')).problems.map((p) => p.kind).sort(), ['time_backwards', 'time_future']);
});

test('anchors only move forward and never after a failed check', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ianc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'anchors.json');
  const backend = createMemoryBackend();
  const store = new ChainedStore(backend);
  for (let i = 0; i < 3; i++) await store.append('notes', note(`n${i}`), { requestId: `n${i}` });
  let r = await checkAndAdvanceAnchors(store, file);
  assert.equal(r.ok, true);
  assert.equal(r.check.warnings[0].kind, 'no_anchors');
  assert.equal((await loadAnchors(file)).notes.seq, 2);
  backend._delete('streams/notes/00000/00000002.json');
  r = await checkAndAdvanceAnchors(new ChainedStore(backend), file);
  assert.equal(r.ok, false);
  assert.deepEqual(r.check.problems.map((p) => p.kind), ['truncated']);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).notes.seq, 2);
});
