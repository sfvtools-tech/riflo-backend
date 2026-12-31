import { extname } from 'node:path';
import { readStorageFile, waitForStorageReadSlot } from '../storage/read.js';
import type { VideoStorage } from './video.js';
import { finished } from 'node:stream/promises';
import type { App } from 'firebase-admin/app';
import { boundedStorageBucket, deleteStorageObject, uploadStorageObject } from '../storage/delete.js';
import type { CarouselStorage } from './carousel.js';
import { carouselLimits, shortVideoLimits } from './config.js';

// Output .jpg files are only project thumbnails; .png/.mp4 stream only via the local emulator /file route.
export const thumbnailMaxBytes = 256 * 1024;
const outputAssetFormats = new Map<string, { contentType: 'video/mp4' | 'image/png' | 'image/jpeg'; maxBytes: number }>([
  ['.jpg', { contentType: 'image/jpeg', maxBytes: thumbnailMaxBytes }],
  ['.mp4', { contentType: 'video/mp4', maxBytes: shortVideoLimits.maxBytes }],
  ['.png', { contentType: 'image/png', maxBytes: carouselLimits.maxImageBytes }],
]);

export function createOutputStorage(app: App, bucketName: string): CarouselStorage & VideoStorage & {
  read: (path: string, signal?: AbortSignal, slotWaitMilliseconds?: number, milliseconds?: number) => Promise<{ body: ReadableStream<Uint8Array>; contentType: string }>;
  signDownload: (path: string, filename: string, contentType: 'image/png' | 'video/mp4', expiresAt: number) => Promise<string>;
} {
  const bucket = boundedStorageBucket(app, bucketName);
  return {
    async uploadBytes(path, bytes, signal) {
      await uploadStorageObject(bucket, path, bytes, { contentType: 'image/png', cacheControl: 'private, no-store' }, signal);
    },
    async uploadFile(path, localPath, signal) {
      await uploadStorageObject(bucket, path, { localPath }, { contentType: 'video/mp4', cacheControl: 'private, no-store' }, signal);
    },
    async remove(path) { await deleteStorageObject(bucket, path); },
    async signDownload(path, filename, contentType, expiresAt) {
      if (!/^[A-Za-z0-9_.-]{1,160}$/.test(filename)) throw new TypeError('Invalid download filename.');
      const [url] = await bucket.file(path).getSignedUrl({
        version: 'v4',
        action: 'read',
        expires: expiresAt,
        responseDisposition: `attachment; filename="${filename}"`,
        responseType: contentType,
      });
      return url;
    },
    async read(path, signal, slotWaitMilliseconds = 0, milliseconds) {
      const format = outputAssetFormats.get(extname(path));
      if (!format) throw new Error('Unsupported output asset type.');
      const deadline = Date.now() + slotWaitMilliseconds;
      let source: ReturnType<typeof readStorageFile>;
      while (true) {
        try { source = readStorageFile(bucket, path, { maxBytes: format.maxBytes, milliseconds, signal }); break; }
        catch (error) {
          // Several waiters can wake for one freed slot; the ones that lose the race wait again until the deadline.
          if ((error as { code?: unknown }).code !== 'storage_read_busy' || Date.now() >= deadline) throw error;
          await waitForStorageReadSlot(deadline - Date.now(), signal);
        }
      }
      const iterator = source[Symbol.asyncIterator]();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { value, done } = await iterator.next();
          if (done) { await finished(source); controller.close(); }
          else controller.enqueue(value);
        },
        async cancel() { source.destroy(); await finished(source).catch(() => undefined); },
      });
      return { body, contentType: format.contentType };
    },
  };
}
