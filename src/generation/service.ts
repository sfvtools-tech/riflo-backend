import { HttpError, isRecord, isStableId, markIdempotencyNotCommitted } from '../shared/id.js';
import { builtinControls, type ControlsAvailability, controlsBodyLimit, controlChoices, parseGenerationControls, readGenerationDefaults, resolveGenerationControls, type ControlsContext, type ControlsSnapshot, type GenerationControls, type GenerationDefaultsService } from './controls.js';
import { focusMaxCharacters, shortVideoLimits, type CaptionStyleName, type cameraMoves, type cutReasons, type moveCurves } from './config.js';
import { parseBrandRequest, resolveGenerationBrand, type BrandRequest, type GenerationBrand, type GenerationBrandContext } from '../brand/generation.js';
import { brandBodyLimit, type BrandProfile, type BrandService } from '../brand/service.js';
import { traceWorkerAwait, workerTrace } from '../worker-trace.js';
import type { CreditAccounting, CreditCharge } from '../access/accounting.js';
import type { resolveAccess } from '../access/lifecycle.js';
import { generationBatchLimits } from '../access/policy.js';
import type { Project, JobClaim, ImportResult } from '../projects/service.js';
import type { ValidationIssue, LengthViolation } from './diagnostics.js';
import type { RetentionOrigin, RetentionPolicy } from './retention.js';

