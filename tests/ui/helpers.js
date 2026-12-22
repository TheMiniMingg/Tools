// Shared helpers for the dashboard and command-line tests (made-up demo data only).
import { main } from '../../cli/main.js';

/** Run the CLI in-process; returns { code, out, err }. */
export const run = async (argv, io = {}) => {
  let out = '', err = '';
  const stdout = { isTTY: false, write: (s) => { out += s; return true; } };
  const stderr = { isTTY: false, write: (s) => { err += s; return true; } };
  const stdin = io.stdin || { isTTY: false };
  const code = await main(argv, Object.assign({ stdout, stderr, stdin, env: {}, openBrowser: false }, io, { stdout, stderr, stdin }));
  return { code, out, err };
};

/** The widest line, counted in characters (not bytes). */
export const widest = (text) => Math.max(0, ...String(text).split('\n').map((l) => [...l].length));
