// core/inspector/values.js: reading a cited value back out of a saved
// response, and deciding whether it matches. Pure functions.

import { canonicalize } from '../shared/canonical-json.js';

const MAX_NODES = 200_000;
const MAX_DEPTH = 400;
const MAX_HITS = 200;
const TRUNCATION = /\n\[truncated: [^\n]*\]\s*$/;

function tryJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/**
 * A saved response's text as JSON: plain JSON, a JSON-RPC body, or a
 * server-sent event stream. `complete` is false when the text was cut (the
 * runner's trailing "[truncated: ...]" line, or an event stream without its
 * result) or the response is an error.
 */
export function parseResponse(text) {
  if (typeof text !== 'string') return { json: null, complete: false, note: 'no response text' };
  let json = tryJson(text);
  if (json !== undefined) return finish(json, true, null);
  // Server-sent events (an event's data lines joined): only a JSON-RPC message with a result or error counts.
  const datas = text
    .split(/\r?\n\r?\n/)
    .map((ev) => ev.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')))
    .filter((lines) => lines.length)
    .map((lines) => tryJson(lines.join('\n')));
  const answer = datas.filter((d) => d && typeof d === 'object' && d.jsonrpc && ('result' in d || 'error' in d)).pop();
  if (answer) return finish(answer, true, null);
  if (datas.some((d) => d !== undefined)) return { json: null, complete: false, note: 'the event stream ended before the result' };
  // The runner's shown text: the response, cut, then a note.
  const m = TRUNCATION.exec(text);
  if (m) {
    json = tryJson(text.slice(0, m.index));
    return json === undefined ? { json: null, complete: false, note: 'the saved text was cut short' } : finish(json, false, 'the saved text was cut short');
  }
  return { json: null, complete: false, note: 'the saved text is not JSON' };
}

function finish(json, complete, note) {
  const isError = !!(json && typeof json === 'object' && (('error' in json && json.jsonrpc) || json.result?.isError === true || json.isError === true));
  const v = unwrap(json);
  // An error response holds no data: whatever it contains is never a value the source showed.
  if (isError) return { json: null, complete: false, error: true, note: 'the saved response is an error' };
  if (v === UNREADABLE) return { json: null, complete: false, note: 'the tool\'s answer is not JSON' };
  return { json: v, complete, note };
}

const UNREADABLE = Symbol('unreadable');
const RESULT_KEYS = new Set(['content', 'structuredContent', 'isError', '_meta']);

/** A JSON-RPC tool result becomes the tool's own JSON (structuredContent, or its parsed text content). */
export function unwrap(json) {
  let v = json;
  let rpc = false;
  if (v && typeof v === 'object' && v.jsonrpc && 'result' in v) {
    v = v.result;
    rpc = true;
  }
  // Only an MCP tool result (inside JSON-RPC, or an object with nothing but result fields) is unwrapped.
  const isResult = v && typeof v === 'object' && !Array.isArray(v) && ('structuredContent' in v || Array.isArray(v.content)) && (rpc || Object.keys(v).every((k) => RESULT_KEYS.has(k)));
  if (isResult) {
    if (v.structuredContent && typeof v.structuredContent === 'object') return v.structuredContent;
    const t = Array.isArray(v.content) ? v.content.find((c) => c && c.type === 'text' && typeof c.text === 'string') : null;
    const parsed = t ? tryJson(t.text) : undefined;
    return parsed !== undefined ? parsed : UNREADABLE;
  }
  return v;
}

const PLAIN_KEY = /^[A-Za-z_$][\w$-]*$/;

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
      const hits = cur.filter((e) => e && typeof e === 'object' && String(e[k]).toUpperCase() === want.toUpperCase());
      if (hits.length !== 1) return { found: false, ambiguous: hits.length > 1 };
      cur = hits[0];
    }
  }
  return { found: true, value: cur };
}

const SUBJECT_KEYS = ['symbol', 'ticker', 'subject'];
const ownerOf = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? SUBJECT_KEYS.map((k) => v[k]).find((x) => typeof x === 'string') : undefined);
const sameSubject = (a, b) => String(a).toUpperCase() === String(b).toUpperCase();

/** Whether a direct path passes through, or ends at, an object owned by another subject. */
function foreign(base, steps, subject) {
  let cur = base;
  for (const s of steps) {
    const o = ownerOf(cur);
    if (o !== undefined && !sameSubject(o, subject)) return true;
    const r = walk(cur, [s]);
    if (!r.found) return false;
    cur = r.value;
  }
  const o = ownerOf(cur);
  return o !== undefined && !sameSubject(o, subject);
}

/**
 * Finds the value a cited field names in a response. Tries the path from the
 * top, then from `results` (Mingstreet's envelope), then any place whose
 * keys end with the cited keys (array positions skipped). With `subject`,
 * values that belong to another subject (inside an object whose symbol,
 * ticker or subject differs) are never used.
 *
 * Returns { found: true, value, path }, { found: true, ambiguous: true,
 * candidates }, or { found: false, resolvable, cut, reason }. `resolvable`
 * is false when the cited field is not a plain path or the response has it
 * only for other subjects (so its absence proves nothing); `cut` when the
 * search stopped early.
 */
