// Where the dashboard and the command line get their data.
//
// A backend has three calls, the same for both front ends (docs/UI-DATA.md):
//   snapshot(project)  -> the dashboard snapshot (format "dashboard.snapshot" v1)
//   get(path)          -> a saved response or capture: { status, ok, ... }
//   post(path, body)   -> a write, or its preview when body.preview is true:
//                         { status, ok, record, ... } or { status, ok: false, code, error }
//
// demoBackend() serves made-up data from dashboard/demo/fixtures.js, the same
// data the reviewed mockups use. ledgerBackend() serves the real records through
// core's Decision Ledger and Inspector.

import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(here, '..', '..', 'dashboard', 'demo', 'fixtures.js');

export class CliError extends Error {
  constructor(code, message, exitCode = 1) { super(message); this.code = code; this.exitCode = exitCode; }
}

let demoModule = null;
/** The demo data module, loaded once into its own context (it expects a browser `window`). */
const loadDemo = () => {
  if (!demoModule) {
    const ctx = { window: {} };
    vm.runInNewContext(fs.readFileSync(FIXTURES, 'utf8'), ctx, { filename: FIXTURES });
    demoModule = ctx.window.INTEGRITY_DEMO;
  }
  return demoModule;
};
/** Plain objects of this context (the demo runs in another one). */
const plain = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));

/** The data scenarios the demo can show (not the page states, which only the browser mockup had). */
export const demoScenarios = () => loadDemo().scenarios.filter((x) => !x.app).map((x) => ({ id: x.id, label: x.label }));

export const demoBackend = (scenario = 'normal') => {
  const D = loadDemo();
  if (!demoScenarios().some((x) => x.id === scenario)) throw new CliError('BAD_SCENARIO', `There's no demo called "${scenario}". Pick one of: ${demoScenarios().map((x) => x.id).join(', ')}.`, 2);
  const server = D.make(scenario);
  return {
    demo: true,
    scenario,
    snapshot: async (project) => plain(server.snapshot(project || 'mingstreet')),
    get: async (p) => plain(server.get(p)),
    post: async (p, body) => plain(server.post(p, body))
  };
};

/**
 * The real backend: core's ledger and inspector over the data repository.
 * Core's `buildSnapshot` and the write mapping are needed first; until they
 * exist this says so plainly instead of showing anything made up.
 */
export const ledgerBackend = async () => {
  let ledger = null;
  const entry = new URL('../../core/ledger/index.js', import.meta.url);
  try { ledger = await import(entry.href); } catch (e) {
    // Only the ledger itself being absent means "not built yet"; a broken import inside it is a real error.
    if (!(e && e.code === 'ERR_MODULE_NOT_FOUND' && String(e.message).includes(fileURLToPath(entry)))) throw e;
  }
  if (!ledger || typeof ledger.createLedger !== 'function' || typeof ledger.openDashboardBackend !== 'function') {
    throw new CliError('NOT_READY', 'The Decision Ledger isn’t in this copy of Integrity Tools yet, so there are no real records to show. Add --demo to try it with made-up data.');
  }
  return ledger.openDashboardBackend();
};

/** The backend for a command's options: --demo [scenario] or the real one. */
export const openBackend = async (opts) => (opts.demo ? demoBackend(opts.demo === true ? 'normal' : opts.demo) : ledgerBackend());
