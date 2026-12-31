import { createGenerationDefaultsService, createGenerationDefaultsStore } from './generation/controls.js';
import { resolveSourceLimits } from './access/source-limits.js';
import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { readStorageFile } from './storage/read.js';
import { boundedStorageBucket } from './storage/delete.js';
import { AuthenticationError, type Dependencies } from './http/app.js';
import { firestoreOperations } from './http/operations.js';
import { createDriveService } from './sources/drive/service.js';
import { createDriveCodec } from './sources/drive/tokens.js';
import { createDriveFilesGoogle, createDriveOAuth } from './sources/drive/google.js';
import type { DriveConfig } from './sources/drive/config.js';
import { createFirebaseDriveStore } from './sources/drive/firestore.js';
import { createDriveFileService } from './sources/drive/files.js';
import { createProjectService, matchesImportReceipt } from './projects/service.js';
import { createProjectStore } from './projects/firestore.js';
import { createIntakeWorker } from './projects/worker.js';
import { createSourceImporter, SourceImportError } from './projects/source.js';
import { createPosterFrame, createSourceStorage, createSourcePreparer } from './projects/adapters.js';
import { createDriveSourceAccess } from './sources/drive/adapter.js';
import { createGenerationStore } from './generation/firestore.js';
import { createGenerationService, generationFeatures, GenerationError } from './generation/service.js';
import { createGenerationProviders } from './generation/providers.js';
import { createGenerationWorker } from './generation/worker.js';
import { createAudioExtractor } from './generation/audio.js';
import { anthropicDefaults, type GenerationConfig } from './generation/config.js';
import { createEditSource, createVideoRenderer } from './generation/video.js';
import { createVideoElements } from './generation/elements/design.js';
import { createCarouselRenderer } from './generation/carousel.js';
import { createOutputStorage } from './generation/assets.js';
import { createSourceAccess, SourceError } from './sources/source.js';
import { createYouTubeSource, type YouTubeConfig } from './sources/youtube.js';
import { createBrandService } from './brand/service.js';
import { createBrandStore } from './brand/firestore.js';
import { createLifecycleStore } from './access/lifecycle-firestore.js';
import { resolveAccess } from './access/lifecycle.js';
import { createTrialAbuseStore, trialSubjectKey } from './access/trial-abuse.js';
import { safeWorkerCode, workerEvent } from './worker-health.js';

function createDriveContext(store: Pick<ReturnType<typeof createFirebaseDriveStore>, 'read'>, driveConfig: DriveConfig) {
  const codec = createDriveCodec(driveConfig.encryptionKey);
  const google = createDriveFilesGoogle(driveConfig);
  return { store, codec, google, files: createDriveFileService({ store, codec, google }) };
}

function createFirebaseSources(driveStore: Pick<ReturnType<typeof createFirebaseDriveStore>, 'read'> | undefined, driveConfig?: DriveConfig, youtubeConfig?: YouTubeConfig, drive = driveConfig && driveStore ? createDriveContext(driveStore, driveConfig) : undefined) {
  return createSourceAccess({
    ...(youtubeConfig ? { youtube: createYouTubeSource(youtubeConfig) } : {}),
    ...(drive ? { drive: {
      validate: drive.files.validate,
      ...createDriveSourceAccess(drive),
    } } : {}),
  });
}

function namedApp(projectId: string, name = 'riflo-worker') {
  const existing = getApps().find(app => app.name === name);
  if (existing) {
    if (existing.options.projectId && existing.options.projectId !== projectId) {
      throw new Error(`Firebase app "${name}" is already initialized for project ${existing.options.projectId}.`);
    }
    return existing;
  }
  return initializeApp({ projectId, credential: applicationDefault() }, name);
}

