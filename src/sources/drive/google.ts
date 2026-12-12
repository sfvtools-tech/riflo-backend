import { isRecord } from '../../shared/id.js';
import { workerEvent } from '../../worker-health.js';
import { DriveError, driveScope, type DriveOAuth } from './service.js';
import type { DriveConfig } from './config.js';
import { parseDriveFileInput, type DriveFilesGoogle } from './files.js';

const oauthTokenUrl = 'https://oauth2.googleapis.com/token';
const driveRateLimitReasons = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);

export async function isDriveRateLimited(response: Response): Promise<boolean> {
  if (response.status !== 403) return false;
  const body = await response.json().catch(() => null);
  if (!isRecord(body) || !isRecord(body.error) || !Array.isArray(body.error.errors)) return false;
  const first = body.error.errors[0];
  return isRecord(first) && typeof first.reason === 'string' && driveRateLimitReasons.has(first.reason);
}

async function call(request: typeof fetch, url: string, init: RequestInit, signal?: AbortSignal) {
  try {
    const timeout = AbortSignal.timeout(10_000);
    // A redirect must not forward credentials to a different destination.
    return await request(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error' });
  } catch {
    if (signal?.aborted) throw signal.reason;
    throw new DriveError(503, 'drive_unavailable', 'Google Drive is temporarily unavailable.');
  }
}

function postForm(request: typeof fetch, url: string, body: URLSearchParams, signal?: AbortSignal) {
  return call(request, url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body }, signal);
}

async function readJson(response: Response, status = 502, code = 'drive_invalid_response', message = 'Google returned an invalid response.'): Promise<unknown> {
  try { return await response.json(); }
  catch { throw new DriveError(status, code, message); }
}

export function driveFileRequest(accessToken: string, input: { fileId: string; resourceKey?: string }, query: string) {
  const headers: Record<string, string> = { Authorization: `Bearer ${accessToken}` };
  if (input.resourceKey) headers['X-Goog-Drive-Resource-Keys'] = `${input.fileId}/${input.resourceKey}`;
  return { url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(input.fileId)}?${query}`, headers };
}

export function createDriveOAuth(config: DriveConfig, request: typeof fetch = fetch): DriveOAuth {
  return {
    authorizationUrl(state, challenge) {
      const query = new URLSearchParams({ client_id: config.clientId, redirect_uri: config.redirectUri, response_type: 'code', scope: driveScope, access_type: 'offline', prompt: 'consent', state, code_challenge: challenge, code_challenge_method: 'S256' });
      return `https://accounts.google.com/o/oauth2/v2/auth?${query}`;
    },
    async exchange(code, verifier) {
      const response = await postForm(request, oauthTokenUrl, new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: config.redirectUri, grant_type: 'authorization_code', code, code_verifier: verifier }));
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new DriveError(response.status >= 500 ? 503 : 400, 'drive_authorization_failed', 'Google could not complete this connection. Please try again.');
      }
      const body = await readJson(response, 503, 'drive_unavailable', 'Google Drive is temporarily unavailable.');
      if (!isRecord(body) || typeof body.refresh_token !== 'string' || !body.refresh_token || typeof body.scope !== 'string' || !body.scope) {
        throw new DriveError(502, 'drive_invalid_response', 'Google Drive returned an invalid response.');
      }
      return { refreshToken: body.refresh_token, scope: body.scope };
    },
    async revoke(token) {
      const response = await postForm(request, 'https://oauth2.googleapis.com/revoke', new URLSearchParams({ token }));
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok) throw new DriveError(503, 'drive_revocation_failed', 'Google permission could not be revoked.');
    },
  };
}

export function createDriveFilesGoogle(config: DriveConfig, request: typeof fetch = fetch): DriveFilesGoogle {
  return {
    async refresh(refreshToken, signal) {
      const response = await postForm(request, oauthTokenUrl, new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, grant_type: 'refresh_token', refresh_token: refreshToken, scope: driveScope }), signal);
      if (!response.ok) {
        if (response.status === 400 || response.status === 401) {
          const body = await response.json().catch(() => null) as { error?: unknown } | null;
          if (body?.error === 'invalid_grant') throw new DriveError(409, 'drive_reconnect_required', 'Connect Google Drive again to continue.');
          workerEvent('drive.refresh_failed', { status: response.status, code: typeof body?.error === 'string' ? body.error : 'unknown' }, 'error');
        } else {
          await response.body?.cancel().catch(() => undefined);
        }
        throw new DriveError(503, 'drive_unavailable', 'Google Drive is temporarily unavailable.');
      }
      const body = await readJson(response);
      if (!isRecord(body) || typeof body.access_token !== 'string' || !body.access_token || typeof body.expires_in !== 'number' || !Number.isFinite(body.expires_in) || body.expires_in <= 0 || typeof body.scope !== 'string' || !body.scope) {
        throw new DriveError(502, 'drive_invalid_response', 'Google Drive returned an invalid response.');
      }
      return { accessToken: body.access_token, expiresInSeconds: body.expires_in, scope: body.scope };
    },
    async metadata(accessToken, value, signal) {
      const input = parseDriveFileInput(value);
      const fields = 'id,name,mimeType,size,trashed,capabilities(canDownload),videoMediaMetadata(durationMillis)';
      const { url, headers } = driveFileRequest(accessToken, input, String(new URLSearchParams({ fields, supportsAllDrives: 'true' })));
      const response = await call(request, url, { method: 'GET', headers }, signal);
      if (!response.ok) {
        if (response.status === 403) {
          if (await isDriveRateLimited(response)) throw new DriveError(503, 'drive_unavailable', 'Google Drive is temporarily unavailable.');
          throw new DriveError(404, 'drive_file_unavailable', 'Select an accessible video through Google Picker.');
        }
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 401) throw new DriveError(409, 'drive_reconnect_required', 'Connect Google Drive again to continue.');
        if (response.status === 404) throw new DriveError(404, 'drive_file_unavailable', 'Select an accessible video through Google Picker.');
        throw new DriveError(503, 'drive_unavailable', 'Google Drive is temporarily unavailable.');
      }
      return readJson(response);
    },
  };
}
