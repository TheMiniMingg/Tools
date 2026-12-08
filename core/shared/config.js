// Project configuration: one JSON file, `integrity.config.json`, at the root
// of the project's store (the data repository for Mingstreet). Missing fields
// take the defaults below. Settings changes made through the tools are also
// saved as `ledger.settings` records so every change is attributable.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parseStrict } from './canonical-json.js';
import { ValidationError } from './errors.js';
import { isIsoUtc } from './time.js';
import { patternProblem } from './session.js';

export const CONFIG_FILE = 'integrity.config.json';

export function defaultConfig() {
  return {
    config_version: 1,
    project: 'default',
    instruments: [],
    timezone: 'America/New_York',
    reference_time: '10:15',
    horizon_trading_days: 1,
    commit_window_minutes: 15,
    settle_time: '17:00',
    caps: { run_usd: 2, day_usd: 4 },
    freshness_seconds: { quote: 60, chain: 1200, daily_bar: 86400 },
    arms: {
      A: { label: 'Arm A', forbidden_tools: [] },
      B: { label: 'Arm B', forbidden_tools: [] },
    },
    paused: null,
  };
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function isPlainObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

// Keys allowed in each part of the file; anything else is a typo or an
// attack (e.g. "__proto__") and is refused rather than ignored.
const KNOWN = {
  '': ['config_version', 'project', 'instruments', 'timezone', 'reference_time', 'horizon_trading_days', 'commit_window_minutes', 'settle_time', 'caps', 'freshness_seconds', 'arms', 'paused'],
  caps: ['run_usd', 'day_usd'],
  freshness_seconds: null, // any kind name; values checked below
  paused: ['by', 'reason', 'at', 'scope', 'until'],
};
const ARM_KEYS = ['label', 'forbidden_tools'];
// Replaced as a whole when present in the file, never merged with defaults,
// so an arm (or a forbidden tool) can be removed deliberately.
const REPLACE_WHOLE = new Set(['arms', 'instruments']);

function checkKeys(obj, where) {
  const allowed = KNOWN[where];
  if (!allowed) return;
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) throw new ValidationError(`config${where ? ` ${where}` : ''}: unknown setting "${k}"`);
}

