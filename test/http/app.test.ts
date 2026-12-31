import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { AuthenticationError, createHandler } from '../../src/http/app.js';
import { createProjectService, ProjectError, type ProjectStore } from '../../src/projects/service.js';
import { createGenerationService, GenerationError, type GenerationStore } from '../../src/generation/service.js';
import { featureIds, quotaKeys, generationBatchLimits } from '../../src/access/policy.js';
import { emulatorProject } from '../helpers/emulator.js';

const firebaseProject = emulatorProject(import.meta.url);

const now = new Date('2026-10-18T12:00:00Z');
const grant = () => ({
  status: 'active', startsAt: '2026-10-01T00:00:00Z', expiresAt: '2026-11-01T00:00:00Z',
  features: [...featureIds], limits: Object.fromEntries(quotaKeys.map((key) => [key, 0])),
});

async function request(options: Parameters<typeof createHandler>[0], path = '/v1/capabilities', token?: string, method = 'GET') {
  const server = createServer(createHandler(options));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method, headers: token === undefined ? {} : { authorization: token },
    });
    return { status: response.status, body: await response.json(), allow: response.headers.get('allow'), challenge: response.headers.get('www-authenticate') };
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test('health is public; unknown routes and unsupported methods have JSON errors', async () => {
  const options = {
    verifyToken: async () => { throw Error('must not authenticate'); },
    loadGrant: async () => { throw Error('must not read'); },
  };
  assert.deepEqual((await request(options, '/health')).body, { data: { status: 'ok' } });
  const missing = await request(options, '/missing');
  assert.equal(missing.status, 404);
  assert.equal(typeof missing.body.error.code, 'string');
  const method = await request(options, '/health', undefined, 'POST');
  assert.equal(method.status, 405);
  assert.equal(method.allow, 'GET');
});

test('missing, malformed, and rejected credentials cannot read account data', async () => {
  let reads = 0;
  const options = {
    verifyToken: async () => { throw new AuthenticationError('private provider failure'); },
    loadGrant: async () => {
      reads++;
      return grant();
    },
  };
  for (const token of [undefined, 'Basic token', 'Bearer ', 'Bearer rejected']) {
    const result = await request(options, '/v1/capabilities', token);
    assert.equal(result.status, 401);
    assert.equal(result.challenge, 'Bearer');
    assert.equal(typeof result.body.error.code, 'string');
    assert.ok(!JSON.stringify(result.body).includes('private provider failure'));
  }
  assert.equal(reads, 0);
});

test('OAuth callback validation errors do not advertise Firebase authentication', async () => {
  const result = await request({ verifyToken: async () => { throw Error('must not authenticate'); }, loadGrant: async () => undefined, drive: {} as NonNullable<Parameters<typeof createHandler>[0]['drive']> }, '/v1/drive/connection/callback');
  assert.equal(result.status, 400);
  assert.equal(result.challenge, null);
});

test('capabilities use the verified account and keep planned features unavailable', async () => {
  const loadedAccounts: string[] = [];
  const result = await request({
    verifyToken: async (token) => { assert.equal(token, 'valid'); return { uid: 'account-a' }; },
    loadGrant: async (uid) => { loadedAccounts.push(uid); return { ...grant(), privateCredential: 'secret-key' }; }, now: () => now,
  }, '/v1/capabilities', 'Bearer valid');
  assert.equal(result.status, 200);
  assert.deepEqual(loadedAccounts, ['account-a']);
  assert.equal(result.body.data.subscription.active, true);
  assert.deepEqual(result.body.data.limits, grant().limits);
  assert.deepEqual(result.body.data.generationBatchLimits, generationBatchLimits);
  assert.deepEqual(result.body.data.services, { drive: { configured: false }, intake: { configured: false }, generation: { configured: false }, sources: { drive: { configured: false }, youtube: { configured: false } } });
  for (const id of featureIds) {
    assert.equal(result.body.data.features[id].entitled, true);
    assert.equal(result.body.data.features[id].implemented, false);
    assert.equal(result.body.data.features[id].available, false);
    assert.equal(result.body.data.features[id].reason, 'not_implemented');
  }
  assert.ok(!JSON.stringify(result.body).includes('secret-key'));
});

