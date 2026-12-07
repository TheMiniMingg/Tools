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

export { ChainedStore, StreamView, recordPath, blobPath, serializeRecord, CLOCK_TOLERANCE_MS } from './chained-store.js';
export { createMemoryBackend, createFileBackend, createGitBackend } from './backends.js';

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
 * @returns {Promise<ChainedStore>}
 */
const OPEN_KEYS = {
  memory: ['type'],
  files: ['type', 'dir'],
  git: ['type', 'dir', 'remote', 'branch', 'push', 'offline', 'createBranch', 'author', 'acceptCommits', 'acceptDuplicates', 'writeTimeoutMs', 'lockTimeoutMs', 'networkTimeoutMs'],
};

export async function openStore(cfg = { type: 'memory' }) {
  // A misspelt option would otherwise be ignored without a word.
  const unknown = Object.keys(cfg ?? {}).filter((k) => !(OPEN_KEYS[cfg?.type] ?? ['type']).includes(k));
  if (unknown.length) throw new ValidationError(`unknown openStore option${unknown.length > 1 ? 's' : ''} for type ${cfg?.type}: ${unknown.join(', ')}`);
  for (const k of ['writeTimeoutMs', 'lockTimeoutMs', 'networkTimeoutMs']) {
    if (cfg[k] !== undefined && !(Number.isFinite(cfg[k]) && cfg[k] > 0)) throw new ValidationError(`${k} must be a positive number of milliseconds`);
  }
  let backend;
  switch (cfg.type) {
    case 'memory':
      backend = createMemoryBackend();
      break;
    case 'files':
      backend = createFileBackend({ dir: cfg.dir });
      break;
    case 'git':
      backend = createGitBackend(cfg);
      break;
    default:
      throw new ValidationError(`unknown store type: ${cfg.type}`);
  }
  // Real stores always use the system clock and registered formats; tests
  // that need otherwise construct ChainedStore directly.
  const store = new ChainedStore(backend, cfg.writeTimeoutMs ? { writeTimeoutMs: cfg.writeTimeoutMs } : {});
  await backend.sync?.();
  return store;
}