export function createFirebaseDependencies(projectId: string, driveConfig?: DriveConfig, storageBucket?: string, generationConfig?: GenerationConfig, youtubeConfig?: YouTubeConfig, trialEnabled = false, trialAbuseKey?: Buffer, now: () => number = Date.now): Dependencies {
  const generationConfigured = Boolean(generationConfig && storageBucket);
  const storageEmulated = Boolean(process.env.FIREBASE_STORAGE_EMULATOR_HOST?.trim() || process.env.STORAGE_EMULATOR_HOST?.trim());
  const requireStorageBucket = () => {
    if (!storageBucket) throw new SourceError(503, 'intake_not_configured', 'Video storage is awaiting setup.');
  };
  const sourceAvailability = { drive: { configured: Boolean(driveConfig) }, youtube: { configured: Boolean(youtubeConfig) } };
  let services: {
    auth: ReturnType<typeof getAuth>;
    db: ReturnType<typeof getFirestore>;
    driveStore: ReturnType<typeof createFirebaseDriveStore>;
    drive: ReturnType<typeof createDriveService> | undefined;
    driveFiles: ReturnType<typeof createDriveFileService> | undefined;
    sources: ReturnType<typeof createSourceAccess>;
    lifecycleStore: ReturnType<typeof createLifecycleStore>;
    trialAbuseStore: ReturnType<typeof createTrialAbuseStore>;
    projectStore: ReturnType<typeof createProjectStore>;
    outputStorage: ReturnType<typeof createOutputStorage> | undefined;
    generationDefaults: ReturnType<typeof createGenerationDefaultsService>;
    brand: ReturnType<typeof createBrandService>;
    operations: ReturnType<typeof firestoreOperations>;
    generation: ReturnType<typeof createGenerationService>;
    projects: ReturnType<typeof createProjectService>;
  } | undefined;

  // Public health checks do not need credentials or a database connection.
  function firebase() {
    if (!services) {
      const app = namedApp(projectId, 'riflo-backend');
      const auth = getAuth(app);
      const db = getFirestore(app);
      const driveStore = createFirebaseDriveStore(db);
      const driveContext = driveConfig ? createDriveContext(driveStore, driveConfig) : undefined;
      const drive = driveConfig && driveContext ? createDriveService({
        store: driveStore,
        oauth: createDriveOAuth(driveConfig),
        codec: driveContext.codec,
      }) : undefined;
      const driveFiles = driveContext?.files;
      const sources = createFirebaseSources(driveStore, driveConfig, youtubeConfig, driveContext);
      const lifecycleStore = createLifecycleStore(db);
      const trialAbuseStore = createTrialAbuseStore(db, trialAbuseKey);
      const projectStore = createProjectStore(db, { trialEnabled });
      const outputStorage = storageBucket ? createOutputStorage(app, storageBucket) : undefined;
      const generationDefaults = createGenerationDefaultsService(createGenerationDefaultsStore(db));
      const brand = createBrandService(createBrandStore(db));
      const operations = firestoreOperations(db);
      const generation = createGenerationService({
        readDefaults: uid => generationDefaults.get(uid),
        readBrand: uid => brand.get(uid),
        store: createGenerationStore(db, outputStorage, { trialEnabled }),
        processingConfigured: generationConfigured,
        now,
      });
      const projects = createProjectService({
        store: projectStore,
        now,
        beforeValidateSource: async (uid, input, identity) => {
          if (identity && identity.uid !== uid) throw new AuthenticationError();
          requireStorageBucket();
          const source = 'source' in input ? input.source : 'drive';
          if (!sources.availability[source].configured) throw new SourceError(503, 'source_not_configured', 'This video source is awaiting setup.');
          const at = now();
          if (!trialEnabled && resolveAccess(await lifecycleStore.get(uid), at).lifecycle?.trial.state === 'eligible') return;
          await trialAbuseStore.prepare(identity ?? { uid }, at, { countCommand: true });
        },
        ...(trialEnabled ? { startTrial: async (uid, at, _input, identity) => {
          const raw = await lifecycleStore.get(uid);
          // Legacy/manual and paid accounts never acquire an automatic trial.
          if (resolveAccess(raw, at).lifecycle?.trial.state === 'eligible') await lifecycleStore.startTrial(uid, at, trialSubjectKey(identity ?? { uid }, trialAbuseKey));
        } } : {}),
        validateSource: async (uid, input, signal) => {
          requireStorageBucket();
          return sources.validate(uid, input, resolveSourceLimits(await lifecycleStore.get(uid), now()), signal);
        },
      });
      services = { auth, db, driveStore, drive, driveFiles, sources, lifecycleStore, trialAbuseStore, projectStore, outputStorage, generationDefaults, brand, operations, generation, projects };
    }
    return services;
  }

  return {
    get generationDefaults() { return firebase().generationDefaults; },
    get brand() { return firebase().brand; },
    get operations() { return firebase().operations; },
    trialEnabled,
    now,
    async prepareTrialWork(identity, sourceIntake) {
      const { projectStore, trialAbuseStore } = firebase();
      const at = now();
      if (sourceIntake) await projectStore.preflight?.(identity.uid, at);
      await trialAbuseStore.prepare(identity, at, { countCommand: !sourceIntake });
    },
    sourceAvailability,
    sourceValidation: (uid, input, limits, signal) => firebase().sources.validate(uid, input, limits, signal),
    intakeConfigured: Boolean(storageBucket && (driveConfig || youtubeConfig)),
    implementedFeatures: generationConfigured ? generationFeatures : [],
    generationConfigured,
    get generation() { return firebase().generation; },
    ...(storageBucket ? {
      readThumbnail: (...args) => firebase().outputStorage!.read(...args),
      ...(storageEmulated
        ? { readOutputAsset: (...args) => firebase().outputStorage!.read(...args) }
        : { signOutputAsset: (...args) => firebase().outputStorage!.signDownload(...args) }),
    } : {}),
    get projects() { return firebase().projects; },
    ...(driveConfig ? {
      get drive() { return firebase().drive; },
      get driveFiles() { return firebase().driveFiles; },
    } : {}),
    driveSecureCookie: driveConfig?.secureCookie,
    async verifyToken(token) {
      try {
        return await firebase().auth.verifyIdToken(token, true);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code && ['auth/argument-error', 'auth/invalid-id-token', 'auth/id-token-expired', 'auth/id-token-revoked', 'auth/user-disabled', 'auth/user-not-found'].includes(code)) throw new AuthenticationError();
        throw error;
      }
    },
    async loadGrant(uid) {
      return firebase().lifecycleStore.get(uid);
    },
    onError(error) {
      // Provider error messages can contain credentials or private response details.
      workerEvent('http.request_failed', { code: safeWorkerCode(error) }, 'error');
    },
  };
}

