import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer, MAX_BODY, DEFAULT_PORT } from '../../dashboard/server.js';
import { demoBackend } from '../../cli/lib/backend.js';

/** A raw request, so tests can set Host and Origin the way another site would. */
const req = (port, { method = 'GET', path = '/', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
    let data = ''; res.setEncoding('utf8');
    res.on('data', (c) => { data += c; });
    res.on('end', () => { let json = null; try { json = JSON.parse(data); } catch (e) { /* not JSON */ } resolve({ status: res.statusCode, headers: res.headers, text: data, json }); });
  });
  r.on('error', reject);
  if (body !== undefined) r.write(body);
  r.end();
});

const withServer = async (fn) => {
  const srv = await startServer({ backend: demoBackend('normal'), port: 0 });
  try { await fn(srv); } finally { await srv.close(); }
};

test('serves the page on 127.0.0.1 with a strict content policy', () => withServer(async (srv) => {
  assert.match(srv.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const r = await req(srv.port);
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /text\/html/);
  assert.match(r.headers['content-security-policy'], /default-src 'none'; script-src 'self'/);
  assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.doesNotMatch(r.text, /fixtures\.js/);
  for (const f of ['/app.css', '/util.js', '/charts.js', '/pages.js', '/main.js']) assert.equal((await req(srv.port, { path: f })).status, 200, f);
  assert.equal((await req(srv.port, { path: '/../package.json' })).status, 404);
  assert.equal((await req(srv.port, { path: '/server.js' })).status, 404);
}));

test('the link carries a long random key', () => withServer(async (srv) => {
  const u = new URL(srv.url('#/forecasts?label=LATE'));
  assert.equal(u.searchParams.get('k'), srv.key);
  assert.ok(srv.key.length >= 32);
  assert.equal(u.hash, '#/forecasts?label=LATE');
  assert.equal(new URL(srv.url('/runs')).hash, '#/runs');
}));

test('the API needs the key', () => withServer(async (srv) => {
  assert.equal((await req(srv.port, { path: '/api/snapshot' })).status, 401);
  assert.equal((await req(srv.port, { path: '/api/snapshot', headers: { 'x-integrity-key': srv.key + 'x' } })).status, 401);
  const ok = await req(srv.port, { path: '/api/snapshot', headers: { 'x-integrity-key': srv.key } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.format, 'dashboard.snapshot');
  assert.equal(ok.json.demo, true);
  const rd = await req(srv.port, { path: '/api/snapshot?project=release-dates', headers: { 'x-integrity-key': srv.key } });
  assert.equal(rd.json.project.id, 'release-dates');
}));

test('requests addressed to another host name are refused (DNS rebinding)', () => withServer(async (srv) => {
  const r = await req(srv.port, { path: '/api/snapshot', headers: { host: `evil.example:${srv.port}`, 'x-integrity-key': srv.key } });
  assert.equal(r.status, 421);
  assert.equal((await req(srv.port, { headers: { host: 'evil.example' } })).status, 421);
  assert.equal((await req(srv.port, { headers: { host: `localhost:${srv.port}` } })).status, 200);
}));

test('saves only from the page itself, as JSON, within the size limit', () => withServer(async (srv) => {
  const k = { 'x-integrity-key': srv.key, 'content-type': 'application/json' };
  const rev = (await req(srv.port, { path: '/api/snapshot', headers: { 'x-integrity-key': srv.key } })).json.rev;
  const body = JSON.stringify({ outcome_id: 'NVDA@2026-12-02', reason: 'test', preview: true, rev });
  assert.equal((await req(srv.port, { method: 'POST', path: '/api/disputes', headers: Object.assign({ origin: 'https://evil.example' }, k), body })).status, 403);
  assert.equal((await req(srv.port, { method: 'POST', path: '/api/disputes', headers: { 'x-integrity-key': srv.key, 'content-type': 'text/plain' }, body })).status, 415);
  assert.equal((await req(srv.port, { method: 'POST', path: '/api/disputes', headers: k, body: '{nope' })).status, 400);
  assert.equal((await req(srv.port, { method: 'POST', path: '/api/disputes', headers: k, body: '[]' })).status, 400);
  const big = await req(srv.port, { method: 'POST', path: '/api/disputes', headers: k, body: JSON.stringify({ reason: 'x'.repeat(MAX_BODY) }) });
  assert.equal(big.status, 413);
  assert.equal(big.json.code, 'TOO_LARGE');
  // without a length up front (chunked), the limit still holds and the client still gets the answer
  const chunked = await new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: srv.port, method: 'POST', path: '/api/disputes', headers: k }, (res) => { res.resume(); resolve(res.statusCode); });
    r.on('error', reject);
    r.write('{"reason":"'); r.write('x'.repeat(MAX_BODY + 10)); r.end('"}');
  });
  assert.equal(chunked, 413);
  assert.equal((await req(srv.port, { method: 'DELETE', path: '/api/disputes', headers: k })).status, 405);
  const pv = await req(srv.port, { method: 'POST', path: '/api/disputes', headers: Object.assign({ origin: srv.origin }, k), body });
  assert.equal(pv.status, 200);
  assert.equal(pv.json.preview, true);
  assert.equal(pv.json.record.format, 'ledger.dispute');
}));

