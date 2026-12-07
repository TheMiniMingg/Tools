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

// Scripts made largely of Latin lookalikes: an unmapped letter from one of
// these always counts as "any one character". In a name that also has Latin
// letters or digits (a mixed-script name, the usual disguise), every unmapped
// letter counts as "any one character", so an unknown lookalike can't hide a
// name (errs towards matching). A name written wholly in another script
// (Armenian, Georgian, CJK and so on) is compared as itself.
const LOOKALIKE_SCRIPT = /[\p{Script=Latin}\p{Script=Lisu}\p{Script=Canadian_Aboriginal}\p{Script=Cherokee}]/u;
const ANY = '\u0000';

/** Fold text to the characters compared: a-z, 0-9, other letters and digits, ANY, and '*' in patterns. */
// Capital letters that look like a Latin capital whose lower case does not
// (Greek capital Nu looks like N, its lower case like v).
const CAPITAL_CONFUSABLES = new Map(Object.entries({
  Α: 'a', Β: 'b', Ε: 'e', Ζ: 'z', Η: 'h', Ι: 'i', Κ: 'k', Μ: 'm', Ν: 'n', Ο: 'o', Ρ: 'p', Τ: 't', Υ: 'y', Χ: 'x',
  А: 'a', В: 'b', Е: 'e', К: 'k', М: 'm', Н: 'h', О: 'o', Р: 'p', С: 'c', Т: 't', Х: 'x', Ѕ: 's', І: 'i', Ј: 'j', У: 'y',
}));

function fold(x, isPattern = false) {
  const text = String(x).normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '');
  const chars = [];
  let latin = false;
  for (const ch of text) {
    if (/[A-Za-z0-9]/.test(ch)) {
      chars.push({ c: ch.toLowerCase(), latin: true });
      latin = true;
    } else if (isPattern && ch === '*') chars.push({ c: '*', latin: true });
    else if (/[\p{L}\p{N}]/u.test(ch)) {
      const lower = ch.toLowerCase();
      chars.push({ c: CAPITAL_CONFUSABLES.get(ch) ?? CONFUSABLES.get(lower) ?? lower, latin: false });
    }
  }
  return chars.map(({ c, latin: isLatin }) => {
    if (isLatin) return c;
    // A name that mixes Latin letters or digits with letters of another script (the usual
    // disguise): every such letter is "any one character", lookalike map or not.
    if (latin && !isPattern) return ANY;
    if (/[a-z0-9]/.test(c)) return c; // a known lookalike in a name written wholly in another script
    return LOOKALIKE_SCRIPT.test(c) ? ANY : c;
  });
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
    if (p && typeof p === 'object') {
      const want = typeof p.source === 'string' ? fold(p.source) : [];
      return want.some((c) => c !== ANY) && source !== null && same(source, want);
    }
    if (typeof p !== 'string' || p === '' || patternProblem(p.trim())) return false; // would match everything
    const g = fold(p, true);
    // A glob matches the tool's name or its source (connector tools are often unprefixed).
    return globMatch(g, name) || (source !== null && globMatch(g, source));
  });
}
