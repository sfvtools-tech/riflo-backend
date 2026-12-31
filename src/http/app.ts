import { createCapacity } from "../capacity.js";
import { maxConcurrentStorageReads } from '../storage/read.js';
import { streamDefaults } from '../config.js';
import { builtinControls, controlsBodyLimit, controlChoices, type GenerationDefaultsService } from '../generation/controls.js';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { buildCapabilities, type FeatureId } from '../access/policy.js';
import { HttpError, isRecord, isValidUid } from '../shared/id.js';
import { driveCallbackPath } from '../sources/drive/config.js';
import type { DriveService } from '../sources/drive/service.js';
import type { DriveFileService } from '../sources/drive/files.js';
import { OperationSupersededError, type ProjectService } from '../projects/service.js';
import { applyGenerationConfiguration, generationBodyLimit, type GenerationService } from '../generation/service.js';
import { parseYouTubeLink, type SourceAccess } from '../sources/source.js';
import { acknowledgeOperation, streamOperation, type Operation, type OperationObserver } from "./operations.js";
import { baseSecurityHeaders } from './cors.js';
import { brandBodyLimit, brandFonts, brandLanguages, brandLimits, readWithTimeout, type BrandService } from '../brand/service.js';
import { brandFontBySlug, readBrandFontBytes, type BrandFont } from '../brand/fonts.js';
import type { RequestIdentity } from '../access/trial-abuse.js';
import { parseDriveFileInput } from '../sources/drive/files.js';

export type Dependencies = {
  verifyToken: (token: string) => Promise<RequestIdentity>;
  prepareTrialWork?: (identity: RequestIdentity, sourceIntake?: boolean) => Promise<void>;
  operations?: OperationObserver;
  streamMaxMilliseconds?: number;
  streamMaxActive?: number;
  streamMaxPerAccount?: number;
  streamHeartbeatMilliseconds?: number;
  shutdown?: AbortSignal;
  loadGrant: (uid: string) => Promise<unknown>;
  brand?: BrandService;
  readBrandFont?: (family: BrandFont, weight: 400 | 700, signal?: AbortSignal) => Promise<Buffer | null>;
  generationDefaults?: GenerationDefaultsService;
  drive?: DriveService;
  driveFiles?: DriveFileService;
  projects?: ProjectService;
  generation?: GenerationService;
  generationConfigured?: boolean;
  readThumbnail?: (path: string, signal?: AbortSignal, slotWaitMilliseconds?: number, milliseconds?: number) => Promise<{ body: ReadableStream<Uint8Array>; contentType: string }>;
  readOutputAsset?: (path: string, signal?: AbortSignal) => Promise<{ body: ReadableStream<Uint8Array>; contentType: string }>;
  signOutputAsset?: (path: string, filename: string, contentType: 'image/png' | 'video/mp4', expiresAt: number) => Promise<string>;
  assetSignTimeoutMilliseconds?: number;
  implementedFeatures?: readonly FeatureId[];
  sourceAvailability?: SourceAccess['availability'];
  sourceValidation?: SourceAccess['validate'];
  intakeConfigured?: boolean;
  trialEnabled?: boolean;
  driveSecureCookie?: boolean;
  now?: () => number | Date;
  onError?: (error: unknown) => void;
};

export class AuthenticationError extends HttpError {
  constructor(message = 'A valid sign-in token is required.') { super(401, 'unauthenticated', message); }
}

function send(response: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  response.writeHead(status, { ...baseSecurityHeaders, 'Content-Type': 'application/json; charset=utf-8' });
  response.end(payload);
}

