// The dashboard's local server: `integrity open` starts it.
//
// It listens on 127.0.0.1 only and serves the page plus a small JSON API over a
// backend (cli/lib/backend.js). Every API call needs the key that `integrity open`
// puts in the link, and every request must name this computer as its host, so
// another website open in the same browser can't read or write anything (that
// includes DNS rebinding, where a site points its own name at 127.0.0.1).

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, 'public');
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/util.js': ['util.js', 'text/javascript; charset=utf-8'],
  '/charts.js': ['charts.js', 'text/javascript; charset=utf-8'],
  '/pages.js': ['pages.js', 'text/javascript; charset=utf-8'],
  '/main.js': ['main.js', 'text/javascript; charset=utf-8']
};
export const MAX_BODY = 64 * 1024;
/**
 * The usual port. Staying on one port keeps the page's own settings (theme, saved views)
 * from one `integrity open` to the next, since a browser keeps them per address.
 */
export const DEFAULT_PORT = 4317;
const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'cache-control': 'no-store'
};

const sameKey = (a, b) => {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/**
 * Start the server on `port` (0 for any free port). Returns { url(page, project), origin, key, port, close() }.
 * `url` is the link to open: it carries the key, which the page keeps for its tab only.
 */
export const startServer = async ({ backend, port = DEFAULT_PORT, log = () => {} } = {}) => {
  if (!backend) throw new Error('startServer needs a backend');
  const files = {};
  for (const [route, [name, type]] of Object.entries(FILES)) files[route] = { body: fs.readFileSync(path.join(PUBLIC, name)), type };
  const key = crypto.randomBytes(24).toString('base64url');
  let hosts = [], origins = [];

  const send = (res, status, body, type = 'application/json; charset=utf-8') => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    res.writeHead(status, Object.assign({ 'content-type': type, 'content-length': buf.length }, HEADERS));
    res.end(buf);
  };
  const fail = (res, status, code, error) => send(res, status, { ok: false, status, code, error });
  // Too large: stop keeping the bytes, answer 413 and close the connection once it's sent.
  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = []; let size = 0, over = false;
    req.on('data', (c) => { if (over) return; size += c.length; if (size > MAX_BODY) { over = true; chunks.length = 0; reject(Object.assign(new Error('too large'), { status: 413 })); } else chunks.push(c); });
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
  const tooLarge = (res) => { res.setHeader('connection', 'close'); fail(res, 413, 'TOO_LARGE', 'That request is too large. Nothing was saved.'); };
  // A backend answer's own status wins; anything it throws is a 500 with its message.
  // Backend answers always go out as JSON, whatever their type.
  const json = (res, status, x) => send(res, status, JSON.stringify(x === undefined ? null : x));
  // A status the backend names is used only if it's an ordinary answer with a body (200 to 599, not 204 or 304).
  // Success only as 200 to 299 (not 204 or 205); a refusal only as 400 to 599.
  const okStatus = (n, ok) => Number.isInteger(n) && (ok === false ? n >= 400 && n <= 599 : n >= 200 && n <= 299 && n !== 204 && n !== 205);
  const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
  // The HTTP status and the body always agree: an answer with no `ok` and a status of 400 or more is a
  // refusal, and the status actually sent is written into the body (unless `status` there is record data).
  const answer = (res, out) => {
    if (!isObj(out)) return fail(res, 502, 'BAD_BACKEND', 'The local data reader gave an answer the page can’t use. Nothing was saved.');
    const numeric = Number.isInteger(out.status);
    const ok = typeof out.ok === 'boolean' ? out.ok : !(numeric && out.status >= 400);
    const status = okStatus(out.status, ok) ? out.status : ok ? 200 : 400;
    return json(res, status, Object.assign({}, out, { ok }, numeric || out.status === undefined ? { status } : {}));
  };
  const WRITES = ['/api/disputes', '/api/settlements', '/api/disputes/reject', '/api/closures', '/api/reviews', '/api/pause', '/api/resume', '/api/settings', '/api/settings/reset', '/api/keys/new', '/api/keys/test', '/api/keys/rotate'];

  const handle = async (req, res) => {
    if (!hosts.includes(String(req.headers.host || '').toLowerCase())) return fail(res, 421, 'WRONG_HOST', 'This server only answers requests addressed to this computer.');
    let url;
    if (!/^\/(?!\/)/.test(String(req.url)) || String(req.url).includes('\\')) return fail(res, 400, 'BAD_URL', 'That address isn’t valid.');
    try { url = new URL(req.url, 'http://x'); } catch (e) { return fail(res, 400, 'BAD_URL', 'That address isn’t valid.'); }
    if (req.method === 'GET' && files[url.pathname]) { const f = files[url.pathname]; return send(res, 200, f.body, f.type); }
    if (!url.pathname.startsWith('/api/')) return fail(res, 404, 'NOT_FOUND', 'Nothing at that address.');
    if (!sameKey(req.headers['x-integrity-key'], key)) return fail(res, 401, 'NO_KEY', 'This link’s key doesn’t match. Run `integrity open` again for a new link.');
    if (req.method === 'GET') {
      if (url.pathname === '/api/snapshot') {
        // The page stays open while others save, so every read pulls the data repository first.
        const snap = await backend.snapshot(url.searchParams.get('project') || undefined, { pull: true });
        return isObj(snap) ? json(res, 200, snap) : fail(res, 502, 'BAD_BACKEND', 'The local data reader gave an answer the page can’t use.');
      }
      const m = /^\/api\/(responses|captures)\/([^/]+)$/.exec(url.pathname);
      if (m) {
        let id; try { id = decodeURIComponent(m[2]); } catch (e) { return fail(res, 400, 'BAD_URL', 'That address isn’t valid.'); }
        if (!/^[A-Za-z0-9:._-]{1,200}$/.test(id)) return fail(res, 404, 'NOT_FOUND', 'Nothing at that address.');
        return answer(res, await backend.get(`/api/${m[1]}/${id}`));
      }
      return fail(res, 404, 'NOT_FOUND', 'Nothing at that address.');
    }
    if (req.method !== 'POST') return fail(res, 405, 'METHOD', 'Only GET and POST are used here.');
    if (url.pathname !== '/api/usage' && !WRITES.includes(url.pathname)) return fail(res, 404, 'NOT_FOUND', 'Nothing at that address.');
    if (req.headers.origin != null && !origins.includes(String(req.headers.origin).toLowerCase())) return fail(res, 403, 'WRONG_ORIGIN', 'Saves are only accepted from the dashboard page itself.');
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return fail(res, 415, 'NOT_JSON', 'Send JSON.');
    if (Number(req.headers['content-length']) > MAX_BODY) return tooLarge(res);
    let body;
    try { body = JSON.parse(await readBody(req) || '{}'); } catch (e) { return e.status === 413 ? tooLarge(res) : fail(res, 400, 'BAD_JSON', 'That isn’t valid JSON. Nothing was saved.'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(res, 400, 'BAD_JSON', 'Send a JSON object. Nothing was saved.');
    // Page-use counts go to the backend if it keeps them; otherwise they're dropped.
    if (url.pathname === '/api/usage') {
      if (Object.keys(body).length !== 1 || !['visit', 'open'].includes(body.event)) return fail(res, 400, 'BAD_EVENT', 'Usage events are { event: "visit" | "open" }.');
      // A count that fails to save is not the reader's problem: the answer is still ok.
      if (typeof backend.usage === 'function') { try { await backend.usage({ event: body.event }); } catch (e) { log(`dashboard: usage count failed: ${e && e.message ? e.message : e}`); } }
      return json(res, 200, { ok: true });
    }
    return answer(res, await backend.post(url.pathname, body));
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      log(`dashboard: ${req.method} ${req.url.split('?')[0]} failed: ${e && e.stack ? e.stack : e}`);
      if (!res.headersSent) fail(res, 500, e && e.code ? String(e.code) : 'SERVER_ERROR', e && e.message ? String(e.message) : 'Something went wrong on the local server. Nothing was saved.');
      else res.destroy();
    });
  });
  server.headersTimeout = 20000;
  server.requestTimeout = 30000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
  server.on('error', (e) => log(`dashboard: server error: ${e && e.message ? e.message : e}`));
  server.on('clientError', (e, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n'); else socket.destroy(); });
  const p = server.address().port;
  hosts = [`127.0.0.1:${p}`, `localhost:${p}`];
  origins = hosts.map((h) => `http://${h}`);
  const origin = `http://127.0.0.1:${p}`;
  return {
    port: p, key, origin,
    url: (hash = '', project) => `${origin}/?k=${key}${project ? `&project=${encodeURIComponent(project)}` : ''}${hash ? (hash.startsWith('#') ? hash : '#' + hash) : ''}`,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections && server.closeAllConnections(); })
  };
};
