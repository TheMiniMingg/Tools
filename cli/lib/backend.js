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
import os from 'node:os';
import { execFileSync } from 'node:child_process';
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
 * The data repository to read: --data, else INTEGRITY_DATA, else the current folder.
 * It's the folder holding integrity.config.json (for Mingstreet, a checkout of Tools-Data).
 */
export const findDataDir = ({ data, env = process.env, cwd = process.cwd() } = {}) => {
  const given = data || env.INTEGRITY_DATA || null;
  const dir = path.resolve(cwd, given || '.');
  if (!fs.existsSync(path.join(dir, 'integrity.config.json'))) {
    throw new CliError('NO_DATA', given
      ? `There’s no integrity.config.json in ${dir}, so it isn’t a data repository. Point --data (or INTEGRITY_DATA) at the folder that has it. Add --demo to try made-up data instead.`
      : 'This folder isn’t a data repository (it has no integrity.config.json). Run the command from your data repository’s folder, or give it with --data <folder> or INTEGRITY_DATA. Add --demo to try made-up data instead.', 2);
  }
  return dir;
};
/** Who saves: the data repository's git user, else the computer's user name. */
const whoSaves = (dir, env) => {
  const git = (k) => { try { return execFileSync('git', ['-C', dir, 'config', '--get', k], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim(); } catch (e) { return ''; } };
  const name = env.INTEGRITY_USER || git('user.name');
  if (name) return { name, email: git('user.email') || null, identity: env.INTEGRITY_USER ? 'INTEGRITY_USER' : `git config user.name in ${dir}` };
  let user = 'owner'; try { user = os.userInfo().username || user; } catch (e) { /* no user name on this system */ }
  return { name: user, email: null, identity: 'this computer’s user name (set git config user.name in the data repository to change it)' };
};
/**
 * What a person accepted in the anchors file (INTERFACES.md, acceptHistory): every git checkout is opened with
 * both lists, or it refuses those commits and records when they arrive. The file is --anchors (restore) or
 * INTEGRITY_ANCHORS (the local copy of the custody branch's file); with none, or a file that isn't there,
 * both lists are empty, so nothing extra is accepted.
 */
const accepted = async (shared, file) => {
  if (!file) return { acceptCommits: [], acceptDuplicates: [] };
  try {
    return { acceptCommits: await shared.loadAcceptedCommits(file), acceptDuplicates: await shared.loadAcceptedDuplicates(file) };
  } catch (e) {
    throw new CliError('BAD_ANCHORS', `${file} can’t be read as an anchors file: ${String((e && e.message) || e).replace(/[.\s]+$/, '')}.`, 2);
  }
};
/** owner/name of the data repository on GitHub, from its origin remote, or null. */
const githubRepo = (dir) => {
  try {
    const url = execFileSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
    const m = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/.exec(url);
    return m ? m[1] : null;
  } catch (e) { return null; }
};
/** A module that may not be in this copy yet: null when the file itself is missing, else its error. */
const optionalImport = async (rel) => {
  const url = new URL(rel, import.meta.url);
  try { return await import(url.href); } catch (e) {
    if (e && e.code === 'ERR_MODULE_NOT_FOUND' && String(e.message).includes(fileURLToPath(url))) return null;
    throw e;
  }
};

/**
 * The real backend: core's ledger and inspector over the data repository.
 * A project can add its own parts in adapters/<project>/dashboard.js (named by
 * `project` in integrity.config.json): `dashboard({ dir, config, store, env })`
 * returns any of { calendar, inspector: { liveTools, describe }, snapshotOptions }.
 * Without one, the project gets a plain calendar and its own names from the config.
 */
export const ledgerBackend = async ({ data, env = process.env, cwd = process.cwd(), anchors = null } = {}) => {
  const ledgerMod = await optionalImport('../../core/ledger/index.js');
  if (!ledgerMod || typeof ledgerMod.createLedger !== 'function' || typeof ledgerMod.openDashboardBackend !== 'function') {
    throw new CliError('NOT_READY', 'The Decision Ledger isn’t in this copy of Integrity Tools yet, so there are no real records to show. Add --demo to try it with made-up data.');
  }
  const dir = findDataDir({ data, env, cwd });
  const shared = await import('../../core/shared/index.js');
  const { createInspector } = await import('../../core/inspector/index.js');
  let config;
  try { config = await shared.loadConfig(dir); } catch (e) { throw new CliError('BAD_CONFIG', `integrity.config.json in ${dir} can’t be used: ${e.message}`, 2); }
  const who = whoSaves(dir, env);
  // A git checkout is read and written through git, so saves reach GitHub like the runs' do;
  // INTEGRITY_OFFLINE=1 opens it read only: nothing fetched or pushed, and saves refused (core's offline store).
  const isGit = fs.existsSync(path.join(dir, '.git'));
  const offline = !!env.INTEGRITY_OFFLINE;
  const acc = isGit ? await accepted(shared, anchors || env.INTEGRITY_ANCHORS) : null; // before opening, so its own error stands
  const store = isGit
    ? await shared.openStore(Object.assign({ type: 'git', dir, push: !offline, offline, author: { name: who.name, email: who.email || 'owner@integrity-tools.invalid' } }, acc))
    : await shared.openStore({ type: 'files', dir });
  const project = String(config.project || 'default');
  const adapterMod = /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(project) ? await optionalImport(`../../adapters/${project}/dashboard.js`) : null;
  const extra = adapterMod && typeof adapterMod.dashboard === 'function' ? (await adapterMod.dashboard({ dir, config, store, env })) || {} : {};
  const calendar = extra.calendar || shared.plainCalendar({ timezone: config.timezone });
  const inspector = createInspector(Object.assign({ store, config, timezone: config.timezone }, extra.inspector || {}));
  const writer = { kind: 'owner', id: who.name };
  const ledger = ledgerMod.createLedger({ store, calendar, config, captures: inspector, writer });
  const so = extra.snapshotOptions || {};
  const snapshotOptions = Object.assign({}, so, {
    project: Object.assign({ id: project, name: project, kind: 'experiment', data_repo: isGit ? githubRepo(dir) : null, release: null, timezone: config.timezone, tested: null, arms: { A: config.arms && config.arms.A ? config.arms.A.label : 'Arm A', B: config.arms && config.arms.B ? config.arms.B.label : 'Arm B' } }, so.project || {}),
    user: who.name, identity: who.identity
  });
  const backend = ledgerMod.openDashboardBackend({ ledger, inspector, snapshotOptions, author: writer });
  return Object.assign(backend, { dataDir: dir });
};

/**
 * Every record format the store may hold, registered, so checking an export or a store judges every
 * body. Core's ledger and inspector register theirs when loaded.
 */
export const loadFormats = async () => {
  const ledgerMod = await optionalImport('../../core/ledger/index.js');
  if (!ledgerMod) throw new CliError('NOT_READY', 'The Decision Ledger isn’t in this copy of Integrity Tools yet, so its records can’t be checked.');
  await import('../../core/inspector/index.js');
  return import('../../core/shared/index.js');
};

/**
 * Only the data repository's store, for export and restore (no ledger, no adapter, no snapshot).
 * A git checkout is opened as the dashboard opens it: fetched first, saves pushed (INTEGRITY_OFFLINE=1:
 * read only, nothing fetched or pushed).
 */
export const openDataStore = async ({ data, env = process.env, cwd = process.cwd(), anchors = null } = {}) => {
  const shared = await loadFormats();
  const dir = findDataDir({ data, env, cwd });
  let config;
  try { config = await shared.loadConfig(dir); } catch (e) { throw new CliError('BAD_CONFIG', `integrity.config.json in ${dir} can’t be used: ${e.message}`, 2); }
  const who = whoSaves(dir, env);
  const isGit = fs.existsSync(path.join(dir, '.git'));
  const offline = !!env.INTEGRITY_OFFLINE;
  const acc = isGit ? await accepted(shared, anchors || env.INTEGRITY_ANCHORS) : null; // before opening, so its own error stands
  let store;
  try {
    store = isGit
      ? await shared.openStore(Object.assign({ type: 'git', dir, push: !offline, offline, author: { name: who.name, email: who.email || 'owner@integrity-tools.invalid' } }, acc))
      : await shared.openStore({ type: 'files', dir });
  } catch (e) {
    throw new CliError(e && e.code ? String(e.code) : 'OPEN_FAILED', `Couldn’t open the data repository at ${dir}: ${String((e && e.message) || e).replace(/[.\s]+$/, '')}.${isGit && !offline && e && e.code === 'REMOTE_UNAVAILABLE' ? ' To read it without GitHub, set INTEGRITY_OFFLINE=1 (read only: export works, saves and restore don’t).' : ''}`);
  }
  return { store, dir, config, isGit, offline, project: String(config.project || 'default') };
};

/** The backend for a command's options: --demo [scenario] or the real one. */
export const openBackend = async (opts) => (opts.demo ? demoBackend(opts.demo === true ? 'normal' : opts.demo) : ledgerBackend({ data: opts.data, env: opts.env, cwd: opts.cwd }));
