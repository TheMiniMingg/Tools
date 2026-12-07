// Session record helpers: which run, model, instructions and tools produced
// an entry. The ledger stores these as `ledger.run` records; this module
// only normalizes and fingerprints the parts.

import { fingerprint, fingerprintText, isFingerprint } from './fingerprint.js';
import { ValidationError } from './errors.js';

/**
 * Normalize a tool list to [{name, source}] sorted by name, so the same
 * configuration always has the same fingerprint.
 * Accepts strings ('mingstreet__get_stock') or {name, source}.
 */
export function normalizeTools(tools) {
  if (!Array.isArray(tools)) throw new ValidationError('tools must be an array');
  const out = tools.map((t) => {
    const o = typeof t === 'string' ? { name: t } : { ...t };
    if (typeof o.name !== 'string' || !o.name) throw new ValidationError('each tool needs a name');
    return { name: o.name, source: typeof o.source === 'string' && o.source ? o.source : null };
  });
  // Sorted by name, then source; two servers may offer tools with the same name.
  const key = (t) => `${t.name}\u0000${t.source ?? ''}`;
  out.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  for (let i = 1; i < out.length; i++) if (key(out[i]) === key(out[i - 1])) throw new ValidationError(`duplicate tool ${out[i].name}${out[i].source ? ` from ${out[i].source}` : ''}`);
  return out;
}

export function toolsFingerprint(tools) {
  return fingerprint(normalizeTools(tools));
}

/** Fingerprint of instructions text (system prompt, task prompt). */
export function instructionsFingerprint(text) {
  if (isFingerprint(text)) return text;
  if (typeof text !== 'string') throw new ValidationError('instructions must be text or a fingerprint');
  return fingerprintText(text);
}

// Letters from other scripts that look like Latin ones, folded to the Latin letter.
const CONFUSABLES = new Map(Object.entries({
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', һ: 'h', ӏ: 'l', ԛ: 'q', ԝ: 'w', к: 'k', м: 'm', т: 't', н: 'h', в: 'b', г: 'r',
  α: 'a', β: 'b', ε: 'e', η: 'n', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', ζ: 'z', μ: 'm',
  ɡ: 'g', ı: 'i', ſ: 's', ℓ: 'l',
}));

// Letters of scripts that hold Latin lookalikes. One that isn't in the map
// above is compared as "any one character", so an unknown lookalike can't
// hide a name (errs towards matching). Letters of other scripts (CJK, Arabic
// and so on) are compared as themselves.
const LOOKALIKE_SCRIPT = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\p{Script=Coptic}\p{Script=Georgian}]/u;
const ANY = '\u0000';

/** Fold text to the characters compared: a-z, 0-9, other letters and digits, ANY, and '*' in patterns. */
function fold(x, isPattern = false) {
  const lower = String(x).normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase();
  const out = [];
  for (const ch of lower) {
    const c = CONFUSABLES.get(ch) ?? ch;
    if (/[a-z0-9]/.test(c)) out.push(c);
    else if (isPattern && c === '*') out.push('*');
    else if (LOOKALIKE_SCRIPT.test(c)) out.push(ANY);
    else if (/[\p{L}\p{N}]/u.test(c)) out.push(c);
  }
  return out;
}

/**
 * Why a forbidden-tool pattern can't be used, or null. A pattern needs at
 * least one letter or digit that is compared as itself, or it would match
 * (nearly) every tool. Config validation uses the same rule as toolMatches.
 */
export function patternProblem(p) {
  if (typeof p !== 'string' || p === '' || p !== p.trim()) return 'a pattern is a non-empty string without leading or trailing spaces';
  if (!fold(p, true).some((c) => c !== '*' && c !== ANY)) return 'a pattern needs at least one plain letter or digit';
  return null;
}

/** Glob match of folded characters: '*' is any run; ANY on either side is any one character. */
function globMatch(pat, name) {
  let prev = new Array(name.length + 1).fill(false);
  prev[0] = true;
  for (const pc of pat) {
    const cur = new Array(name.length + 1).fill(false);
    if (pc === '*') {
      cur[0] = prev[0];
      for (let j = 1; j <= name.length; j++) cur[j] = prev[j] || cur[j - 1];
    } else {
      for (let j = 1; j <= name.length; j++) {
        const nc = name[j - 1];
        cur[j] = prev[j - 1] && (pc === nc || pc === ANY || nc === ANY);
      }
    }
    prev = cur;
  }
  return prev[name.length];
}

/**
 * Does a tool match any pattern? Patterns: exact names, globs where '*'
 * stands for any run of characters ('mingstreet__*', '*mingstreet*'), or
 * {source:'x'} objects matching tool.source. String patterns are tried
 * against the tool's name and its source. Names and patterns are compared
 * by their letters and digits only: case, accents, lookalike letters from
 * other scripts (an unknown lookalike counts as any one letter), invisible
 * characters, spaces and punctuation are ignored ('Ming Street',
 * 'ming_street' and 'MİNGSTREET' all match '*mingstreet*').
 * Used to decide arm contamination, so it errs towards matching.
 */
export function toolMatches(tool, patterns = []) {
  const name = fold(tool?.name ?? '');
  const source = tool?.source == null ? null : fold(tool.source);
  const same = (a, b) => a.length === b.length && a.every((c, i) => c === b[i] || c === ANY || b[i] === ANY);
  return patterns.some((p) => {
    if (p && typeof p === 'object') return typeof p.source === 'string' && p.source !== '' && source !== null && same(source, fold(p.source));
    if (typeof p !== 'string' || p === '' || patternProblem(p.trim())) return false; // would match everything
    const g = fold(p, true);
    // A glob matches the tool's name or its source (connector tools are often unprefixed).
    return globMatch(g, name) || (source !== null && globMatch(g, source));
  });
}
