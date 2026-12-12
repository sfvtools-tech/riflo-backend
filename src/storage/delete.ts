import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type { Worker, Transferable } from 'node:worker_threads';
import { clearStorageReadContexts, createStorageThread, decodeWorkerFailure, registerStorageReadContext, storageAborted, storageFailure, storageWorkerEntry, type StorageBucket, type StorageIORequest, type StorageIOResponse } from './thread.js';
import { disposeStorageReads } from './read.js';
import { applicationDefault, type App } from 'firebase-admin/app';
import { getStorage } from 'firebase-admin/storage';
import { storageCleanupLimits } from './cleanup.js';

type BucketEntry = { deletion: StorageIOWorker; upload: StorageIOWorker };
const bucketEntries = new WeakMap<StorageBucket['storage'], Map<string, BucketEntry>>();
const activeBucketMaps = new Set<Map<string, BucketEntry>>();
const lanes = new Set<StorageIOWorker>();
type UploadRequest = Extract<StorageIORequest, { op: 'upload' }>;

function bucketEntry(bucket: StorageBucket): BucketEntry {
  const entry = bucketEntries.get(bucket.storage)?.get(bucket.name);
  if (!entry) throw storageFailure('unsupported_cleanup_credentials');
  return entry;
}

/** One SDK/auth environment per lane; termination cancels authentication and transfer I/O. */
export class StorageIOWorker {
  private worker?: Worker;
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private closed = false;
  private cancel?: () => Promise<void>;
  private requestId = 0;
  constructor(private config: Record<string, unknown>, private entry = storageWorkerEntry('io-worker')) {}

  remove(path: string, milliseconds = storageCleanupLimits.requestMilliseconds as number): Promise<void> {
    return this.schedule({ op: 'fence', path }, milliseconds);
  }

  upload(operation: UploadRequest, signal: AbortSignal, transfers: Transferable[] = [], onProgress?: (bytes: number) => void) {
    return this.schedule(operation, undefined, signal, transfers, onProgress);
  }

  private schedule(operation: StorageIORequest, milliseconds?: number, signal?: AbortSignal, transfers: Transferable[] = [], onProgress?: (bytes: number) => void): Promise<void> {
    const limit = operation.op === 'upload' ? 1 : storageCleanupLimits.pageSize;
    if (this.closed || this.pending >= limit) return Promise.reject(storageFailure('storage_cleanup_busy'));
    if (signal?.aborted) return Promise.reject(storageAborted('Storage upload aborted.'));
    this.pending++;
    const result = this.tail.then(() => this.run(operation, milliseconds, signal, transfers, onProgress)).finally(() => { this.pending--; });
    this.tail = result.catch(() => {});
    return result;
  }

  protected createWorker() {
    return createStorageThread({ rifloStorageIO: true, ...this.config }, this.entry);
  }

  private run(operation: StorageIORequest, milliseconds?: number, signal?: AbortSignal, transfers: Transferable[] = [], onProgress?: (bytes: number) => void): Promise<void> {
    if (this.closed) return Promise.reject(storageFailure('storage_cleanup_closed'));
    if (signal?.aborted) return Promise.reject(storageAborted('Storage upload aborted.'));
    if (milliseconds !== undefined && (!Number.isFinite(milliseconds) || milliseconds <= 0)) return Promise.reject(storageFailure('invalid_storage_timeout'));
    if (!this.worker) {
      this.worker = this.createWorker();
      const created = this.worker;
      created.on('error', () => { if (this.worker === created) this.worker = undefined; });
      created.on('exit', () => { if (this.worker === created) this.worker = undefined; });
    }
    const worker = this.worker;
    worker.ref();
    const id = ++this.requestId;
    return new Promise<void>((resolve, reject) => {
      let finished = false;
      const finish = async (error?: Error, terminate = false) => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        worker.off('message', message); worker.off('error', errored); worker.off('exit', exited);
        this.cancel = undefined;
        if (terminate) {
          this.worker = undefined;
          await worker.terminate().catch(() => {});
        } else worker.unref();
        if (error) reject(error); else resolve();
      };
      const message = (value: unknown) => {
        const result = value as Partial<StorageIOResponse> & { id?: unknown; ok?: unknown; code?: unknown; numericCode?: unknown; transferredBytes?: unknown } | null;
        if (result?.id !== id) return;
        if (typeof result.transferredBytes === 'number' && Number.isSafeInteger(result.transferredBytes) && result.transferredBytes >= 0) { onProgress?.(result.transferredBytes); return; }
        if (result.ok === true) void finish();
        else if (result.ok === false) {
          const error = decodeWorkerFailure(result.code, result.numericCode);
          void finish(error ?? storageFailure('storage_io_failed'));
        }
      };
      const errored = () => { void finish(storageFailure('storage_cleanup_worker_failed'), true); };
      const exited = () => { void finish(storageFailure('storage_cleanup_worker_exited'), true); };
      const timer = milliseconds === undefined ? undefined : setTimeout(() => { void finish(storageFailure('storage_cleanup_timeout'), true); }, milliseconds);
      const onAbort = () => { void finish(storageAborted('Storage upload aborted.'), true); };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.cancel = () => finish(storageFailure('storage_cleanup_closed'), true);
      worker.on('message', message); worker.once('error', errored); worker.once('exit', exited);
      try { worker.postMessage({ id, ...operation }, transfers); }
      catch { void finish(storageFailure('invalid_storage_operation'), true); }
    });
  }

  async dispose() {
    this.closed = true;
    await this.cancel?.();
    if (this.worker) { await this.worker.terminate(); this.worker = undefined; }
    await this.tail;
  }
}

