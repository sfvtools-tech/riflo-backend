import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getStorage } from 'firebase-admin/storage';
import { createPosterFrame, createSourceStorage } from '../../src/projects/adapters.js';
import { runMediaTool } from '../../src/shared/media-tool.js';
import { createDriveSourceAccess } from '../../src/sources/drive/adapter.js';
import { createDriveCodec } from '../../src/sources/drive/tokens.js';
import { driveScope } from '../../src/sources/drive/service.js';
import { emulatorProject } from '../helpers/emulator.js';

const firebaseProject = emulatorProject(import.meta.url);

function createDownloadFixture(request: typeof fetch) {
  const codec = createDriveCodec(Buffer.alloc(32, 8).toString('base64'));
  const token = codec.seal('private-refresh-token', 'alice');
  const refreshes: string[] = [];
  const access = createDriveSourceAccess({
    codec, request,
    store: { read: async (uid) => uid === 'alice' ? { version: 1, token } : null },
    google: { refresh: async (token) => { refreshes.push(token); return { accessToken: 'private-access-token', expiresInSeconds: 3600, scope: driveScope }; }, metadata: async () => { throw Error('must not fetch metadata'); } },
  });
  return { access, refreshes };
}

test('source download uses the fixed media endpoint and the owner credentials', async () => {
  const requests: Array<{ url: string; options: RequestInit }> = [];
  const fixture = createDownloadFixture(async (input, options) => {
    requests.push({ url: String(input), options: options! });
    return new Response('video');
  });
  const download = await fixture.access.download('alice', { source: 'drive', fileId: 'video-id', resourceKey: 'private-resource-key' }, new AbortController().signal);
  assert.equal(await new Response(download.body).text(), 'video');
  await download.finished;
  await download.cleanup();
  assert.equal(requests[0]!.url, 'https://www.googleapis.com/drive/v3/files/video-id?alt=media&supportsAllDrives=true');
  assert.equal(requests[0]!.options.redirect, 'error');
  const headers = new Headers(requests[0]!.options.headers);
  assert.equal(headers.get('authorization'), 'Bearer private-access-token');
  assert.equal(headers.get('x-goog-drive-resource-keys'), 'video-id/private-resource-key');
  assert.deepEqual(fixture.refreshes, ['private-refresh-token']);
  await assert.rejects(fixture.access.download('bob', { source: 'drive', fileId: 'video-id' }, new AbortController().signal), { retryable: false, code: 'drive_reconnect_required' });
  await assert.rejects(fixture.access.download('alice', { source: 'drive', fileId: 'https://evil.example/video' }, new AbortController().signal));
  assert.equal(requests.length, 1);
});

