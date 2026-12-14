import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Each emulator test file gets its own demo project: Firestore and Auth keep data per project and Storage per bucket,
// so test files can run in parallel without seeing each other's documents, users or objects.
// demo- project IDs never reach a real Firebase project.
export function emulatorProject(fileUrl: string) {
  const path = fileURLToPath(fileUrl);
  const id = `demo-${basename(dirname(path))}-${basename(path, '.test.ts')}`.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  return { id, bucket: `${id}.appspot.com` };
}
