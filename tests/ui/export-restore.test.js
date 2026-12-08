// integrity export and integrity restore on made-up records written through core's real ledger.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run } from './helpers.js';
import { NEEDS, tmp, madeUp } from './made-up.js';

const flat = (r) => (r.out + r.err).replace(/ \\\n\s*/g, ' ').replace(/\s+/g, ' '); // joins commands wrapped with a trailing backslash
const anchorsFor = async (dir, file) => {
  const shared = await import('../../core/shared/index.js');
  const r = await shared.checkAndAdvanceAnchors(await shared.openStore({ type: 'files', dir }), file, { initialize: true });
  assert.ok(r.ok, r.reason);
  return r;
};
const emptyDataFolder = (from) => { const d = tmp(); fs.copyFileSync(path.join(from, 'integrity.config.json'), path.join(d, 'integrity.config.json')); return d; };

test('export, check and restore give the same records, and the same answer', { skip: NEEDS }, async () => {
  const dir = await madeUp(), out = tmp(), file = path.join(out, 'x.jsonl'), af = path.join(out, 'anchors.json');
  const ex = await run(['export', '--data', dir, '--out', file]);
  assert.equal(ex.code, 0, ex.err);
  assert.match(flat(ex), /✓ Exported 63 records in 1 stream and 0 blobs/);
  assert.match(ex.out, /^ {2}ledger +63 records +head #62 sha256:/m);
  assert.match(flat(ex), /integrity restore \S+x\.jsonl --dry-run --anchors <anchors file>/);
  assert.doesNotMatch(ex.out, /--data/); // the check needs no data repository
  await anchorsFor(dir, af);
  const dry = await run(['restore', file, '--anchors', af, '--dry-run']); // no --data: checking needs none
  assert.equal(dry.code, 0, dry.err);
  assert.match(flat(dry), /The export checks out: 63 records in 1 stream/);
  assert.match(flat(dry), /exactly the records the anchors file says were checked \(ledger through #62\)/);
  assert.match(dry.out, /--dry-run: nothing was restored\./);
  const target = emptyDataFolder(dir);
  const rs = await run(['restore', file, '--anchors', af, '--yes', '--data', target]);
  assert.equal(rs.code, 0, rs.err);
  assert.match(flat(rs), /✓ Restored 63 records and 0 blobs into /);
  assert.match(flat(rs), /custody has to be started again/);
  // Byte for byte the same records, so the same answer.
  const a = JSON.parse((await run(['status', '--json', '--data', dir])).out), b = JSON.parse((await run(['status', '--json', '--data', target])).out);
  assert.deepEqual(b.verdict, a.verdict);
  assert.deepEqual(b.summary, a.summary);
  // Restoring the same export again creates nothing.
  const again = await run(['restore', file, '--anchors', af, '--yes', '--data', target]);
  assert.equal(again.code, 0, again.err);
  assert.match(flat(again), /Restored 0 records \(63 more were already there, from an earlier try\)/);
  // JSON answers carry core's result.
  const js = JSON.parse((await run(['restore', file, '--anchors', af, '--dry-run', '--json'])).out);
  assert.equal(js.records, 63);
  assert.equal(js.anchors_checked, true);
});

test('restore refuses a store that holds other records, and a file the anchors don’t match', { skip: NEEDS }, async () => {
  const dir = await madeUp(), out = tmp(), file = path.join(out, 'x.jsonl'), af = path.join(out, 'anchors.json');
  assert.equal((await run(['export', '--data', dir, '--out', file])).code, 0);
  await anchorsFor(dir, af);
  // The same made-up records plus one more: a store that has moved on from this export.
  const extra = await madeUp();
  const o = JSON.parse((await run(['ledger', 'list', '--status', 'waiting', '--json', '--data', extra])).out)[0].outcome_id;
  assert.equal((await run(['ledger', 'close', o, '--reason', 'made-up', '--yes', '--data', extra], { env: { INTEGRITY_USER: 'tester' } })).code, 0);
  const ne = await run(['restore', file, '--anchors', af, '--yes', '--data', extra]);
  assert.equal(ne.code, 1);
  assert.match(flat(ne), /already holds records that aren’t this export’s .* Nothing was written/);
  // Anchors from that other store: the file is not the one that was checked.
  const af2 = path.join(out, 'other-anchors.json');
  await anchorsFor(extra, af2);
  const forged = await run(['restore', file, '--anchors', af2, '--dry-run']);
  assert.equal(forged.code, 1);
  assert.match(flat(forged), /The export doesn’t check out, so nothing was restored/);
});

test('restore needs the anchors to be named, and says when it can only check for damage', { skip: NEEDS }, async () => {
  const dir = await madeUp(), out = tmp(), file = path.join(out, 'x.jsonl');
  assert.equal((await run(['export', '--data', dir, '--out', file])).code, 0);
  const none = await run(['restore', file, '--dry-run']);
  assert.equal(none.code, 2);
  assert.match(flat(none), /Give --anchors <file>/);
  const typo = await run(['restore', file, '--anchors', path.join(out, 'no-such.json'), '--dry-run']);
  assert.equal(typo.code, 2);
  assert.match(flat(typo), /There’s no anchors file at /); // a mistyped path never turns the check off
  const both = await run(['restore', file, '--anchors', 'a', '--no-anchors', '--dry-run']);
  assert.equal(both.code, 2);
  const na = await run(['restore', file, '--no-anchors', '--dry-run']);
  assert.equal(na.code, 0, na.err);
  assert.match(flat(na), /! You passed --no-anchors, so this checked the file for damage only\. It can’t show the file wasn’t forged/);
  const blank = path.join(out, 'blank.json'); fs.writeFileSync(blank, '');
  const bl = await run(['restore', file, '--anchors', blank, '--dry-run']);
  assert.equal(bl.code, 0, bl.err);
  assert.match(flat(bl), /The anchors file has no anchors yet \(custody hasn’t started\), so this checked the file for damage only/);
  // A damaged file is refused before anything is written.
  const bad = path.join(out, 'bad.jsonl');
  fs.writeFileSync(bad, fs.readFileSync(file, 'utf8').replace('"made-up"', '"made-uq"'));
  const dmg = await run(['restore', bad, '--no-anchors', '--yes', '--data', emptyDataFolder(dir)]);
  assert.equal(dmg.code, 1);
  assert.match(flat(dmg), /doesn’t check out, so nothing was restored/);
  // No terminal to ask in: nothing is restored without --yes.
  const ny = await run(['restore', file, '--no-anchors', '--data', emptyDataFolder(dir)]);
  assert.equal(ny.code, 2);
  assert.match(flat(ny), /nothing was restored\. Add --yes/);
});

test('export keeps its file out of the data repository and never replaces one', { skip: NEEDS }, async () => {
  const dir = await madeUp(), out = tmp();
  const inside = await run(['export', '--data', dir, '--out', path.join(dir, 'x.jsonl')]);
  assert.equal(inside.code, 2);
  assert.match(flat(inside), /is inside the data repository/);
  const dflt = await run(['export', '--data', dir], { cwd: dir }); // the default name lands in this folder: the data repository
  assert.equal(dflt.code, 2);
  const f = path.join(out, 'x.jsonl'); fs.writeFileSync(f, 'keep me');
  const ex = await run(['export', '--data', dir, '--out', f]);
  assert.equal(ex.code, 2);
  assert.match(flat(ex), /already exists/);
  assert.equal(fs.readFileSync(f, 'utf8'), 'keep me');
  const ok = await run(['export', '--data', dir], { cwd: out });
  assert.equal(ok.code, 0, ok.err);
  assert.ok(fs.readdirSync(out).some((n) => /^integrity-export-made-up-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)));
});

test('export and restore aren’t offered on the demo', async () => {
  for (const c of [['export', '--demo'], ['restore', 'x.jsonl', '--demo', '--no-anchors']]) {
    const r = await run(c);
    assert.equal(r.code, 2, c.join(' '));
    assert.match(flat(r), /works on a real data repository/);
  }
  const help = await run(['--help']);
  assert.match(help.out, /export +Save every record and blob/);
  assert.doesNotMatch(help.out, /Still to come:.*export/);
});