const shortTextFeatures = ['x_posts', 'linkedin_posts'] as const;
export const generationFeatures = [...shortTextFeatures, 'blogs', 'newsletters', 'carousels', 'short_videos'] as const;
// Reserve the profile plus the generation envelope, even when JSON strings use Unicode escapes.
export const generationBodyLimit = controlsBodyLimit + brandBodyLimit + JSON.stringify({ outputs: generationBatchLimits, brand: { mode: 'saved', overrides: {} } }).length * 6;
export type GenerationFeature = typeof generationFeatures[number];
export type Selection = Record<typeof shortTextFeatures[number], number> & Partial<Record<'blogs' | 'newsletters' | 'carousels' | 'short_videos', number>>;
export type LongFormContent = { status: 'ok' | 'insufficient_source'; title: string; bodyMarkdown: string } | { status: 'ok' | 'insufficient_source'; subject: string; previewText: string; bodyMarkdown: string };
export type CarouselContent = { status: 'ok' | 'insufficient_source'; slides: Array<{ title: string; body: string }> };
export type ShortVideoSegment = { startSeconds: number; endSeconds: number };
export type ShortVideoEdit = {
  captionStyle?: CaptionStyleName;
  cuts: Array<{ from: number; to: number; reason: (typeof cutReasons)[number] }>;
  phrases: Array<{ from: number; to: number; keyword: number }>;
  punchIns: Array<{ from: number; to: number; move: (typeof cameraMoves)[number]; scale: number; curve: (typeof moveCurves)[number] }>;
  layouts?: Array<{ from: number; to: number; layout: 'single' | 'wide' }>;
};
export type ShortVideoContent = { status: 'ok' | 'insufficient_source'; segments: ShortVideoSegment[]; edit?: ShortVideoEdit };
export type LegacyShortVideoContent = { status: 'ok' | 'insufficient_source'; startSeconds: number | null; endSeconds: number | null };
export type OutputAsset = { id: string; storagePath: string; contentType: 'image/png' | 'video/mp4'; durationSeconds?: number; bytes: number; width: number; height: number };
export type XThreadContent = { status: 'ok'; kind: 'thread'; posts: string[]; numbering: 'include' | 'exclude' };
export type GenerationValue = string | XThreadContent | LongFormContent | CarouselContent | ShortVideoContent | LegacyShortVideoContent;
export type SuggestedMoment = {
  id: string;
  title: string;
  hook: string;
  payoff: string;
  summary: string;
  startSeconds: number;
  endSeconds: number;
};
export type Shot = { start: number; end: number; face: { cx: number; cy: number; width: number; height: number } | null; face2?: { cx: number; cy: number; width: number; height: number } };
/** Stills of the source for the edit turn, at source times in seconds, and the source picture size. */
export type EditFrames = { width: number; height: number; frames: Array<{ seconds: number; data: Buffer }> };
export type Transcript = { text: string; words: Array<{ text: string; start: number; end: number }>; moments?: SuggestedMoment[]; shots?: Shot[] };
export type GenerationUsage = {
  inputTokens: number | null; outputTokens: number | null; nonCachedInputTokens: number | null;
  cacheReadTokens: number | null; cacheWriteTokens: number | null; seconds: number | null;
  // Code-execution containers started (skills run in one; retries reuse it). Billed at a 5-minute minimum after Anthropic's free monthly hours, so not priced yet.
  containers?: number;
  textCalls?: Array<{
    purpose: 'create' | 'length_repair' | 'edit' | 'critique'; model: string; promptVersion: string;
    elapsedMilliseconds: number; usage: GenerationUsage;
  }>;
};
export const unknownUsage = (): GenerationUsage => ({ inputTokens: null, outputTokens: null, nonCachedInputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, seconds: null });
export type RateSnapshot = { model: string; inputMicrosPerMillion: number | null; outputMicrosPerMillion: number | null; cacheReadMicrosPerMillion: number | null; cacheWriteMicrosPerMillion: number | null; transcriptionMicrosPerMinute: number | null };
export type ProviderRequest = { lengthCorrection?: { usage: GenerationUsage };  provider: string; model: string; rates: RateSnapshot | null; promptVersion?: string | null };
export type AttemptResult<T> = { value: T; focus?: string; usage: GenerationUsage; provider: string; model: string; promptVersion: string | null; rates: RateSnapshot | null; assets?: OutputAsset[] };
export type SavedPlan = Omit<AttemptResult<GenerationValue>, 'assets'>;
export type Slot = { plan?: SavedPlan; preDispatchReleases?: number; lengthCorrectionStarted?: boolean;  deliveredCredits?: number; deliveredPosts?: number; maxCredits?: number; charge?: CreditCharge; id: string; feature: GenerationFeature; ordinal: number; status: 'pending' | 'ready' | 'failed'; attempts: number; errorCode: string | null };
export type TranscriptionStage = 'preparing_audio' | 'transcribing';
export type GenerationBatch = {
  transcriptionStage?: TranscriptionStage;
  retentionOrigin?: RetentionOrigin;
  snapshotRetention?: RetentionPolicy;
  snapshotExpiresAt?: number;
  snapshotCleanupAt?: number | null;
  accounting?: CreditAccounting;
  intent?: 'transcription_retry' | 'import_transcription';
  importSource?: { operationId: string; result: ImportResult };
  id?: string; uid: string; projectId: string; status: 'queued' | 'transcribing' | 'generating' | 'completed' | 'partial' | 'failed';
  selection: Selection; slots: Slot[]; createdAt: number; updatedAt: number; deadline: number; period: string;
  brand?: GenerationBrand;
  controls?: ControlsSnapshot;
  transcriptionPreDispatchReleases?: number;
  transcriptionAttempts: number; transcriptReady: boolean; errorCode: string | null;
  transcriptionFailure?: { code: string; retryable: boolean; sourceRejectedVersion?: number } | null;
};
export const isActiveBatch = (batch: Pick<GenerationBatch, 'status'> | null | undefined) => Boolean(batch && ['queued', 'transcribing', 'generating'].includes(batch.status));
type PublicGenerationBatch = {
  transcriptReady: boolean;
  transcriptionStage?: TranscriptionStage;
  id: string;
  intent?: GenerationBatch['intent'];
  status: GenerationBatch['status'];
  slots: Array<Pick<Slot, 'id' | 'feature' | 'status' | 'errorCode'> & { credits?: number; maxCredits?: number; deliveredPosts?: number }>;
  errorCode: string | null;
  brand?: Pick<GenerationBrand, 'status' | 'writingStatus' | 'visualStatus'>;
  controls?: ControlsSnapshot;
};
export type GeneratedOutput = { focus?: string; credits?: number; deliveredPosts?: number; requestedMaxPosts?: number; id: string; feature: GenerationFeature; text: string; createdAt: number; expiresAt: number; contentFingerprint?: string; retention?: RetentionPolicy; retentionMode?: 'fixed' | 'while_paid'; model: string; promptVersion: string | null; data?: XThreadContent | LongFormContent | CarouselContent | ShortVideoContent | LegacyShortVideoContent; assets?: OutputAsset[] };
type ImportOwner = { workerId: string; attempt: number; operationId: string };
export type GenerationClaim = { importOwner?: ImportOwner; project: Project; batch: GenerationBatch; workerId: string; claimId: string; stage: 'transcribe' | 'generate'; slot: Slot | null; attempt: number; startedAt: number; leaseUntil: number; transcriptExpiresAt?: number | null };
export type GenerationProviders = {
  transcribe: (project: Project, signal: AbortSignal, onRequest: (metadata: ProviderRequest) => Promise<void>, localSource?: string) => Promise<AttemptResult<Transcript>>;
  extractMoments?: (transcript: Transcript, actualDurationSeconds: number, signal: AbortSignal, onRequest?: (metadata: ProviderRequest) => Promise<boolean> | boolean) => Promise<AttemptResult<SuggestedMoment[]> | null>;
  generate: (transcript: Transcript, slot: Slot, selection: Selection, signal: AbortSignal, onRequest: (metadata: ProviderRequest) => Promise<void>, options: { controls?: ControlsSnapshot; actualDurationSeconds?: number; brand?: GenerationBrand | BrandProfile; previousOutputs?: readonly GeneratedOutput[]; deadline: number; frames?: (segments: ShortVideoSegment[], signal: AbortSignal) => Promise<EditFrames> }) => Promise<AttemptResult<GenerationValue>>;
};
export type GenerationAvailability = {
  controls?: ControlsAvailability;
  lifecycle?: ReturnType<typeof resolveAccess>['lifecycle'];
  access: { active: boolean; reason: string; expiresAt: string | null };
  sourceAvailable: boolean; transcriptAvailable: boolean; sourceExpiresAt: string | null; transcriptExpiresAt: string | null;
  transcriptRetentionMode?: 'fixed' | 'while_paid';
  moments?: SuggestedMoment[];
  credits?: { remaining: number; costs: Record<GenerationFeature, number> };
  activeBatch: boolean; outputs: Record<GenerationFeature, { available: boolean; reason: string }>;
  transcription?: { status: 'ready' | 'processing' | 'failed' | 'not_started' | 'unavailable'; retryAvailable: boolean; reason: string; errorCode?: string | null };
};
export function applyGenerationConfiguration(availability: GenerationAvailability, { configured = true, implementedFeatures }: { configured?: boolean; implementedFeatures?: readonly GenerationFeature[] }) {
  if (configured && implementedFeatures === undefined) return availability;
  for (const [feature, output] of Object.entries(availability.outputs)) {
    if (!output.available) continue;
    const reason = !configured ? 'generation_not_configured'
      : implementedFeatures && !implementedFeatures.includes(feature as GenerationFeature) ? 'feature_not_implemented' : 'available';
    Object.assign(output, { available: reason === 'available', reason });
  }
  if (!configured && availability.transcription?.retryAvailable) Object.assign(availability.transcription, { retryAvailable: false, reason: 'generation_not_configured' });
  return availability;
}
export const generationJobId = (projectId: string, batchId?: string) => !batchId || batchId === 'batch' ? projectId : `${projectId}-${batchId}`;
export const generationEventId = (projectId: string, batchId: string | undefined, stage: GenerationClaim['stage'] | 'moments', slotId: string | null, attempt: number) => `${generationJobId(projectId, batchId)}-${stage}-${slotId ?? 'shared'}-${attempt}`;
export type UsageEventStatus = 'running' | 'succeeded' | 'failed' | 'discarded' | 'interrupted' | 'cancelled';
export type MomentsEventOutcome = {
  status: 'succeeded' | 'failed';
  errorCode: string | null;
  usage: GenerationUsage;
  provider: string;
  model: string | null;
  rates: RateSnapshot | null;
  promptVersion?: string | null;
  startedAt?: number;
};
export type GenerationStore = {
  lookup?: (uid: string, projectId: string, key: string, selection: Selection, brandRequest?: BrandRequest, intent?: GenerationBatch['intent'], controls?: GenerationControls, now?: number) => Promise<GenerationBatch | null>;
  availability?: (uid: string, projectId: string, now: number) => Promise<GenerationAvailability>;
  markProviderInvoked: (claim: GenerationClaim, metadata: ProviderRequest, now: number) => Promise<boolean>;
  markMomentsInvoked?: (claim: GenerationClaim, metadata: ProviderRequest, now: number) => Promise<boolean>;
  start: (uid: string, projectId: string, key: string, selection: Selection, now: number, brand?: GenerationBrandContext, intent?: GenerationBatch['intent'], controls?: ControlsContext) => Promise<GenerationBatch>;
  batch: (uid: string, projectId: string, now?: number) => Promise<GenerationBatch | null>;
  outputs: (uid: string, projectId: string, now: number, feature?: GenerationFeature, limit?: number) => Promise<GeneratedOutput[]>;
  output: (uid: string, projectId: string, outputId: string, now: number) => Promise<GeneratedOutput | null>;
  referencesAssets?: (uid: string, projectId: string, outputId: string, paths: readonly string[]) => Promise<boolean>;
  claim: (workerId: string, now: number, leaseMilliseconds: number) => Promise<GenerationClaim | null>;
  claimImport?: (claim: JobClaim, result: ImportResult, now: number) => Promise<GenerationClaim | null>;
  renew: (claim: GenerationClaim, now: number, leaseMilliseconds: number) => Promise<boolean>;
  transcript: (uid: string, projectId: string, now?: number) => Promise<Transcript | null>;
  saveTranscript: (claim: GenerationClaim, result: AttemptResult<Transcript>, now: number) => Promise<boolean>;
  recordMomentsEvent?: (claim: GenerationClaim, outcome: MomentsEventOutcome, now: number) => Promise<void>;
  savePlan?: (claim: GenerationClaim, plan: SavedPlan, now: number) => Promise<boolean>;
  saveOutput: (claim: GenerationClaim, result: AttemptResult<GenerationValue>, now: number) => Promise<boolean>;
  fail: (claim: GenerationClaim, error: { code: string; retryable: boolean; usage: GenerationUsage; provider: string; model: string | null; rates: RateSnapshot | null; promptVersion?: string | null; validation?: ValidationIssue }, now: number) => Promise<boolean>;
  cleanup: (now: number, signal?: AbortSignal) => Promise<void>;
  asset: (uid: string, projectId: string, outputId: string, assetId: string, now: number) => Promise<OutputAsset | null>;
};
export class GenerationError extends HttpError {
  model?: string;
  rates?: RateSnapshot | null;
  promptVersion?: string | null;
  validation?: ValidationIssue;
  lengthViolations?: LengthViolation[];
  constructor(status: number, code: string, message: string, public retryable = false, public usage = unknownUsage(), retryAfterSeconds?: number) {
    super(status, code, message, retryAfterSeconds !== undefined ? { retryAfterSeconds } : undefined);
  }
}

