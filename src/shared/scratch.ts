import { rm } from 'node:fs/promises';
import { safeWorkerCode, workerEvent } from '../worker-health.js';

const nonRetryableHttpCodes = new Set([
  'source_not_configured', 'intake_not_configured', 'youtube_not_configured', 'transcription_configuration_failed',
  'carousel_not_configured', 'video_not_configured', 'drive_not_configured', 'generation_not_configured',
]);
export const isRetryableHttpStatus = (status: number, code?: string) => (!code || !nonRetryableHttpCodes.has(code)) && (status === 429 || status >= 500);

export class SourceImportError extends Error {
  constructor(public code: string, public retryable: boolean, public bytes = 0) { super(code); }
}

export const scratchPrefix = 'riflo-source-';
export const abandonedScratchMaxAgeMilliseconds = 3_600_000;

export async function cleanupScratchDirectory(directory: string, remove = rm) {
  try { await remove(directory, { recursive: true, force: true }); }
  catch (error) {
    // Cleanup must never replace a committed upload result or the original failure.
    workerEvent('source.scratch_cleanup_failed', { code: safeWorkerCode(error) }, 'warn');
  }
}
