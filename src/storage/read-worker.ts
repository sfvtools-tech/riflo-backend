import { parentPort } from 'node:worker_threads';
import { safeWorkerCode } from '../worker-health.js';
import { initStorageWorkerBucket, isNumericWorkerCode, storageFailure, type StorageBucket } from './thread.js';

export function serveStorageRead(bucket: StorageBucket) {
  const port = parentPort;
  if (!port) throw new Error('Storage reads require a worker.');
  port.once('message', async ({ path, sink, maxBytes }: { path: string; sink: WritableStream<Uint8Array>; maxBytes: number }) => {
    const writer = sink.getWriter();
    let bytes = 0;
    try {
      for await (const chunk of bucket.file(path).createReadStream()) {
        bytes += chunk.length;
        if (bytes > maxBytes) throw storageFailure('storage_read_too_large');
        await writer.write(chunk);
      }
      if (bytes === 0) throw storageFailure(404);
      await writer.close();
      port.postMessage({ ok: true });
    } catch (error) {
      const code = safeWorkerCode(error);
      // Never transfer SDK/provider error text through the stream or control channel.
      await writer.abort(storageFailure(code)).catch(() => undefined);
      port.postMessage({ ok: false, code, numericCode: isNumericWorkerCode(error) });
    } finally { writer.releaseLock(); }
  });
}

const bucket = initStorageWorkerBucket('rifloStorageRead');
if (bucket) serveStorageRead(bucket);