test('source download cancels oversized responses and identifies temporary failures', async () => {
  let cancelled = false;
  const oversized = createDownloadFixture(async () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { 'content-length': String(2 * 1024 ** 3 + 1) } }));
  await assert.rejects(oversized.access.download('alice', { source: 'drive', fileId: 'video-id' }, new AbortController().signal), { retryable: false, code: 'source_too_large' });
  assert.equal(cancelled, true);
  const preAborted = new AbortController();
  preAborted.abort();
  let calledOnPreAbort = false;
  const preAbortFixture = createDownloadFixture(async () => { calledOnPreAbort = true; return new Response('video'); });
  await assert.rejects(preAbortFixture.access.download('alice', { source: 'drive', fileId: 'video-id' }, preAborted.signal), { name: 'AbortError' });
  assert.equal(calledOnPreAbort, false);
  for (const status of [401, 404, 429, 500]) {
    for (const rejectCancellation of [false, true]) {
      let cancellations = 0;
      const fixture = createDownloadFixture(async () => new Response(new ReadableStream({
        cancel() {
          cancellations++;
          if (rejectCancellation) throw Error('private-cancellation-error');
        },
      }), { status }));
      const expectedCode = status === 401 ? 'drive_reconnect_required' : status >= 500 || status === 429 ? 'drive_unavailable' : 'drive_file_unavailable';
      await assert.rejects(fixture.access.download('alice', { source: 'drive', fileId: 'video-id' }, new AbortController().signal), { retryable: status >= 500 || status === 429, code: expectedCode });
      assert.equal(cancellations, 1);
    }
  }
  const forbidden = createDownloadFixture(async () => Response.json({ error: { errors: [{ reason: 'forbidden' }] } }, { status: 403 }));
  await assert.rejects(forbidden.access.download('alice', { source: 'drive', fileId: 'video-id' }, new AbortController().signal), { retryable: false, code: 'drive_file_unavailable' });
  for (const reason of ['rateLimitExceeded', 'userRateLimitExceeded']) {
    const rateLimited = createDownloadFixture(async () => Response.json({ error: { errors: [{ reason }] } }, { status: 403 }));
    await assert.rejects(rateLimited.access.download('alice', { source: 'drive', fileId: 'video-id' }, new AbortController().signal), { retryable: true, code: 'drive_unavailable' });
  }
  const codec = createDriveCodec(Buffer.alloc(32, 8).toString('base64'));
  const token = codec.seal('private-refresh-token', 'alice');
  let reads = 0;
  const stale = createDriveSourceAccess({
    codec, request: async () => new Response('video'),
    store: { read: async () => ({ version: ++reads, token }) },
    google: { refresh: async () => ({ accessToken: 'access', expiresInSeconds: 3600, scope: driveScope }), metadata: async () => ({}) },
  });
  await assert.rejects(stale.download('alice', { source: 'drive', fileId: 'video-id' }, new AbortController().signal), { retryable: true, code: 'drive_unavailable' });
  const failedCancellation = createDownloadFixture(async () => new Response(new ReadableStream({
    cancel() { throw Error('private-cancellation-error'); },
  }), { headers: { 'content-length': String(2 * 1024 ** 3 + 1) } }));
  await assert.rejects(failedCancellation.access.download('alice', { source: 'drive', fileId: 'video-id' }, new AbortController().signal), { retryable: false, code: 'source_too_large' });
  const network = createDownloadFixture(async () => { throw Error('private-network-error'); });
  await assert.rejects(network.access.download('alice', { source: 'drive', fileId: 'video-id' }, new AbortController().signal), { retryable: true, code: 'drive_unavailable' });
  const abortController = new AbortController();
  const aborted = createDownloadFixture(async () => { abortController.abort(); throw abortController.signal.reason; });
  await assert.rejects(aborted.access.download('alice', { source: 'drive', fileId: 'video-id' }, abortController.signal), { retryable: true, code: 'import_interrupted' });
});

test('stored sources keep private cache settings and no public download token', {
  skip: !process.env.FIREBASE_STORAGE_EMULATOR_HOST,
}, async () => {
  const app = initializeApp({ projectId: firebaseProject.id }, `source-test-${randomUUID()}`);
  const bucketName = firebaseProject.bucket;
  const storage = createSourceStorage(app, bucketName);
  const directory = await mkdtemp(join(tmpdir(), 'riflo-storage-test-'));
  const localPath = join(directory, 'video');
  const storagePath = `accounts/test-${randomUUID()}/projects/test/source/attempt-1.mp4`;
  const file = getStorage(app).bucket(bucketName).file(storagePath);
  try {
    await writeFile(localPath, 'original-video');
    await storage.upload(localPath, storagePath, new AbortController().signal, 'video/mp4');
    const [metadata] = await file.getMetadata();
    assert.equal(metadata.cacheControl, 'private, no-store');
    assert.equal(metadata.contentType, 'video/mp4');
    assert.equal(metadata.contentDisposition, 'inline; filename="attempt-1.mp4"');
    assert.equal(metadata.metadata?.expiresAt, undefined, 'Firestore completion sets the authoritative source expiry.');
    assert.equal(metadata.metadata?.firebaseStorageDownloadTokens, undefined);
    assert.equal((await file.download())[0].toString(), 'original-video');
  } finally {
    await storage.remove(storagePath);
    await rm(directory, { recursive: true, force: true });
    await deleteApp(app);
  }
});

