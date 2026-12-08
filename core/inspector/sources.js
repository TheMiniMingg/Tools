// core/inspector/sources.js: built-in observed sources (docs/INTERFACES.md section 3).
//
// An observed source is { name, call(target) -> { status, text, json, error, ms, observed_at },
// describe(target, json) -> { as_of, generated_at, source_time, warnings, slim, missing } }.
// Projects write their own (adapters/<project>/); these two cover plain URLs and files.

import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

/** The usual envelope fields, wherever a source puts them. */
export function describeJson(target, json) {
  const pick = (...keys) => {
    for (const k of keys) if (json && typeof json === 'object' && typeof json[k] === 'string') return json[k];
    return null;
  };
  const missing = [];
  for (const f of Array.isArray(target?.expect) ? target.expect : []) {
    if (json == null || typeof json !== 'object' || json[f] === undefined || json[f] === null) missing.push(f);
  }
  return {
    as_of: pick('as_of', 'asOf'),
    generated_at: pick('generated_at', 'generatedAt'),
    source_time: pick('source_time', 'sourceTime'),
    warnings: Array.isArray(json?.warnings) ? json.warnings.filter((w) => typeof w === 'string').slice(0, 50) : [],
    slim: null,
    missing,
  };
}

function tryJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * GET target.url (target: { tool, url, args?, subject?, kind?, expect?: [fields] }).
 * `headers` is sent with every request; keep secrets out of target.args, which are stored.
 */
export function urlSource({ name = 'url', fetch = globalThis.fetch, headers = {}, timeoutMs = 30_000, now = () => Date.now() } = {}) {
  return {
    name,
    async call(target) {
      const started = now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(target.url, { headers, signal: ctrl.signal });
        // The exact bytes are kept; the text is only for reading values.
        const bytes = new Uint8Array(await res.arrayBuffer());
        const text = new TextDecoder().decode(bytes);
        const observed_at = new Date(now()).toISOString();
        const json = tryJson(text);
        if (!res.ok) return { status: 'failed', bytes, text, json, error: { code: `HTTP_${res.status}`, message: `HTTP ${res.status}` }, ms: now() - started, observed_at };
        return { status: json === undefined ? 'partial' : 'ok', bytes, text, json, error: json === undefined ? 'the response is not JSON' : null, ms: now() - started, observed_at };
      } catch (err) {
        return { status: 'failed', error: { code: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK', message: String(err?.message || err) }, ms: now() - started };
      } finally {
        clearTimeout(timer);
      }
    },
    describe: describeJson,
  };
}

/** Reads target.file under `dir` (target: { tool, file, subject?, kind?, expect? }). Paths may not leave `dir`. */
export function folderSource(dir, { name = 'folder', now = () => Date.now() } = {}) {
  const root = path.resolve(dir);
  return {
    name,
    async call(target) {
      const started = now();
      const file = path.resolve(root, String(target.file ?? ''));
      if (file !== root && !file.startsWith(root + path.sep)) return { status: 'failed', error: 'the file is outside the source folder' };
      try {
        // Links may not lead out of the folder either.
        const [realRoot, real] = await Promise.all([realpath(root), realpath(file)]);
        if (!real.startsWith(realRoot + path.sep)) return { status: 'failed', error: 'the file is outside the source folder' };
        const bytes = await readFile(real);
        const text = new TextDecoder().decode(bytes);
        const json = tryJson(text);
        return { status: json === undefined ? 'partial' : 'ok', bytes: new Uint8Array(bytes), text, json, error: json === undefined ? 'the file is not JSON' : null, ms: now() - started, observed_at: new Date(now()).toISOString() };
      } catch (err) {
        return { status: 'failed', error: { code: err?.code || 'READ', message: String(err?.message || err) }, ms: now() - started };
      }
    },
    describe: describeJson,
  };
}