export function createFirebaseIntakeWorker(projectId: string, driveConfig: DriveConfig | undefined, bucket: string, probePath: string, youtubeConfig?: YouTubeConfig, ffmpegPath = youtubeConfig?.ffmpegPath, generationConfig?: GenerationConfig, now: () => number = Date.now) {
  const app = namedApp(projectId);
  const db = getFirestore(app);
  const storage = createSourceStorage(app, bucket);
  const driveStore = driveConfig ? createFirebaseDriveStore(db) : undefined;
  const files = createFirebaseSources(driveStore, driveConfig, youtubeConfig);
  const store = createProjectStore(db);
  const generationStore = createGenerationStore(db);
  const sourceBucket = boundedStorageBucket(app, bucket);
  const unavailable = async (): Promise<never> => { throw new GenerationError(503, 'transcription_configuration_failed', 'Transcript preparation is not configured.'); };
  const transcription = createGenerationWorker({
    store: generationStore,
    now,
    providers: generationConfig ? createGenerationProviders({ config: generationConfig, readBrand: createBrandService(createBrandStore(db)).get, audio: createAudioExtractor({ ffmpegPath: generationConfig.ffmpegPath, readSource: path => readStorageFile(sourceBucket, path) }) }) : { transcribe: unavailable, generate: unavailable },
    ...(generationConfig ? { stageTimeoutMilliseconds: generationConfig.stageTimeoutMilliseconds } : {}),
  });
  return { ...createIntakeWorker({
    store,
    now,
    importSource: createSourceImporter({
      files, storage, prepare: createSourcePreparer(probePath, ffmpegPath), ...(ffmpegPath ? { poster: createPosterFrame(ffmpegPath) } : {}),
      async transcribe(claim, result, signal, localSource) {
        if (!claim.project.preparation || claim.project.importIntent === 'source_restore') return;
        const generationClaim = await generationStore.claimImport!(claim, result, now());
        if (generationClaim) await transcription.runClaim(generationClaim, signal, localSource);
      },
      async checkpoint(claim, result) {
        try {
          if (await store.checkpointSource!(claim, result, now())) return;
        } catch (error) {
          // A lost reply may hide a committed receipt. Never delete its source.
          const current = await store.get(claim.project.uid, claim.project.id);
          if (matchesImportReceipt(current?.importUpload, claim.project.importOperationId, result)) return;
          throw error;
        }
        throw new SourceImportError('stale_import', true, result.bytes);
      },
    }),
    deleteSource: (path) => storage.remove(path),
  }), sources: files.availability };
}

export function createFirebaseGenerationCleanup(projectId: string, bucketName: string, now: () => number = Date.now) {
  const app = namedApp(projectId);
  const store = createGenerationStore(getFirestore(app), createOutputStorage(app, bucketName));
  return { cleanup: (signal?: AbortSignal) => store.cleanup(now(), signal) };
}

export function createFirebaseGenerationWorker(projectId: string, config: GenerationConfig, bucketName: string, ffprobePath: string, now: () => number = Date.now) {
  const app = namedApp(projectId);
  const bucket = boundedStorageBucket(app, bucketName);
  const assets = createOutputStorage(app, bucketName);
  const db = getFirestore(app);
  return createGenerationWorker({
    store: createGenerationStore(db, assets),
    now,
    renderCarousel: createCarouselRenderer({ storage: assets }),
    renderVideo: createVideoRenderer({ storage: assets, readSource: (path) => readStorageFile(bucket, path), ffmpegPath: config.ffmpegPath, ffprobePath, elements: createVideoElements(config, ffprobePath) }),
    stageSource: createEditSource({ readSource: (path) => readStorageFile(bucket, path), ffmpegPath: config.ffmpegPath, ffprobePath }),
    deleteAsset: (path) => assets.remove(path),
    providers: createGenerationProviders({
      config,
      readBrand: createBrandService(createBrandStore(db)).get,
      audio: createAudioExtractor({ ffmpegPath: config.ffmpegPath, readSource: (path) => readStorageFile(bucket, path) }),
    }),
    stageTimeoutMilliseconds: config.stageTimeoutMilliseconds,
    renderTimeoutMilliseconds: {
      carousels: anthropicDefaults.carouselRenderTimeoutMilliseconds,
      short_videos: config.videoRenderTimeoutMilliseconds ?? anthropicDefaults.videoRenderTimeoutMilliseconds,
    },
  });
}