export function locate(json, path, { subject } = {}) {
  const steps = parsePath(path);
  if (!steps) return { found: false, resolvable: false, reason: 'the cited field is not a path that can be read' };
  const resolvable = steps.every((s) => s.key === undefined || PLAIN_KEY.test(s.key));
  for (const [base, prefix] of [[json, ''], [json?.results, 'results.']]) {
    if (base === undefined) continue;
    const r = walk(base, steps);
    if (r.ambiguous) return { found: true, ambiguous: true, candidates: [], reason: 'the cited selector matches more than one entry' };
    const rootOwner = prefix ? ownerOf(json) : undefined;
    if (r.found && subject && ((rootOwner !== undefined && !sameSubject(rootOwner, subject)) || foreign(base, steps, subject))) return { found: false, resolvable: false, reason: `${path.trim()} belongs to a subject other than ${subject}` };
    if (r.found) return { found: true, value: r.value, path: prefix + path.trim() };
  }
  const keys = steps.filter((s) => s.key !== undefined).map((s) => s.key);
  // A path with positions or selectors that isn't where it says can't be looked for elsewhere.
  if (!keys.length || keys.length !== steps.length) return { found: false, resolvable: false, reason: 'no value at that exact path, and a path with positions or selectors is not searched for elsewhere' };
  // Suffix search, without recursion (responses can nest deeply).
  const hits = [];
  let nodes = 0;
  let cut = false;
  const stack = [{ v: json, trail: [], owner: undefined, depth: 0 }];
  while (stack.length) {
    const { v, trail, owner, depth } = stack.pop();
    if (v === null || typeof v !== 'object') continue;
    if (++nodes > MAX_NODES || depth > MAX_DEPTH || hits.length > MAX_HITS) {
      cut = true;
      break;
    }
    const o = ownerOf(v) ?? owner;
    const arr = Array.isArray(v);
    const entries = arr ? v.map((c, i) => [i, c]) : Object.entries(v);
    for (const [k, child] of entries) {
      const t = arr ? trail : [...trail, k];
      if (!arr && t.length >= keys.length && keys.every((kk, i) => t[t.length - keys.length + i] === kk)) hits.push({ value: child, owner: o, trail: t });
      stack.push({ v: child, trail: t, owner: o, depth: depth + 1 });
    }
  }
  let cands = hits;
  if (subject) {
    // Never another subject's value: keep hits owned by this subject, else those owned by no one.
    const mine = hits.filter((h) => h.owner !== undefined && sameSubject(h.owner, subject));
    cands = mine.length ? mine : hits.filter((h) => h.owner === undefined);
    if (!cands.length && hits.length) return { found: false, resolvable: false, cut, reason: `the response has this field only for subjects other than ${subject}` };
  }
  if (cut) return { found: false, resolvable: false, cut, reason: 'the response is too large or too deep to search fully' };
  if (!cands.length) return { found: false, resolvable, reason: 'no value at that path' };
  const distinct = new Map(cands.map((h) => [safeKey(h.value), h]));
  if (distinct.size === 1) return { found: true, value: cands[0].value, path: cands[0].trail.join('.') };
  return { found: true, ambiguous: true, candidates: [...distinct.values()].slice(0, 10).map((h) => ({ path: h.trail.join('.'), value: h.value })), value: undefined, path: null };
}

function safeKey(v) {
  try {
    return canonicalize(v);
  } catch {
    return String(v);
  }
}

function decimals(s) {
  const t = String(s).toLowerCase();
  if (t.includes('e')) {
    const [m, e] = t.split('e');
    return Math.max(0, (m.split('.')[1] || '').length - Number(e));
  }
  return (t.split('.')[1] || '').length;
}

const EMPTY = new Set(['', 'null', 'none', 'n/a', 'na', '-', '—']);
const isEmpty = (v) => v === null || v === undefined || (typeof v === 'string' && EMPTY.has(v.trim().toLowerCase())) || (Array.isArray(v) && !v.length);

/** A number as written: 1.5, "1,234.5", "$600.12", "20.1%" (also read as 0.201). Returns { values, text } or null. */
function readNumber(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return { values: [v], text: String(v) };
  if (typeof v !== 'string') return null;
  let s = v.trim().replace(/^([-+]?)\$/, '$1');
  const pct = s.endsWith('%');
  if (pct) s = s.slice(0, -1).trim();
  if (/^[-+]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, '');
  if (!/^[-+]?(\d+(\.\d*)?|\.\d+)(e[-+]?\d+)?$/i.test(s)) return null;
  const n = Number(s);
  return { values: pct ? [n, n / 100] : [n], text: s };
}

/**
 * Whether a value a forecast cited (as read, and perhaps rounded, by a model)
 * matches the stored one: numbers match when the stored one rounds to the
 * cited one at the cited precision (600.1 matches 600.12, not 600.2; a
 * percent may be cited as 20.1% for 0.201). An empty value matches empty.
 */
export function valuesMatch(cited, actual) {
  if (isEmpty(cited) || isEmpty(actual)) return isEmpty(cited) && isEmpty(actual);
  const a = readNumber(actual);
  const c = readNumber(cited);
  if (a && c) {
    const x = a.values[0];
    return c.values.some((cv, i) => {
      // A percent cited for a fraction carries two more decimals of precision.
      const d = decimals(c.text) + (i === 1 ? 2 : 0);
      const tol = 0.5 * 10 ** -Math.min(d, 15);
      return Math.abs(x - cv) <= tol + Math.abs(x) * 1e-12;
    });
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

/** Equality for machine-copied numbers (a reference price): only float noise is allowed. */
export function sameNumber(a, b) {
  return typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(b));
}

/** A short text of a value for answers (at most 200 characters). */
export function show(v) {
  let s;
  try {
    s = typeof v === 'string' ? v : JSON.stringify(v);
  } catch {
    s = String(v);
  }
  return s === undefined ? 'nothing' : s.length > 200 ? `${s.slice(0, 197)}...` : s;
}
