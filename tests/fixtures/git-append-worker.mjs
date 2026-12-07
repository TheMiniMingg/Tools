// Child process: appends N records through a git checkout shared with other processes.
// argv: checkoutDir workerId count
import { ChainedStore, createGitBackend } from '../../core/shared/store/index.js';
import { registerFormat } from '../../core/shared/envelope.js';
registerFormat('test.note', 1, () => {});
const [dir, id, count] = process.argv.slice(2);
const store = new ChainedStore(createGitBackend({ dir, author: { name: 'T', email: 't@example.invalid' } }));
for (let i = 0; i < Number(count); i++) {
  await store.append('x', () => ({ format: 'test.note', version: 1, body: { text: `${id}-${i}` }, writer: { kind: 'system', id } }), { requestId: `${id}-${i}` });
}
