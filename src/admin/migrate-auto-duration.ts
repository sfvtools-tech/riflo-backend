import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { FieldPath, getFirestore, type Firestore, type QueryDocumentSnapshot } from 'firebase-admin/firestore';

/** One-time: saved generation defaults that still say short_videos.duration "auto" now say null. */
export async function migrateAutoDuration(db: Firestore, apply: boolean) {
  let scanned = 0, matched = 0, updated = 0, changedSince = 0;
  let cursor: QueryDocumentSnapshot | undefined;
  // ponytail: reads every settings document once; fine for a one-time run, add a collection-group index if it grows large.
  while (true) {
    let query = db.collectionGroup('settings').orderBy(FieldPath.documentId()).select('short_videos.duration').limit(300);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    for (const doc of page.docs) {
      scanned++;
      if (doc.id !== 'generation' || doc.ref.parent.parent?.parent.id !== 'accounts' || doc.get('short_videos.duration') !== 'auto') continue;
      matched++;
      if (!apply) continue;
      // The precondition skips a document the user saved again after this read.
      try {
        await doc.ref.update({ 'short_videos.duration': null }, { lastUpdateTime: doc.updateTime });
        updated++;
      } catch (error) {
        if ((error as { code?: unknown }).code !== 9) throw error;
        changedSince++;
      }
    }
    if (page.size < 300) break;
    cursor = page.docs.at(-1);
  }
  return { mode: apply ? 'apply' : 'dry-run', scanned, matched, updated, changedSince };
}

export async function main(args: string[]) {
  const { values } = parseArgs({ args, options: { project: { type: 'string' }, apply: { type: 'boolean', default: false } }, strict: true, allowPositionals: false });
  if (!values.project || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(values.project)) {
    throw new Error('Usage: migrate:auto-duration -- --project <Firebase project ID> [--apply]  (without --apply it only counts)');
  }
  console.error(`Target: project=${values.project} ${process.env.FIRESTORE_EMULATOR_HOST ? `emulator firestore=${process.env.FIRESTORE_EMULATOR_HOST}` : 'LIVE Firebase'} mode=${values.apply ? 'apply' : 'dry-run'}`);
  const app = initializeApp({ projectId: values.project }, 'migrate-auto-duration');
  const db = getFirestore(app);
  try {
    console.log(JSON.stringify({ project: values.project, ...await migrateAutoDuration(db, values.apply) }, null, 2));
  } finally {
    await db.terminate();
    await deleteApp(app);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : 'Migration failed.');
    process.exitCode = 1;
  });
}
