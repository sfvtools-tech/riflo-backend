import { legacySourceLimits, type SourceLimits } from '../access/source-limits.js';
import type { CreditAccounting } from '../access/accounting.js';
import type { Allocation } from '../access/funding.js';
import type { RequestIdentity } from '../access/trial-abuse.js';
import { isRetentionPolicy, type RetentionOrigin, type RetentionPolicy } from '../access/retention.js';
import { operationalLimits } from '../access/policy.js';
import { workerEvent } from '../worker-health.js';
import { createId, HttpError, isStableId, markIdempotencyNotCommitted } from '../shared/id.js';
import { originalSourceUrl, parseSourceInput, type SourceInput, type SourceDetails } from '../sources/source.js';

export class ProjectError extends HttpError {
  constructor(status: number, code: string, message: string, retryAfterSeconds?: number, allowance?: { requiredSeconds: number; remainingSeconds: number }) {
    super(status, code, message, { retryAfterSeconds, allowance });
  }
}
export class OperationSupersededError extends ProjectError {
  readonly operation: { projectId: string; kind: 'import'; id: string };
  constructor(projectId: string, id: string) {
    super(409, 'operation_superseded', 'This request was accepted, but a newer import replaced its saved state. Read the current project.');
    this.operation = { projectId, kind: 'import', id };
  }
}
export const importProgressStages = ['download', 'prepare', 'upload', 'transcribe'] as const;
export type ImportProgress = { attempt: number; stage: typeof importProgressStages[number]; transferredBytes: number; totalBytes: number | null };
export type Project = {
  deletedAt?: number | null;
  sourceCleanupError?: string;
  transcriptionStage?: import('../generation/service.js').TranscriptionStage;
  preparation?: 'pending' | 'transcribing' | 'ready' | 'failed';
  importUpload?: ImportResult & { attempt: number; operationId: string };
  importProgress?: ImportProgress;
  importIntent?: 'source_restore';
  sourceSha256?: string;
  sourceLimits?: SourceLimits;
  importedAt?: number;
  retentionOrigin?: RetentionOrigin;
  sourceRetention?: RetentionPolicy;
  sourceCleanupAt?: number | null;
  sourceFunding?: Allocation[];
  accounting?: CreditAccounting;
  importOperationId?: string;
  /** Saved outputs; absent on projects whose outputs predate the counter. */
  draftCount?: number;
  thumbnailStoragePath?: string;
  id: string; uid: string; status: 'queued' | 'importing' | 'source_ready' | 'source_expired' | 'failed' | 'deleted';
  input: SourceInput; source: SourceDetails; createdAt: number; updatedAt: number;
  deadline: number; sourceExpiresAt: number | null; storagePath: string | null;
  retryAvailableAt?: number | null;
  sourceAllowanceLimit?: number;
  sourceAllowanceConsumed?: boolean; attempts: number; errorCode: string | null; period: string; reservedSourceSeconds: number;
};
export type SourceCleanup = { uid: string; id: string; storagePath: string | null; attempts: number; sourceExpiresAt: number | null };
export type ImportResult = { sourceSha256?: string; bytes: number; durationSeconds: number; storagePath: string; mimeType?: string; thumbnailStoragePath?: string };
export type JobClaim = { project: Project; workerId: string; attempt: number; leaseUntil: number; startedAt: number };
export type ProjectStore = {
  preflight?: (uid: string, now: number) => Promise<void>;
  lookup: (uid: string, key: string, input: SourceInput) => Promise<Project | null>;
  create: (input: { uid: string; id: string; key: string; source: SourceDetails; input: SourceInput; now: number }) => Promise<Project>;
  lookupRetry: (uid: string, id: string, key: string, intent?: 'source_restore') => Promise<Project | null>;
  retry: (input: { intent?: 'source_restore'; uid: string; id: string; key: string; source: SourceDetails; attempts: number; updatedAt: number; now: number }) => Promise<Project>;
  get: (uid: string, id: string) => Promise<Project | null>;
  list: (uid: string) => Promise<Project[]>;
  usage: (uid: string, now: number) => Promise<{ limits: Record<string, number>; reserved: Record<string, number>; consumed: Record<string, number>; remaining: Record<string, number>; sourceLimits?: SourceLimits; access?: { active: boolean; reason: string; expiresAt: string | null } }>;
  remove: (uid: string, id: string, now: number, sourceOnly?: boolean, expected?: SourceCleanup) => Promise<string | null | undefined>;
  claim: (workerId: string, now: number, leaseMilliseconds: number) => Promise<JobClaim | null>;
  progress?: (claim: JobClaim, progress: ImportProgress, now: number) => Promise<boolean>;
  renew: (claim: JobClaim, now: number, leaseMilliseconds: number) => Promise<boolean>;
  complete: (claim: JobClaim, result: ImportResult, now: number) => Promise<boolean>;
  checkpointSource?: (claim: JobClaim, result: ImportResult, now: number) => Promise<boolean>;
  fail: (claim: JobClaim, failure: { code: string; retryable: boolean; bytes: number }, now: number) => Promise<boolean>;
  expiredSources: (now: number) => Promise<SourceCleanup[]>;
};

