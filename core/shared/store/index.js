// openStore: the one way to get a store.
//
//   openStore({ type: 'memory' })
//   openStore({ type: 'files', dir: './my-ledger' })                 built-in default
//   openStore({ type: 'git', dir: './Mingstreet-Tools-data', push: true })   data repository
//
// A project picks its store in its config; the core never assumes one.

import { ChainedStore } from './chained-store.js';
import { createMemoryBackend, createFileBackend, createGitBackend } from './backends.js';
import { ValidationError } from '../errors.js';

export { ChainedStore, StreamView, recordPath, blobPath, serializeRecord, CLOCK_TOLERANCE_MS, MAX_RECORD_BYTES, MAX_BLOB_BYTES } from './chained-store.js';
export { createMemoryBackend, createFileBackend, createGitBackend, MAX_COMMIT_PATHS, MAX_SCAN_PATHS } from './backends.js';

/**
 * @param {object} cfg
 * @param {'memory'|'files'|'git'} cfg.type
 * @param {string} [cfg.dir]
 * @param {boolean} [cfg.push]      git only (default true); false commits locally without pushing
 * @param {boolean} [cfg.offline]   git only (default false); true never fetches or pushes
 * @param {boolean} [cfg.createBranch] git only (default false); allow starting `branch` on a remote that has other branches
 * @param {string} [cfg.remote]     git only (default 'origin')
 * @param {string} [cfg.branch]     git only (default 'main')
 * @param {object} [cfg.author]     git only {name, email}
 * @param {Array} [cfg.acceptDuplicates] git only: [{stream, seq}] records a person accepted (anchors file accepted_duplicates)
 * @param {number} [cfg.maxPushAttempts] git only (default 8)
 * @param {number} [cfg.writeTimeoutMs] every type: time limit for one append (default 5 minutes)
 * @param {boolean} [cfg.sync]      git only (default true): fetch and check the remote while opening.
 *   Anchor checks pass false and let checkAndAdvanceAnchors fetch, so a refused fetch is
 *   recorded as an attempt instead of throwing here.
 * @returns {Promise<ChainedStore>}
 */
const OPEN_KEYS = {
  memory: ['type', 'writeTimeoutMs'],
  files: ['type', 'dir', 'writeTimeoutMs'],
  git: ['type', 'dir', 'remote', 'branch', 'push', 'offline', 'createBranch', 'author', 'acceptCommits', 'acceptDuplicates', 'writeTimeoutMs', 'lockTimeoutMs', 'networkTimeoutMs', 'maxPushAttempts', 'sync'],
};

export async function openStore(cfg = { type: 'memory' }) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new ValidationError('openStore needs an options object, for example { type: \'files\', dir }');
  if (typeof cfg.type !== 'string' || !Object.hasOwn(OPEN_KEYS, cfg.type)) throw new ValidationError(`unknown store type: ${JSON.stringify(cfg.type)} (one of ${Object.keys(OPEN_KEYS).join(', ')})`);
  // A misspelt option would otherwise be ignored without a word.
  const unknown = Object.keys(cfg).filter((k) => !OPEN_KEYS[cfg.type].includes(k));
  if (unknown.length) throw new ValidationError(`unknown openStore option${unknown.length > 1 ? 's' : ''} for type ${cfg.type}: ${unknown.join(', ')}`);
  for (const k of ['writeTimeoutMs', 'lockTimeoutMs', 'networkTimeoutMs']) {
    if (cfg[k] !== undefined && !(Number.isFinite(cfg[k]) && cfg[k] > 0 && cfg[k] <= 2_147_483_647)) throw new ValidationError(`${k} must be a positive number of milliseconds, at most 2147483647`);
  }
  if (cfg.sync !== undefined && typeof cfg.sync !== 'boolean') throw new ValidationError(`sync must be true or false, got ${JSON.stringify(cfg.sync)}`);
  let backend;
  switch (cfg.type) {
    case 'memory':
      backend = createMemoryBackend();
      break;
    case 'files':
      backend = createFileBackend({ dir: cfg.dir });
      break;
    case 'git':
      backend = createGitBackend(Object.fromEntries(Object.entries(cfg).filter(([k]) => k !== 'sync')));
      break;
    default:
      throw new ValidationError(`unknown store type: ${cfg.type}`);
  }
  // Real stores always use the system clock and registered formats; tests
  // that need otherwise construct ChainedStore directly.
  const store = new ChainedStore(backend, cfg.writeTimeoutMs ? { writeTimeoutMs: cfg.writeTimeoutMs } : {});
  if (cfg.sync !== false) await backend.sync?.();
  return store;
}
