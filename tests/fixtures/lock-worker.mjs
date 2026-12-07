// Takes a lock file, notes when it entered and left, and releases it.
// Usage: node lock-worker.mjs <lockFile> <logFile> <id> <rounds>
import { appendFileSync } from 'node:fs';
import { acquireLock } from '../../core/shared/lockfile.js';

const [lockFile, logFile, id, rounds] = process.argv.slice(2);
for (let i = 0; i < Number(rounds); i++) {
  const lock = await acquireLock(lockFile, { timeoutMs: 60_000, staleMs: 2_000, heartbeatMs: 200 });
  appendFileSync(logFile, `enter ${id} ${process.hrtime.bigint()}\n`);
  await new Promise((r) => setTimeout(r, 15));
  appendFileSync(logFile, `leave ${id} ${process.hrtime.bigint()}\n`);
  await lock.release();
}
