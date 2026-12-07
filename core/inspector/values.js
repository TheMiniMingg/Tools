// core/inspector/values.js: reading a cited value back out of a saved
// response, and deciding whether it matches. Pure functions.

import { canonicalize } from '../shared/canonical-json.js';

const MAX_NODES = 200_000;

/** A saved response's text as JSON: plain JSON, a JSON-RPC body, or a server-sent event stream. */
export function parseResponse(text) {
  if (typeof text !== 'string') return { json: null, complete: false, note: 'no response text' };
  const truncated = /\[truncated: /.test(text.slice(-400));
  let json = tryJson(text);
  if (json === undefined) {
    // Server-sent events: the last data: line that parses.
    const datas = text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
    for (let i = datas.length - 1; i >= 0 && json === undefined; i--) json = tryJson(datas[i]);
  }
  if (json === undefined && truncated) {
    // The runner's shown text: the response, cut, then a note. Parse what is before the note.
    json = tryJson(text.slice(0, text.lastIndexOf('\n[truncated: ')));
  }
  if (json === undefined) return { json: null, complete: false, note: truncated ? 'the saved text was cut short' : 'the saved text is not JSON' };
  return { json: unwrap(json), complete: !truncated, note: truncated ? 'the saved text was cut short' : null };
}

function tryJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/** A JSON-RPC tool result becomes the tool's own JSON (structuredContent, or its parsed text content). */
export function unwrap(json) {
  let v = json;
  if (v && typeof v === 'object' && v.jsonrpc && 'result' in v) v = v.result;
  if (v && typeof v === 'object' && !Array.isArray(v) && ('structuredContent' in v || Array.isArray(v.content))) {
    if (v.structuredContent && typeof v.structuredContent === 'object') return v.structuredContent;
    const t = Array.isArray(v.content) ? v.content.find((c) => c && c.type === 'text' && typeof c.text === 'string') : null;
    const parsed = t ? tryJson(t.text) : undefined;
    if (parsed !== undefined) return parsed;
  }
  return v;
}

/**
 * Parses "results.quotes[0].spot", "quotes[symbol=SPY].spot" or "spot" into
 * steps: { key } and { index } / { match: [k, v] }. Returns null if it can't.
 */
export function parsePath(path) {
  if (typeof path !== 'string') return null;
  const p = path.trim().replace(/^\$\.?/, '');
  if (!p || p.length > 300) return null;
  const steps = [];
  const re = /([^.[\]]+)|\[(\d+)\]|\[([^=\]]+)=([^\]]*)\]|(\.)/g;
  let m;
  let at = 0;
  while ((m = re.exec(p))) {
    if (m.index !== at) return null;
    at = re.lastIndex;
    if (m[1] !== undefined) steps.push({ key: m[1].trim() });
    else if (m[2] !== undefined) steps.push({ index: Number(m[2]) });
    else if (m[3] !== undefined) steps.push({ match: [m[3].trim(), m[4].trim().replace(/^["']|["']$/g, '')] });
  }
  if (at !== p.length || !steps.length) return null;
  return steps;
}

function walk(v, steps) {
  let cur = v;
  for (const s of steps) {
    if (cur === null || typeof cur !== 'object') return { found: false };
    if (s.key !== undefined) {
      if (Array.isArray(cur) || !Object.hasOwn(cur, s.key)) return { found: false };
      cur = cur[s.key];
    } else if (s.index !== undefined) {
      if (!Array.isArray(cur) || s.index >= cur.length) return { found: false };
      cur = cur[s.index];
    } else {
      if (!Array.isArray(cur)) return { found: false };
      const [k, want] = s.match;
      const hit = cur.find((e) => e && typeof e === 'object' && String(e[k]).toUpperCase() === want.toUpperCase());
      if (!hit) return { found: false };
      cur = hit;
    }
  }
  return { found: true, value: cur };
}

const SUBJECT_KEYS = ['symbol', 'ticker', 'subject'];

/**
 * Finds the value a cited field names in a response. Tries the path from the
 * top, then from `results` (Mingstreet's envelope), then any place whose path
 * ends with the cited keys; for the last, entries belonging to another
 * subject are left out. Returns { found, value, path, ambiguous, candidates }.
 */
export function locate(json, path, { subject } = {}) {
  const steps = parsePath(path);
  if (!steps) return { found: false, reason: 'the cited field is not a path that can be read' };
  for (const [base, prefix] of [[json, ''], [json?.results, 'results.']]) {
    if (base === undefined) continue;
    const r = walk(base, steps);
    if (r.found) return { found: true, value: r.value, path: prefix + path.trim() };
  }
  // Suffix search over the whole response.
  const keys = steps.filter((s) => s.key !== undefined).map((s) => s.key);
  if (!keys.length || keys.length !== steps.length) return { found: false, reason: 'no value at that path' };
  const hits = [];
  let nodes = 0;
  const visit = (v, trail, owner) => {
    if (++nodes > MAX_NODES || hits.length > 50) return;
    if (v === null || typeof v !== 'object') return;
    const own = !Array.isArray(v) ? SUBJECT_KEYS.map((k) => v[k]).find((x) => typeof x === 'string') : undefined;
    const o = own ?? owner;
    for (const [k, child] of Object.entries(v)) {
      const t = [...trail, k];
      if (t.length >= keys.length && keys.every((kk, i) => t[t.length - keys.length + i] === kk)) hits.push({ value: child, path: t.join('.'), owner: o });
      visit(child, t, o);
    }
  };
  visit(json, [], undefined);
  let cands = hits;
  if (subject) {
    const mine = hits.filter((h) => h.owner === undefined || String(h.owner).toUpperCase() === String(subject).toUpperCase());
    if (mine.length) cands = mine;
  }
  if (!cands.length) return { found: false, reason: 'no value at that path', searched: nodes };
  const distinct = new Map(cands.map((h) => [JSON.stringify(h.value), h]));
  if (distinct.size === 1) return { found: true, value: cands[0].value, path: cands[0].path };
  return { found: true, ambiguous: true, candidates: [...distinct.values()].slice(0, 10).map((h) => ({ path: h.path, value: h.value })), value: undefined, path: null };
}

function decimals(n) {
  const s = String(n);
  if (/e/i.test(s)) {
    const [m, e] = s.toLowerCase().split('e');
    return Math.max(0, (m.split('.')[1] || '').length - Number(e));
  }
  return (s.split('.')[1] || '').length;
}

const EMPTY = new Set(['', 'null', 'none', 'n/a', 'na', '-', '—']);
const isEmpty = (v) => v === null || v === undefined || (typeof v === 'string' && EMPTY.has(v.trim().toLowerCase())) || (Array.isArray(v) && !v.length);
const asNumber = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\s*[-+]?\d+(\.\d+)?(e[-+]?\d+)?\s*$/i.test(v)) return Number(v);
  return null;
};

/**
 * Whether a cited value matches the stored one. Numbers match when the
 * stored one rounds to the cited one at the cited precision (600.1 matches
 * 600.12; 600.1 does not match 600.2), within 0.1% of the stored value. An
 * empty value matches empty.
 */
export function valuesMatch(cited, actual) {
  if (isEmpty(cited) || isEmpty(actual)) return isEmpty(cited) && isEmpty(actual);
  const a = asNumber(actual);
  const c = asNumber(cited);
  if (a !== null && c !== null) {
    // Half a unit in the cited value's last place (a value read and rounded), but never more
    // than 0.1% of it, so "102" does not pass for 101.53.
    const tol = Math.max(Math.min(0.5 * 10 ** -Math.min(decimals(c), 12), Math.abs(a) * 1e-3), Math.abs(a) * 1e-12);
    return Math.abs(a - c) <= tol + 1e-12;
  }
  if (typeof actual === 'boolean') return String(cited).trim().toLowerCase() === String(actual);
  if (typeof actual === 'object') {
    try {
      return canonicalize(actual) === canonicalize(typeof cited === 'string' ? JSON.parse(cited) : cited);
    } catch {
      return false;
    }
  }
  return String(cited).trim().toLowerCase() === String(actual).trim().toLowerCase();
}

/** A short text of a value for answers (at most 200 characters). */
export function show(v) {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s === undefined ? 'nothing' : s.length > 200 ? `${s.slice(0, 197)}...` : s;
}
