import assert from 'node:assert/strict';
import { activatePaidPlan } from '../helpers/access.js';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { createProjectStore } from '../../src/projects/firestore.js';
import { createGenerationStore, generationRequestFingerprint } from '../../src/generation/firestore.js';
import { createGenerationService } from '../../src/generation/service.js';

const now = Date.parse('2026-10-18T12:00:00Z');
const hash = (key: string) => createHash('sha256').update(key).digest('hex');
// Exercise real store transactions against a tiny isolated document adapter; no Firebase initialization.
async function documents() {
  const saved = new Map<string, any>();
  const reference = (path: string): any => ({ path,
    collection: (name: string) => collection(`${path}/${name}`),
    get: async () => ({ exists: saved.has(path), data: () => structuredClone(saved.get(path)) }),
  });
  const collection = (path: string): any => {
    const query = (order?: { field: string; dir: 'asc' | 'desc' }, max?: number, afterId?: string): any => ({
      orderBy: (field: string, dir: 'asc' | 'desc' = 'asc') => query({ field, dir }, max, afterId),
      limit: (n: number) => query(order, n, afterId),
      startAfter: (doc: { id: string }) => query(order, max, doc.id),
      get: async () => {
        const prefix = `${path}/`;
        let entries = [...saved.entries()]
          .filter(([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
          .map(([key, value]) => ({ id: key.slice(prefix.length), data: () => structuredClone(value) }));
        if (order) {
          entries.sort((a, b) => {
            const diff = (a.data()[order.field] ?? 0) - (b.data()[order.field] ?? 0);
            return order.dir === 'desc' ? -diff : diff;
          });
        }
        if (afterId !== undefined) {
          const index = entries.findIndex(entry => entry.id === afterId);
          entries = index >= 0 ? entries.slice(index + 1) : [];
        }
        if (max !== undefined) entries = entries.slice(0, max);
        return { docs: entries, size: entries.length, empty: entries.length === 0 };
      },
    });
    return { doc: (id: string) => reference(`${path}/${id}`), ...query() };
  };
  const db = { collection, runTransaction: async (run: any) => run({
    get: (ref: any) => ref.get(),
    getAll: (...refs: any[]) => Promise.all(refs.map(ref => ref.get())),
    set: (ref: any, data: any) => saved.set(ref.path, structuredClone(data)),
    update: (ref: any, data: Record<string, unknown>) => {
      assert.equal(saved.has(ref.path), true);
      const current = saved.get(ref.path);
      for (const [key, value] of Object.entries(data)) {
        if (value instanceof FieldValue && value.isEqual(FieldValue.delete())) delete current[key];
        else current[key] = structuredClone(value);
      }
    },
    create: (ref: any, data: any) => { assert.equal(saved.has(ref.path), false); saved.set(ref.path, structuredClone(data)); },
  }) } as unknown as Firestore;
  await activatePaidPlan(db, 'alice', now, Date.parse('2026-11-01T00:00:00Z'));
  return { db, saved };
}

test('durable import identities survive retries and accepted key replay bypasses new admission', async () => {
  const { db, saved } = await documents();
  const store = createProjectStore(db);
  const input = { uid: 'alice', id: 'project', key: 'initial-key', input: { source: 'drive' as const, fileId: 'video-id' }, now,
    source: { fileId: 'video-id', name: 'Video', mimeType: 'video/mp4', bytes: 12, durationSeconds: 20, requiresProbe: false } };
  const first = await store.create(input);
  assert.match(first.importOperationId!, /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.equal(saved.get(`accounts/alice/intakeKeys/${hash(input.key)}`).importOperationId, first.importOperationId);
  assert.equal(saved.get('intakeJobs/project').projectId, first.id);
  saved.delete('intakeJobs/project');
  saved.set('accounts/alice/projects/project', { ...first, status: 'failed', retryAvailableAt: now, updatedAt: now });
  const second = await store.retry({ uid: 'alice', id: first.id, key: 'retry-key', source: input.source, attempts: 0, updatedAt: now, now });
  assert.notEqual(second.importOperationId, first.importOperationId);
  assert.match(second.importOperationId!, /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  saved.delete('subscriptionGrants/alice');
  await assert.rejects(store.lookup('alice', input.key, input.input), { code: 'operation_superseded', operation: { projectId: first.id, kind: 'import', id: first.importOperationId } });
  saved.set('accounts/alice/projects/project', { ...second, status: 'source_ready' });
  await assert.rejects(store.lookup('alice', input.key, input.input), { code: 'operation_superseded', operation: { projectId: first.id, kind: 'import', id: first.importOperationId } });
  assert.equal(saved.get('intakeJobs/project').projectId, first.id);
  assert.equal([...saved.keys()].filter(path => path.startsWith('intakeJobs/')).length, 1);
  assert.equal((await store.lookupRetry('alice', first.id, 'retry-key'))!.importOperationId, second.importOperationId);
  await assert.rejects(store.lookup('alice', input.key, { source: 'drive', fileId: 'different' }), { code: 'idempotency_conflict' });
  assert.equal(await store.lookup('bob', input.key, input.input), null);
  saved.delete('accounts/alice/projects/project');
  await assert.rejects(store.lookup('alice', input.key, input.input), { code: 'request_unresolved' });
  await assert.rejects(store.create(input), { code: 'request_unresolved' });
});

test('legacy accepted imports retain JSON recovery without inventing operation identities', async () => {
  const { db, saved } = await documents();
  saved.set(`accounts/alice/intakeKeys/${hash('legacy-key')}`, { projectId: 'project', fingerprint: hash(JSON.stringify({ fileId: 'video-id' })) });
  saved.set('accounts/alice/projects/project', { id: 'project', status: 'source_ready' });
  const result = await createProjectStore(db).lookup('alice', 'legacy-key', { source: 'drive', fileId: 'video-id' });
  assert.equal(result!.id, 'project');
  assert.equal(result!.importOperationId, undefined);
});

test('real generation lookup resolves archived accepted requests before provider and access gates', async () => {
  const { db, saved } = await documents();
  const base = 'accounts/alice/projects/project';
  const selection = { x_posts: 1, linkedin_posts: 0 };
  saved.set(base, { id: 'project', status: 'source_expired' });
  saved.set(`${base}/generation/batch`, { id: 'new-batch', status: 'queued' });
  saved.set(`${base}/generationRequests/${hash('accepted-key')}`, { batchId: 'batch', fingerprint: generationRequestFingerprint(selection) });
  saved.set(`${base}/generation/history-batch`, { id: 'batch', status: 'partial', selection, slots: [], createdAt: now, updatedAt: now, errorCode: null });
  const service = createGenerationService({ store: createGenerationStore(db), processingConfigured: false });
  const rejected = async () => { throw Error('New admission must not run'); };
  assert.equal((await service.start('alice', 'project', { outputs: { x_posts: 1 } }, 'accepted-key', rejected)).status, 'partial');
  await assert.rejects(service.start('alice', 'project', { outputs: { x_posts: 2 } }, 'accepted-key', rejected), { code: 'idempotency_conflict' });
  await assert.rejects(service.start('alice', 'project', { outputs: { x_posts: 1 } }, 'new-request-key', rejected), { code: 'generation_not_configured' });
  await assert.rejects(service.start('bob', 'project', { outputs: { x_posts: 1 } }, 'accepted-key', rejected), { code: 'project_not_found' });
});

test('accepted UUID v4 import and generation identities replay unchanged', async () => {
  const { db, saved } = await documents();
  const projectId = 'ef075f0f-7772-4d2e-932f-e026f0b5c016';
  const importId = 'cb141841-51d0-4b93-971b-69559a4f5bf1';
  const batchId = 'dc87a3b6-e195-4fc9-9f20-29bbba226e31';
  const outputId = 'ea3dd6b7-6490-4495-85e5-e820446c99b7';
  const base = `accounts/alice/projects/${projectId}`;
  const input = { source: 'drive' as const, fileId: 'video-id' };
  const selection = { x_posts: 1, linkedin_posts: 0 };
  saved.set(base, { id: projectId, importOperationId: importId, status: 'source_expired' });
  saved.set(`accounts/alice/intakeKeys/${hash('v4-import-key')}`, { projectId, importOperationId: importId, fingerprint: hash(JSON.stringify({ fileId: 'video-id' })) });
  saved.set(`${base}/generation/batch`, { id: batchId, status: 'completed', selection, slots: [{ id: outputId, feature: 'x_posts', status: 'ready' }], keyHash: hash('v4-generation-key'), fingerprint: generationRequestFingerprint(selection) });
  saved.delete('subscriptionGrants/alice');
  const before = structuredClone([...saved]);
  const project = await createProjectStore(db).lookup('alice', 'v4-import-key', input);
  assert.equal(project!.id, projectId);
  assert.equal(project!.importOperationId, importId);
  const store = createGenerationStore(db);
  const batch = await store.lookup!('alice', projectId, 'v4-generation-key', selection);
  assert.equal(batch!.id, batchId);
  assert.equal(batch!.slots[0]!.id, outputId);
  assert.deepEqual(await store.start('alice', projectId, 'v4-generation-key', selection, now), batch);
  assert.deepEqual([...saved], before);
});

test('list paginates past more than 50 deleted tombstones to return live projects', async () => {
  const { db, saved } = await documents();
  const baseProject = (id: string, status: 'source_ready' | 'deleted', createdAt: number) => ({
    id, uid: 'alice', status, createdAt, updatedAt: createdAt, deadline: createdAt + 1000,
    input: { source: 'drive', fileId: id }, source: { fileId: id, name: `${id}.mp4`, mimeType: 'video/mp4', bytes: 10, durationSeconds: 10, requiresProbe: false },
    sourceExpiresAt: null, storagePath: null, attempts: 1, errorCode: null, period: 'period', reservedSourceSeconds: 0,
  });
  for (let i = 0; i < 65; i++) {
    saved.set(`accounts/alice/projects/deleted-${i}`, baseProject(`deleted-${i}`, 'deleted', now + 100 + i));
  }
  for (let i = 0; i < 3; i++) {
    saved.set(`accounts/alice/projects/live-${i}`, baseProject(`live-${i}`, 'source_ready', now + i));
  }
  const listed = await createProjectStore(db).list('alice');
  assert.deepEqual(listed.map(project => project.id), ['live-2', 'live-1', 'live-0']);
});