type PublicSource = {
  name: string; bytes: number | null; durationSeconds: number | null;
} & ({ source: 'drive'; fileId: string } | { source: 'youtube'; videoId: string });

function publicSource(source: SourceDetails): PublicSource {
  const details = { name: source.name, bytes: source.bytes, durationSeconds: source.durationSeconds };
  switch (source.source) {
    case 'youtube': return { source: 'youtube', videoId: source.videoId, ...details };
    case 'drive':
    case undefined: return { source: 'drive', fileId: source.fileId, ...details };
    default: return source satisfies never;
  }
}

export const retryAvailableAt = (project: Pick<Project, 'status' | 'retryAvailableAt' | 'updatedAt'>) =>
  project.status === 'failed' ? project.retryAvailableAt ?? project.updatedAt + operationalLimits.importRetryCooldownSeconds * 1000 : null;

export function assertRetryCooldown(project: Pick<Project, 'status' | 'retryAvailableAt' | 'updatedAt'>, now: number) {
  const availableAt = retryAvailableAt(project);
  if (availableAt !== null && availableAt > now) {
    throw new ProjectError(429, 'retry_cooldown', 'Wait a moment before retrying this import.', Math.ceil((availableAt - now) / 1000));
  }
}

export const requiredSourceSeconds = (source: Pick<SourceDetails, 'durationSeconds'>, limits: SourceLimits) =>
  source.durationSeconds === null ? limits.maxSourceSeconds : Math.ceil(source.durationSeconds);

export function assertIdempotencyKey(key: string) {
  if (!isStableId(key)) throw new ProjectError(400, 'invalid_idempotency_key', 'Provide an Idempotency-Key of 8 to 128 letters, numbers, underscores or hyphens.');
}

const isRetryableImport = (project: Project) => project.status === 'failed' && project.importIntent !== 'source_restore';

/** A poster is shown only while the source copy it was taken from is still kept. */
export const hasThumbnail = (project: Project, now: number) => Boolean(project.status === 'source_ready' && project.storagePath && project.thumbnailStoragePath && (project.sourceExpiresAt === null || project.sourceExpiresAt > now));

