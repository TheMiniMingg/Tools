// Canonical JSON (RFC 8785, JSON Canonicalization Scheme) and a strict parser.
//
// canonicalize(value) gives the same text for the same data every time:
// object keys sorted by UTF-16 code units, numbers in ECMAScript shortest
// form, strings with only the escapes JSON requires. The fingerprint of a
// record is the SHA-256 of this text, so it must never change for old data.
//
// parseStrict(text) is JSON.parse that rejects duplicate keys, which
// JSON.parse silently resolves by keeping the last one.

import { ValidationError } from './errors.js';

/** Bad input for canonical JSON or the strict parser. code: 'VALIDATION'. */
export class CanonicalJsonError extends ValidationError {
  constructor(message, path) {
    super(path ? `${message} at ${path}` : message);
    this.name = 'CanonicalJsonError';
    this.path = path;
  }
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function serializeString(s, path) {
  if (LONE_SURROGATE.test(s)) throw new CanonicalJsonError('lone surrogate in string', path);
  // JSON.stringify escapes exactly the characters RFC 8785 requires
  // (", \, and U+0000..U+001F, using \b \t \n \f \r or \u00xx lowercase).
  return JSON.stringify(s);
}

function serializeNumber(n, path) {
  if (!Number.isFinite(n)) throw new CanonicalJsonError(`non-finite number ${n}`, path);
  // ECMAScript Number.prototype.toString is the RFC 8785 number format;
  // -0 serializes as 0.
  return Object.is(n, -0) ? '0' : String(n);
}

function serialize(value, path, seen) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      return serializeNumber(value, path);
    case 'string':
      return serializeString(value, path);
    case 'object':
      break;
    default:
      throw new CanonicalJsonError(`unsupported type ${typeof value}`, path);
  }
  if (seen.has(value)) throw new CanonicalJsonError('circular reference', path);
  // `seen` holds exactly the enclosing objects, so its size is the depth.
  if (seen.size >= 512) throw new CanonicalJsonError('nesting deeper than 512', path);
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const parts = [];
      for (let i = 0; i < value.length; i++) {
        if (value[i] === undefined) throw new CanonicalJsonError('undefined array element', `${path}[${i}]`);
        parts.push(serialize(value[i], `${path}[${i}]`, seen));
      }
      return `[${parts.join(',')}]`;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      if (value instanceof Date) throw new CanonicalJsonError('Date objects are not allowed; store ISO strings', path);
      throw new CanonicalJsonError(`unsupported object ${proto?.constructor?.name ?? 'unknown'}`, path);
    }
    const keys = Object.keys(value).filter((k) => value[k] !== undefined);
    // Default sort compares UTF-16 code units, which is what RFC 8785 requires.
    keys.sort();
    const parts = keys.map((k) => `${serializeString(k, path)}:${serialize(value[k], `${path}.${k}`, seen)}`);
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * RFC 8785 canonical JSON text of a value. Object properties whose value is
 * undefined are omitted (as JSON.stringify does); undefined anywhere else,
 * non-finite numbers, Dates, Maps, class instances and lone surrogates are
 * rejected.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalize(value) {
  return serialize(value, '$', new Set());
}

/**
 * Parse JSON text, rejecting duplicate object keys. Returns plain objects.
 * @param {string} text
 * @returns {unknown}
 */
export function parseStrict(text) {
  if (typeof text !== 'string') throw new CanonicalJsonError('parseStrict needs a string');
  let i = 0;
  const n = text.length;
  const fail = (msg) => {
    throw new CanonicalJsonError(`${msg} (offset ${i})`);
  };
  const ws = () => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
      else break;
    }
  };
  const parseString = () => {
    // Find the end of the string, then let JSON.parse decode escapes.
    const start = i;
    i++; // opening quote
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        i++;
        try {
          return JSON.parse(text.slice(start, i));
        } catch {
          fail('bad escape in string');
        }
      }
      if (c === 0x5c) i += 2;
      else if (c < 0x20) fail('control character in string');
      else i++;
    }
    fail('unterminated string');
  };
  const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  const MAX_DEPTH = 512;
  let depth = 0;
  const parseValue = (path) => {
    ws();
    if (i >= n) fail('unexpected end');
    const c = text[i];
    if (c === '{' || c === '[') {
      // At most 512 nested objects and arrays, the same limit canonicalize has.
      if (depth >= MAX_DEPTH) fail(`nesting deeper than ${MAX_DEPTH}`);
      depth++;
      try {
        return c === '{' ? parseObject(path) : parseArray(path);
      } finally {
        depth--;
      }
    }
    return parseScalar();
  };
  const parseObject = (path) => {
    {
      i++;
      const obj = {};
      const keys = new Set();
      ws();
      if (text[i] === '}') {
        i++;
        return obj;
      }
      for (;;) {
        ws();
        if (text[i] !== '"') fail('expected key');
        const key = parseString();
        if (keys.has(key)) throw new CanonicalJsonError(`duplicate key "${key}"`, path);
        keys.add(key);
        ws();
        if (text[i] !== ':') fail('expected :');
        i++;
        const v = parseValue(`${path}.${key}`);
        Object.defineProperty(obj, key, { value: v, enumerable: true, writable: true, configurable: true });
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          return obj;
        }
        fail('expected , or }');
      }
    }
  };
  const parseArray = (path) => {
    {
      i++;
      const arr = [];
      ws();
      if (text[i] === ']') {
        i++;
        return arr;
      }
      for (;;) {
        arr.push(parseValue(`${path}[${arr.length}]`));
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') {
          i++;
          return arr;
        }
        fail('expected , or ]');
      }
    }
  };
  const parseScalar = () => {
    const c = text[i];
    if (c === '"') return parseString();
    if (text.startsWith('true', i)) {
      i += 4;
      return true;
    }
    if (text.startsWith('false', i)) {
      i += 5;
      return false;
    }
    if (text.startsWith('null', i)) {
      i += 4;
      return null;
    }
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(text);
    if (m) {
      i += m[0].length;
      const v = Number(m[0]);
      if (!Number.isFinite(v)) fail(`number ${m[0]} is out of range`);
      // Digits that a number can't hold exactly (e.g. 9007199254740993) would be
      // changed silently; anything canonicalize writes reads back unchanged.
      if (/^-?\d+$/.test(m[0]) && v !== 0 && String(v) !== m[0]) fail(`integer ${m[0]} can't be kept exactly as a number; store it as a string`);
      return v;
    }
    fail('unexpected character');
  };
  const value = parseValue('$');
  ws();
  if (i !== n) fail('trailing characters');
  return value;
}