test('missing, expired, future, and malformed subscriptions grant no feature access', async () => {
  const cases = [
    [undefined, 'subscription_required'],
    [{ ...grant(), expiresAt: now.toISOString() }, 'subscription_expired'],
    [{ ...grant(), startsAt: '2026-10-19T00:00:00Z' }, 'subscription_not_started'],
    [{ ...grant(), limits: {} }, 'invalid_subscription'],
    [{ ...grant(), limits: { ...grant().limits, sourceSeconds: -1 } }, 'invalid_subscription'],
    [{ ...grant(), limits: { ...grant().limits, sourceSeconds: 1.5 } }, 'invalid_subscription'],
    [{ ...grant(), expiresAt: 'invalid' }, 'invalid_subscription'],
    [{ ...grant(), startsAt: '2026-02-30T00:00:00Z' }, 'invalid_subscription'],
    [{ ...grant(), features: ['unknown'] }, 'invalid_subscription'],
  ] as const;
  for (const [raw, reason] of cases) {
    const result = await request({ verifyToken: async () => ({ uid: 'a' }), loadGrant: async () => raw, now: () => now }, '/v1/capabilities', 'Bearer valid');
    assert.equal(result.status, 200);
    assert.equal(result.body.data.subscription.active, false);
    assert.equal(result.body.data.subscription.reason, reason);
    assert.equal(result.body.data.limits, null);
    for (const feature of Object.values(result.body.data.features) as Array<{ entitled: boolean; available: boolean }>) {
      assert.equal(feature.entitled, false);
      assert.equal(feature.available, false);
    }
  }
});

test('account overrides are rejected and storage failures do not leak details', async () => {
  let reads = 0;
  const options = {
    verifyToken: async () => ({ uid: 'a' }),
    loadGrant: async () => {
      reads++;
      throw Error('database-secret');
    },
  };
  const override = await request(options, '/v1/capabilities?uid=b', 'Bearer valid');
  assert.equal(override.status, 400);
  assert.equal(reads, 0);
  const unavailable = await request(options, '/v1/capabilities', 'Bearer valid');
  assert.equal(unavailable.status, 503);
  assert.equal(typeof unavailable.body.error.code, 'string');
  assert.ok(!JSON.stringify(unavailable.body).includes('database-secret'));
});

test('subscription features and account isolation come only from the verified identity', async () => {
  const options = {
    verifyToken: async (token: string) => ({ uid: token }),
    loadGrant: async (uid: string) => uid === 'alice' ? { ...grant(), features: ['x_posts'] } : undefined,
    now: () => now,
  };
  const alice = await request(options, '/v1/capabilities', 'Bearer alice');
  const bob = await request(options, '/v1/capabilities', 'Bearer bob');
  assert.equal(alice.body.data.features.x_posts.entitled, true);
  assert.equal(alice.body.data.features.linkedin_posts.entitled, false);
  assert.equal(alice.body.data.features.linkedin_posts.reason, 'feature_not_in_plan');
  assert.equal(bob.body.data.subscription.reason, 'subscription_required');
});

test('production startup rejects emulator configuration before connecting', () => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    env: { ...process.env, NODE_ENV: 'production', FIREBASE_PROJECT_ID: firebaseProject.id, FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099' },
    encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Firebase emulators require/);
});

test('capabilities distinguish configured intake from unavailable generation without granting access', async () => {
  const result = await request({
    verifyToken: async () => ({ uid: 'a' }),
    loadGrant: async () => undefined,
    projects: {} as NonNullable<Parameters<typeof createHandler>[0]['projects']>,
    now: () => now,
  }, '/v1/capabilities', 'Bearer valid');
  assert.equal(result.body.data.services.intake.configured, true);
  assert.equal(result.body.data.services.generation.configured, false);
  assert.equal(result.body.data.subscription.active, false);
  assert.equal(result.body.data.features.x_posts.available, false);
});

