// DL11 (structural part): nothing in the core imports a project adapter,
// the CLI, the runner or any package outside Node itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

async function jsFiles(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await jsFiles(p)));
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

test('core imports only node: built-ins and other core files', async () => {
  const bad = [];
  for (const file of await jsFiles(path.join(repo, 'core'))) {
    const src = await readFile(file, 'utf8');
    for (const m of src.matchAll(/(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const spec = m[1] ?? m[2];
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('.')) {
        const target = path.resolve(path.dirname(file), spec);
        if (target.startsWith(path.join(repo, 'core') + path.sep)) continue;
      }
      bad.push(`${path.relative(repo, file)} -> ${spec}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('package.json declares no runtime dependencies', async () => {
  const pkg = JSON.parse(await readFile(path.join(repo, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
});
