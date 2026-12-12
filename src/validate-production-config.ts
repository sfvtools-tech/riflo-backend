import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hasEmulatorHost, readPositiveInt, readStreamConfig, readTrialAbuseKey, readTrialConfig } from './config.js';
import { readGenerationConfig } from './generation/config.js';
import { decodedMediaLimitsFromEnvironment } from './projects/adapters.js';
import { readDriveConfig } from './sources/drive/config.js';
import { readYouTubeConfig } from './sources/config.js';
import { readSourceValidationCapacity } from './sources/source.js';
import { withCors } from './http/cors.js';

// Deployment runs this without starting services or contacting providers.
export function validateProductionConfig(env: NodeJS.ProcessEnv): void {
  for (const name of ['FIREBASE_PROJECT_ID', 'FIREBASE_STORAGE_BUCKET', 'CORS_ALLOWED_ORIGINS', 'FFMPEG_PATH', 'FFPROBE_PATH']) {
    if (!env[name]?.trim()) throw new Error(`${name} is required.`);
  }
  if (!isAbsolute(env.FFMPEG_PATH!.trim()) || !isAbsolute(env.FFPROBE_PATH!.trim())) {
    throw new Error('FFMPEG_PATH and FFPROBE_PATH must be absolute paths.');
  }
  if (env.NODE_ENV !== 'production' || hasEmulatorHost(env)) {
    throw new Error('Production environment is required.');
  }
  if (!readGenerationConfig(env)) throw new Error('Production requires generation provider keys.');
  readDriveConfig(env);
  readYouTubeConfig(env);
  const abuseKey = readTrialAbuseKey(env);
  if (readTrialConfig(env) && !abuseKey) throw new Error('Trial intake requires an abuse key.');
  withCors(() => undefined, env.CORS_ALLOWED_ORIGINS);
  readStreamConfig(env);
  readPositiveInt(env, 'PORT', 4310, 65535);
  decodedMediaLimitsFromEnvironment(env);
  readSourceValidationCapacity(env);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    validateProductionConfig(process.env);
  } catch (error) {
    console.error('Production configuration validation failed:', error instanceof Error ? error.message : 'Unknown error');
    process.exitCode = 1;
  }
}
