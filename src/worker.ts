import { createFirebaseIntakeWorker, createFirebaseGenerationWorker, createFirebaseGenerationCleanup } from './firebase.js';
import { readDriveConfig } from './sources/drive/config.js';
import { verifyVideoProbe } from './projects/adapters.js';
import { cleanupAbandonedSources } from './projects/source.js';
import { readGenerationConfig } from './generation/config.js';
import { verifyAudioExtractor } from './generation/audio.js';
import { runMediaTool } from './shared/media-tool.js';
import { runWorkerPass } from './worker-pass.js';
import { runWorkerLoop } from './worker-loop.js';
import { runWorkerStep } from './worker-step.js';
import { readYouTubeConfig } from './sources/config.js';
import { disposeStorageDeletions } from './storage/delete.js';
import { verifyYouTubeTools } from './sources/youtube.js';
import { assertEmulatorEnvironment } from './config.js';
import { workerEvent } from './worker-health.js';
import { verifyPinnedSkills } from './admin/skills.js';

assertEmulatorEnvironment(process.env);
const projectId = process.env.FIREBASE_PROJECT_ID?.trim();
const bucket = process.env.FIREBASE_STORAGE_BUCKET?.trim();
const probePath = process.env.FFPROBE_PATH?.trim();
const driveConfig = readDriveConfig(process.env);
if (!projectId || !bucket || !probePath) throw new Error('The worker requires Firebase project/bucket and FFPROBE_PATH.');
await verifyVideoProbe(probePath);
const youtubeConfig = readYouTubeConfig(process.env);
if (youtubeConfig) await verifyYouTubeTools(youtubeConfig);
const generationConfig = readGenerationConfig(process.env);
if (generationConfig) await verifyAudioExtractor(generationConfig.ffmpegPath);
// Starting the binary loads its shared libraries, so a host missing one fails here instead of after a paid design call.
if (generationConfig?.elements) await runMediaTool(generationConfig.elements.headlessShellPath, ['--version'], { timeout: 10_000 })
  .catch(() => { throw new Error('PRODUCER_HEADLESS_SHELL_PATH must point to a working chrome-headless-shell.'); });
if (generationConfig) await verifyPinnedSkills(generationConfig.anthropicKey);
const worker = createFirebaseIntakeWorker(projectId, driveConfig, bucket, probePath, youtubeConfig, process.env.FFMPEG_PATH?.trim(), generationConfig);
const generation = generationConfig ? createFirebaseGenerationWorker(projectId, generationConfig, bucket, probePath) : undefined;
const outputCleanup = createFirebaseGenerationCleanup(projectId, bucket);
const shutdown = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => shutdown.abort());
workerEvent('worker.started', { status: generation ? 'generation_enabled' : 'generation_disabled' });
let cleanupAt = 0;
let cleanupPending: Promise<void> | undefined;
try {
await runWorkerLoop(async () => {
  if (!cleanupPending && Date.now() >= cleanupAt) {
    cleanupAt = Date.now() + 60_000;
    // A single bounded cleanup pass runs alongside normal admission and delivery.
    cleanupPending = (async () => {
      await runWorkerStep('temporary-file cleanup', () => cleanupAbandonedSources(Date.now(), undefined, shutdown.signal)).catch(() => undefined);
      await runWorkerStep('source cleanup', () => worker.cleanup(shutdown.signal)).catch(() => undefined);
      await runWorkerStep('output cleanup', () => outputCleanup.cleanup(shutdown.signal)).catch(() => undefined);
    })()
      .finally(() => { cleanupPending = undefined; });
  }
  return runWorkerPass(worker, generation, shutdown.signal);
}, shutdown.signal);
} finally {
  await cleanupPending;
  await disposeStorageDeletions();
}
