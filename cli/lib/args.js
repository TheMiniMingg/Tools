// A small argument parser: positionals, --flag, --key value and --key=value.
import { CliError } from './backend.js';

/**
 * parse(argv, { values: ['from', ...], booleans: ['json', ...], optional: { demo: (word) => bool } })
 * An `optional` flag takes the next word as its value only when the test accepts it
 * (so `--demo`, `--demo main` and `--demo=main` work, and `--demo F-1` leaves F-1 as a positional).
 * Unknown flags are refused. `-h` is --help and `-y` is --yes.
 */
export const parse = (argv, spec = {}) => {
  const values = new Set(spec.values || []), booleans = new Set(spec.booleans || []), optional = spec.optional || {};
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out._.push(...argv.slice(i + 1)); break; }
    if (/^-[a-z]$/i.test(a)) {
      const long = { h: 'help', y: 'yes' }[a.slice(1)];
      if (long && booleans.has(long)) { out.flags[long] = true; continue; }
      throw new CliError('BAD_FLAG', `Unknown option ${a}. Run with --help to see the options.`, 2);
    }
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const eq = a.indexOf('=');
    const name = a.slice(2, eq < 0 ? undefined : eq);
    if (values.has(name)) {
      const v = eq >= 0 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined || v === '' || (eq < 0 && v.startsWith('--'))) throw new CliError('BAD_FLAG', `--${name} needs a value.`, 2);
      out.flags[name] = v;
    } else if (optional[name]) {
      if (eq >= 0) {
        const v = a.slice(eq + 1);
        if (!v) throw new CliError('BAD_FLAG', `--${name}= needs a value after the =, or leave the = out.`, 2);
        out.flags[name] = v;
      } else if (argv[i + 1] !== undefined && optional[name](argv[i + 1])) out.flags[name] = argv[++i];
      else out.flags[name] = true;
    } else if (booleans.has(name)) {
      if (eq >= 0) throw new CliError('BAD_FLAG', `--${name} doesn’t take a value.`, 2);
      out.flags[name] = true;
    } else throw new CliError('BAD_FLAG', `Unknown option --${name}. Run with --help to see the options.`, 2);
  }
  return out;
};

/**
 * The words that aren't options or option values, without refusing unknown options
 * (used to find the command name before its own options are known).
 */
export const words = (argv, { values = [], optional = {} } = {}) => {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith('-')) { out.push(a); continue; }
    if (a.includes('=')) continue;
    const name = a.slice(2);
    if (values.includes(name)) i++;
    else if (optional[name] && argv[i + 1] !== undefined && optional[name](argv[i + 1])) i++;
  }
  return out;
};

export const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A real calendar date (YYYY-MM-DD), or a usage error naming the option. */
export const date = (v, name) => {
  const d = new Date(String(v) + 'T00:00:00Z');
  if (!DATE.test(String(v)) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) throw new CliError('BAD_DATE', `--${name} needs a real date like 2026-12-07.`, 2);
  return v;
};
/** A plain decimal number (no hex, no exponent, no spaces), or a usage error. */
export const decimal = (v, name, { min = -Infinity, max = Infinity, integer = false, above, example } = {}) => {
  // Plain decimals only, no leading zeros, at most 15 digits (so the number is stored exactly).
  const str = String(v);
  const ok = (integer ? /^(0|[1-9]\d*)$/ : /^-?(0|[1-9]\d*)(\.\d+)?$/).test(str) && str.replace(/\D/g, '').length <= 15;
  const n = ok ? Number(v) : NaN;
  if (!ok || n < min || n > max || (above != null && !(n > above))) {
    const range = above != null ? ` above ${above}` : min > -Infinity && max < Infinity ? ` from ${min} to ${max}` : min > -Infinity ? ` of at least ${min}` : '';
    throw new CliError('BAD_VALUE', `--${name} needs ${integer ? 'a whole number' : 'a number'}${range}, like ${example || (integer ? '5' : '601.25')}; you gave ${v}.`, 2);
  }
  return n;
};
