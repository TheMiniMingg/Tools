// A small argument parser: positionals, --flag, --key value and --key=value.
import { CliError } from './backend.js';

/**
 * parse(argv, { values: ['from', ...], booleans: ['json', ...], optional: ['demo'] })
 * `optional` flags take a value only when the next word doesn't start with "-"
 * (so `--demo` and `--demo paused` both work). Unknown flags are refused.
 */
export const parse = (argv, spec = {}) => {
  const values = new Set(spec.values || []), booleans = new Set(spec.booleans || []), optional = new Set(spec.optional || []);
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out._.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith('--') || a === '-') { if (/^-[a-z]$/i.test(a)) { const long = { h: 'help', y: 'yes' }[a.slice(1)]; if (long && booleans.has(long)) { out.flags[long] = true; continue; } throw new CliError('BAD_FLAG', `Unknown option ${a}. Run with --help to see the options.`, 2); } out._.push(a); continue; }
    const eq = a.indexOf('=');
    const name = a.slice(2, eq < 0 ? undefined : eq);
    if (values.has(name)) {
      const v = eq >= 0 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined || (eq < 0 && v.startsWith('--'))) throw new CliError('BAD_FLAG', `--${name} needs a value.`, 2);
      out.flags[name] = v;
    } else if (optional.has(name)) {
      if (eq >= 0) out.flags[name] = a.slice(eq + 1);
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) out.flags[name] = argv[++i];
      else out.flags[name] = true;
    } else if (booleans.has(name)) {
      if (eq >= 0) throw new CliError('BAD_FLAG', `--${name} doesn’t take a value.`, 2);
      out.flags[name] = true;
    } else throw new CliError('BAD_FLAG', `Unknown option --${name}. Run with --help to see the options.`, 2);
  }
  return out;
};

export const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A real calendar date (YYYY-MM-DD), or a usage error naming the option. */
export const date = (v, name) => {
  const ok = DATE.test(String(v)) && new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) === v;
  if (!ok) throw new CliError('BAD_DATE', `--${name} needs a date like 2026-12-07.`, 2);
  return v;
};
