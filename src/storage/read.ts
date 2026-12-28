import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type { Worker } from 'node:worker_threads';
import { createStorageThread, decodeWorkerFailure, storageAborted, storageFailure, storageReadContext, storageWorkerEntry, type StorageBucket } from './thread.js';

export const maxConcurrentStorageReads = 8;
export const maxStorageReadBytes = 6 * 1024 ** 3;
const readers = new Set<() => Promise<void>>();
const slotWaiters = new Set<() => void>();
export type StorageReadOptions = { maxBytes?: number; milliseconds?: number; signal?: AbortSignal };

/** A read owns its SDK/auth worker, so cancellation cannot leave pre-header I/O alive. */
export class StorageReadWorker {
  constructor(private config: Record<string, unknown>, private entry = storageWorkerEntry('read-worker')) {}
  protected createWorker(): Worker { return createStorageThread({ rifloStorageRead: true, ...this.config }, this.entry); }

  read(path: string, { maxBytes = maxStorageReadBytes, milliseconds = 180_000, signal }: StorageReadOptions = {}): Readable {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > maxStorageReadBytes || !Number.isSafeInteger(milliseconds) || milliseconds <= 0 || milliseconds > 2_147_483_647) throw storageFailure('invalid_storage_read_limits');
    if (signal?.aborted) throw storageAborted();
    if (readers.size >= maxConcurrentStorageReads) throw storageFailure('storage_read_busy');
    const channel = new TransformStream<Uint8Array, Uint8Array>();
    const output = Readable.fromWeb(channel.readable as never, { highWaterMark: 65_536 });
    const worker = this.createWorker();
    let ended = false;
    let termination: Promise<void> | undefined;
    const terminate = () => termination ??= worker.terminate().then(() => undefined).catch(() => undefined);
    const dispose = async () => { output.destroy(); await finished(output).catch(() => undefined); };
    readers.add(dispose);
    const destroy = output._destroy.bind(output);
    output._destroy = (error, done) => {
      // Transferable-stream errors preserve Error.message, but not custom code fields.
      if (error && !('code' in error)) error = decodeWorkerFailure(error.message, true) ?? error;
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      // A completed close is proof that even pre-header SDK/auth sockets are gone.
      void terminate().then(() => { readers.delete(dispose); for (const wake of slotWaiters) wake(); destroy(error, done); });
    };
    const abort = () => output.destroy(storageAborted());
    const timer = setTimeout(() => output.destroy(storageFailure('storage_read_timeout')), milliseconds);
    worker.on('error', () => output.destroy(storageFailure('storage_read_worker_failed')));
    worker.on('exit', () => { if (!ended && !output.destroyed) output.destroy(storageFailure('storage_read_worker_exited')); });
    worker.on('message', (value: { ok?: unknown; code?: unknown; numericCode?: unknown }) => {
      if (value?.ok === true) ended = true;
      else if (value?.ok === false) output.destroy(decodeWorkerFailure(value.code, value.numericCode) ?? storageFailure('storage_read_failed'));
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    try { worker.postMessage({ path, sink: channel.writable, maxBytes }, [channel.writable]); }
    catch { output.destroy(storageFailure('invalid_storage_operation')); }
    return output;
  }
}

export function readStorageFile(bucket: StorageBucket, path: string, options?: StorageReadOptions): Readable {
  return new StorageReadWorker(storageReadContext(bucket)).read(path, options);
}

/** Resolves once a read slot frees, the time runs out or the signal aborts, whichever is first; the caller's next read decides. */
export function waitForStorageReadSlot(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (readers.size < maxConcurrentStorageReads || signal?.aborted || milliseconds <= 0) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); slotWaiters.delete(done); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, milliseconds);
    slotWaiters.add(done);
    signal?.addEventListener('abort', done, { once: true });
  });
}

export async function disposeStorageReads() { await Promise.all([...readers].map(dispose => dispose())); }


/** Retry known temporary transport/service failures; invalid content and access failures stay terminal. */
export function isTransientStorageReadError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'number' || typeof code === 'string' && /^\d{3}$/.test(code)) {
    const status = Number(code);
    return status === 429 || Number.isInteger(status) && status >= 500 && status <= 599;
  }
  return typeof code === 'string' && [
    'storage_read_busy', 'storage_read_timeout', 'storage_read_worker_failed', 'storage_read_worker_exited',
    'storage_cleanup_busy', 'storage_cleanup_timeout', 'storage_cleanup_worker_failed', 'storage_cleanup_worker_exited',
    'ABORT_ERR', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE',
  ].includes(code);
}