function merge(base, over, where = '') {
  if (!isPlainObject(over)) return over === undefined ? base : over;
  if (REPLACE_WHOLE.has(where)) return over;
  checkKeys(over, where);
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') throw new ValidationError(`config: refused key "${k}"`);
    const sub = where ? `${where}.${k}` : k;
    const merged = isPlainObject(v) && isPlainObject(base?.[k]) && !REPLACE_WHOLE.has(sub) ? merge(base[k], v, sub) : v;
    Object.defineProperty(out, k, { value: merged, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/** Validate a full config; returns it or throws ValidationError naming the field. */
export function validateConfig(c) {
  const bad = (f, why) => {
    throw new ValidationError(`config ${f}: ${why}`);
  };
  if (c.config_version !== 1) bad('config_version', 'must be 1');
  if (typeof c.project !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(c.project)) bad('project', 'lowercase letters, digits and dashes');
  if (!Array.isArray(c.instruments) || c.instruments.some((s) => typeof s !== 'string' || !s || s !== s.trim())) bad('instruments', 'must be a list of names without surrounding spaces');
  if (new Set(c.instruments.map((s) => s.toUpperCase())).size !== c.instruments.length) bad('instruments', 'has duplicates (letter case is ignored)');
  if (typeof c.timezone !== 'string' || !c.timezone) bad('timezone', 'IANA time zone name');
  // A fixed offset has no daylight saving time, so a market's local times would drift twice a year.
  if (/^[+-]|^(utc|gmt)[+-]|^etc\/gmt[+-]/i.test(c.timezone)) bad('timezone', 'use an IANA time zone name like America/New_York, not a fixed offset');
  let resolvedZone = null;
  try {
    resolvedZone = new Intl.DateTimeFormat('en-US', { timeZone: c.timezone }).resolvedOptions().timeZone;
  } catch {
    bad('timezone', 'unknown time zone');
  }
  if (resolvedZone && resolvedZone !== c.timezone && resolvedZone.toLowerCase() === c.timezone.toLowerCase()) bad('timezone', `write it as ${resolvedZone}`);
  if (!TIME_RE.test(c.reference_time)) bad('reference_time', 'HH:MM');
  if (!TIME_RE.test(c.settle_time)) bad('settle_time', 'HH:MM');
  if (!Number.isInteger(c.horizon_trading_days) || c.horizon_trading_days < 1) bad('horizon_trading_days', 'positive integer');
  if (!Number.isFinite(c.commit_window_minutes) || c.commit_window_minutes <= 0) bad('commit_window_minutes', 'positive number');
  for (const k of ['run_usd', 'day_usd']) if (!Number.isFinite(c.caps?.[k]) || c.caps[k] < 0) bad(`caps.${k}`, 'non-negative number');
  if (c.caps.run_usd > c.caps.day_usd) bad('caps.run_usd', 'cannot be larger than caps.day_usd');
  if (!isPlainObject(c.freshness_seconds)) bad('freshness_seconds', 'object of kind -> seconds');
  for (const [k, v] of Object.entries(c.freshness_seconds)) {
    if (!/^[a-z][a-z0-9_]*$/.test(k)) bad('freshness_seconds', `bad kind name ${k}`);
    if (!Number.isFinite(v) || v <= 0) bad(`freshness_seconds.${k}`, 'positive number');
  }
  if (!isPlainObject(c.arms) || !Object.keys(c.arms).length) bad('arms', 'object with at least one arm');
  for (const [k, a] of Object.entries(c.arms)) {
    if (!/^[A-Z]$/.test(k)) bad('arms', `arm names are single capital letters, got ${k}`);
    if (!isPlainObject(a)) bad(`arms.${k}`, 'object');
    for (const key of Object.keys(a)) if (!ARM_KEYS.includes(key)) bad(`arms.${k}`, `unknown setting "${key}"`);
    if (a.label !== undefined && typeof a.label !== 'string') bad(`arms.${k}.label`, 'text');
    if (!Array.isArray(a.forbidden_tools)) bad(`arms.${k}.forbidden_tools`, 'list');
    for (const p of a.forbidden_tools) {
      const ok = (typeof p === 'string' && !patternProblem(p)) || (isPlainObject(p) && typeof p.source === 'string' && p.source.trim() !== '' && Object.keys(p).length === 1);
      if (!ok) bad(`arms.${k}.forbidden_tools`, 'entries are tool names or globs like "*mingstreet*" (with a letter or digit), or {"source": "..."}');
    }
  }
  if (c.paused !== null) {
    if (!isPlainObject(c.paused) || typeof c.paused.by !== 'string' || !c.paused.by) bad('paused', 'null or {by, reason, at, scope, until}');
    for (const k of Object.keys(c.paused)) if (!KNOWN.paused.includes(k)) bad('paused', `unknown setting "${k}"`);
    if (c.paused.reason !== undefined && typeof c.paused.reason !== 'string') bad('paused.reason', 'text');
    if (c.paused.at !== undefined && !isIsoUtc(c.paused.at)) bad('paused.at', 'ISO UTC time');
    if (c.paused.scope !== undefined && !['all', 'arms', 'observer'].includes(c.paused.scope)) bad('paused.scope', 'all, arms or observer');
    if (c.paused.until !== undefined && c.paused.until !== null && !isIsoUtc(c.paused.until)) bad('paused.until', 'null or an ISO UTC time');
  }
  return c;
}

/** Defaults overlaid with `partial`, validated. */
export function resolveConfig(partial = {}) {
  if (!isPlainObject(partial)) throw new ValidationError('config must be a JSON object');
  return validateConfig(merge(defaultConfig(), partial));
}

/** Read `integrity.config.json` from a directory (defaults if the file is absent). */
export async function loadConfig(dir) {
  let text = null;
  const file = path.join(dir, CONFIG_FILE);
  try {
    // A plain file of reasonable size only: never a link (it could point anywhere on the machine).
    const st = await fs.lstat(file);
    if (!st.isFile()) throw new ValidationError(`${CONFIG_FILE} must be a plain file, not a link or folder`);
    if (st.size > 1024 * 1024) throw new ValidationError(`${CONFIG_FILE} is larger than 1 MB`);
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  let value;
  try {
    value = text === null ? {} : parseStrict(text);
  } catch (e) {
    throw new ValidationError(`${CONFIG_FILE} is not valid JSON: ${e.message}`);
  }
  return resolveConfig(value);
}

/**
 * Things in a valid config that are probably a mistake, as
 * [{ key, message }]. Shown by `integrity doctor`, the dashboard and run
 * summaries; never a reason to refuse the file.
 * - Two or more arms that forbid exactly the same tools (the default: none):
 *   the arms then differ only in name, so the comparison measures nothing.
 */
export function configWarnings(c) {
  const out = [];
  const arms = Object.entries(c?.arms ?? {});
  if (arms.length >= 2) {
    const key = (a) => JSON.stringify([...(a.forbidden_tools ?? [])].map((t) => (typeof t === 'string' ? t : `{source:${t.source}}`)).sort());
    if (new Set(arms.map(([, a]) => key(a))).size === 1) {
      out.push({ key: 'arms', message: `every arm forbids the same tools${arms[0][1].forbidden_tools?.length ? '' : ' (none)'}, so the arms do not differ; for the Mingstreet experiment set Arm B's forbidden_tools to ["*mingstreet*"]` });
    }
  }
  return out;
}
