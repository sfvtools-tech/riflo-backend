import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { backfillDraftCount } from '../../src/admin/backfill-draft-count.js';
import { emulatorProject } from '../helpers/emulator.js';

const firebaseProject = emulatorProject(import.meta.url);

test('the draft count backfill only counts in a dry run, then writes each project\'s saved output count once', { skip: !process.env.FIRESTORE_EMULATOR_HOST }, async () => {
  const app = initializeApp({ projectId: firebaseProject.id }, randomUUID());
  const db = getFirestore(app);
  const project = (id: string) => db.collection('accounts').doc('alice').collection('projects').doc(id);
  const seed = async (id: string, fields: Record<string, unknown>, outputs: number) => {
    await project(id).set({ status: 'source_ready', ...fields });
    for (let index = 0; index < outputs; index++) await project(id).collection('outputs').doc(`output-${index}`).set({ text: 'Draft.' });
  };
  try {
    await seed('old', {}, 3);
    await seed('empty', {}, 0);
    await seed('counted', { draftCount: 2 }, 2);
    await seed('drifted', { draftCount: 5 }, 1);
    await project('drifted').collection('outputs').doc('quarantined').set({ text: 'Hidden.', retentionCleanupError: 'retention_facts_unavailable' });
    await seed('deleted', { status: 'deleted' }, 1);
    await db.collection('other').doc('x').collection('projects').doc('y').set({ status: 'source_ready' });
    const dry = await backfillDraftCount(db, false);
    assert.deepEqual(dry, { mode: 'dry-run', scanned: 5, missing: 2, wrong: 1, updated: 0 });
    assert.equal((await project('old').get()).get('draftCount'), undefined);
    assert.deepEqual(await backfillDraftCount(db, true), { ...dry, mode: 'apply', updated: 3 });
    const counts = await Promise.all(['old', 'empty', 'counted', 'drifted', 'deleted'].map(async id => (await project(id).get()).get('draftCount')));
    assert.deepEqual(counts, [3, 0, 2, 1, undefined]);
    assert.deepEqual(await backfillDraftCount(db, true), { mode: 'apply', scanned: 5, missing: 0, wrong: 0, updated: 0 });
  } finally {
    await db.terminate();
    await deleteApp(app);
  }
});