export function parseSelection(value: unknown): Selection {
  if (value === undefined) return { x_posts: generationBatchLimits.x_posts, linkedin_posts: generationBatchLimits.linkedin_posts };
  if (!isRecord(value)) throw new GenerationError(400, 'invalid_outputs', 'Choose valid output counts.');
  if (Object.keys(value).some((key) => !generationFeatures.includes(key as GenerationFeature))) throw new GenerationError(400, 'feature_unavailable', 'This output format is not available yet.');
  const result: Selection = { x_posts: 0, linkedin_posts: 0 };
  let total = 0;
  for (const feature of generationFeatures) {
    const count = value[feature] ?? 0;
    if (!Number.isInteger(count) || (count as number) < 0 || (count as number) > generationBatchLimits[feature]) {
      throw new GenerationError(400, 'invalid_outputs', 'Choose output counts within the generation batch limits.');
    }
    total += count as number;
    if (feature === 'x_posts' || feature === 'linkedin_posts' || (count as number) > 0) result[feature] = count as number;
  }
  if (total === 0) throw new GenerationError(400, 'invalid_outputs', 'Choose output counts within the generation batch limits.');
  return result;
}

function assertIdempotencyKey(key: string) {
  if (!isStableId(key)) throw new GenerationError(400, 'invalid_idempotency_key', 'A valid Idempotency-Key is required.');
}