export function boundedStorageBucket(app: App, bucketName: string) {
  // Firebase composition uses ADC. Never replace a custom credential's identity.
  if (app.options.credential?.constructor !== applicationDefault().constructor || !app.options.projectId) throw storageFailure('unsupported_cleanup_credentials');
  const bucket = getStorage(app).bucket(bucketName);
  const canonicalName = bucket.name;
  let entries = bucketEntries.get(bucket.storage);
  if (!entries) { entries = new Map(); bucketEntries.set(bucket.storage, entries); }
  activeBucketMaps.add(entries);
  const context = { projectId: app.options.projectId, bucketName: canonicalName };
  registerStorageReadContext(bucket, context);
  if (!entries.has(canonicalName)) {
    const deletion = new StorageIOWorker(context);
    const upload = new StorageIOWorker(context);
    entries.set(canonicalName, { deletion, upload });
    lanes.add(deletion);
    lanes.add(upload);
  }
  return bucket;
}

/** Remove private payload while retaining a live, empty barrier against late create-only uploads. */
export async function deleteStorageObject(bucket: StorageBucket, path: string, milliseconds: number = storageCleanupLimits.requestMilliseconds) {
  await bucketEntry(bucket).deletion.remove(path, milliseconds);
}

/** Upload clocks come from the already accepted work signal, independently of cleanup. */
export async function uploadStorageObject(bucket: StorageBucket, path: string, source: Readable | Uint8Array | { localPath: string }, metadata: Record<string, unknown>, signal: AbortSignal, onProgress?: (bytes: number) => void) {
  const lane = bucketEntry(bucket).upload;
  let operation: UploadRequest;
  const transfers: Transferable[] = [];
  if (source instanceof Readable) {
    const stream = Readable.toWeb(source, { strategy: { highWaterMark: 65_536, size: chunk => chunk.byteLength } });
    operation = { op: 'upload', path, body: stream, metadata }; transfers.push(stream);
  } else if (source instanceof Uint8Array) {
    const bytes = new Uint8Array(source);
    operation = { op: 'upload', path, body: bytes, metadata }; transfers.push(bytes.buffer);
  } else operation = { op: 'upload', path, localPath: source.localPath, metadata };
  const destroy = () => { if (source instanceof Readable) source.destroy(); };
  signal.addEventListener('abort', destroy, { once: true });
  try { await lane.upload(operation, signal, transfers, onProgress); }
  finally {
    signal.removeEventListener('abort', destroy);
    if (source instanceof Readable) { source.destroy(); await finished(source).catch(() => {}); }
  }
}

export async function disposeStorageDeletions() {
  const toDispose = [...lanes];
  lanes.clear();
  for (const entries of activeBucketMaps) entries.clear();
  activeBucketMaps.clear();
  clearStorageReadContexts();
  await Promise.all([disposeStorageReads(), ...toDispose.map(lane => lane.dispose())]);
}
