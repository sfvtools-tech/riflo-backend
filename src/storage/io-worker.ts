import { parentPort } from 'node:worker_threads';
import { createReadStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { safeWorkerCode } from '../worker-health.js';
import { initStorageWorkerBucket, isNumericWorkerCode, storageFailure, type StorageBucket, type StorageIORequest, type StorageIOResponse } from './thread.js';

type IdentifiedStorageIORequest = StorageIORequest & { id: number };
export function serveStorageIO(run: (operation: IdentifiedStorageIORequest) => Promise<void>) {
  if (!parentPort) throw new Error('Storage I/O requires a worker.');
  const port = parentPort;
  const send = (response: StorageIOResponse) => port.postMessage(response);
  let busy = false;
  port.on('message', async (message: unknown) => {
    const value = message as IdentifiedStorageIORequest | null;
    if (!value || !Number.isSafeInteger(value.id) || typeof value.path !== 'string') return;
    if (busy) { send({ id: value.id, ok: false, code: 'storage_cleanup_busy', numericCode: false }); return; }
    busy = true;
    try { await run(value); send({ id: value.id, ok: true }); }
    catch (error) {
      send({ id: value.id, ok: false, code: safeWorkerCode(error), numericCode: isNumericWorkerCode(error) });
    }
    finally { busy = false; }
  });
}

export function storageOperation(bucket: StorageBucket) {
  return async (operation: IdentifiedStorageIORequest) => {
    // Keep a live, empty barrier: delayed create-only uploads must never find an absent path.
    if (operation.op === 'fence') {
      await bucket.file(operation.path).save(Buffer.alloc(0), {
        resumable: false, validation: false,
        metadata: { contentType: 'application/octet-stream', cacheControl: 'private, no-store', metadata: { rifloPayloadDeleted: 'true' } },
      });
      return;
    }
    if (operation.op !== 'upload') throw storageFailure('invalid_storage_operation');
    const source = 'localPath' in operation ? createReadStream(operation.localPath)
      : operation.body instanceof Uint8Array ? Readable.from([operation.body])
        : Readable.fromWeb(operation.body);
    let transferredBytes = 0, lastProgress = 0;
    const report = () => { parentPort?.postMessage({ id: operation.id, transferredBytes } satisfies StorageIOResponse); lastProgress = Date.now(); };
    // Counts bytes handed to the SDK, not bytes acknowledged by Cloud Storage.
    const meter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      transferredBytes += chunk.length;
      if (Date.now() - lastProgress >= 250) report();
      callback(null, chunk);
    }, flush(callback) { report(); callback(); } });
    await pipeline(source, meter, bucket.file(operation.path, { preconditionOpts: { ifGenerationMatch: 0 } }).createWriteStream({
      resumable: false, validation: 'crc32c', preconditionOpts: { ifGenerationMatch: 0 }, metadata: operation.metadata,
    }));
  };
}

const bucket = initStorageWorkerBucket('rifloStorageIO');
if (bucket) serveStorageIO(storageOperation(bucket));
