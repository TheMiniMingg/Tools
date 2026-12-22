// integrity export and integrity restore on made-up records written through core's real ledger.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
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
  assert.match(flat(dry), /Every record the anchors file says was checked is in it, unchanged \(ledger through #62\)/);
  assert.doesNotMatch(flat(dry), /checked for damage only/);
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
  assert.match(flat(again), /already holds 63 records\./);
  assert.match(flat(again), /✓ Nothing to add: \S+ already holds every record of this export\./);
  assert.doesNotMatch(flat(again), /custody has to be started again/);
  // The same from the very repository the export came from.
  const same = await run(['restore', file, '--anchors', af, '--yes'], { cwd: dir });
  assert.equal(same.code, 0, same.err);
  assert.match(flat(same), /Nothing to add/);
  assert.doesNotMatch(flat(same), /new repository/);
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
  assert.match(flat(ne), /The data repository holds records that aren’t this export’s .*past the end of this export.* Restore only into a new, empty data repository/);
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
  assert.match(flat(both), /Give --anchors or --no-anchors, not both/);
  const na = await run(['restore', file, '--no-anchors', '--dry-run']);
  assert.equal(na.code, 0, na.err);
  assert.match(flat(na), /! You passed --no-anchors, so this checked the file for damage only\. It can’t show the file wasn’t forged/);
  // A blank or emptied anchors file is not "no custody yet": it needs --no-anchors on purpose.
  const blank = path.join(out, 'blank.json'); fs.writeFileSync(blank, '');
  const bl = await run(['restore', file, '--anchors', blank, '--dry-run']);
  assert.equal(bl.code, 2);
  assert.match(flat(bl), /holds no anchors .* run again with --no-anchors instead/);
  const real = path.join(out, 'real.json'); await anchorsFor(dir, real);
  const emptied = path.join(out, 'emptied.json'); fs.writeFileSync(emptied, JSON.stringify(Object.assign(JSON.parse(fs.readFileSync(real, 'utf8')), { heads: {} })));
  assert.equal((await run(['restore', file, '--anchors', emptied, '--dry-run'])).code, 2);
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
  assert.match(flat(dflt), /is inside the data repository/);
  fs.mkdirSync(path.join(dir, '..cache'));
  assert.equal((await run(['export', '--data', dir, '--out', path.join(dir, '..cache', 'x.jsonl')])).code, 2); // a folder named ..cache is still inside
  const folder = await run(['export', '--data', dir, '--out', out]);
  assert.equal(folder.code, 2);
  assert.match(flat(folder), /is a folder/);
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

test('bad flag values are usage errors, not a bad export', { skip: NEEDS }, async () => {
  const dir = await madeUp(), out = tmp(), file = path.join(out, 'x.jsonl');
  for (const v of [',', ' , ', '']) {
    const r = await run(['export', '--data', dir, '--out', path.join(out, `s${v.length}.jsonl`), `--streams=${v}`]);
    assert.equal(r.code, 2, JSON.stringify(v));
    assert.match(flat(r), /--streams takes stream names|--streams needs a value/);
  }
  const bad = await run(['export', '--data', dir, '--out', file, '--missing-blob-ok', 'abc']);
  assert.equal(bad.code, 2);
  assert.match(flat(bad), /--missing-blob-ok takes blob fingerprints .* “abc” isn’t one/);
  assert.ok(!fs.existsSync(file));
  assert.equal((await run(['export', '--data', dir, '--out', file])).code, 0);
  const rb = await run(['restore', file, '--no-anchors', '--dry-run', '--missing-blob-ok', 'abc']);
  assert.equal(rb.code, 2);
  assert.doesNotMatch(flat(rb), /doesn’t check out/);
  // A fingerprint passed on export is repeated in the suggested check.
  const fp = 'sha256:' + 'a'.repeat(64);
  const ex = await run(['export', '--data', dir, '--out', path.join(out, 'y.jsonl'), '--missing-blob-ok', fp]);
  assert.equal(ex.code, 0, ex.err);
  assert.match(flat(ex), new RegExp(`--dry-run --anchors <anchors file> --missing-blob-ok ${fp}`));
});

test('records newer than the anchors are named as checked for damage only', { skip: NEEDS }, async () => {
  const dir = await madeUp(), out = tmp(), af = path.join(out, 'anchors.json'), file = path.join(out, 'x.jsonl');
  await anchorsFor(dir, af);
  const o = JSON.parse((await run(['ledger', 'list', '--status', 'waiting', '--json', '--data', dir])).out)[0].outcome_id;
  assert.equal((await run(['ledger', 'close', o, '--reason', 'made-up', '--yes', '--data', dir], { env: { INTEGRITY_USER: 'tester' } })).code, 0);
  assert.equal((await run(['export', '--data', dir, '--out', file])).code, 0);
  const r = await run(['restore', file, '--anchors', af, '--dry-run']);
  assert.equal(r.code, 0, r.err);
  assert.match(flat(r), /Every record the anchors file says was checked is in it, unchanged \(ledger through #62\)/);
  assert.match(flat(r), /! Newer than the anchors, so checked for damage only, not forgery: ledger #63–#\d+\./);
  assert.deepEqual(JSON.parse((await run(['restore', file, '--anchors', af, '--dry-run', '--json'])).out).past_anchors.length, 1);
});

test('a file whose anchored record was replaced is refused, even with every hash recomputed', { skip: NEEDS }, async () => {
  const dir = await madeUp(), out = tmp(), af = path.join(out, 'anchors.json'), file = path.join(out, 'x.jsonl');
  await anchorsFor(dir, af);
  assert.equal((await run(['export', '--data', dir, '--out', file])).code, 0);
  // Same length, different head: as if the export were rebuilt from changed records.
  const a = JSON.parse(fs.readFileSync(af, 'utf8'));
  a.heads.ledger.fingerprint = 'sha256:' + 'b'.repeat(64);
  const forged = path.join(out, 'forged-anchors.json'); fs.writeFileSync(forged, JSON.stringify(a));
  const r = await run(['restore', file, '--anchors', forged, '--dry-run']);
  assert.equal(r.code, 1);
  assert.match(flat(r), /The export doesn’t check out, so nothing was restored/);
});

test('restore is refused on a read-only (offline) git checkout before it asks', { skip: NEEDS }, async () => {
  const dir = await madeUp(), out = tmp(), file = path.join(out, 'x.jsonl');
  assert.equal((await run(['export', '--data', dir, '--out', file])).code, 0);
  const target = emptyDataFolder(dir);
  const r = await run(['restore', file, '--no-anchors', '--yes', '--data', target], { openDataStore: async () => ({ store: {}, dir: target, isGit: true, offline: true, project: 'made-up' }) });
  assert.equal(r.code, 2);
  assert.match(flat(r), /INTEGRITY_OFFLINE is set, which opens the data repository read only, so nothing was restored/);
  assert.doesNotMatch(flat(r), /It will be restored into/);
});

test('a restore that fails while writing never says nothing was restored', { skip: NEEDS }, async () => {
  const dir = await madeUp(), out = tmp(), file = path.join(out, 'x.jsonl');
  assert.equal((await run(['export', '--data', dir, '--out', file])).code, 0);
  const shared = await import('../../core/shared/index.js');
  const target = emptyDataFolder(dir);
  const real = await shared.openStore({ type: 'files', dir: target });
  let n = 0;
  // A store that fails after a few records, the way a refused push or a lost network does.
  const store = new Proxy(real, { get(o, k) { if (k === 'beginRestore') return async (x) => { const r = await o.beginRestore(x); return { importRecord: async (rec) => { if (++n > 5) { const e = new Error('git push was refused'); e.code = 'REMOTE_UNAVAILABLE'; throw e; } return r.importRecord(rec); } }; }; const v = o[k]; return typeof v === 'function' ? v.bind(o) : v; } });
  const r = await run(['restore', file, '--no-anchors', '--yes', '--data', target], { openDataStore: async () => ({ store, dir: target, isGit: false, offline: false, project: 'made-up' }) });
  assert.equal(r.code, 1);
  assert.match(flat(r), /The restore stopped: git push was refused\. Some records or blobs may already be in the data repository\. Running the same command again is safe/);
  assert.doesNotMatch(flat(r), /nothing was restored|doesn’t check out/i);
  const again = await run(['restore', file, '--no-anchors', '--yes', '--data', target]);
  assert.equal(again.code, 0, again.err);
  assert.match(flat(again), /already holds 5 records\./);
  assert.match(flat(again), /Restored 58 records \(5 more were already there\)/);
});

test('restore help doesn’t offer the save-preview flags it doesn’t take', async () => {
  const h = await run(['restore', '--help']);
  assert.doesNotMatch(h.out, /--accept-warnings|--request-id/);
  assert.match(h.out.replace(/\s+/g, ' '), /refused there with INTEGRITY_OFFLINE=1/);
  assert.match(h.out.replace(/\s+/g, ' '), /copy of the anchors file saved with the export/);
});

test('a restore stopped by records not yet on GitHub says part may be in, and to push and rerun', { skip: NEEDS }, async () => {
  const dir = await madeUp(), out = tmp(), file = path.join(out, 'x.jsonl');
  assert.equal((await run(['export', '--data', dir, '--out', file])).code, 0);
  const shared = await import('../../core/shared/index.js');
  const target = emptyDataFolder(dir);
  const real = await shared.openStore({ type: 'files', dir: target });
  let n = 0;
  const store = new Proxy(real, { get(o, k) { if (k === 'beginRestore') return async (x) => { const r = await o.beginRestore(x); return { importRecord: async (rec) => { if (++n > 9) { const e = new Error('an identical copy is not yet on the remote'); e.code = 'CONFLICT'; throw e; } return r.importRecord(rec); } }; }; const v = o[k]; return typeof v === 'function' ? v.bind(o) : v; } });
  const r = await run(['restore', file, '--no-anchors', '--yes', '--data', target], { openDataStore: async () => ({ store, dir: target, isGit: true, offline: false, project: 'made-up' }) });
  assert.equal(r.code, 1);
  assert.match(flat(r), /The restore stopped: the data repository has records that aren’t on GitHub yet .* Some of this export may already be in it\. .* run the same command again/);
});

test('a part export (--streams) is checked against its own streams’ anchors, and others are named', { skip: NEEDS }, async () => {
  const dir = await madeUp(), out = tmp(), af = path.join(out, 'anchors.json'), file = path.join(out, 'x.jsonl');
  await anchorsFor(dir, af);
  const nope = await run(['export', '--data', dir, '--out', file, '--streams', 'nope']);
  assert.equal(nope.code, 2);
  assert.match(flat(nope), /There’s no stream nope in this data repository\. Streams: ledger\./);
  assert.equal((await run(['export', '--data', dir, '--out', file, '--streams', 'ledger'])).code, 0);
  // An anchors file that also names a stream this part doesn't hold.
  const a = JSON.parse(fs.readFileSync(af, 'utf8'));
  a.heads.inspector = { seq: 3, fingerprint: 'sha256:' + 'c'.repeat(64) };
  const wide = path.join(out, 'wide.json'); fs.writeFileSync(wide, JSON.stringify(a));
  const r = await run(['restore', file, '--anchors', wide, '--dry-run']);
  assert.equal(r.code, 0, r.err);
  assert.match(flat(r), /Every record the anchors file says was checked is in it, unchanged \(ledger through #62\)/);
  assert.match(flat(r), /! Not in this export, though the anchors file names them: inspector\./);
});

test('an anchors file newer than the export points to the copy saved with it', { skip: NEEDS }, async () => {
  const dir = await madeUp(), out = tmp(), af = path.join(out, 'anchors.json'), file = path.join(out, 'x.jsonl');
  assert.equal((await run(['export', '--data', dir, '--out', file])).code, 0);
  const o = JSON.parse((await run(['ledger', 'list', '--status', 'waiting', '--json', '--data', dir])).out)[0].outcome_id;
  assert.equal((await run(['ledger', 'close', o, '--reason', 'made-up', '--yes', '--data', dir], { env: { INTEGRITY_USER: 'tester' } })).code, 0);
  await anchorsFor(dir, af);
  const r = await run(['restore', file, '--anchors', af, '--dry-run']);
  assert.equal(r.code, 1);
  assert.match(flat(r), /pass the copy that was saved with the export instead/);
});

test('a git checkout is opened with the anchors file’s accepted lists, and a bad one is refused', { skip: NEEDS }, async () => {
  const src = await madeUp(), out = tmp(), base = tmp();
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  git(base, 'init', '-q', '--bare', '-b', 'main', 'o.git');
  git(base, 'clone', '-q', path.join(base, 'o.git'), 'w');
  const w = path.join(base, 'w');
  git(w, 'checkout', '-q', '-B', 'main'); git(w, 'config', 'user.name', 'tester'); git(w, 'config', 'user.email', 'tester@example.invalid');
  fs.copyFileSync(path.join(src, 'integrity.config.json'), path.join(w, 'integrity.config.json'));
  git(w, 'add', '.'); git(w, 'commit', '-qm', 'config'); git(w, 'push', '-q', 'origin', 'main');
  const bad = path.join(out, 'bad.json'); fs.writeFileSync(bad, '{"custody": 2}');
  const r = await run(['export', '--data', w, '--out', path.join(out, 'x.jsonl')], { env: { INTEGRITY_ANCHORS: bad } });
  assert.equal(r.code, 2);
  assert.match(flat(r), /bad\.json can’t be read as an anchors file/);
  const af = path.join(out, 'anchors.json'); await anchorsFor(src, af);
  const ok = await run(['export', '--data', w, '--out', path.join(out, 'y.jsonl')], { env: { INTEGRITY_ANCHORS: af } });
  assert.equal(ok.code, 0, ok.err);
  assert.match(flat(ok), /Exported 0 records/);
  const st = await run(['status', '--data', w], { env: { INTEGRITY_ANCHORS: bad } }); // the dashboard backend opens it the same way
  assert.equal(st.code, 2);
  assert.match(flat(st), /can’t be read as an anchors file/);
});
