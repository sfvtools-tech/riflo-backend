import { Worker, workerData } from 'node:worker_threads';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { applicationDefault, initializeApp } from 'firebase-admin/app';
import { getStorage } from 'firebase-admin/storage';
import { safeWorkerCodePattern } from '../worker-health.js';

export type StorageBucket = ReturnType<ReturnType<typeof getStorage>['bucket']>;
export type StorageBucketContext = { projectId: string; bucketName: string };

const bucketContexts = new WeakMap<StorageBucket['storage'], Map<string, StorageBucketContext>>();
const activeBucketContextMaps = new Set<Map<string, StorageBucketContext>>();

export function registerStorageReadContext(bucket: StorageBucket, context: StorageBucketContext) {
  let entries = bucketContexts.get(bucket.storage);
  if (!entries) { entries = new Map(); bucketContexts.set(bucket.storage, entries); }
  activeBucketContextMaps.add(entries);
  entries.set(bucket.name, context);
}

export function storageReadContext(bucket: StorageBucket): StorageBucketContext {
  const context = bucketContexts.get(bucket.storage)?.get(bucket.name);
  if (!context) throw storageFailure('unsupported_cleanup_credentials');
  return context;
}

export function clearStorageReadContexts() {
  for (const entries of activeBucketContextMaps) entries.clear();
  activeBucketContextMaps.clear();
}

export type StorageIORequest =
  | { op: 'fence'; path: string }
  | { op: 'upload'; path: string; localPath: string; metadata?: Record<string, unknown> }
  | { op: 'upload'; path: string; body: Uint8Array | WebReadableStream; metadata?: Record<string, unknown> };

export type StorageIOResponse =
  | { id: number; ok: true }
  | { id: number; ok: false; code: string; numericCode: boolean }
  | { id: number; transferredBytes: number };

export const isPreconditionFailed = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 412 || code === '412';
};

export const storageFailure = (code: string | number) => Object.assign(new Error(String(code)), { code });

export const storageAborted = (message = 'ABORT_ERR') => Object.assign(new Error(message), { name: 'AbortError', code: 'ABORT_ERR' });

export function isNumericWorkerCode(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'number' && Number.isSafeInteger(code);
}

export function decodeWorkerFailure(code: unknown, numericCode?: unknown) {
  if (typeof code !== 'string' || !safeWorkerCodePattern.test(code)) return undefined;
  const numeric = Number(code);
  return storageFailure(numericCode === true && /^\d+$/.test(code) && Number.isSafeInteger(numeric) ? numeric : code);
}

export function storageWorkerEntry(name: string, base: string = import.meta.url) {
  return new URL(`./${name}.${base.endsWith('.ts') ? 'ts' : 'js'}`, base);
}

/** Never inherit host CLI/V8 flags; source workers need their own TypeScript bootstrap. */
export function createStorageThread(config: Record<string, unknown>, entry: URL) {
  const options = { workerData: config, execArgv: [] };
  return entry.pathname.endsWith('.ts')
    ? new Worker(`import('tsx/esm/api').then(({tsImport}) => tsImport(${JSON.stringify(entry.href)}, ${JSON.stringify(import.meta.url)}))`, { ...options, eval: true })
    : new Worker(entry, options);
}

export function initStorageWorkerBucket(flag: 'rifloStorageIO' | 'rifloStorageRead'): StorageBucket | undefined {
  if (workerData?.[flag] !== true || !workerData.projectId || !workerData.bucketName) return undefined;
  const app = initializeApp({ projectId: workerData.projectId, credential: applicationDefault() });
  const bucket = getStorage(app).bucket(workerData.bucketName);
  bucket.storage.retryOptions.autoRetry = false;
  return bucket;
}
