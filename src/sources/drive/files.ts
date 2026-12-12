import { legacySourceLimits, sourceBoundsError, type SourceLimits } from '../../access/source-limits.js';
import { isRecord } from '../../shared/id.js';
import { DriveError, driveScope, type DriveCodec, type DriveStore } from './service.js';

export type DriveFileInput = { source: 'drive'; fileId: string; resourceKey?: string };
export type DriveFilesGoogle = {
  refresh: (refreshToken: string, signal?: AbortSignal) => Promise<{ accessToken: string; expiresInSeconds: number; scope: string }>;
  metadata: (accessToken: string, input: DriveFileInput, signal?: AbortSignal) => Promise<unknown>;
};

const driveId = /^[A-Za-z0-9_-]{1,256}$/;

export function parseDriveFileInput(value: unknown): DriveFileInput {
  if (!isRecord(value) || Object.keys(value).some((key) => !['source', 'fileId', 'resourceKey'].includes(key)) || (value.source !== undefined && value.source !== 'drive') || typeof value.fileId !== 'string' || !driveId.test(value.fileId)) {
    throw new DriveError(400, 'invalid_request', 'A valid Drive file ID is required.');
  }
  const resourceKey = value.resourceKey;
  if (resourceKey !== undefined && (typeof resourceKey !== 'string' || !driveId.test(resourceKey))) {
    throw new DriveError(400, 'invalid_request', 'The Drive resource key is invalid.');
  }
  return { source: 'drive', fileId: value.fileId, ...(resourceKey ? { resourceKey } : {}) };
}

export function positiveInteger(value: unknown) {
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

export async function refreshDriveAccess(
  { store, codec, google }: { store: Pick<DriveStore, 'read'>; codec: DriveCodec; google: Pick<DriveFilesGoogle, 'refresh'> },
  uid: string,
  signal?: AbortSignal,
) {
  const connection = await store.read(uid);
  if (!connection?.token) throw new DriveError(409, 'drive_reconnect_required', 'Connect Google Drive to continue.');
  let refreshToken: string;
  try { refreshToken = codec.open(connection.token, uid); }
  catch { throw new DriveError(409, 'drive_reconnect_required', 'Connect Google Drive again to continue.'); }
  const token = await google.refresh(refreshToken, signal);
  if (!token.accessToken || !Number.isSafeInteger(token.expiresInSeconds) || token.expiresInSeconds < 1 || token.expiresInSeconds > 86_400 || token.scope.trim() !== driveScope) {
    throw new DriveError(409, 'drive_reconnect_required', 'Connect Google Drive again with file permission.');
  }
  return { ...token, version: connection.version, encryptedToken: connection.token };
}

export async function assertSameConnection(
  store: Pick<DriveStore, 'read'>,
  uid: string,
  original: { version: number; encryptedToken: string },
) {
  const current = await store.read(uid);
  // A disconnect during Google's response must not hand out a fresh browser token.
  if (current?.version !== original.version || current.token !== original.encryptedToken) {
    throw new DriveError(409, 'stale_connection', 'The Drive connection changed. Please try again.');
  }
}

export function createDriveFileService({ store, codec, google, now = Date.now }: {
  store: Pick<DriveStore, 'read'>;
  codec: DriveCodec;
  google: DriveFilesGoogle;
  now?: () => number;
}) {
  return {
    async pickerSession(uid: string) {
      const token = await refreshDriveAccess({ store, codec, google }, uid);
      await assertSameConnection(store, uid, token);
      return { accessToken: token.accessToken, expiresAt: new Date(now() + token.expiresInSeconds * 1000).toISOString() };
    },
    async validate(uid: string, value: unknown, limits: SourceLimits = legacySourceLimits, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const input = parseDriveFileInput(value);
      const token = await refreshDriveAccess({ store, codec, google }, uid, signal);
      signal?.throwIfAborted();
      const metadata = await google.metadata(token.accessToken, input, signal);
      await assertSameConnection(store, uid, token);
      if (!isRecord(metadata) || metadata.id !== input.fileId || typeof metadata.name !== 'string' || !metadata.name || metadata.name.length > 4096 || typeof metadata.mimeType !== 'string' || typeof metadata.trashed !== 'boolean' || !isRecord(metadata.capabilities) || typeof metadata.capabilities.canDownload !== 'boolean') {
        throw new DriveError(502, 'drive_invalid_response', 'Google returned incomplete file details.');
      }
      if (metadata.trashed || !metadata.mimeType.startsWith('video/') || !metadata.capabilities.canDownload) {
        throw new DriveError(422, 'unsupported_video', 'Choose a downloadable video that is not in the trash.');
      }
      const bytes = positiveInteger(metadata.size);
      if (bytes === null) throw new DriveError(502, 'drive_invalid_response', 'Google did not provide a valid video size.');

      const video = metadata.videoMediaMetadata;
      if (video !== undefined && !isRecord(video)) throw new DriveError(502, 'drive_invalid_response', 'Google returned invalid video details.');
      const duration = video?.durationMillis;
      const durationMillis = duration === undefined ? null : positiveInteger(duration);
      if (duration !== undefined && durationMillis === null) throw new DriveError(502, 'drive_invalid_response', 'Google returned an invalid video duration.');
      const durationSeconds = durationMillis === null ? null : durationMillis / 1000;
      const boundsError = sourceBoundsError({ bytes, durationSeconds }, limits);
      if (boundsError) throw new DriveError(422, boundsError, boundsError === 'source_too_large' ? 'The video exceeds the source size limit.' : 'The video exceeds the source duration limit.');

      // File details are a pre-check; the imported bytes still need inspection.
      return {
        fileId: input.fileId,
        name: metadata.name,
        mimeType: metadata.mimeType,
        bytes,
        durationSeconds,
        canDownload: true as const,
        requiresProbe: true as const,
      };
    },
  };
}

export type DriveFileService = ReturnType<typeof createDriveFileService>;