export function createGenerationService({ store, now = Date.now, processingConfigured = true, readBrand, readDefaults }: { store: GenerationStore; now?: () => number; processingConfigured?: boolean; readBrand?: BrandService['get']; readDefaults?: GenerationDefaultsService['get'] }) {
  return {
    async retryTranscription(uid: string, projectId: string, key: string, authorizeNewRequest?: () => Promise<void>) {
      assertIdempotencyKey(key);
      const selection = { x_posts: 0, linkedin_posts: 0 };
      const existing = await store.lookup?.(uid, projectId, key, selection, undefined, 'transcription_retry', undefined, now());
      if (existing) return publicBatch(existing);
      try {
        if (!processingConfigured) throw new GenerationError(503, 'generation_not_configured', 'Transcription is not configured.');
        await authorizeNewRequest?.();
        return publicBatch(await store.start(uid, projectId, key, selection, now(), undefined, 'transcription_retry'));
      } catch (error) {
        if (store.lookup) markIdempotencyNotCommitted(error);
        throw error;
      }
    },
    async start(uid: string, projectId: string, value: unknown, key: string, authorizeNewRequest?: () => Promise<void>) {
      assertIdempotencyKey(key);
      if (!isRecord(value) || Object.keys(value).some((field) => !['outputs', 'brand', 'controls'].includes(field))) throw new GenerationError(400, 'invalid_request', 'Send an optional output selection and writing preferences.');
      const outputs = (value as { outputs?: unknown }).outputs;
      const selection = parseSelection(outputs);
      const brandRequest = parseBrandRequest((value as { brand?: unknown }).brand);
      const controlsRequest = parseGenerationControls((value as { controls?: unknown }).controls, selection);
      const existing = await traceWorkerAwait('request.lookup', async () => store.lookup?.(uid, projectId, key, selection, brandRequest, undefined, controlsRequest, now()), { projectId });
      if (existing) return publicBatch(existing);
      try {
        // Historical null counts normalized to zero; preserve their accepted replay only.
        if (outputs && Object.values(outputs).some(count => count === null)) throw new GenerationError(400, 'invalid_outputs', 'Choose valid output counts.');
        if (!processingConfigured) throw new GenerationError(503, 'generation_not_configured', 'Generation is not configured.');
        await traceWorkerAwait('request.authorize', async () => authorizeNewRequest?.(), { projectId });
        const [defaults, snapshot] = await Promise.all([
          readGenerationDefaults(uid, readDefaults),
          resolveGenerationBrand(brandRequest, readBrand, uid),
        ]);
        const controls: ControlsContext = { request: controlsRequest, snapshot: resolveGenerationControls(controlsRequest, selection, defaults) };
        const batch = await traceWorkerAwait('request.accept', () => store.start(uid, projectId, key, selection, now(), { request: brandRequest, snapshot }, undefined, controls), { projectId });
        workerTrace('request:accepted', { projectId, batchId: batch.id ?? 'batch', status: batch.status });
        return publicBatch(batch);
      } catch (error) {
        if (store.lookup) markIdempotencyNotCommitted(error);
        throw error;
      }
    },
    async availability(uid: string, projectId: string) {
      if (!store.availability) throw new GenerationError(503, 'generation_not_configured', 'Generation availability is not configured.');
      const availability = applyGenerationConfiguration(await store.availability(uid, projectId, now()), { configured: processingConfigured });
      const saved = await readGenerationDefaults(uid, readDefaults);
      return { ...availability, controls: { version: 1 as const, available: processingConfigured, threadAvailable: processingConfigured && Boolean(availability.credits), choices: controlChoices, focusMaxCharacters, minVideoWindowSeconds: shortVideoLimits.minSeconds, defaults: saved.defaults, builtins: builtinControls, defaultsStatus: saved.status } };
    },
    async get(uid: string, projectId: string) {
      const batch = await store.batch(uid, projectId, now());
      if (!batch) throw new GenerationError(404, 'generation_not_found', 'Generation request not found.');
      return publicBatch(batch);
    },
    async outputs(uid: string, projectId: string) { return (await store.outputs(uid, projectId, now())).map((output) => publicOutput(output, projectId)); },
    async asset(uid: string, projectId: string, outputId: string, assetId: string) {
      const asset = await store.asset(uid, projectId, outputId, assetId, now());
      if (!asset) throw new GenerationError(404, 'asset_not_found', 'Output asset not found.');
      return asset;
    },
    async output(uid: string, projectId: string, outputId: string) {
      const output = await store.output(uid, projectId, outputId, now());
      if (!output) throw new GenerationError(404, 'output_not_found', 'Output not found.');
      return publicOutput(output, projectId);
    },
  };
}
function batchError(batch: GenerationBatch): string | null {
  if (batch.status !== 'failed') return null;
  if (batch.intent === 'transcription_retry' || batch.slots.length === 0) return batch.transcriptionFailure?.code ?? batch.errorCode ?? null;
  const code = batch.slots[0]?.errorCode;
  return code && batch.slots.every(slot => slot.status === 'failed' && slot.errorCode === code) ? code : null;
}
function publicBatch(batch: GenerationBatch): PublicGenerationBatch {
  return {
    id: batch.id ?? 'batch',
    transcriptReady: batch.transcriptReady,
    ...(batch.status === 'transcribing' && batch.transcriptionStage ? { transcriptionStage: batch.transcriptionStage } : {}),
    ...(batch.intent ? { intent: batch.intent } : {}),
    status: batch.status,
    slots: batch.slots.map(({ id, feature, status, errorCode, charge, maxCredits, deliveredCredits, deliveredPosts }) => ({ id, feature, status, errorCode: status === 'failed' ? errorCode ?? null : null, ...(charge ? { credits: maxCredits !== undefined && status === 'failed' ? 0 : deliveredCredits ?? charge.credits } : {}), ...(maxCredits !== undefined ? { maxCredits } : {}), ...(deliveredPosts !== undefined ? { deliveredPosts } : {}) })),
    errorCode: batchError(batch),
    ...(batch.brand ? { brand: { status: batch.brand.status, ...(batch.brand.writingStatus ? { writingStatus: batch.brand.writingStatus } : {}), ...(batch.brand.visualStatus ? { visualStatus: batch.brand.visualStatus } : {}) } } : {}),
    // Batches saved before null kept short_videos.duration "auto"; it means the same as null.
    ...(batch.controls ? { controls: (batch.controls.formats?.short_videos?.duration as unknown) === 'auto' ? { ...batch.controls, formats: { ...batch.controls.formats, short_videos: { ...batch.controls.formats.short_videos, duration: null } } } : batch.controls } : {}),
  };
}
function publicOutput(output: GeneratedOutput, projectId: string) {
  return {
    id: output.id,
    feature: output.feature,
    ...(output.deliveredPosts !== undefined ? { deliveredPosts: output.deliveredPosts, credits: output.credits, requestedMaxPosts: output.requestedMaxPosts } : {}),
    text: output.text,
    ...(output.focus ? { focus: output.focus } : {}),
    createdAt: new Date(output.createdAt).toISOString(),
    expiresAt: new Date(output.expiresAt).toISOString(),
    ...(output.retentionMode ? { retentionMode: output.retentionMode } : {}),
    ...(output.data !== undefined ? { data: output.data } : {}),
    ...(output.assets ? { assets: output.assets.map(asset => ({
      id: asset.id,
      contentType: asset.contentType,
      bytes: asset.bytes,
      width: asset.width,
      height: asset.height,
      ...(asset.durationSeconds !== undefined ? { durationSeconds: asset.durationSeconds } : {}),
      downloadPath: `/v1/projects/${projectId}/outputs/${output.id}/assets/${asset.id}/download`,
    })) } : {}),
  };
}
export type GenerationService = ReturnType<typeof createGenerationService>;
