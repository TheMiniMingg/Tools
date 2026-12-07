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
    return { name: o.name, source: typeof o.source === 'string' ? o.source : null };
  });
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (let i = 1; i < out.length; i++) if (out[i].name === out[i - 1].name) throw new ValidationError(`duplicate tool ${out[i].name}`);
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
 * Does a tool match any pattern? Patterns: exact names, 'prefix*', or
 * {source:'x'} objects matching tool.source.
 */
export function toolMatches(tool, patterns = []) {
  return patterns.some((p) => {
    if (p && typeof p === 'object') return p.source != null && tool.source === p.source;
    if (typeof p !== 'string') return false;
    if (p.endsWith('*')) return tool.name.startsWith(p.slice(0, -1));
    return tool.name === p;
  });
}
