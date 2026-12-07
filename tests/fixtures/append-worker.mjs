// Child process for multi-process tests: appends N records to a files store.
// argv: storeDir workerId count [sharedIds]
import { ChainedStore, createFileBackend } from '../../core/shared/store/index.js';
import { registerFormat } from '../../core/shared/envelope.js';
registerFormat('test.note', 1, () => {});
const [dir, id, count, shared] = process.argv.slice(2);
const store = new ChainedStore(createFileBackend({ dir }));
for (let i = 0; i < Number(count); i++) {
  const rid = shared === 'shared' ? `s-${i}` : `${id}-${i}`;
  await store.append('notes', () => ({ format: 'test.note', version: 1, body: { text: rid }, writer: { kind: 'system', id } }), { requestId: rid });
}