const connectionPath = '/v1/drive/connection';
const oauthTokenPattern = /^[A-Za-z0-9_-]{43}$/;
const idSegment = '([A-Za-z0-9_-]{1,128})';
const assetRoute = new RegExp(`^/v1/projects/${idSegment}/outputs/${idSegment}/assets/${idSegment}/download$`);
const assetFileRoute = new RegExp(`^/v1/projects/${idSegment}/outputs/${idSegment}/assets/${idSegment}/file$`);
const generationRoute = new RegExp(`^/v1/projects/${idSegment}/(generate|generation(?:/availability)?|outputs(?:/${idSegment}(/download)?)?)$`);
const operationRoute = new RegExp(`^/v1/projects/${idSegment}/operations/(import|generation)/${idSegment}/events$`);
const projectActionRoute = new RegExp(`^/v1/projects/${idSegment}/(retry-import|restore-source|retry-transcription)$`);
const projectRoute = new RegExp(`^/v1/projects/${idSegment}$`);
const thumbnailRoute = new RegExp(`^/v1/projects/${idSegment}/thumbnail$`);
const brandFontRoute = /^\/v1\/brand\/fonts\/([a-z0-9-]{1,64})\/(400|700)\.ttf$/;
const methods: Record<string, string[]> = {
  '/health': ['GET'],
  '/v1/capabilities': ['GET'],
  '/v1/brand': ['GET', 'PUT'],
  '/v1/generation-defaults': ['GET', 'PUT'],
  [connectionPath]: ['GET', 'DELETE'],
  [`${connectionPath}/authorize`]: ['POST'],
  [driveCallbackPath]: ['GET'],
  '/v1/drive/picker-session': ['GET'],
  '/v1/drive/files/validate': ['POST'],
  '/v1/sources/youtube/validate': ['POST'],
  '/v1/projects': ['GET', 'POST'],
  '/v1/usage': ['GET'],
};
// A library page asks for many posters at once, so a thumbnail briefly waits for a busy storage read slot.
const thumbnailSlotWaitMilliseconds = 2000;
// A poster is at most 256 KB, so a slow read gives its storage slot back well before the default 180 s read limit.
const thumbnailReadMilliseconds = 10_000;
const assetDownloadUrlTtlMilliseconds = 5 * 60 * 1000;
const assetSignTimeoutMilliseconds = 10_000;
const idempotencyKey = (request: IncomingMessage) => typeof request.headers['idempotency-key'] === 'string' ? request.headers['idempotency-key'] : '';
const observationBusy = (status: number) => new HttpError(status, 'observation_busy', 'Progress observation is busy. Try again shortly.', { retryAfterSeconds: 5 });

function bindingCookie(request: IncomingMessage) {
  const cookies = request.headers.cookie?.split(';').map((cookie) => cookie.trim()).filter((cookie) => cookie.startsWith('riflo_drive_oauth=')) ?? [];
  return cookies.length === 1 ? cookies[0]!.slice('riflo_drive_oauth='.length) : '';
}

const isJsonContentType = (request: IncomingMessage) =>
  request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === 'application/json';

function readBody(request: IncomingMessage, maxBytes = 4096): Promise<Buffer> {
  if (request.aborted || request.destroyed) return Promise.reject(new HttpError(400, 'invalid_request', 'The request was interrupted.'));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    const cleanup = () => {
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onError);
      request.off('aborted', onAborted);
      request.off('close', onClose);
    };
    const onData = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        chunks.length = 0;
        cleanup();
        request.pause();
        reject(new HttpError(413, 'request_too_large', 'The request body is too large.'));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      if (bytes > maxBytes) return;
      resolve(Buffer.concat(chunks));
    };
    const onError = () => { cleanup(); request.pause(); reject(new HttpError(400, 'invalid_request', 'The request body could not be read.')); };
    const onAborted = () => { cleanup(); request.pause(); reject(new HttpError(400, 'invalid_request', 'The request was interrupted.')); };
    const onClose = () => { if (!request.readableEnded) onAborted(); };
    request.on('data', onData);
    request.on('end', onEnd);
    request.on('error', onError);
    request.on('aborted', onAborted);
    request.on('close', onClose);
  });
}

async function readJson(request: IncomingMessage, maxBytes = 4096): Promise<unknown> {
  if (request.aborted || request.destroyed) throw new HttpError(400, 'invalid_request', 'The request was interrupted.');
  if (!isJsonContentType(request)) {
    request.resume();
    throw new HttpError(415, 'unsupported_media_type', 'Send a JSON request body.');
  }
  const raw = await readBody(request, maxBytes);
  try { return JSON.parse(raw.toString('utf8')); }
  catch { throw new HttpError(400, 'invalid_request', 'Send a valid JSON request body.'); }
}

