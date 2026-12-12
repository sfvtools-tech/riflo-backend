import { DriveError, type DriveCodec, type DriveStore } from './service.js';
import { assertSameConnection, parseDriveFileInput, positiveInteger, refreshDriveAccess, type DriveFilesGoogle, type DriveFileInput } from './files.js';
import { driveFileRequest, isDriveRateLimited } from './google.js';
import { isRetryableHttpStatus, SourceImportError } from '../../shared/scratch.js';
import type { SourceAdapter } from '../source.js';
import { legacySourceLimits } from '../../access/source-limits.js';

export function createDriveSourceAccess({ store, codec, google, request = fetch }: {
  store: Pick<DriveStore, 'read'>; codec: DriveCodec; google: DriveFilesGoogle; request?: typeof fetch;
}): Pick<SourceAdapter<DriveFileInput>, 'download'> {
  return {
    async download(uid, value, signal, limits = legacySourceLimits) {
      signal.throwIfAborted();
      const input = parseDriveFileInput(value);
      let token: Awaited<ReturnType<typeof refreshDriveAccess>>;
      try {
        token = await refreshDriveAccess({ store, codec, google }, uid, signal);
        await assertSameConnection(store, uid, token);
      } catch (error) {
        if (signal.aborted) throw new SourceImportError('import_interrupted', true);
        if (error instanceof DriveError && error.code !== 'stale_connection' && !isRetryableHttpStatus(error.status)) {
          throw new SourceImportError(error.code, false);
        }
        throw new SourceImportError('drive_unavailable', true);
      }
      const { url, headers } = driveFileRequest(token.accessToken, input, 'alt=media&supportsAllDrives=true');
      let response: Response;
      try {
        response = await request(url, { headers, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(600_000)]) });
      } catch { throw new SourceImportError(signal.aborted ? 'import_interrupted' : 'drive_unavailable', true); }
      if (!response.ok || !response.body) {
        if (response.status === 403) {
          if (await isDriveRateLimited(response)) throw new SourceImportError('drive_unavailable', true);
        } else {
          await response.body?.cancel().catch(() => undefined);
        }
        if (response.status === 401) throw new SourceImportError('drive_reconnect_required', false);
        if (isRetryableHttpStatus(response.status)) throw new SourceImportError('drive_unavailable', true);
        throw new SourceImportError('drive_file_unavailable', false);
      }
      const length = response.headers.get('content-length');
      if (length && Number(length) > limits.maxSourceBytes) {
        await response.body.cancel().catch(() => undefined);
        throw new SourceImportError('source_too_large', false);
      }
      const encoding = response.headers.get('content-encoding');
      return {
        // fetch may decode compressed bodies, so encoded Content-Length is not a byte total.
        totalBytes: !encoding || encoding === 'identity' ? positiveInteger(length) : null,
        body: response.body,
        finished: Promise.resolve(),
        cleanup: async () => { if (!response.body!.locked) await response.body!.cancel().catch(() => undefined); },
      };
    },
  };
}

