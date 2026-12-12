import { execFile, type ExecFileOptions } from 'node:child_process';
import { promisify } from 'node:util';

const executeFile = promisify(execFile);

export const allowedSourceFormats = 'mov,matroska,webm,avi,mpegts,mpeg,ogg,flv,asf';

export async function runMediaTool(file: string, args: string[], options: ExecFileOptions = {}) {
  const execution = executeFile(file, args, { maxBuffer: 64 * 1024, windowsHide: true, killSignal: 'SIGKILL', ...options, encoding: 'utf8' });
  const closed = new Promise<void>(resolve => execution.child.once('close', () => resolve()));
  try {
    return await execution;
  } catch (error) {
    // Abort can reject before exit, and execFile may send SIGTERM on this path.
    try { execution.child.kill('SIGKILL'); } catch { /* Preserve the original process failure. */ }
    throw error;
  } finally {
    await closed;
  }
}
