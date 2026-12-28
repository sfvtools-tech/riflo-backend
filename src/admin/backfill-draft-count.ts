import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { FieldPath, getFirestore, type Firestore, type QueryDocumentSnapshot } from 'firebase-admin/firestore';

/** One-time: projects get draftCount, the number of their saved outputs, as the app's counter would have kept it. Quarantined outputs are hidden, so they are not counted. */
export async function backfillDraftCount(db: Firestore, apply: boolean) {
  let scanned = 0, missing = 0, wrong = 0, updated = 0;
  let cursor: QueryDocumentSnapshot | undefined;
  // ponytail: one transaction per project; fine for a one-time run, batch them if the project count grows large.
  while (true) {
    let query = db.collectionGroup('projects').orderBy(FieldPath.documentId()).select().limit(300);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    for (const doc of page.docs) {
      if (doc.ref.parent.parent?.parent.id !== 'accounts') continue;
      scanned++;
      // The project and its outputs are read and written in one transaction, so a save or cleanup that commits
      // at the same moment either lands first (and is counted) or retries on top of the new counter.
      const found = await db.runTransaction(async transaction => {
        const project = (await transaction.get(doc.ref)).data();
        if (!project || project.status === 'deleted') return null;
        const outputs = doc.ref.collection('outputs');
        const [all, quarantined] = await Promise.all([transaction.get(outputs.count()), transaction.get(outputs.where('retentionCleanupError', '==', 'retention_facts_unavailable').count())]);
        const count = all.data().count - quarantined.data().count;
        if (project.draftCount === count) return null;
        if (apply) transaction.update(doc.ref, { draftCount: count });
        return typeof project.draftCount === 'number' ? 'wrong' : 'missing';
      }, { readOnly: !apply });
      if (found === 'missing') missing++;
      if (found === 'wrong') wrong++;
      if (found && apply) updated++;
    }
    if (page.size < 300) break;
    cursor = page.docs.at(-1);
  }
  return { mode: apply ? 'apply' : 'dry-run', scanned, missing, wrong, updated };
}

export async function main(args: string[]) {
  const { values } = parseArgs({ args, options: { project: { type: 'string' }, apply: { type: 'boolean', default: false } }, strict: true, allowPositionals: false });
  if (!values.project || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(values.project)) {
    throw new Error('Usage: backfill:draft-count -- --project <Firebase project ID> [--apply]  (without --apply it only counts)');
  }
  console.error(`Target: project=${values.project} ${process.env.FIRESTORE_EMULATOR_HOST ? `emulator firestore=${process.env.FIRESTORE_EMULATOR_HOST}` : 'LIVE Firebase'} mode=${values.apply ? 'apply' : 'dry-run'}`);
  const app = initializeApp({ projectId: values.project }, 'backfill-draft-count');
  const db = getFirestore(app);
  try {
    console.log(JSON.stringify({ project: values.project, ...await backfillDraftCount(db, values.apply) }, null, 2));
  } finally {
    await db.terminate();
    await deleteApp(app);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : 'Backfill failed.');
    process.exitCode = 1;
  });
}
