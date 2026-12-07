import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, parseStrict, CanonicalJsonError } from '../../core/shared/canonical-json.js';
import { fingerprint } from '../../core/shared/fingerprint.js';

test('RFC 8785 section 3.2.2 example', () => {
  // The RFC's input text, with each backslash doubled for the JS literal.
  const text =
    '{"numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001],' +
    '"string": "\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/",' +
    '"literals": [null, true, false]}';
  const expected =
    '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"\u20ac$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}';
  assert.equal(canonicalize(parseStrict(text)), expected);
});

test('RFC 8785 section 3.2.3 key sorting by UTF-16 code units', () => {
  const input = {
    '€': 'Euro Sign',
    '\r': 'Carriage Return',
    'דּ': 'Hebrew Letter Dalet With Dagesh',
    1: 'One',
    '😀': 'Emoji: Grinning Face',
    '\u0080': 'Control',
    'ö': 'Latin Small Letter O With Diaeresis',
  };
  // Compare text: Object.keys would move the integer-like key '1' first.
  const order = ['\r', '1', '\u0080', '\u00f6', '\u20ac', '\ud83d\ude00', '\ufb33'];
  assert.equal(canonicalize(input), `{${order.map((k) => `${JSON.stringify(k)}:${JSON.stringify(input[k])}`).join(',')}}`);
});

test('number formatting edge cases', () => {
  assert.equal(canonicalize([-0, 0, 1e21, 1e-7, 123456789012345680000, 0.1 + 0.2, -1.5]), '[0,0,1e+21,1e-7,123456789012345680000,0.30000000000000004,-1.5]');
});

test('same data, different key order, same fingerprint', () => {
  assert.equal(fingerprint({ a: 1, b: { c: [1, 2], d: 'x' } }), fingerprint({ b: { d: 'x', c: [1, 2] }, a: 1 }));
  assert.notEqual(fingerprint({ a: 1 }), fingerprint({ a: 1.0000001 }));
  assert.match(fingerprint({}), /^sha256:[0-9a-f]{64}$/);
});

test('rejects values that have no canonical form', () => {
  for (const bad of [NaN, Infinity, -Infinity, () => 1, Symbol('x'), 10n, new Date(), new Map(), [undefined], '\ud800', { k: '\udc00x' }]) {
    assert.throws(() => canonicalize(bad), CanonicalJsonError, String(typeof bad));
  }
  const cyc = { a: 1 };
  cyc.self = cyc;
  assert.throws(() => canonicalize(cyc), /circular/);
});

test('undefined object properties are omitted, like JSON.stringify', () => {
  assert.equal(canonicalize({ a: undefined, b: 1 }), '{"b":1}');
});

test('parseStrict rejects duplicate keys at any depth', () => {
  assert.throws(() => parseStrict('{"a":1,"a":2}'), /duplicate key "a"/);
  assert.throws(() => parseStrict('{"x":{"b":1,"b":1}}'), /duplicate key "b"/);
  assert.throws(() => parseStrict('[{"k":1,"k":1}]'), /duplicate key/);
  // Escaped spellings of the same key are duplicates too.
  assert.throws(() => parseStrict('{"a":1,"\\u0061":2}'), /duplicate key/);
});

test('parseStrict matches JSON.parse on valid input', () => {
  const samples = ['{"a":[1,2.5,-3e2,"x\\n\\u00e9"],"b":{"c":null,"d":true,"e":false}}', '[]', '{}', '"s"', '0', ' [ 1 , { } ] '];
  for (const s of samples) assert.deepEqual(parseStrict(s), JSON.parse(s));
  const p = parseStrict('{"__proto__":{"x":1}}');
  assert.deepEqual(Object.keys(p), ['__proto__']);
  assert.equal(Object.getPrototypeOf(p), Object.prototype);
});

test('parseStrict rejects malformed JSON', () => {
  for (const s of ['{', '{"a":}', '[1,]', '01', '{"a":1}x', "{'a':1}", '"\u0001"', 'NaN', '']) {
    assert.throws(() => parseStrict(s), CanonicalJsonError, s);
  }
});

test('round trip: canonical text parses back to equal data', () => {
  const v = { z: [1, { y: 'é😀', x: null }], a: -0.5 };
  assert.deepEqual(parseStrict(canonicalize(v)), v);
});
