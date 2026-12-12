import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { cleanupScratchDirectory, scratchPrefix } from '../shared/scratch.js';
import type { SourceDownload } from './source.js';

export type SourceProcessErrorCode =
  | 'source_process_configuration'
  | 'source_process_interrupted'
  | 'source_process_output_limit'
  | 'source_process_failed'
  | 'source_process_unavailable'
  | 'source_process_timeout';

export class SourceProcessError extends Error {
  constructor(public code: SourceProcessErrorCode, public reason: 'unavailable' | 'restricted' | 'challenge' | 'unsupported' | 'too_large' | null = null) { super(code); }
}

export const spawnErrorCode = (error: NodeJS.ErrnoException): SourceProcessErrorCode =>
  error.code === 'ENOENT' || error.code === 'EACCES' ? 'source_process_unavailable' : 'source_process_failed';
export type SourceProcessOptions = {
  executable: string; args: string[]; nodePath: string; ffmpegPath: string;
  signal?: AbortSignal; timeoutMilliseconds: number; maxOutputBytes?: number;
};

export async function startSourceProcess(options: SourceProcessOptions): Promise<SourceDownload> {
  if (process.platform === 'win32' || ![options.executable, options.nodePath, options.ffmpegPath].every(isAbsolute) || !Number.isSafeInteger(options.timeoutMilliseconds) || options.timeoutMilliseconds <= 0 || (options.maxOutputBytes !== undefined && (!Number.isSafeInteger(options.maxOutputBytes) || options.maxOutputBytes <= 0))) {
    throw new SourceProcessError('source_process_configuration');
  }
  options.signal?.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), `${scratchPrefix}tool-`));
  let child: ChildProcessByStdio<null, Readable, Readable>;
  try {
    child = spawn(options.executable, options.args, {
      cwd: directory, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: [...new Set([dirname(options.nodePath), dirname(options.ffmpegPath), '/usr/bin', '/bin'])].join(':'),
        HOME: directory, TMPDIR: directory, LANG: 'C.UTF-8', TZ: 'UTC', PYTHONSAFEPATH: '1',
      },
    });
  } catch {
    await cleanupScratchDirectory(directory);
    throw new SourceProcessError('source_process_configuration');
  }
  let failure: SourceProcessError | undefined;
  let closed = false;
  let stderr = '';
  let stderrBytes = 0;
  let outputBytes = 0;
  let force: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let resolveFinished!: () => void;
  let rejectFinished!: (error: Error) => void;
  const finished = new Promise<void>((resolve, reject) => { resolveFinished = resolve; rejectFinished = reject; });
  void finished.catch(() => undefined);
  function kill(signal: NodeJS.Signals) {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); } catch { /* The group may already have exited. */ }
  }
  const stop = (error: SourceProcessError) => {
    failure ??= error;
    kill('SIGTERM');
    force ??= setTimeout(() => kill('SIGKILL'), 500);
  };
  const abort = () => stop(new SourceProcessError('source_process_interrupted'));
  const output = new Transform({ transform(chunk: Buffer, _encoding, done) {
    outputBytes += chunk.length;
    if (options.maxOutputBytes !== undefined && outputBytes > options.maxOutputBytes) {
      const error = new SourceProcessError('source_process_output_limit');
      stop(error); done(error); return;
    }
    done(null, chunk);
  } });
  child.stdout.pipe(output);
  child.stdout.on('error', () => stop(new SourceProcessError('source_process_failed')));
  child.stderr.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.length;
    if (stderrBytes > 64 * 1024) { stop(new SourceProcessError('source_process_output_limit')); return; }
    stderr += chunk.toString('utf8');
  });
  child.on('error', (error: NodeJS.ErrnoException) => { failure ??= new SourceProcessError(spawnErrorCode(error)); });
  child.on('close', (code) => {
    closed = true;
    clearTimeout(deadline); clearTimeout(force);
    options.signal?.removeEventListener('abort', abort);
    if (!failure && code !== 0) {
      if (/No supported JavaScript runtime|No usable challenge solver.*script|challenge solver script distribution.*(?:missing|not installed)/i.test(stderr)) {
        failure = new SourceProcessError('source_process_configuration');
      } else {
        const errorLine = stderr.match(/^ERROR:.*$/gm)?.at(-1) ?? '';
        const reason = !errorLine || /HTTP Error (?:429|5\d\d)/i.test(errorLine) ? null
          : /File is larger|max-filesize/i.test(errorLine) ? 'too_large'
          : /requested format is not available/i.test(errorLine) ? 'unsupported'
          : /bot|captcha|challenge/i.test(errorLine) ? 'challenge'
          : /sign.?in|age.restrict|members.only|premium|login|required authentication/i.test(errorLine) ? 'restricted'
          : /private video|video (?:is )?unavailable|not available|removed/i.test(errorLine) ? 'unavailable' : null;
        failure = new SourceProcessError('source_process_failed', reason);
      }
    } else if (!failure && outputBytes === 0 && /File is larger|max-filesize/i.test(stderr)) {
      failure = new SourceProcessError('source_process_failed', 'too_large');
    }
    if (failure) rejectFinished(failure); else resolveFinished();
  });
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  deadline = setTimeout(() => stop(new SourceProcessError('source_process_timeout')), options.timeoutMilliseconds);
  let cleaning: Promise<void> | undefined;
  return {
    body: Readable.toWeb(output) as ReadableStream<Uint8Array>, finished,
    cleanup() {
      return cleaning ??= (async () => {
        if (!closed) stop(new SourceProcessError('source_process_interrupted'));
        let wait: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([finished.catch(() => undefined), new Promise<void>(resolve => { wait = setTimeout(resolve, 1500); })]);
        clearTimeout(wait); clearTimeout(deadline);
        // Descendants can outlive their parent; terminate the group before deleting scratch files.
        kill('SIGKILL'); clearTimeout(force);
        child.stdout.unpipe(output); child.stdout.destroy(); child.stderr.destroy(); output.destroy();
        options.signal?.removeEventListener('abort', abort);
        await cleanupScratchDirectory(directory);
      })();
    },
  };
}
