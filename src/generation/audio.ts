import { detectShots } from './face.js';
import { decodedMediaLimitsFromEnvironment } from '../projects/adapters.js';
import { acquireSourceScratch, SourceImportError } from '../projects/source.js';
import { isTransientStorageReadError } from '../storage/read.js';
import { createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Project } from '../projects/service.js';
import { acceptedSourceLimits, sourceAudioBytes } from '../access/source-limits.js';
import { allowedSourceFormats, runMediaTool } from '../shared/media-tool.js';
import { GenerationError } from './service.js';
import { traceWorkerAwait, workerTrace } from '../worker-trace.js';

export function rethrowScratchMediaError(
  error: unknown,
  signal: AbortSignal,
  { code, message, retryKilled = false }: { code: string; message: string; retryKilled?: boolean },
): never {
  if (error instanceof GenerationError) throw error;
  if (error instanceof SourceImportError) throw new GenerationError(503, error.code, 'Temporary media storage is unavailable.', error.retryable);
  const retryable = signal.aborted
    || (retryKilled && Boolean((error as { killed?: boolean })?.killed))
    || isTransientStorageReadError(error)
    || ['ENOSPC', 'EDQUOT'].includes(String((error as { code?: unknown })?.code));
  throw new GenerationError(502, code, message, retryable);
}
export async function verifyAudioExtractor(path: string) {
  try {
    const { stdout } = await runMediaTool(path, ['-version'], { timeout: 10_000 });
    if (!stdout.startsWith('ffmpeg version ')) throw new Error('Unexpected executable.');
  } catch { throw new Error('FFMPEG_PATH must point to a working ffmpeg executable.'); }
}
export async function stageSourceScratch(
  project: Project,
  readSource: (path: string) => Readable | Promise<Readable>,
  outputBytes: number,
  signal: AbortSignal,
  traceName: string,
  trace: Record<string, unknown>,
  localSource?: string,
) {
  if (!localSource && !project.storagePath) throw new GenerationError(502, 'audio_extraction_failed', 'Source media is unavailable.', false);
  const { maxSourceBytes } = acceptedSourceLimits(project);
  const scratch = await acquireSourceScratch(localSource ? 0 : maxSourceBytes, outputBytes);
  const source = localSource ?? scratch.sourcePath;
  try {
    let bytes = 0;
    if (localSource) {
      // Only the importer (after its complete media validation) or this claim's own staged download supplies this path.
      const details = await stat(localSource);
      bytes = details.size;
      if (!details.isFile() || bytes <= 0 || bytes > maxSourceBytes || (project.source?.bytes != null && bytes !== project.source.bytes)) throw new Error('Local source changed after validation.');
      signal.throwIfAborted();
    } else {
      await traceWorkerAwait(traceName, async () => pipeline(await readSource(project.storagePath!), new Transform({ transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        done(bytes > maxSourceBytes ? new Error('Source exceeds its bound.') : null, chunk);
      } }), createWriteStream(source, { flags: 'wx' }), { signal }), trace, false, 190_000);
      scratch.releaseSource();
    }
    return { directory: scratch.directory, source, bytes, cleanup: scratch.cleanup };
  } catch (error) {
    await scratch.cleanup();
    throw error;
  }
}

export function createAudioExtractor({ readSource, ffmpegPath }: { readSource: (path: string) => Readable; ffmpegPath: string }) {
  return async (project: Project, signal: AbortSignal, localSource?: string) => {
    if (!localSource && !project.storagePath) throw new GenerationError(409, 'source_not_ready', 'The source is no longer available.');
    const limits = acceptedSourceLimits(project);
    const maxAudioBytes = sourceAudioBytes(limits);
    let scratch: Awaited<ReturnType<typeof stageSourceScratch>> | undefined;
    try {
      scratch = await stageSourceScratch(project, readSource, maxAudioBytes, signal, 'audio.source-read', { projectId: project.id }, localSource);
      const audio = join(scratch.directory, 'audio.wav');
      await traceWorkerAwait('audio.extract', () => runMediaTool(ffmpegPath, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', allowedSourceFormats, '-i', scratch!.source, '-t', String(limits.maxSourceSeconds), '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', '-fs', String(maxAudioBytes), audio], { signal, timeout: 120_000 }), { projectId: project.id }, false, 130_000);
      const audioBytes = (await stat(audio)).size;
      if (audioBytes <= 0 || audioBytes > maxAudioBytes) throw new Error('Audio exceeds its bound.');
      workerTrace('audio.measured', { projectId: project.id, sourceBytes: scratch.bytes, audioBytes });
      const shots = await detectShots(scratch.source, scratch.directory, ffmpegPath, project.source?.durationSeconds ?? 0, decodedMediaLimitsFromEnvironment().maxPixels, signal);
      return { path: audio, cleanup: scratch.cleanup, ...(shots ? { shots } : {}) };
    } catch (error) {
      await scratch?.cleanup();
      rethrowScratchMediaError(error, signal, { code: signal.aborted ? 'generation_interrupted' : 'audio_extraction_failed', message: 'The source audio could not be prepared.', retryKilled: true });
    }
  };
}
