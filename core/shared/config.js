// Project configuration: one JSON file, `integrity.config.json`, at the root
// of the project's store (the data repository for Mingstreet). Missing fields
// take the defaults below. Settings changes made through the tools are also
// saved as `ledger.settings` records so every change is attributable.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parseStrict } from './canonical-json.js';
import { ValidationError } from './errors.js';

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
  paused: ['by', 'reason', 'at'],
};

function checkKeys(obj, where) {
  const allowed = KNOWN[where];
  if (!allowed) return;
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) throw new ValidationError(`config${where ? ` ${where}` : ''}: unknown setting "${k}"`);
}

function merge(base, over, where = '') {
  if (!isPlainObject(over)) return over === undefined ? base : over;
  checkKeys(over, where);
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') throw new ValidationError(`config: refused key "${k}"`);
    const sub = where ? `${where}.${k}` : k;
    Object.defineProperty(out, k, { value: isPlainObject(v) && isPlainObject(base?.[k]) ? merge(base[k], v, sub) : v, enumerable: true, writable: true, configurable: true });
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
  if (!Array.isArray(c.instruments) || c.instruments.some((s) => typeof s !== 'string' || !s)) bad('instruments', 'must be a list of names');
  if (new Set(c.instruments).size !== c.instruments.length) bad('instruments', 'has duplicates');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: c.timezone });
  } catch {
    bad('timezone', 'unknown time zone');
  }
  if (!TIME_RE.test(c.reference_time)) bad('reference_time', 'HH:MM');
  if (!TIME_RE.test(c.settle_time)) bad('settle_time', 'HH:MM');
  if (!Number.isInteger(c.horizon_trading_days) || c.horizon_trading_days < 1) bad('horizon_trading_days', 'positive integer');
  if (!Number.isFinite(c.commit_window_minutes) || c.commit_window_minutes <= 0) bad('commit_window_minutes', 'positive number');
  for (const k of ['run_usd', 'day_usd']) if (!Number.isFinite(c.caps?.[k]) || c.caps[k] < 0) bad(`caps.${k}`, 'non-negative number');
  if (c.caps.run_usd > c.caps.day_usd) bad('caps.run_usd', 'cannot be larger than caps.day_usd');
  for (const [k, v] of Object.entries(c.freshness_seconds ?? {})) if (!Number.isFinite(v) || v <= 0) bad(`freshness_seconds.${k}`, 'positive number');
  if (!isPlainObject(c.arms)) bad('arms', 'object');
  for (const [k, a] of Object.entries(c.arms)) {
    if (!/^[A-Z]$/.test(k)) bad('arms', `arm names are single capital letters, got ${k}`);
    if (!isPlainObject(a)) bad(`arms.${k}`, 'object');
    if (!Array.isArray(a.forbidden_tools)) bad(`arms.${k}.forbidden_tools`, 'list');
    for (const p of a.forbidden_tools) {
      const ok = (typeof p === 'string' && p.length > 0) || (isPlainObject(p) && typeof p.source === 'string' && Object.keys(p).length === 1);
      if (!ok) bad(`arms.${k}.forbidden_tools`, 'entries are tool names, "prefix*", or {"source": "..."}');
    }
  }
  if (c.paused !== null && !(isPlainObject(c.paused) && typeof c.paused.by === 'string')) bad('paused', 'null or {by, reason, at}');
  return c;
}

/** Defaults overlaid with `partial`, validated. */
export function resolveConfig(partial = {}) {
  return validateConfig(merge(defaultConfig(), partial));
}

/** Read `integrity.config.json` from a directory (defaults if the file is absent). */
export async function loadConfig(dir) {
  let text = null;
  try {
    text = await fs.readFile(path.join(dir, CONFIG_FILE), 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  return resolveConfig(text === null ? {} : parseStrict(text));
}