test('a refused write keeps the backend’s status and message', () => withServer(async (srv) => {
  const k = { 'x-integrity-key': srv.key, 'content-type': 'application/json' };
  const rev = (await req(srv.port, { path: '/api/snapshot', headers: { 'x-integrity-key': srv.key } })).json.rev;
  const r = await req(srv.port, { method: 'POST', path: '/api/disputes', headers: k, body: JSON.stringify({ outcome_id: 'AVGO@2026-12-01', reason: 'again', rev }) });
  const norev = await req(srv.port, { method: 'POST', path: '/api/disputes', headers: k, body: JSON.stringify({ outcome_id: 'NVDA@2026-12-02', reason: 'x', preview: true }) });
  assert.equal(norev.json.code, 'STALE_PAGE', 'a write without the page’s rev is refused');
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'ALREADY_DISPUTED');
  const stale = await req(srv.port, { method: 'POST', path: '/api/pause', headers: k, body: JSON.stringify({ reason: 'x', rev: -1 }) });
  assert.equal(stale.json.code, 'STALE_PAGE');
}));

test('a backend failure is a 500 with its message, and the server keeps going', async () => {
  const lines = [];
  const backend = { snapshot: async () => { throw Object.assign(new Error('Couldn’t read the data repository.'), { code: 'REPO_UNREADABLE' }); }, get: async () => ({}), post: async () => ({ ok: true }) };
  const srv = await startServer({ backend, port: 0, log: (m) => lines.push(m) });
  try {
    const r = await req(srv.port, { path: '/api/snapshot', headers: { 'x-integrity-key': srv.key } });
    assert.equal(r.status, 500);
    assert.equal(r.json.code, 'REPO_UNREADABLE');
    assert.equal(r.json.error, 'Couldn’t read the data repository.');
    assert.equal(lines.length, 1);
    assert.equal((await req(srv.port)).status, 200);
  } finally { await srv.close(); }
});

test('a malformed address is a 400, not a crash', () => withServer(async (srv) => {
  const r = await req(srv.port, { path: '//', headers: { 'x-integrity-key': srv.key } });
  assert.ok(r.status === 404 || r.status === 400, String(r.status));
  assert.equal((await req(srv.port)).status, 200);
}));

test('port 0 picks a free port; the default is the usual one', async () => {
  const srv = await startServer({ backend: demoBackend('normal'), port: 0 });
  try { assert.notEqual(srv.port, 0); } finally { await srv.close(); }
  assert.equal(DEFAULT_PORT, 4317);
});

test('saved responses and captures are read through the backend', () => withServer(async (srv) => {
  const k = { 'x-integrity-key': srv.key };
  const c = await req(srv.port, { path: '/api/captures/C-20261201-1015', headers: k });
  assert.equal(c.status, 200);
  assert.equal(c.json.kind, 'capture');
  assert.equal((await req(srv.port, { path: '/api/captures/nope', headers: k })).status, 404);
  assert.equal((await req(srv.port, { path: '/api/other', headers: k })).status, 404);
}));

test('odd paths and odd backend answers get a clear error, not a crash', () => withServer(async (srv) => {
  const k = { 'x-integrity-key': srv.key };
  assert.equal((await req(srv.port, { path: '/api/responses/%ZZ', headers: k })).status, 400);
  const nope = await req(srv.port, { method: 'POST', path: '/api/nope', headers: Object.assign({ 'content-type': 'application/json' }, k), body: '{}' });
  assert.equal(nope.status, 404);
}));

test('a backend that answers with something other than an object gets 502', async () => {
  const backend = { snapshot: async () => 'hi', get: async () => undefined, post: async () => ({ ok: true, status: 100 }) };
  const srv = await startServer({ backend, port: 0 });
  try {
    const k = { 'x-integrity-key': srv.key };
    assert.equal((await req(srv.port, { path: '/api/snapshot', headers: k })).status, 502);
    assert.equal((await req(srv.port, { path: '/api/captures/C-1', headers: k })).status, 502);
    const p = await req(srv.port, { method: 'POST', path: '/api/pause', headers: Object.assign({ 'content-type': 'application/json' }, k), body: '{}' });
    assert.equal(p.status, 200);
  } finally { await srv.close(); }
});

test('the HTTP status and the answer’s body always agree', async () => {
  const answers = { '/api/pause': { status: 404, code: 'NOT_FOUND' }, '/api/resume': { ok: true, status: 500 }, '/api/reviews': { ok: false, status: 200, code: 'X' }, '/api/closures': { ok: true } };
  const backend = { snapshot: async () => ({}), get: async () => ({}), post: async (p) => answers[p], usage: async () => { throw new Error('disk full'); } };
  const srv = await startServer({ backend, port: 0 });
  try {
    const h = { 'content-type': 'application/json', 'x-integrity-key': srv.key };
    const post = (path, body = '{}') => req(srv.port, { method: 'POST', path, headers: h, body });
    for (const [path, want, ok] of [['/api/pause', 404, false], ['/api/resume', 200, true], ['/api/reviews', 400, false], ['/api/closures', 200, true]]) {
      const r = await post(path);
      assert.equal(r.status, want, path);
      assert.equal(r.json.status, want, path);
      assert.equal(r.json.ok, ok, path);
    }
    const u = await post('/api/usage', '{"event":"visit"}');
    assert.equal(u.status, 200);
    assert.equal(u.json.ok, true);
  } finally { await srv.close(); }
});