test('source uploads require an unused object path and preserve storage precondition failures', async () => {
  const requests: URL[] = [];
  const server = createServer((request, response) => {
    requests.push(new URL(request.url!, 'http://localhost'));
    request.resume();
    response.writeHead(412, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: { code: 412, message: 'Object already exists.' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const previousHost = process.env.FIREBASE_STORAGE_EMULATOR_HOST;
  const previousStorageHost = process.env.STORAGE_EMULATOR_HOST;
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.STORAGE_EMULATOR_HOST = `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}`;
  const app = initializeApp({ projectId: firebaseProject.id }, `precondition-test-${randomUUID()}`);
  const directory = await mkdtemp(join(tmpdir(), 'riflo-storage-precondition-'));
  try {
    const path = join(directory, 'video');
    await writeFile(path, 'video');
    const storage = createSourceStorage(app, firebaseProject.bucket);
    await assert.rejects(storage.upload(path, 'accounts/alice/projects/project/source/attempt-1.mp4', new AbortController().signal, 'video/mp4'), { code: 412 });
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.searchParams.get('ifGenerationMatch'), '0');
  } finally {
    if (previousHost === undefined) delete process.env.FIREBASE_STORAGE_EMULATOR_HOST;
    else process.env.FIREBASE_STORAGE_EMULATOR_HOST = previousHost;
    if (previousStorageHost === undefined) delete process.env.STORAGE_EMULATOR_HOST;
    else process.env.STORAGE_EMULATOR_HOST = previousStorageHost;
    await deleteApp(app);
    await rm(directory, { recursive: true, force: true });
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('Drive progress totals require valid unencoded response byte lengths', async () => {
  for (const [headers, expected] of [
    [{ 'content-length': '5' }, 5],
    [{ 'content-length': '5', 'content-encoding': 'gzip' }, null],
    [{ 'content-length': 'invalid' }, null],
    [{}, null],
  ] as Array<[Record<string, string>, number | null]>) {
    const fixture = createDownloadFixture(async () => new Response('video', { headers }));
    const download = await fixture.access.download('alice', { source: 'drive', fileId: 'video-id' }, new AbortController().signal);
    assert.equal(download.totalBytes, expected);
    await download.cleanup();
  }
});

test('the poster frame is a small JPEG taken from the video', { skip: !process.env.FFMPEG_PATH }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'riflo-poster-test-'));
  try {
    const video = join(directory, 'video.mp4'), poster = join(directory, 'poster.jpg');
    // Red for the first 1.5 s, then blue: 10% of 20 s (2 s) lands on blue, 1 s in would be red.
    await runMediaTool(process.env.FFMPEG_PATH!, ['-v', 'error', '-f', 'lavfi', '-i', "color=c=black:s=1280x720:d=20:r=10,format=rgb24,geq=r='if(lt(T,1.5),255,0)':g=0:b='if(lt(T,1.5),0,255)'", '-pix_fmt', 'yuv420p', video]);
    await createPosterFrame(process.env.FFMPEG_PATH!)(video, poster, 20, new AbortController().signal);
    const bytes = await readFile(poster);
    assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);
    assert.ok(bytes.length < 200_000);
    const { stdout: size } = await runMediaTool(process.env.FFPROBE_PATH ?? 'ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width', '-of', 'csv=p=0', poster]);
    assert.equal(size.trim(), '640');
    const pixel = join(directory, 'pixel.rgb');
    await runMediaTool(process.env.FFMPEG_PATH!, ['-v', 'error', '-i', poster, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', pixel]);
    const [red, , blue] = await readFile(pixel);
    assert.ok(blue! > 200 && red! < 50, `expected a blue frame, got red ${red} blue ${blue}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
