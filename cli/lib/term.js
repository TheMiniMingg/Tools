// Terminal output: colour (off for pipes, NO_COLOR and --no-color), padding and wrapping.

const CODES = { c: '36', g: '32', y: '33', r: '31', d: '2', a: '33', bl: '34', u: '4', b: '1' };

/** Colour helpers for one output stream: t.g('✓') is green on a terminal and plain otherwise. */
export const painter = (on) => {
  const p = {};
  for (const [k, code] of Object.entries(CODES)) p[k] = (s) => (on ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  p.on = on;
  p.armA = () => p.a('■ Arm A');
  p.armB = () => p.bl('● Arm B');
  p.arm = (x) => (x === 'A' ? p.armA() : x === 'B' ? p.armB() : 'Owner');
  return p;
};
// NO_COLOR counts only when set to something (no-color.org).
export const useColour = (stream, env, flags) => !!(stream && stream.isTTY) && !flags['no-color'] && !env.NO_COLOR && env.TERM !== 'dumb';
/** Text from records with control characters removed, so a note can't move the cursor or change colours. */
// eslint-disable-next-line no-control-regex
export const clean = (s) => String(s).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
/** A snapshot with every string cleaned (it's printed in a terminal). */
export const cleanDeep = (x) => (typeof x === 'string' ? clean(x) : Array.isArray(x) ? x.map(cleanDeep) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, cleanDeep(v)])) : x);

/** Visible width: code points, ignoring colour codes. */
// eslint-disable-next-line no-control-regex
export const width = (s) => [...String(s).replace(/\x1b\[[0-9;]*m/g, '')].length;
export const pad = (s, n) => String(s) + ' '.repeat(Math.max(1, n - width(s)));
export const padr = (s, n) => ' '.repeat(Math.max(0, n - width(s))) + String(s);
/**
 * Wrap words so no line passes column `cols`, for text printed starting at
 * column `indent`: continuation lines are indented to match.
 */
export const wrap = (text, cols = 78, indent = 0) => {
  const out = []; let line = '';
  for (const w of String(text).split(/\s+/).filter(Boolean)) {
    if (line && width(line + ' ' + w) > cols - indent) { out.push(line); line = w; } else line = line ? line + ' ' + w : w;
  }
  if (line) out.push(line);
  return out.join('\n' + ' '.repeat(indent));
};
/** A table: rows of cells, column widths from the content; `right` lists right-aligned columns. */
export const table = (head, rows, right = []) => {
  const all = [head, ...rows];
  const w = head.map((_, i) => Math.max(...all.map((r) => width(r[i] == null ? '' : r[i]))));
  const line = (r) => r.map((c, i) => { const s = c == null ? '' : String(c); return i === r.length - 1 && !right.includes(i) ? s : right.includes(i) ? padr(s, w[i]) : s + ' '.repeat(w[i] - width(s)); }).join('  ').replace(/\s+$/, '');
  return all.map(line).join('\n');
};