test('source readiness comes from the backend and does not hide existing project access', async () => {
  const result = await request({
    verifyToken: async () => ({ uid: 'a' }), loadGrant: async () => undefined,
    projects: {} as NonNullable<Parameters<typeof createHandler>[0]['projects']>,
    intakeConfigured: false,
    sourceAvailability: { drive: { configured: false }, youtube: { configured: true } },
  }, '/v1/capabilities', 'Bearer valid');
  assert.deepEqual(result.body.data.services.sources, { drive: { configured: false }, youtube: { configured: true } });
  assert.equal(result.body.data.services.intake.configured, false);
  assert.equal(result.body.data.subscription.active, false);
});

test('thumbnail streaming reports mid-stream errors to onError when client has not disconnected', async () => {
  const reported: unknown[] = [];
  const streamError = new Error('storage_read_broken');
  const server = createServer(createHandler({
    verifyToken: async () => ({ uid: 'alice' }),
    loadGrant: async () => grant(),
    now: () => now,
    projects: { thumbnail: async () => ({ id: 'p', storagePath: 'poster.jpg', contentType: 'image/jpeg' }) } as unknown as Parameters<typeof createHandler>[0]['projects'],
    readThumbnail: async (_path, signal) => {
      assert.ok(signal instanceof AbortSignal);
      return {
        contentType: 'image/jpeg',
        body: new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); },
          pull() { throw streamError; },
        }),
      };
    },
    onError: error => reported.push(error),
  }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/projects/p/thumbnail`, {
      headers: { authorization: 'Bearer alice' },
    });
    assert.equal(response.status, 200);
    await assert.rejects(response.arrayBuffer());
    assert.ok(reported.includes(streamError));
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('asset download signs URLs concurrently without a per-account cap, enforces timeout and error mapping, and hides /file in production', async () => {
  const reported: unknown[] = [];
  const signError = new Error('iam signBlob denied for accounts/alice/clip.mp4');
  let signMode: 'gate' | 'fail' | 'hang' = 'gate';
  let waiting = 0;
  let releaseGate!: () => void;
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  const nowWithMillis = now.getTime() + 789;
  const outputExpiresAt = nowWithMillis + 10 * 60 * 1000;
  const expectedExpiresAt = Math.floor((nowWithMillis + 5 * 60 * 1000) / 1000) * 1000;
  const server = createServer(createHandler({
    verifyToken: async token => ({ uid: token }),
    loadGrant: async () => grant(),
    now: () => nowWithMillis,
    assetSignTimeoutMilliseconds: 50,
    generation: { asset: async () => ({ id: 'clip', storagePath: 'accounts/alice/clip.mp4', contentType: 'video/mp4', expiresAt: outputExpiresAt }) } as unknown as Parameters<typeof createHandler>[0]['generation'],
    signOutputAsset: async (_path, filename, contentType, expiresAt) => {
      if (signMode === 'fail') throw signError;
      if (signMode === 'hang') return await new Promise<string>(() => {});
      assert.equal(filename, 'clip.mp4');
      assert.equal(contentType, 'video/mp4');
      assert.equal(expiresAt, expectedExpiresAt);
      waiting++;
      if (waiting === 5) releaseGate();
      await gate;
      return 'https://signed.example.test/clip-token';
    },
    onError: error => reported.push(error),
  }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const get = (path: string, uid = 'alice') => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
    headers: { authorization: `Bearer ${uid}` },
  });
  const download = (uid = 'alice') => get('/v1/projects/p/outputs/o/assets/clip/download', uid);
  const gateTimer = setTimeout(releaseGate, 300);
  try {
    // All 5 concurrent requests enter signOutputAsset simultaneously; the short gate timer ensures a returned cap fails fast.
    const concurrent = await Promise.all([download(), download(), download(), download(), download()]);
    clearTimeout(gateTimer);
    assert.equal(waiting, 5);
    for (const response of concurrent) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const body = await response.json() as any;
      assert.deepEqual(body, { data: { url: 'https://signed.example.test/clip-token', expiresAt: new Date(expectedExpiresAt).toISOString() } });
    }
    // Production mode never exposes the emulator-only /file route.
    assert.equal((await get('/v1/projects/p/outputs/o/assets/clip/file')).status, 404);

    signMode = 'fail';
    const failed = await download();
    assert.equal(failed.status, 503);
    const failedText = await failed.text();
    assert.equal(JSON.parse(failedText).error.code, 'asset_download_unavailable');
    assert.ok(!failedText.includes('accounts/alice'));
    assert.ok(!failedText.includes('signBlob'));
    assert.deepEqual(reported, [signError]);

    signMode = 'hang';
    const timedOut = await download();
    assert.equal(timedOut.status, 503);
    assert.equal((await timedOut.json() as any).error.code, 'asset_download_unavailable');
    assert.equal(reported.length, 2);

    const unconfigured = await request({
      verifyToken: async () => ({ uid: 'alice' }),
      loadGrant: async () => grant(),
      generation: { asset: async () => ({ id: 'clip', storagePath: 'accounts/alice/clip.mp4', contentType: 'video/mp4', expiresAt: outputExpiresAt }) } as unknown as Parameters<typeof createHandler>[0]['generation'],
    }, '/v1/projects/p/outputs/o/assets/clip/download', 'Bearer alice');
    assert.equal(unconfigured.status, 503);
    assert.equal(unconfigured.body.error.code, 'generation_not_configured');
  } finally {
    clearTimeout(gateTimer);
    releaseGate();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('local emulator asset download returns a relative /file path that streams with Bearer auth and per-account cap', async () => {
  const pending: Array<() => void> = [];
  let mode: 'hold' | 'not_found' | 'ok' = 'hold';
  const outputExpiresAt = now.getTime() + 2 * 60 * 1000;
  const server = createServer(createHandler({
    verifyToken: async token => ({ uid: token }),
    loadGrant: async () => grant(),
    now: () => now.getTime(),
    generation: { asset: async () => ({ id: 'clip', storagePath: 'accounts/alice/clip.mp4', contentType: 'video/mp4', expiresAt: outputExpiresAt }) } as unknown as Parameters<typeof createHandler>[0]['generation'],
    readOutputAsset: async () => ({
      contentType: 'video/mp4',
      body: new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (mode === 'not_found') throw Object.assign(new Error('404'), { code: 404 });
          if (mode === 'hold') await new Promise<void>(resolve => pending.push(resolve));
          controller.enqueue(new Uint8Array([4, 5, 6]));
          controller.close();
        },
      }),
    }),
  }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const get = (path: string, token?: string) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
  });
  try {
    const meta = await get('/v1/projects/p/outputs/o/assets/clip/download', 'alice');
    assert.equal(meta.status, 200);
    assert.equal(meta.headers.get('cache-control'), 'no-store');
    const data = (await meta.json() as any).data;
    assert.deepEqual(data, {
      url: '/v1/projects/p/outputs/o/assets/clip/file',
      expiresAt: new Date(outputExpiresAt).toISOString(),
    });
    assert.equal((await get(data.url)).status, 401);

    const first = get(data.url, 'alice');
    const second = get(data.url, 'alice');
    for (let attempt = 0; attempt < 50 && pending.length < 2; attempt++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(pending.length, 2);
    const third = await get(data.url, 'alice');
    assert.equal(third.status, 429);
    assert.equal(third.headers.get('retry-after'), '5');
    assert.equal((await third.json() as any).error.code, 'asset_download_busy');
    while (pending.length) pending.shift()!();
    for (const done of [await first, await second]) {
      assert.equal(done.status, 200);
      assert.equal(done.headers.get('content-type'), 'video/mp4');
      assert.equal(done.headers.get('content-disposition'), 'attachment; filename="clip.mp4"');
      assert.equal(done.headers.get('cache-control'), 'no-store');
      assert.deepEqual(new Uint8Array(await done.arrayBuffer()), new Uint8Array([4, 5, 6]));
    }

    mode = 'not_found';
    const missing = await get(data.url, 'alice');
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as any).error.code, 'asset_not_found');
  } finally {
    while (pending.length) pending.shift()!();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('thumbnail download avoids premature 200 on first-chunk errors and releases slots', async () => {
  const reported: unknown[] = [];
  let mode: 'not_found' | 'timeout' | 'ok' = 'not_found';
  const server = createServer(createHandler({
    verifyToken: async token => ({ uid: token }),
    loadGrant: async () => grant(),
    now: () => now.getTime(),
    projects: { thumbnail: async () => ({ id: 'p', storagePath: 'poster.jpg', contentType: 'image/jpeg' }) } as unknown as Parameters<typeof createHandler>[0]['projects'],
    readThumbnail: async () => ({
      contentType: 'image/jpeg',
      body: new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (mode === 'not_found') throw Object.assign(new Error('404'), { code: 404 });
          if (mode === 'timeout') throw Object.assign(new Error('storage_read_timeout'), { code: 'storage_read_timeout' });
          controller.enqueue(new Uint8Array([9, 8, 7]));
          controller.close();
        },
      }),
    }),
    onError: error => reported.push(error),
  }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const thumb = (uid: string) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/projects/p/thumbnail`, {
    headers: { authorization: `Bearer ${uid}` },
  });
  try {
    const missing = await thumb('alice');
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as any).error.code, 'thumbnail_not_found');

    mode = 'timeout';
    const timedOut = await thumb('alice');
    assert.equal(timedOut.status, 503);
    assert.equal(timedOut.headers.get('retry-after'), '5');
    assert.equal((await timedOut.json() as any).error.code, 'service_unavailable');

    mode = 'ok';
    const recovered = await thumb('alice');
    assert.equal(recovered.status, 200);
    assert.deepEqual(new Uint8Array(await recovered.arrayBuffer()), new Uint8Array([9, 8, 7]));
    assert.equal(reported.length, 0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('generation defaults compute real availability and thread availability, and programming bugs map to 500', async () => {
  const defaults = { get: async () => null, replace: async () => ({}) } as unknown as NonNullable<Parameters<typeof createHandler>[0]['generationDefaults']>;
  const inactive = await request({
    verifyToken: async () => ({ uid: 'alice' }),
    loadGrant: async () => null,
    generationDefaults: defaults,
    now: () => now.getTime(),
  }, '/v1/generation-defaults', 'Bearer alice');
  assert.equal(inactive.status, 200);
  assert.equal(inactive.body.data.controls.available, false);
  assert.equal(inactive.body.data.controls.threadAvailable, false);

  const unconfigured = await request({
    verifyToken: async () => ({ uid: 'alice' }),
    loadGrant: async () => grant(),
    generationDefaults: defaults,
    generationConfigured: false,
    now: () => now.getTime(),
  }, '/v1/generation-defaults', 'Bearer alice');
  assert.equal(unconfigured.status, 200);
  assert.equal(unconfigured.body.data.controls.available, false);

  const sharedCredits = await request({
    verifyToken: async () => ({ uid: 'alice' }),
    loadGrant: async () => ({
      status: 'active', startsAt: '2026-10-01T00:00:00Z', expiresAt: '2026-11-01T00:00:00Z',
      accounting: 'shared_credits', allowancePeriodId: 'period-1',
      features: [...featureIds], limits: { sourceSeconds: 600, creationCredits: 10 },
    }),
    generationDefaults: defaults,
    now: () => now.getTime(),
  }, '/v1/generation-defaults', 'Bearer alice');
  assert.equal(sharedCredits.status, 200);
  assert.equal(sharedCredits.body.data.controls.available, true);
  assert.equal(sharedCredits.body.data.controls.threadAvailable, true);

  const bug = await request({
    verifyToken: async () => ({ uid: 'alice' }),
    loadGrant: async () => { throw new TypeError('cannot read properties of undefined'); },
  }, '/v1/capabilities', 'Bearer alice');
  assert.equal(bug.status, 500);
  assert.equal(bug.body.error.code, 'internal_error');
});

test('protocol-relative URLs, chunked empty bodies, non-streaming SSE accept, callback cookie clearing, and shutdown thumbnail aborts behave safely', async () => {
  const reported: unknown[] = [];
  const shutdown = new AbortController();
  let readerCancelled = false;
  let releaseRead!: () => void;
  const reading = new Promise<void>(resolve => { releaseRead = resolve; });
  const server = createServer(createHandler({
    verifyToken: async () => ({ uid: 'alice' }),
    loadGrant: async () => grant(),
    now: () => now.getTime(),
    shutdown: shutdown.signal,
    drive: {
      authorize: async () => ({ authorizationUrl: 'https://example.test/auth' }),
      complete: async () => { throw Object.assign(new Error('denied'), { status: 400, code: 'drive_consent_denied' }); },
      status: async () => ({ configured: true, connected: false }),
      disconnect: async () => ({ configured: true, connected: false, revocation: 'not_needed' }),
    } as unknown as NonNullable<Parameters<typeof createHandler>[0]['drive']>,
    projects: { thumbnail: async () => ({ id: 'p', storagePath: 'poster.jpg', contentType: 'image/jpeg' }) } as unknown as Parameters<typeof createHandler>[0]['projects'],
    readThumbnail: async () => ({
      contentType: 'image/jpeg',
      body: new ReadableStream<Uint8Array>({
        pull() { releaseRead(); return new Promise(() => {}); },
        async cancel() { await new Promise(resolve => setTimeout(resolve, 10)); readerCancelled = true; },
      }),
    }),
    onError: error => reported.push(error),
  }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const raw = (path: string, method = 'GET', headers: Record<string, string> = {}, body?: string) => new Promise<{ status: number; body: any; setCookie: string | string[] | undefined }>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')), setCookie: res.headers['set-cookie'] }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
  try {
    const badUrl = await raw('//evil.example/health');
    assert.equal(badUrl.status, 400);
    assert.equal(badUrl.body.error.code, 'invalid_request');
    assert.equal(reported.length, 0);

    const chunkedOk = await raw('/v1/drive/connection/authorize', 'POST', {
      authorization: 'Bearer alice',
      accept: 'text/event-stream',
      'content-type': 'application/json',
      'transfer-encoding': 'chunked',
    }, '{}');
    assert.equal(chunkedOk.status, 200);

    const chunkedNonEmpty = await raw('/v1/drive/connection/authorize', 'POST', {
      authorization: 'Bearer alice',
      'content-type': 'application/json',
      'transfer-encoding': 'chunked',
    }, '{"extra":1}');
    assert.equal(chunkedNonEmpty.status, 400);

    const token = 'a'.repeat(43);
    const failedCallback = await raw(`/v1/drive/connection/callback?state=${token}&error=access_denied`, 'GET', { cookie: `riflo_drive_oauth=${token}` });
    assert.equal(failedCallback.status, 503);
    assert.match(String(failedCallback.setCookie), /riflo_drive_oauth=.*Max-Age=0/);

    const downloadPromise = fetch(`http://127.0.0.1:${port}/v1/projects/p/thumbnail`, {
      headers: { authorization: 'Bearer alice' },
    });
    await reading;
    shutdown.abort();
    const download = await downloadPromise;
    assert.equal(download.status, 503);
    assert.equal((await download.json() as any).error.code, 'service_unavailable');
    assert.equal(readerCancelled, true);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('idempotencyNotCommitted is set only on server-proven post-lookup HttpError rejections', async () => {
  let projectLookupError: Error | null = null;
  let projectCreateError: Error | null = null;
  let generationLookupError: Error | null = null;
  let generationStartError: Error | null = null;

  const projects = createProjectService({
    now: () => now.getTime(),
    store: {
      lookup: async () => { if (projectLookupError) throw projectLookupError; return null; },
      lookupRetry: async () => { if (projectLookupError) throw projectLookupError; return null; },
      get: async () => null,
      create: async () => { if (projectCreateError) throw projectCreateError; throw new Error('unexpected'); },
      retry: async () => { if (projectCreateError) throw projectCreateError; throw new Error('unexpected'); },
    } as unknown as ProjectStore,
    validateSource: async () => ({ source: 'youtube', videoId: 'abcdefghijk', name: 'Test', mimeType: 'video/mp4', bytes: null, durationSeconds: 30, requiresProbe: true }),
  });

  const generation = createGenerationService({
    now: () => now.getTime(),
    store: {
      lookup: async () => { if (generationLookupError) throw generationLookupError; return null; },
      start: async () => { if (generationStartError) throw generationStartError; throw new Error('unexpected'); },
    } as unknown as GenerationStore,
  });

  const server = createServer(createHandler({
    verifyToken: async token => {
      if (token === 'bad') throw new AuthenticationError();
      return { uid: 'alice' };
    },
    loadGrant: async () => grant(),
    now: () => now.getTime(),
    projects,
    generation,
    onError: () => {},
  }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const post = async (path: string, { token = 'alice', key = 'idempotent_key_01', body }: { token?: string; key?: string; body?: string } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        ...(key !== undefined ? { 'idempotency-key': key } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body } : {}),
    });
    return { status: response.status, body: await response.json() as { error: Record<string, unknown> } };
  };

  try {
    // Post-lookup HttpError rejections across all 5 idempotent commands carry idempotencyNotCommitted: true.
    projectCreateError = new ProjectError(403, 'allowance_exceeded', 'No allowance.');
    const createDenied = await post('/v1/projects', { body: '{"source":"youtube","videoId":"abcdefghijk"}' });
    assert.equal(createDenied.status, 403);
    assert.equal(createDenied.body.error.idempotencyNotCommitted, true);

    const retryMissing = await post('/v1/projects/p1/retry-import');
    assert.equal(retryMissing.status, 404);
    assert.equal(retryMissing.body.error.idempotencyNotCommitted, true);

    const restoreMissing = await post('/v1/projects/p1/restore-source');
    assert.equal(restoreMissing.status, 404);
    assert.equal(restoreMissing.body.error.idempotencyNotCommitted, true);

    generationStartError = new GenerationError(409, 'generation_in_progress', 'Already running.');
    const startBusy = await post('/v1/projects/p1/generate', { body: '{"outputs":{"x_posts":1}}' });
    assert.equal(startBusy.status, 409);
    assert.equal(startBusy.body.error.idempotencyNotCommitted, true);

    generationStartError = new GenerationError(409, 'transcription_not_failed', 'Not failed.');
    const retryTx = await post('/v1/projects/p1/retry-transcription');
    assert.equal(retryTx.status, 409);
    assert.equal(retryTx.body.error.idempotencyNotCommitted, true);

    // 401 never carries idempotencyNotCommitted.
    const unauth = await post('/v1/projects', { token: 'bad', body: '{"source":"youtube","videoId":"abcdefghijk"}' });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.body.error.idempotencyNotCommitted, undefined);

    // Pre-lookup validation (invalid key) never carries idempotencyNotCommitted.
    const badKey = await post('/v1/projects', { key: 'short', body: '{"source":"youtube","videoId":"abcdefghijk"}' });
    assert.equal(badKey.status, 400);
    assert.equal(badKey.body.error.idempotencyNotCommitted, undefined);

    // 409 request_unresolved and 409 idempotency_conflict never carry idempotencyNotCommitted (pre- or post-lookup).
    for (const code of ['request_unresolved', 'idempotency_conflict'] as const) {
      projectLookupError = new ProjectError(409, code, 'Conflict.');
      const fromLookup = await post('/v1/projects', { body: '{"source":"youtube","videoId":"abcdefghijk"}' });
      assert.equal(fromLookup.status, 409);
      assert.equal(fromLookup.body.error.idempotencyNotCommitted, undefined);
      projectLookupError = null;

      generationStartError = new GenerationError(409, code, 'Conflict during commit.');
      const fromCommit = await post('/v1/projects/p1/generate', { body: '{"outputs":{"x_posts":1}}' });
      assert.equal(fromCommit.status, 409);
      assert.equal(fromCommit.body.error.idempotencyNotCommitted, undefined);
    }

    // Non-HttpError (500 / 503 ambiguous commit errors) never carry idempotencyNotCommitted.
    generationStartError = new TypeError('unexpected internal bug');
    const bug = await post('/v1/projects/p1/generate', { body: '{"outputs":{"x_posts":1}}' });
    assert.equal(bug.status, 500);
    assert.equal(bug.body.error.idempotencyNotCommitted, undefined);

    projectCreateError = new Error('DEADLINE_EXCEEDED');
    const ambiguous = await post('/v1/projects', { body: '{"source":"youtube","videoId":"abcdefghijk"}' });
    assert.equal(ambiguous.status, 503);
    assert.equal(ambiguous.body.error.idempotencyNotCommitted, undefined);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
