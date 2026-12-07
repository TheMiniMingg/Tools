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

/**
 * Does a tool match any pattern? Case is ignored. Patterns: exact names,
 * globs where '*' stands for any run of characters ('mingstreet__*',
 * '*mingstreet*'), or {source:'x'} objects matching tool.source.
 * String patterns are tried against the tool's name and its source.
 * Used to decide arm contamination, so it errs towards matching.
 */
export function toolMatches(tool, patterns = []) {
  // Fold case and accents (so 'MİNGSTREET' and 'mingstreet' compare equal).
  // Invisible format characters (zero-width spaces and the like) are dropped too.
  const fold = (x) => String(x).normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase();
  const name = fold(tool?.name ?? '');
  const source = tool?.source == null ? null : fold(tool.source);
  return patterns.some((p) => {
    if (p && typeof p === 'object') return typeof p.source === 'string' && p.source !== '' && source === fold(p.source);
    if (typeof p !== 'string' || p === '') return false;
    const re = new RegExp(`^${fold(p).split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's'); // 's': '*' also spans line breaks
    // A glob matches the tool's name or its source (connector tools are often unprefixed).
    return re.test(name) || (source !== null && re.test(source));
  });
}
