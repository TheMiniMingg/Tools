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

/**
 * Does a tool match any pattern? Patterns: exact names, globs where '*'
 * stands for any run of characters ('mingstreet__*', '*mingstreet*'), or
 * {source:'x'} objects matching tool.source. String patterns are tried
 * against the tool's name and its source. Names and patterns are compared
 * by their letters and digits only: case, accents, lookalike letters from
 * other scripts, invisible characters, spaces and punctuation are ignored
 * ('Ming Street', 'ming_street' and 'MİNGSTREET' all match '*mingstreet*').
 * Used to decide arm contamination, so it errs towards matching.
 */
export function toolMatches(tool, patterns = []) {
  const fold = (x, keepStar = false) => {
    const lower = String(x).normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase();
    let out = '';
    for (const ch of lower) {
      const c = CONFUSABLES.get(ch) ?? ch;
      if (/[a-z0-9]/.test(c) || (keepStar && c === '*')) out += c;
    }
    return out;
  };
  const name = fold(tool?.name ?? '');
  const source = tool?.source == null ? null : fold(tool.source);
  return patterns.some((p) => {
    if (p && typeof p === 'object') return typeof p.source === 'string' && p.source !== '' && source === fold(p.source);
    if (typeof p !== 'string' || p === '') return false;
    const g = fold(p, true);
    if (!g.replace(/\*/g, '')) return false; // a pattern with no letters or digits would match everything
    const re = new RegExp(`^${g.split('*').join('.*')}$`);
    // A glob matches the tool's name or its source (connector tools are often unprefixed).
    return re.test(name) || (source !== null && re.test(source));
  });
}
