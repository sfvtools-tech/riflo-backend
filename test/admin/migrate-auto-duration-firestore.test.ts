import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { migrateAutoDuration } from '../../src/admin/migrate-auto-duration.js';
import { emulatorProject } from '../helpers/emulator.js';

const firebaseProject = emulatorProject(import.meta.url);

test('the auto-duration migration only counts in a dry run, then rewrites saved "auto" to null once', { skip: !process.env.FIRESTORE_EMULATOR_HOST }, async () => {
  const app = initializeApp({ projectId: firebaseProject.id }, randomUUID());
  const db = getFirestore(app);
  const settings = (uid: string, id = 'generation') => db.collection('accounts').doc(uid).collection('settings').doc(id);
  try {
    await settings('auto').set({ short_videos: { duration: 'auto', captions: false }, x_posts: { length: 'auto' } });
    await settings('timed').set({ short_videos: { duration: 30 } });
    await settings('text-only').set({ blogs: { length: 'auto' } });
    await settings('brand', 'brand').set({ short_videos: { duration: 'auto' } });
    const dry = await migrateAutoDuration(db, false);
    assert.deepEqual({ ...dry, scanned: undefined }, { mode: 'dry-run', scanned: undefined, matched: 1, updated: 0, changedSince: 0 });
    assert.equal((await settings('auto').get()).get('short_videos.duration'), 'auto');
    assert.deepEqual(await migrateAutoDuration(db, true), { ...dry, mode: 'apply', updated: 1 });
    assert.deepEqual((await settings('auto').get()).data(), { short_videos: { duration: null, captions: false }, x_posts: { length: 'auto' } });
    assert.equal((await settings('timed').get()).get('short_videos.duration'), 30);
    assert.equal((await settings('brand', 'brand').get()).get('short_videos.duration'), 'auto');
    assert.equal((await migrateAutoDuration(db, true)).matched, 0);
  } finally {
    await db.terminate();
    await deleteApp(app);
  }
});
