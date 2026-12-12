import { isAbsolute } from 'node:path';
import type { YouTubeConfig } from './youtube.js';

export function readYouTubeConfig(env: NodeJS.ProcessEnv): YouTubeConfig | undefined {
  const executable = env.YT_DLP_PATH?.trim();
  if (!executable) return undefined;
  const ffmpegPath = env.FFMPEG_PATH?.trim();
  if (!isAbsolute(executable) || !ffmpegPath || !isAbsolute(ffmpegPath)) {
    throw new Error('YouTube requires absolute YT_DLP_PATH and FFMPEG_PATH settings.');
  }
  return { executable, nodePath: process.execPath, ffmpegPath };
}