export function publicProject(project: Project, now = Date.now(), allowance?: { requiredSeconds: number; remainingSeconds: number }) {
  const retryAt = retryAvailableAt(project);
  const coolingDown = retryAt !== null && retryAt > now;
  const canRestore = restorableSource(project, now);
  const retryableImport = isRetryableImport(project);
  const lacksAllowance = Boolean(allowance && allowance.requiredSeconds > allowance.remainingSeconds);
  const sourceAccessRequired = ['youtube_video_restricted', 'youtube_video_unavailable', 'youtube_verification_required', 'drive_file_unavailable', 'drive_reconnect_required'].includes(project.errorCode ?? '');
  const retryReason = !retryableImport ? 'import_not_failed'
    : coolingDown ? 'retry_cooldown' : lacksAllowance ? 'allowance_exceeded' : sourceAccessRequired ? 'source_access_required' : 'revalidation_required';
  return {
    ...(project.preparation === 'transcribing' && project.transcriptionStage ? { transcriptionStage: project.transcriptionStage } : {}),
    id: project.id, ...(project.preparation ? { preparation: project.preparation } : {}), ...(project.importIntent ? { importIntent: project.importIntent } : {}), importOperationId: project.importOperationId ?? null, status: project.status, source: publicSource(project.source),
    ...(project.status === 'importing' && project.importProgress ? { importProgress: project.importProgress } : {}),
    sourceUrl: originalSourceUrl(project.input),
    createdAt: new Date(project.createdAt).toISOString(),
    sourceExpiresAt: project.sourceExpiresAt === null ? null : new Date(project.sourceExpiresAt).toISOString(),
    errorCode: project.status === 'failed' ? project.errorCode : null,
    ...(typeof project.draftCount === 'number' ? { draftCount: countedDrafts(project) } : {}),
    // Each import attempt writes a new poster, so the attempt in the URL keeps the long browser cache from showing an old one.
    thumbnailPath: hasThumbnail(project, now) ? `/v1/projects/${project.id}/thumbnail?v=${project.attempts}` : null,
    sourceRestore: {
      available: canRestore && !coolingDown && !lacksAllowance,
      reason: !canRestore ? 'source_restore_not_available'
        : coolingDown ? 'retry_cooldown'
        : lacksAllowance ? 'allowance_exceeded'
        : project.status === 'failed' && sourceAccessRequired ? 'source_access_required' : 'revalidation_required',
      availableAt: project.importIntent === 'source_restore' && retryAt !== null ? new Date(retryAt).toISOString() : null,
    },
    importRetry: { available: retryableImport && !coolingDown && !lacksAllowance, reason: retryReason, availableAt: retryableImport && retryAt !== null ? new Date(retryAt).toISOString() : null, ...(allowance ? { allowance } : {}) },
  };
}

export function restorableSource(project: Project, now: number) {
  if (project.status === 'failed' && project.importIntent === 'source_restore') return true;
  return isRetentionPolicy(project.sourceRetention) && project.sourceExpiresAt !== null && (project.status === 'source_expired' || (project.status === 'source_ready' && project.sourceExpiresAt <= now));
}

export function matchesImportReceipt(receipt: Project['importUpload'], operationId: string | undefined, source: ImportResult) {
  return Boolean(receipt && receipt.operationId === operationId && receipt.storagePath === source.storagePath && receipt.sourceSha256 === source.sourceSha256 && receipt.bytes === source.bytes && receipt.durationSeconds === source.durationSeconds && receipt.mimeType === source.mimeType);
}

