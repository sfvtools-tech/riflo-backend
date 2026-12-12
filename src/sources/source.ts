import { createCapacity } from "../capacity.js";
import { readPositiveInt } from '../config.js';
import { HttpError, isRecord } from '../shared/id.js';
import type { SourceLimits } from '../access/source-limits.js';
import { parseDriveFileInput, type DriveFileInput } from './drive/files.js';

export type YouTubeInput = { source: 'youtube'; videoId: string };
export type SourceInput = DriveFileInput | YouTubeInput;
export type SourceDetails = {
  name: string; mimeType: string; bytes: number | null;
  durationSeconds: number | null; requiresProbe: boolean;
} & ({ source?: 'drive'; fileId: string } | { source: 'youtube'; videoId: string });
export type SourceDownload = {
  totalBytes?: number | null;
  body: ReadableStream<Uint8Array>;
  finished: Promise<void>;
  cleanup: () => Promise<void>;
};
export type SourceAdapter<Input> = {
  validate: (uid: string, input: Input, limits?: SourceLimits, signal?: AbortSignal) => Promise<SourceDetails>;
  download: (uid: string, input: Input, signal: AbortSignal, limits?: SourceLimits) => Promise<SourceDownload>;
};
export class SourceError extends HttpError {
  constructor(status: number, code: string, message: string, retryAfterSeconds?: number) {
    super(status, code, message, { retryAfterSeconds });
  }
}

const youtubeVideoId = /^[A-Za-z0-9_-]{11}$/;
const shareParameters = new Set(['v', 'si', 't', 'start', 'feature', 'ab_channel']);

export function canonicalYouTubeUrl(input: YouTubeInput) {
  if (input.source !== 'youtube' || !youtubeVideoId.test(input.videoId)) throw new SourceError(400, 'invalid_source', 'A valid YouTube video ID is required.');
  return `https://www.youtube.com/watch?v=${input.videoId}`;
}

export function parseYouTubeLink(value: string): YouTubeInput {
  let url: URL;
  try {
    if (typeof value !== 'string' || value.length > 2048) throw new Error();
    url = new URL(value);
  } catch { throw new SourceError(400, 'invalid_youtube_link', 'Paste a YouTube video link.'); }
  const hosts = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be', 'www.youtube-nocookie.com'];
  if (url.protocol !== 'https:' || !hosts.includes(url.hostname) || url.username || url.password || url.port || url.hash) {
    throw new SourceError(400, 'invalid_youtube_link', 'Use an HTTPS YouTube video link.');
  }
  for (const [key, content] of url.searchParams) {
    if (!shareParameters.has(key) || url.searchParams.getAll(key).length !== 1 || content.length > 256 || /[\x00-\x1f\x7f]/.test(content)) {
      throw new SourceError(400, 'invalid_youtube_link', 'Choose one video without a playlist or redirect link.');
    }
  }
  let videoId: string | undefined;
  if (url.hostname === 'youtu.be') videoId = /^\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname)?.[1];
  else if (url.hostname === 'www.youtube-nocookie.com') videoId = /^\/embed\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname)?.[1];
  else if (url.pathname === '/watch') videoId = url.searchParams.get('v') ?? undefined;
  else videoId = /^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname)?.[1];
  if (!videoId || !youtubeVideoId.test(videoId) || (url.pathname !== '/watch' && url.searchParams.has('v'))) {
    throw new SourceError(400, 'invalid_youtube_link', 'Choose a single YouTube video, Short or embed link.');
  }
  return { source: 'youtube', videoId };
}

export function parseSourceInput(value: unknown): SourceInput {
  if (isRecord(value) && 'source' in value) {
    if (value.source === 'drive') return parseDriveFileInput(value);
    if (value.source === 'youtube' && 'url' in value) {
      if (Object.keys(value).some(key => !['source', 'url'].includes(key)) || typeof value.url !== 'string') {
        throw new SourceError(400, 'invalid_source', 'Provide one YouTube video link or video ID.');
      }
      return parseYouTubeLink(value.url);
    }
    if (value.source !== 'youtube' || Object.keys(value).some(key => !['source', 'videoId'].includes(key)) || typeof value.videoId !== 'string' || !youtubeVideoId.test(value.videoId)) {
      throw new SourceError(400, 'invalid_source', 'Choose a supported video source with a valid video ID.');
    }
    return { source: 'youtube', videoId: value.videoId };
  }
  return parseDriveFileInput(value);
}

export function originalSourceUrl(value: unknown): string | null {
  try {
    const input = parseSourceInput(value);
    switch (input.source) {
      case 'youtube': return canonicalYouTubeUrl(input);
      case 'drive': {
        const url = new URL(`https://drive.google.com/file/d/${input.fileId}/view`);
        if (input.resourceKey) url.searchParams.set('resourcekey', input.resourceKey);
        return url.href;
      }
      default: return input satisfies never;
    }
  } catch {
    return null;
  }
}

export const sourceValidationDefaults = { total: 4, perAccount: 1 } as const;

export function readSourceValidationCapacity(env: Record<string, string | undefined>) {
  return {
    total: readPositiveInt(env, 'SOURCE_VALIDATION_MAX_ACTIVE', sourceValidationDefaults.total),
    perAccount: readPositiveInt(env, 'SOURCE_VALIDATION_MAX_PER_ACCOUNT', sourceValidationDefaults.perAccount),
  };
}

export function createSourceAccess(
  adapters: { drive?: SourceAdapter<DriveFileInput>; youtube?: SourceAdapter<YouTubeInput> },
  capacity = readSourceValidationCapacity(process.env),
) {
  const acquire = createCapacity(capacity.total, capacity.perAccount);
  function selected(input: SourceInput) {
    if (!adapters[input.source]) throw new SourceError(503, 'source_not_configured', 'This video source is awaiting setup.');
  }
  return {
    availability: { drive: { configured: Boolean(adapters.drive) }, youtube: { configured: Boolean(adapters.youtube) } },
    async validate(uid: string, input: SourceInput, limits?: SourceLimits, signal?: AbortSignal) {
      selected(input);
      signal?.throwIfAborted();
      switch (input.source) {
        case 'drive': return adapters.drive!.validate(uid, input, limits, signal);
        case 'youtube': {
          const release = acquire(uid);
          if (typeof release === 'number') throw new SourceError(release, 'source_validation_busy', 'Video validation is busy. Try again shortly.', 5);
          try { return await adapters.youtube!.validate(uid, input, limits, signal); }
          finally { release(); }
        }
        default: return input satisfies never;
      }
    },
    async download(uid: string, input: SourceInput, signal: AbortSignal, limits?: SourceLimits) {
      selected(input);
      switch (input.source) {
        case 'drive': return adapters.drive!.download(uid, input, signal, limits);
        case 'youtube': return adapters.youtube!.download(uid, input, signal, limits);
        default: return input satisfies never;
      }
    },
  };
}
export type SourceAccess = ReturnType<typeof createSourceAccess>;