async function assertEmptyBody(request: IncomingMessage, message = 'This endpoint does not accept a request body.'): Promise<void> {
  if (request.aborted || request.destroyed) throw new HttpError(400, 'invalid_request', 'The request was interrupted.');
  if (request.headers['content-length'] === '0' || (!request.headers['content-length'] && !request.headers['transfer-encoding'])) {
    request.resume();
    return;
  }
  const raw = await readBody(request);
  if (raw.length === 0) return;
  if (!isJsonContentType(request)) throw new HttpError(415, 'unsupported_media_type', 'Send a JSON request body.');
  let body: unknown;
  try { body = JSON.parse(raw.toString('utf8')); }
  catch { throw new HttpError(400, 'invalid_request', message); }
  if (!isRecord(body) || Object.keys(body).length) throw new HttpError(400, 'invalid_request', message);
}

export function createHandler(dependencies: Dependencies): RequestListener {
  const acquireStream = createCapacity(dependencies.streamMaxActive ?? streamDefaults.streamMaxActive, dependencies.streamMaxPerAccount ?? streamDefaults.streamMaxPerAccount);
  const acquireAssetDownload = createCapacity(maxConcurrentStorageReads, 2);
  // Thumbnails wait for a storage slot instead of failing at the server-wide total, so only the per-account cap applies here.
  const acquireThumbnail = createCapacity(Number.MAX_SAFE_INTEGER, 4);
  const nowMs = () => {
    const value = dependencies.now?.();
    return value === undefined ? Date.now() : typeof value === 'number' ? value : value.getTime();
  };
  for (const value of [dependencies.streamMaxMilliseconds, dependencies.streamHeartbeatMilliseconds]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > streamDefaults.streamMaxTimeoutMilliseconds)) throw new Error("Stream durations must be positive timer-safe milliseconds.");
  }
  return async (request, response) => {
    let streamReservation: (() => void) | undefined;
    const validation = new AbortController();
    const disconnect = () => validation.abort();
    response.once('close', disconnect);
    const validationSignal = dependencies.shutdown ? AbortSignal.any([validation.signal, dependencies.shutdown]) : validation.signal;
    const fail = (status: number, code: string, message: string, allowance?: HttpError['allowance'], retryAfterSeconds?: number, idempotencyNotCommitted?: boolean) => {
      if (status === 401 && code === 'unauthenticated') response.setHeader('WWW-Authenticate', 'Bearer');
      send(response, status, { error: { code, message, ...(allowance ? { allowance } : {}), ...(retryAfterSeconds ? { retryAfterSeconds } : {}), ...(idempotencyNotCommitted ? { idempotencyNotCommitted: true } : {}) } });
    };
    const cookie = (binding: string, maxAge: number) => `riflo_drive_oauth=${binding}; HttpOnly; SameSite=Lax; Path=${driveCallbackPath}; Max-Age=${maxAge}${dependencies.driveSecureCookie !== false ? '; Secure' : ''}`;
    try {
      const rawUrl = request.url ?? '/';
      if (rawUrl.startsWith('//')) return fail(400, 'invalid_request', 'Invalid request URL.');
      let url: URL;
      try { url = new URL(rawUrl, 'http://localhost'); }
      catch { return fail(400, 'invalid_request', 'Invalid request URL.'); }
      const assetMatch = assetRoute.exec(url.pathname);
      const assetFileMatch = dependencies.readOutputAsset && !dependencies.signOutputAsset ? assetFileRoute.exec(url.pathname) : null;
      const thumbnailMatch = thumbnailRoute.exec(url.pathname);
      const generationMatch = generationRoute.exec(url.pathname);
      const operationMatch = operationRoute.exec(url.pathname);
      const actionMatch = projectActionRoute.exec(url.pathname);
      const projectAction = actionMatch?.[2];
      const projectMatch = projectRoute.exec(url.pathname);
      const fontMatch = brandFontRoute.exec(url.pathname);

      const allowed = fontMatch ? ['GET'] : operationMatch ? ['GET'] : actionMatch ? ['POST'] : assetMatch || assetFileMatch || thumbnailMatch ? ['GET'] : generationMatch ? (generationMatch[2] === 'generate' ? ['POST'] : ['GET']) : projectMatch ? ['GET', 'DELETE'] : methods[url.pathname];
      if (!allowed) return fail(404, 'not_found', 'Endpoint not found.');
      if (!allowed.includes(request.method ?? '')) {
        response.setHeader('Allow', allowed.join(', '));
        return fail(405, 'method_not_allowed', `Use ${allowed.join(' or ')} for this endpoint.`);
      }

      if (url.pathname === driveCallbackPath) {
        if (!dependencies.drive) return fail(503, 'drive_not_configured', 'Drive connection is not configured.');

        const state = url.searchParams.get('state');
        const binding = bindingCookie(request);
        const code = url.searchParams.get('code') ?? undefined;
        const error = url.searchParams.get('error') ?? undefined;
        const validState = state !== null && oauthTokenPattern.test(state);
        const validBinding = oauthTokenPattern.test(binding);
        const duplicateParameters = ['state', 'code', 'error'].some((key) => url.searchParams.getAll(key).length > 1);
        const invalidResult = (code && code.length > 4096) || Boolean(code) === Boolean(error);
        if (!validState || !validBinding || duplicateParameters || invalidResult) {
          return fail(400, 'invalid_request', 'This connection response is invalid.');
        }

        // Google returns without a Firebase token; the saved request and browser cookie prove ownership.
        response.setHeader('Set-Cookie', cookie('', 0));
        await dependencies.drive.complete(state, binding, { code, error });
        return send(response, 200, { data: { connected: true } });
      }
      // A thumbnail URL carries its import attempt (?v=) only to change when the poster does; the server ignores the value.
      if (url.search && !(thumbnailMatch && /^\?v=\d{1,9}$/.test(url.search))) return fail(400, 'invalid_request', 'Query parameters are not supported.');
      if (url.pathname === '/health') return send(response, 200, { data: { status: 'ok' } });
      if (fontMatch) {
        const family = brandFontBySlug(fontMatch[1]!);
        if (!family) return fail(404, 'font_not_found', 'Font not found.');
        const weight = Number(fontMatch[2]) as 400 | 700;
        const readFont = dependencies.readBrandFont ?? ((name, w, signal) => readBrandFontBytes(name, w, { signal }));
        const bytes = await readFont(family, weight, validationSignal);
        if (!bytes) return fail(503, 'font_unavailable', 'Font preview is temporarily unavailable.');
        response.writeHead(200, {
          ...baseSecurityHeaders,
          'Content-Type': 'font/ttf',
          'Content-Length': String(bytes.length),
          'Cache-Control': 'public, max-age=86400',
        });
        response.end(bytes);
        return;
      }

      const authorization = request.headers.authorization;
      const token = typeof authorization === 'string' ? /^Bearer ([^\s]+)$/i.exec(authorization)?.[1] : undefined;
      if (!token) return fail(401, 'unauthenticated', 'A valid sign-in token is required.');

      const identity = await dependencies.verifyToken(token);
      if (!isValidUid(identity.uid)) return fail(401, 'unauthenticated', 'A valid sign-in token is required.');
      const wantsStream = request.headers.accept?.split(",").some(value => value.trim().split(";")[0]?.trim().toLowerCase() === "text/event-stream") ?? false;
      const reserveStream = () => {
        if (!wantsStream || streamReservation) return;
        const release = acquireStream(identity.uid);
        if (typeof release === 'number') throw observationBusy(release);
        streamReservation = release;
      };
      const observe = async (operation: Operation, accepted: boolean) => {
        if (!dependencies.operations) {
          if (accepted) return acknowledgeOperation(response, operation, 'observation_unavailable');
          throw new HttpError(503, 'observation_unavailable', 'Progress observation is unavailable.');
        }
        const release = streamReservation ?? acquireStream(identity.uid);
        if (typeof release === 'number') {
          if (accepted) return acknowledgeOperation(response, operation, 'observation_busy');
          throw observationBusy(release);
        }
        try {
          if (!accepted) await dependencies.operations.check(identity.uid, operation);
          if (identity.exp !== undefined && identity.exp * 1000 <= nowMs()) {
            if (accepted) return acknowledgeOperation(response, operation, 'authentication_required');
            throw new AuthenticationError();
          }
          await streamOperation(request, response, { observer: dependencies.operations, uid: identity.uid, operation, accepted,
            verify: async () => {
              const current = await dependencies.verifyToken(token);
              if (current.uid !== identity.uid) throw new AuthenticationError();
            }, expiresAt: identity.exp === undefined ? undefined : identity.exp * 1000, now: nowMs,
            maxMilliseconds: dependencies.streamMaxMilliseconds ?? streamDefaults.streamMaxMilliseconds, heartbeatMilliseconds: dependencies.streamHeartbeatMilliseconds,
            shutdown: dependencies.shutdown, onError: dependencies.onError });
        } finally { release(); }
      };
      if (operationMatch) return await observe({ projectId: operationMatch[1]!, kind: operationMatch[2] as Operation["kind"], id: operationMatch[3]! }, false);
      const isStreamingPost = request.method === 'POST' && (url.pathname === '/v1/projects' || Boolean(actionMatch) || generationMatch?.[2] === 'generate');
      if (wantsStream && isStreamingPost && !dependencies.operations) return fail(503, 'observation_unavailable', 'Progress observation is unavailable.');
      if (url.pathname === '/v1/capabilities') {
        const access = buildCapabilities(await dependencies.loadGrant(identity.uid), nowMs(), dependencies.implementedFeatures, dependencies.trialEnabled);
        return send(response, 200, {
          data: {
            ...access,
            brand: { available: Boolean(dependencies.brand) && access.subscription.active, languages: brandLanguages, fonts: brandFonts, limits: brandLimits },
            services: {
              drive: { configured: Boolean(dependencies.drive && dependencies.driveFiles) },
              intake: { configured: dependencies.intakeConfigured ?? Boolean(dependencies.projects) },
              sources: dependencies.sourceAvailability ?? { drive: { configured: Boolean(dependencies.driveFiles) }, youtube: { configured: false } },
              generation: { configured: dependencies.generationConfigured ?? Boolean(dependencies.generation) },
            },
          },
        });
      }

      const requireAccess = async (allowIntake = false, message = 'An active subscription is required.') => {
        const access = buildCapabilities(await dependencies.loadGrant(identity.uid), nowMs(), undefined, dependencies.trialEnabled);
        if (!access.subscription.active && !(allowIntake && access.intake?.available)) throw new HttpError(403, 'subscription_required', message);
        return access;
      };
      const authorizeWork = (kind: 'generation' | 'transcription' | 'intake' | 'intake_create') => async () => {
        reserveStream();
        if (kind === 'generation' || kind === 'transcription') {
          if (dependencies.generationConfigured === false) throw new HttpError(503, 'generation_not_configured', `${kind === 'transcription' ? 'Transcription' : 'Generation'} is not configured.`);
          await requireAccess();
          await dependencies.prepareTrialWork?.(identity);
        } else {
          if (dependencies.intakeConfigured === false) throw new HttpError(503, 'intake_not_configured', 'Video intake is not configured.');
          await requireAccess(kind === 'intake_create');
        }
      };

      if (url.pathname === '/v1/generation-defaults') {
        const defaults = dependencies.generationDefaults;
        if (!defaults) return fail(503, 'generation_defaults_unavailable', 'Generation defaults are temporarily unavailable.');
        const access = request.method === 'PUT'
          ? await requireAccess(false, 'Active access is required to update generation defaults.')
          : buildCapabilities(await dependencies.loadGrant(identity.uid), nowMs(), undefined, dependencies.trialEnabled);
        const result = request.method === 'PUT' ? await defaults.replace(identity.uid, await readJson(request, controlsBodyLimit)) : await defaults.get(identity.uid);
        return send(response, 200, {
          data: {
            defaults: result,
            controls: {
              version: 1,
              available: Boolean(dependencies.generationConfigured !== false && access.subscription.active),
              threadAvailable: access.accounting?.mode === 'shared_credits',
              choices: controlChoices,
              builtins: builtinControls,
            },
          },
        });
      }

      if (url.pathname === '/v1/brand') {
        const brand = dependencies.brand;
        if (!brand) return fail(503, 'brand_unavailable', 'Brand settings are temporarily unavailable.');
        if (request.method === 'PUT') await requireAccess(false, 'Active access is required to update brand settings.');
        const result = request.method === 'PUT'
          ? await brand.replace(identity.uid, await readJson(request, brandBodyLimit))
          : await brand.get(identity.uid);
        return send(response, 200, { data: result });
      }

      if (assetMatch) {
        if ((!dependencies.signOutputAsset && !dependencies.readOutputAsset) || !dependencies.generation) return fail(503, 'generation_not_configured', 'Output storage is not configured.');
        const asset = await dependencies.generation.asset(identity.uid, assetMatch[1]!, assetMatch[2]!, assetMatch[3]!);
        const extension = asset.contentType === 'video/mp4' ? 'mp4' : asset.contentType === 'image/png' ? 'png' : undefined;
        if (!extension) throw new TypeError('Unsupported output asset type.');
        const now = nowMs();
        // GCS V4 signing floors expiry to whole seconds, so align the JSON timestamp with the signature and output expiry.
        const expiresAt = Math.floor(Math.min(now + assetDownloadUrlTtlMilliseconds, asset.expiresAt) / 1000) * 1000;
        if (!(expiresAt - now >= 1000)) throw new HttpError(404, 'asset_not_found', 'Output asset not found.');
        let downloadUrl: string;
        if (dependencies.signOutputAsset) {
          try {
            downloadUrl = await readWithTimeout(
              dependencies.signOutputAsset(asset.storagePath, `${asset.id}.${extension}`, asset.contentType, expiresAt),
              'Asset download signing',
              dependencies.assetSignTimeoutMilliseconds ?? assetSignTimeoutMilliseconds,
            );
          } catch (error) {
            if (!request.aborted) dependencies.onError?.(error);
            throw new HttpError(503, 'asset_download_unavailable', 'This download is temporarily unavailable. Try again shortly.');
          }
        } else {
          downloadUrl = `/v1/projects/${assetMatch[1]!}/outputs/${assetMatch[2]!}/assets/${assetMatch[3]!}/file`;
        }
        return send(response, 200, { data: { url: downloadUrl, expiresAt: new Date(expiresAt).toISOString() } });
      }

      if (assetFileMatch || thumbnailMatch) {
        if (assetFileMatch ? !dependencies.readOutputAsset || !dependencies.generation : !dependencies.readThumbnail || !dependencies.projects) {
          return fail(503, assetFileMatch ? 'generation_not_configured' : 'intake_not_configured', 'Output storage is not configured.');
        }
        // Thumbnails are small and many per library page, so they get their own larger per-account cap; both share the storage read limit.
        const release = (thumbnailMatch ? acquireThumbnail : acquireAssetDownload)(identity.uid);
        if (typeof release === 'number') {
          throw release === 429
            ? new HttpError(429, 'asset_download_busy', 'Too many downloads are already in progress. Please wait a moment and try again.', { retryAfterSeconds: 5 })
            : new HttpError(503, 'asset_download_busy', 'Downloads are temporarily busy. Please try again shortly.', { retryAfterSeconds: 5 });
        }
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        let cancelPromise: Promise<void> | undefined;
        const cancelReader = () => (cancelPromise ??= reader?.cancel().catch(() => undefined));
        const abortBeforeHeaders = async () => {
          await cancelReader();
          if (!request.aborted && !response.destroyed) fail(503, 'service_unavailable', 'The service is temporarily unavailable.');
        };
        try {
          const asset = assetFileMatch
            ? await dependencies.generation!.asset(identity.uid, assetFileMatch[1]!, assetFileMatch[2]!, assetFileMatch[3]!)
            : await dependencies.projects!.thumbnail(identity.uid, thumbnailMatch![1]!);
          const extension = assetFileMatch
            ? (asset.contentType === 'video/mp4' ? 'mp4' : asset.contentType === 'image/png' ? 'png' : undefined)
            : 'jpg';
          if (!extension) throw new TypeError('Unsupported output asset type.');
          let first: ReadableStreamReadResult<Uint8Array>;
          const onAbort = () => { void cancelReader(); };
          validationSignal.addEventListener('abort', onAbort, { once: true });
          try {
            const file = await (thumbnailMatch
              ? dependencies.readThumbnail!(asset.storagePath, validationSignal, thumbnailSlotWaitMilliseconds, thumbnailReadMilliseconds)
              : dependencies.readOutputAsset!(asset.storagePath, validationSignal));
            reader = file.body.getReader();
            if (validationSignal.aborted) { await abortBeforeHeaders(); return; }
            first = await reader.read();
          } catch (error) {
            if (validationSignal.aborted) { await abortBeforeHeaders(); return; }
            const code = (error as { code?: unknown } | null)?.code;
            if (code === 404 || code === '404') throw assetFileMatch ? new HttpError(404, 'asset_not_found', 'Output asset not found.') : new HttpError(404, 'thumbnail_not_found', 'This project has no thumbnail.');
            if (code === 'storage_read_busy' || code === 'storage_read_timeout') {
              throw new HttpError(503, 'service_unavailable', 'The service is temporarily unavailable.', { retryAfterSeconds: 5 });
            }
            throw error;
          } finally {
            validationSignal.removeEventListener('abort', onAbort);
          }
          if (validationSignal.aborted) { await abortBeforeHeaders(); return; }
          response.writeHead(200, { ...baseSecurityHeaders, 'Content-Type': asset.contentType, ...(assetFileMatch
            ? { 'Content-Disposition': `attachment; filename="${asset.id}.${extension}"` }
            // Each import attempt writes its poster to a new storage path, so the browser may keep it.
            : { 'Content-Disposition': 'inline', 'Cache-Control': 'private, max-age=2592000, immutable' }) });
          if (first.done) {
            reader.releaseLock();
            reader = undefined;
            response.end();
            return;
          }
          let sourceError: unknown;
          const activeReader = reader;
          const stream = Readable.from((async function* () {
            try {
              yield first.value;
              while (true) {
                const next = await activeReader.read();
                if (next.done) break;
                yield next.value;
              }
            } catch (error) {
              if (!validationSignal.aborted) sourceError = error;
              throw error;
            } finally {
              await cancelReader();
            }
          })(), { objectMode: false });
          try { await pipeline(stream, response); }
          catch {
            if (sourceError !== undefined) dependencies.onError?.(sourceError);
            response.destroy();
          }
        } finally {
          await cancelReader();
          release();
        }
        return;
      }

      if (projectAction === 'retry-transcription') {
        if (!dependencies.generation) return fail(503, 'generation_not_configured', 'Transcription is not configured.');
        await assertEmptyBody(request, 'Retry transcription does not accept settings or output selections.');
        const projectId = actionMatch![1]!;
        const result = await dependencies.generation.retryTranscription(identity.uid, projectId, idempotencyKey(request), authorizeWork('transcription'));
        if (wantsStream) return await observe({ projectId, kind: 'generation', id: result.id }, true);
        return send(response, result.status === 'completed' ? 200 : 202, { data: result });
      }

      if (generationMatch) {
        const generation = dependencies.generation;
        if (!generation) return fail(503, 'generation_not_configured', 'Generation is not configured.');
        const [, projectId, target, outputId, download] = generationMatch;
        if (target === 'generate') {
          const result = await generation.start(identity.uid, projectId!, await readJson(request, generationBodyLimit), idempotencyKey(request), authorizeWork('generation'));
          if (wantsStream) return await observe({ projectId: projectId!, kind: 'generation', id: result.id }, true);
          return send(response, 202, { data: result });
        }
        if (target === 'generation/availability') {
          const availability = applyGenerationConfiguration(await generation.availability(identity.uid, projectId!), {
            configured: dependencies.generationConfigured !== false, implementedFeatures: dependencies.implementedFeatures ?? [],
          });
          const { audience, voice, language, spelling } = brandLimits;
          return send(response, 200, { data: { ...availability, preferences: { languages: brandLanguages, limits: { audience, voice, language, spelling } } } });
        }
        if (target === 'generation') return send(response, 200, { data: await generation.get(identity.uid, projectId!) });
        if (outputId) {
          const output = await generation.output(identity.uid, projectId!, outputId);
          if (download) {
            response.writeHead(200, { ...baseSecurityHeaders, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="${outputId}.txt"` });
            return response.end(output.text);
          }
          return send(response, 200, { data: output });
        }
        return send(response, 200, { data: await generation.outputs(identity.uid, projectId!) });
      }

      if (url.pathname === '/v1/projects' || projectMatch || actionMatch || url.pathname === '/v1/usage') {
        const projects = dependencies.projects;
        if (!projects) return fail(503, 'intake_not_configured', 'Video intake is not configured.');
        const respondImport = async (project: Awaited<ReturnType<ProjectService['create']>>) => {
          if (wantsStream) {
            if (!project.importOperationId) return fail(409, 'legacy_observation_unavailable', 'This legacy import has no operation identity. Read saved project state.');
            return await observe({ projectId: project.id, kind: 'import', id: project.importOperationId }, true);
          }
          return send(response, 202, { data: project });
        };
        if (projectAction === 'restore-source') {
          await assertEmptyBody(request);
          return await respondImport(await projects.restoreSource(identity.uid, actionMatch![1]!, idempotencyKey(request), authorizeWork('intake'), identity, validationSignal));
        }
        if (projectAction === 'retry-import') {
          await assertEmptyBody(request);
          return await respondImport(await projects.retry(identity.uid, actionMatch![1]!, idempotencyKey(request), authorizeWork('intake'), identity, validationSignal));
        }
        if (projectMatch) {
          return send(response, 200, { data: request.method === 'DELETE'
            ? await projects.remove(identity.uid, projectMatch[1]!)
            : await projects.get(identity.uid, projectMatch[1]!) });
        }
        if (url.pathname === '/v1/usage') return send(response, 200, { data: await projects.usage(identity.uid) });
        if (request.method === 'GET') return send(response, 200, { data: await projects.list(identity.uid) });
        return await respondImport(await projects.create(identity.uid, await readJson(request), idempotencyKey(request), authorizeWork('intake_create'), identity, validationSignal));
      }

      if (url.pathname === '/v1/sources/youtube/validate') {
        const access = await requireAccess(true);
        const value = await readJson(request);
        if (!isRecord(value) || Object.keys(value).some(key => key !== 'url') || typeof value.url !== 'string') {
          return fail(400, 'invalid_request', 'Provide one YouTube video URL.');
        }
        const input = parseYouTubeLink(value.url);
        if (!dependencies.sourceValidation || dependencies.sourceAvailability?.youtube.configured === false) return fail(503, 'source_not_configured', 'YouTube importing is awaiting setup.');
        await dependencies.prepareTrialWork?.(identity, true);
        const source = await dependencies.sourceValidation(identity.uid, input, access.operationalLimits, validationSignal);
        return send(response, 200, { data: { input, source } });
      }

      if (url.pathname === '/v1/drive/picker-session' || url.pathname === '/v1/drive/files/validate') {
        if (!dependencies.driveFiles) return fail(503, 'drive_not_configured', 'Drive connection is not configured.');
        const access = await requireAccess(true);

        const value = url.pathname === '/v1/drive/files/validate' ? parseDriveFileInput(await readJson(request)) : undefined;
        await dependencies.prepareTrialWork?.(identity, true);
        const result = url.pathname === '/v1/drive/picker-session'
          ? await dependencies.driveFiles.pickerSession(identity.uid)
          : await dependencies.driveFiles.validate(identity.uid, value, access.operationalLimits, validationSignal);
        return send(response, 200, { data: result });
      }

      if (url.pathname === connectionPath) {
        if (!dependencies.drive) {
          if (request.method === 'GET') return send(response, 200, { data: { configured: false, connected: false } });
          return fail(503, 'drive_not_configured', 'Drive connection is not configured.');
        }
        // Expired subscribers must still be able to remove their Google permission.
        const result = request.method === 'DELETE'
          ? await dependencies.drive.disconnect(identity.uid)
          : await dependencies.drive.status(identity.uid);
        return send(response, 200, { data: result });
      }

      if (url.pathname === `${connectionPath}/authorize`) {
        if (!dependencies.drive) return fail(503, 'drive_not_configured', 'Drive connection is not configured.');
        await assertEmptyBody(request);
        await requireAccess(true);
        await dependencies.prepareTrialWork?.(identity, true);

        const binding = randomBytes(32).toString('base64url');
        const result = await dependencies.drive.authorize(identity.uid, binding);
        response.setHeader('Set-Cookie', cookie(binding, 600));
        return send(response, 200, { data: result });
      }

      return fail(404, 'not_found', 'Endpoint not found.');
    } catch (error) {
      if (response.headersSent) {
        if (!(error instanceof HttpError) && !request.aborted) dependencies.onError?.(error);
        response.destroy();
        return;
      }
      if (error instanceof AuthenticationError) return fail(401, 'unauthenticated', 'A valid sign-in token is required.');
      if (error instanceof OperationSupersededError) return send(response, error.status, { error: { code: error.code, message: error.message, accepted: true, operation: error.operation } });
      if (error instanceof HttpError) {
        if (error.retryAfterSeconds) response.setHeader('Retry-After', String(error.retryAfterSeconds));
        return fail(error.status, error.code, error.message, error.allowance, error.retryAfterSeconds, error.idempotencyNotCommitted);
      }
      if (!request.aborted) dependencies.onError?.(error);
      if (error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError || error instanceof SyntaxError || error instanceof URIError) {
        return fail(500, 'internal_error', 'An unexpected internal error occurred.');
      }
      fail(503, 'service_unavailable', 'The service is temporarily unavailable.');
    } finally {
      streamReservation?.();
      response.off('close', disconnect);
    }
  };
}