export function createProjectService({ store, validateSource, startTrial, beforeValidateSource, now = Date.now }: {
  store: ProjectStore;
  validateSource: (uid: string, input: SourceInput, signal?: AbortSignal) => Promise<SourceDetails>;
  startTrial?: (uid: string, now: number, input: SourceInput, identity?: RequestIdentity) => Promise<void>;
  beforeValidateSource?: (uid: string, input: SourceInput, identity?: RequestIdentity) => Promise<void>;
  now?: () => number;
}) {
  async function retryImport(uid: string, id: string, key: string, authorizeNewRequest?: () => Promise<void>, identity?: RequestIdentity, signal?: AbortSignal, intent?: 'source_restore') {
    const at = now();
    assertIdempotencyKey(key);
    const existing = await store.lookupRetry(uid, id, key, intent);
    if (existing) return publicProject(existing, at);
    try {
      if (authorizeNewRequest) { await authorizeNewRequest(); }
      const project = await store.get(uid, id);
      if (!project) throw new ProjectError(404, 'project_not_found', 'Project not found.');
      if (intent ? !restorableSource(project, at) : !isRetryableImport(project)) throw new ProjectError(409, intent ? 'source_restore_not_available' : 'import_not_failed', intent ? 'Only an unavailable source copy can be restored.' : 'Only a failed import can be retried. Use Restore source for a failed restoration.');
      assertRetryCooldown(project, at);
      await store.preflight?.(uid, at);
      await beforeValidateSource?.(uid, project.input, identity);
      const source = await validateSource(uid, project.input, signal);
      return publicProject(await store.retry({ ...(intent ? { intent } : {}), uid, id, key, source, attempts: project.attempts, updatedAt: project.updatedAt, now: at }), at);
    } catch (error) {
      markIdempotencyNotCommitted(error);
      throw error;
    }
  }
  return {
    async create(uid: string, value: unknown, key: string, authorizeNewRequest?: () => Promise<void>, identity?: RequestIdentity, signal?: AbortSignal) {
      const at = now();
      assertIdempotencyKey(key);
      const input = parseSourceInput(value);
      const existing = await store.lookup(uid, key, input);
      if (existing) return publicProject(existing, at);
      try {
        if (authorizeNewRequest) { await authorizeNewRequest(); }
        await store.preflight?.(uid, at);
        await beforeValidateSource?.(uid, input, identity);
        const source = await validateSource(uid, input, signal);
        if (startTrial) { await startTrial(uid, at, input, identity); }
        return publicProject(await store.create({ uid, id: createId(), key, input, source, now: at }), at);
      } catch (error) {
        markIdempotencyNotCommitted(error);
        throw error;
      }
    },
    retry: retryImport,
    restoreSource: (uid: string, id: string, key: string, authorizeNewRequest?: () => Promise<void>, identity?: RequestIdentity, signal?: AbortSignal) => retryImport(uid, id, key, authorizeNewRequest, identity, signal, 'source_restore'),
    async get(uid: string, id: string) {
      const at = now();
      const project = await store.get(uid, id);
      if (!project) throw new ProjectError(404, 'project_not_found', 'Project not found.');
      if (project.status !== 'failed' && !restorableSource(project, at)) { return publicProject(project, at); }
      let usage;
      try { usage = await store.usage(uid, at); }
      catch (error) {
        if (!(error instanceof ProjectError) || error.code !== 'subscription_required') { throw error; }
      }
      if (!usage || (usage.access && !usage.access.active)) {
        const result = publicProject(project, at);
        result.importRetry.available = false;
        if (isRetryableImport(project)) result.importRetry.reason = 'subscription_required';
        result.sourceRestore.available = false;
        if (restorableSource(project, at)) result.sourceRestore.reason = 'subscription_required';
        return result;
      }
      return publicProject(project, at, { requiredSeconds: requiredSourceSeconds(project.source, usage.sourceLimits ?? legacySourceLimits), remainingSeconds: usage.remaining.sourceSeconds! });
    },
    async thumbnail(uid: string, id: string) {
      const project = await store.get(uid, id);
      if (!project || !hasThumbnail(project, now())) throw new ProjectError(404, 'thumbnail_not_found', 'This project has no thumbnail.');
      return { id: project.id, storagePath: project.thumbnailStoragePath!, contentType: 'image/jpeg' as const };
    },
    async list(uid: string) { const at = now(); return (await store.list(uid)).map(project => publicProject(project, at)); },
    async usage(uid: string) { const { sourceLimits: _internalLimits, ...usage } = await store.usage(uid, now()); return usage; },
    async remove(uid: string, id: string) {
      await store.remove(uid, id, now());
      // The worker also removes files left by interrupted earlier attempts.
      return { deleted: true, cleanup: 'pending' as const };
    },
  };
}
export type ProjectService = ReturnType<typeof createProjectService>;

// A negative count can only come from a counting bug: log it, and show 0.
function countedDrafts(project: { id: string; draftCount?: number }) {
  if (project.draftCount! < 0) workerEvent('projects.draft_count_negative', { projectId: project.id }, 'warn');
  return Math.max(0, project.draftCount!);
}
