import { focusLabel, threadControls, validateControlsWindow, type GenerationControls } from './controls.js';
import type { BrandRequest } from '../brand/generation.js';
import { traceWorkerAwait } from '../worker-trace.js';
import { readValidationIssue, type ValidationIssue } from './diagnostics.js';
import { boundedBackoff, createId, fingerprint, isSha256Hex, sha256Hex } from '../shared/id.js';
import { FieldValue, type DocumentReference, type Firestore, type Query, type QueryDocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import { carouselLimits, shortVideoLimits } from './config.js';
import { assetPath, slotAssetPaths, videoPath } from './asset-paths.js';
import { buildCapabilities, operationalLimits, isSharedCreditGrant, creationCreditCosts } from '../access/policy.js';
import { acceptedWorkAllowed, grantPeriod as periodOf } from '../access/accepted-work.js';
import { matchesImportReceipt, type Project } from '../projects/service.js';
import { acceptedSourceLimits, sourceBoundsError } from '../access/source-limits.js';
import { sourceAttemptPaths } from '../projects/source.js';
import { generationFeatures, generationJobId, generationEventId, GenerationError, isActiveBatch, type GenerationAvailability, type GenerationBatch, type GenerationClaim, type GenerationStore, type GeneratedOutput, type OutputAsset, type GenerationUsage, type RateSnapshot, type Selection, type Slot, type UsageEventStatus } from './service.js';
import { liveTranscript, sourceAvailable, sourceExpiry, sourceUnavailableReason, transcriptExpiry, retainedOutput, resolveRetention, type SavedTranscript } from './retention.js';
import { runStorageCleanup, queueStorageCleanup } from '../storage/cleanup.js';
import { readSavedMoments, shortVideoDuration, validateShortVideo, validateCarousel, validateLongForm, validatePost, validateSuggestedMoments, validateXThread, validateTranscript } from './validation.js';
import { rejectsTranscriptionSource, transcriptionAvailability, transcriptionSourceRejected, transcriptionSourceRulesVersion } from './transcription.js';
import { canonicalOutput, outputFingerprint } from './history.js';

import { emptyCounters, readCounters, settleSourceAllowance, slotCharge, slotOwners, sourceOwners } from '../access/accounting.js';
import { safeWorkerCode, workerEvent } from '../worker-health.js';
import { resolveAccess } from '../access/lifecycle.js';
import { admittedRetention, readRetentionContext, retentionPolicy } from '../access/retention-firestore.js';
import { available, covered, ledgerRef, readLedgers, releaseFunding, reserve, settleFunding, writeLedgers, type Ledgers } from '../access/funding.js';
type Runtime = { active: string | null; queued: number };
type Job = { importOwner?: GenerationClaim['importOwner'] | null; batchId?: string; uid: string; projectId: string; availableAt: number; claimId: string | null; workerId: string | null; stage?: GenerationClaim['stage']; slotId?: string | null; attempt?: number; startedAt?: number };
const maxAttempts = operationalLimits.transientRetries + 1;
const maxPreDispatchReleases = 10;
const pageSize = 50;
export const generationRequestFingerprint = (selection: Selection, brand?: BrandRequest, intent?: GenerationBatch['intent'], controls?: GenerationControls) => {
  const legacy = intent ? { selection, intent } : brand?.mode === 'none' || (brand?.mode === 'saved' && brand.overrides) ? { selection, brand } : selection;
  return fingerprint(controls && Object.keys(controls).length ? { request: legacy, controls } : legacy);
};
const finalAttemptRecorded = (event: { status?: string; errorCode?: string } | undefined) => event?.status === 'succeeded' || event?.errorCode === 'duplicate_generated_output';

export function estimateCost(usage: GenerationUsage, rates: RateSnapshot | null, stage: 'transcribe' | 'generate' | 'moments') {
  const unknown = { status: 'unknown' as const, amountMicros: null, currency: 'USD', rateSnapshot: rates };
  if (!rates) return unknown;
  let amount: number;
  if (stage === 'transcribe') {
    if (usage.seconds === null || rates.transcriptionMicrosPerMinute === null) return unknown;
    amount = usage.seconds * rates.transcriptionMicrosPerMinute / 60;
  } else {
    if (usage.textCalls?.some(call => call.model !== rates.model)) return unknown;
    const terms = [
      [usage.nonCachedInputTokens, rates.inputMicrosPerMillion], [usage.outputTokens, rates.outputMicrosPerMillion],
      [usage.cacheReadTokens, rates.cacheReadMicrosPerMillion], [usage.cacheWriteTokens, rates.cacheWriteMicrosPerMillion],
    ];
    if (terms.some(([quantity, rate]) => quantity === null || (quantity! > 0 && rate === null))) return unknown;
    amount = terms.reduce((sum, [quantity, rate]) => sum + quantity! * (rate ?? 0) / 1_000_000, 0);
  }
  if (!Number.isFinite(amount) || amount < 0 || amount > Number.MAX_SAFE_INTEGER) return unknown;
  return { status: 'estimated' as const, amountMicros: Math.ceil(amount), currency: 'USD', rateSnapshot: rates };
}

// A second Claude call was paid for but its result is not saved yet, so a retry would pay again.
const correctionUnsaved = (slot: Slot | null | undefined) => Boolean(slot?.lengthCorrectionStarted && !slot.plan);

export function createGenerationStore(
  db: Firestore,
  storage?: { remove: (path: string) => Promise<void> },
  options: { trialEnabled?: boolean } = {},
): GenerationStore {
  const trialEnabled = options.trialEnabled ?? false;
  const account = (uid: string) => db.collection('accounts').doc(uid);
  const projectRef = (uid: string, id: string) => account(uid).collection('projects').doc(id);
  const batchRef = (uid: string, id: string) => projectRef(uid, id).collection('generation').doc('batch');
  const historyRef = (uid: string, id: string, batchId: string) => projectRef(uid, id).collection('generation').doc(`history-${batchId}`);
  const requestRef = (uid: string, id: string, keyHash: string) => projectRef(uid, id).collection('generationRequests').doc(keyHash);
  const transcriptRef = (uid: string, id: string) => projectRef(uid, id).collection('transcripts').doc('shared');
  const outputRefs = (uid: string, id: string) => projectRef(uid, id).collection('outputs');
  const grantRef = (uid: string) => db.collection('subscriptionGrants').doc(uid);
  const runtimeRef = (uid: string) => account(uid).collection('processing').doc('current');
  const jobs = db.collection('generationJobs');
  let cursor: QueryDocumentSnapshot | undefined;
  const cleanupCursors = new Map<string, QueryDocumentSnapshot>();
  const eventRef = (claim: GenerationClaim) => account(claim.project.uid).collection('usageEvents').doc(generationEventId(claim.project.id, claim.batch.id, claim.stage, claim.slot?.id ?? null, claim.attempt));
  const validClaim = (job: Job | undefined, claim: GenerationClaim, now: number) => (job?.batchId ?? 'batch') === (claim.batch.id ?? 'batch') && job?.uid === claim.project.uid && job.projectId === claim.project.id && job.claimId === claim.claimId && job.workerId === claim.workerId && job.stage === claim.stage && job.slotId === (claim.slot?.id ?? null) && (claim.importOwner ? job.importOwner?.workerId === claim.importOwner.workerId && job.importOwner.attempt === claim.importOwner.attempt && job.importOwner.operationId === claim.importOwner.operationId : !job.importOwner && job.availableAt > now);
  const runtime = (value: unknown) => (value as Runtime | undefined) ?? { active: null, queued: 0 };
  const activeImportOwner = (project: Project | undefined, intake: Record<string, unknown> | undefined, owner: NonNullable<GenerationClaim['importOwner']>, now: number) => Boolean(
    project && project.status === 'importing' && owner.operationId && project.importOperationId === owner.operationId
    && intake?.uid === project.uid && intake.projectId === project.id && intake.workerId === owner.workerId
    && intake.attempt === owner.attempt && (intake.availableAt as number) > now && project.deadline > now,
  );
  function grant(value: unknown, now: number) {
    const effective = resolveAccess(value, now).grant;
    if (!effective) throw new GenerationError(403, 'subscription_required', 'An active subscription is required.');
    return effective;
  }
  function trySlotCharge(slot: Slot, batch: GenerationBatch) {
    if (!generationFeatures.includes(slot.feature)) return null;
    try { return slotCharge(slot, batch); } catch { return null; }
  }
  function trySourceOwners(project: Project) {
    try { return sourceOwners(project); } catch { return null; }
  }
  function safeReleaseSlotFunding(usage: Ledgers, slot: Slot, batch: GenerationBatch) {
    const charge = trySlotCharge(slot, batch);
    if (!charge || !charge.owners.every(owner => usage.has(owner.period))) return;
    releaseFunding(usage, charge.owners, charge.key);
  }
  async function batchLedgers(transaction: Transaction, uid: string, batch: GenerationBatch, project: Project) {
    const sourcePeriods = (trySourceOwners(project) ?? []).map(owner => owner.period);
    const slotPeriods = batch.slots.filter(slot => slot.status === 'pending').flatMap(slot => trySlotCharge(slot, batch)?.owners.map(owner => owner.period) ?? []);
    return readLedgers(transaction, db, uid, [batch.period, project.period, ...sourcePeriods, ...slotPeriods], true);
  }
  function checkReservations(batch: GenerationBatch, project: Project, usage: Ledgers): 'ok' | 'uncovered' | 'corrupt' {
    const required = new Map<string, Map<ReturnType<typeof slotCharge>['key'], number>>();
    for (const slot of batch.slots.filter(slot => slot.status === 'pending')) {
      const charge = trySlotCharge(slot, batch);
      if (!charge) return 'corrupt';
      for (const owner of charge.owners) {
        const counters = required.get(owner.period) ?? new Map<ReturnType<typeof slotCharge>['key'], number>();
        counters.set(charge.key, (counters.get(charge.key) ?? 0) + owner.amount);
        required.set(owner.period, counters);
      }
    }
    const projectSourceOwners = batch.intent === 'transcription_retry' ? [] : trySourceOwners(project);
    if (!projectSourceOwners) return 'corrupt';
    const slotsCovered = [...required].every(([period, keys]) => [...keys].every(([key, amount]) => Number.isSafeInteger(usage.get(period)?.reserved[key]) && usage.get(period)!.reserved[key]! >= amount));
    return slotsCovered && (batch.intent === 'transcription_retry' || covered(usage, projectSourceOwners, 'sourceSeconds')) ? 'ok' : 'uncovered';
  }
  async function claimResources(transaction: Transaction, claim: GenerationClaim, now: number) {
    const project = (await transaction.get(projectRef(claim.project.uid, claim.project.id))).data() as Project | undefined;
    const batch = (await transaction.get(batchRef(claim.project.uid, claim.project.id))).data() as GenerationBatch | undefined;
    const transcript = (await transaction.get(transcriptRef(claim.project.uid, claim.project.id))).data() as SavedTranscript | undefined;
    const plan = (await transaction.get(grantRef(claim.project.uid))).data();
    const intake = claim.importOwner ? (await transaction.get(db.collection('intakeJobs').doc(claim.project.id))).data() : undefined;
    const retention = await readRetentionContext(db, claim.project.uid, plan, [project?.sourceRetention, transcript?.retention, batch?.retentionOrigin], transaction);
    const usage = batch && project ? await batchLedgers(transaction, claim.project.uid, batch, project) : new Map();
    const slot = batch?.slots.find(entry => entry.id === claim.slot?.id);
    const active = (batch?.id ?? 'batch') === (claim.batch.id ?? 'batch') && project && project.status !== 'deleted' && batch && batch.deadline > now && isActiveBatch(batch);
    const authorized = Boolean(batch && acceptedWorkAllowed(plan, batch.period, batch.slots.filter(slot => slot.status === 'pending').map(slot => slot.feature)));
    const reserved = Boolean(batch && project && checkReservations(batch, project, usage) === 'ok');
    const importOwned = !claim.importOwner || activeImportOwner(project, intake, claim.importOwner, now);
    const localSource = Boolean(claim.importOwner && importOwned && batch?.intent === 'import_transcription' && batch.importSource?.operationId === claim.importOwner.operationId && batch.importSource.result.sourceSha256 === claim.project.sourceSha256 && batch.importSource.result.durationSeconds === claim.project.source.durationSeconds && batch.importSource.result.bytes === claim.project.source.bytes);
    const available = Boolean(active && authorized && reserved && importOwned && (claim.stage === 'transcribe'
      ? (localSource || sourceAvailable(project, now, retention)) && !batch.transcriptReady && batch.transcriptionAttempts === claim.attempt
      : slot?.status === 'pending' && slot.attempts === claim.attempt && liveTranscript(transcript, now, retention) && (slot.feature !== 'short_videos' || sourceAvailable(project, now, retention))));
    return { project, batch, transcript, plan, available, authorized, reserved, retention, usage, importOwned };
  }
  function recordRunningEvent(transaction: Transaction, claim: GenerationClaim, now: number) {
    transaction.set(eventRef(claim), {
      uid: claim.project.uid, projectId: claim.project.id, batchId: claim.batch.id ?? 'batch',
      stage: claim.stage, outputId: claim.slot?.id ?? null, attempt: claim.attempt,
      status: 'running', providerStartedAt: null, startedAt: now, endedAt: null,
      credentialSource: 'platform', cost: { status: 'unknown', amountMicros: null, currency: 'USD', rateSnapshot: null },
    });
  }
  function recordEvent(transaction: Transaction, claim: GenerationClaim, now: number, status: UsageEventStatus, result: { usage: GenerationUsage; provider: string; model: string | null; rates: RateSnapshot | null; promptVersion?: string | null; validation?: ValidationIssue }, errorCode: string | null) {
    const validation = readValidationIssue(result);
    transaction.set(eventRef(claim), {
      uid: claim.project.uid, projectId: claim.project.id, batchId: claim.batch.id ?? 'batch', stage: claim.stage, outputId: claim.slot?.id ?? null,
      attempt: claim.attempt, provider: result.provider, model: result.model, promptVersion: result.promptVersion ?? null,
      credentialSource: 'platform', status, startedAt: claim.startedAt, endedAt: now,
      units: { ...result.usage, processingMilliseconds: Math.max(0, now - claim.startedAt) },
      cost: estimateCost(result.usage, result.rates, claim.stage), errorCode, ...(validation ? { validation } : {}),
    }, { merge: true });
  }
  async function discardIfNotFinal(transaction: Transaction, claim: GenerationClaim, now: number, result: Parameters<typeof recordEvent>[4], errorCode: string) {
    const existing = (await transaction.get(eventRef(claim))).data();
    if (!finalAttemptRecorded(existing)) recordEvent(transaction, claim, now, 'discarded', result, errorCode);
    return false as const;
  }
  async function verifyClaimTransaction(transaction: Transaction, claim: GenerationClaim, now: number) {
    const jobRef = jobs.doc(generationJobId(claim.project.id, claim.batch.id));
    const job = (await transaction.get(jobRef)).data() as Job | undefined;
    const resources = await claimResources(transaction, claim, now);
    const { project, batch, available, authorized, reserved } = resources;
    if (validClaim(job, claim, now) && project && batch && (batch.id ?? 'batch') === (claim.batch.id ?? 'batch')) {
      if (!authorized) throw new GenerationError(403, 'subscription_required', 'Access to this generation was removed.');
      if (!reserved) throw new GenerationError(403, 'allowance_exceeded', 'The original generation reservation is unavailable.');
    }
    if (!validClaim(job, claim, now) || !project || !batch || !available) return null;
    return { jobRef, job: job!, ...resources, project, batch };
  }
  function queueUnusedAssets(transaction: Transaction, batch: GenerationBatch, now: number) {
    const paths = batch.slots.flatMap(slot => slotAssetPaths(batch.uid, batch.projectId, slot, slot.status === 'ready' ? slot.attempts - 1 : slot.attempts));
    queueStorageCleanup(transaction, db.collection('assetCleanup').doc(`${generationJobId(batch.projectId, batch.id)}-unused`), paths, now, batch.deadline);
  }
  function finishBatch(transaction: Transaction, batch: GenerationBatch, project: Project, usage: Ledgers, processing: Runtime, now: number) {
    for (const slot of batch.slots) delete slot.plan;
    const ready = batch.slots.filter((slot) => slot.status === 'ready').length;
    batch.status = batch.intent ? batch.transcriptReady ? 'completed' : 'failed' : ready === batch.slots.length ? 'completed' : ready ? 'partial' : 'failed';
    delete batch.transcriptionStage;
    batch.updatedAt = now;
    if (!ready && !batch.intent && project.reservedSourceSeconds > 0) {
      const owners = trySourceOwners(project);
      if (owners && owners.every(owner => usage.has(owner.period))) releaseFunding(usage, owners, 'sourceSeconds');
      transaction.update(projectRef(project.uid, project.id), { reservedSourceSeconds: 0 });
    }
    if (processing.active === project.id && !(batch.intent === 'import_transcription' && project.status === 'importing')) processing.active = null;
    if (project.preparation && batch.intent) transaction.update(projectRef(project.uid, project.id), { preparation: batch.transcriptReady ? 'ready' : 'failed', transcriptionStage: FieldValue.delete(), updatedAt: now });
    transaction.set(runtimeRef(batch.uid), processing);
    writeLedgers(transaction, db, batch.uid, usage);
    transaction.set(batchRef(batch.uid, batch.projectId), { ...batch, transcriptionStage: FieldValue.delete() }, { merge: true });
    transaction.delete(jobs.doc(generationJobId(batch.projectId, batch.id)));
    queueUnusedAssets(transaction, batch, now);
  }
  function advanceBatch(transaction: Transaction, jobRef: DocumentReference, job: Job, batch: GenerationBatch, project: Project, usage: Ledgers, processing: Runtime, now: number, queueUnused = false) {
    if (batch.slots.every((entry) => entry.status !== 'pending')) {
      finishBatch(transaction, batch, project, usage, processing, now);
      return;
    }
    if (queueUnused) queueUnusedAssets(transaction, batch, now);
    writeLedgers(transaction, db, project.uid, usage);
    transaction.set(batchRef(project.uid, project.id), batch, { merge: true });
    transaction.set(jobRef, { ...job, availableAt: now, claimId: null, workerId: null });
  }
  function failPending(batch: GenerationBatch, usage: Ledgers, code: string) {
    for (const slot of batch.slots) {
      if (slot.status !== 'pending') continue;
      slot.status = 'failed'; slot.errorCode = code;
      safeReleaseSlotFunding(usage, slot, batch);
    }
    batch.errorCode = code;
  }

  async function retainedBatch(uid: string, batch: GenerationBatch, now: number, transaction?: Transaction): Promise<GenerationBatch> {
    if (!batch.brand && !batch.controls) return batch;
    const ref = grantRef(uid);
    const access = (await (transaction ? transaction.get(ref) : ref.get())).data();
    const context = await readRetentionContext(db, uid, access, [batch.snapshotRetention], transaction);
    if (resolveRetention({ kind: 'output', retention: batch.snapshotRetention }, now, context).available) return batch;
    const { brand, controls, ...status } = batch;
    return status;
  }
  async function resolveIdempotentBatch(
    uid: string,
    projectId: string,
    keyHash: string,
    requestFingerprint: string,
    existing: (GenerationBatch & { keyHash?: string; fingerprint?: string }) | undefined,
    now: number,
    transaction?: Transaction,
  ) {
    const read = (ref: DocumentReference) => transaction ? transaction.get(ref) : ref.get();
    const request = (await read(requestRef(uid, projectId, keyHash))).data();
    if (!request && existing?.keyHash !== keyHash) return null;
    if ((request?.fingerprint ?? existing?.fingerprint) !== requestFingerprint) throw new GenerationError(409, 'idempotency_conflict', 'This request key was used for different work.');
    const id = request?.batchId ?? existing?.id ?? 'batch';
    const saved = (existing?.id ?? 'batch') === id ? existing : (await read(historyRef(uid, projectId, id))).data() as GenerationBatch | undefined;
    if (!saved) throw new GenerationError(409, 'request_unresolved', 'The original generation is unavailable. Preserve its request key.');
    return retainedBatch(uid, saved, now, transaction);
  }

  return {
    async claimImport(intakeClaim, source, now) {
      return db.runTransaction(async transaction => {
        const { uid, id } = intakeClaim.project;
        const project = (await transaction.get(projectRef(uid, id))).data() as Project | undefined;
        const intake = (await transaction.get(db.collection('intakeJobs').doc(id))).data();
        const owner = { workerId: intakeClaim.workerId, attempt: intakeClaim.attempt, operationId: intakeClaim.project.importOperationId! };
        if (!activeImportOwner(project, intake, owner, now) || !project!.preparation || project!.importIntent === 'source_restore') throw new GenerationError(409, 'stale_import', 'This import is no longer active.');
        const limits = acceptedSourceLimits(project!);
        const ownedPath = sourceAttemptPaths(uid, id, owner.attempt).includes(source.storagePath) || matchesImportReceipt(project!.importUpload, owner.operationId, source);
        if (!isSha256Hex(source.sourceSha256) || !ownedPath || sourceBoundsError(source, limits, true)) throw new GenerationError(422, 'invalid_video', 'The prepared source is invalid.');
        const existing = (await transaction.get(batchRef(uid, id))).data() as GenerationBatch | undefined;
        const transcript = (await transaction.get(transcriptRef(uid, id))).data() as SavedTranscript | undefined;
        const access = (await transaction.get(grantRef(uid))).data();
        const usage = await readLedgers(transaction, db, uid, [project!.period, ...sourceOwners(project!).map(owner => owner.period)], true);
        const retention = await readRetentionContext(db, uid, access, [project!.retentionOrigin, transcript?.retention, existing?.retentionOrigin], transaction);
        const processing = runtime((await transaction.get(runtimeRef(uid))).data());
        if (!acceptedWorkAllowed(access, project!.period)) throw new GenerationError(403, 'subscription_required', 'Access to this import was removed.');
        if (processing.active !== id || !project!.reservedSourceSeconds || !covered(usage, sourceOwners(project!), 'sourceSeconds')) throw new GenerationError(403, 'allowance_exceeded', 'The source reservation is unavailable.');
        // Authorize the same adjustment as source settlement, without charging twice.
        if (!settleSourceAllowance(usage, project!, access, now, source.durationSeconds, true)) throw new GenerationError(403, 'allowance_exceeded', 'The prepared source exceeds its original allowance.');
        const sameImport = existing?.intent === 'import_transcription' && existing.importSource?.operationId === owner.operationId;
        if (sameImport && (existing.importSource!.result.sourceSha256 !== source.sourceSha256 || existing.importSource!.result.durationSeconds !== source.durationSeconds || existing.importSource!.result.bytes !== source.bytes)) throw new GenerationError(409, 'source_changed', 'The source changed while this import was being retried.');
        if (transcript?.stagedImport?.operationId === owner.operationId && transcript.stagedImport.sourceSha256 === source.sourceSha256 && transcript.stagedImport.durationSeconds === source.durationSeconds && liveTranscript({ ...transcript, stagedImport: undefined }, now, retention)) return null;
        if (sameImport && existing.status === 'failed') return null;
        if (sameImport && existing.status === 'completed') {
          existing.transcriptReady = false;
          existing.transcriptionFailure = { code: 'transcription_unavailable', retryable: true };
          existing.errorCode = 'transcription_unavailable';
          finishBatch(transaction, existing, project!, usage, processing, now);
          return null;
        }
        const snapshotRetention = retentionPolicy('output', project!.retentionOrigin, retention);
        const snapshotExpiresAt = snapshotRetention.promisedUntil;
        const batch: GenerationBatch = sameImport ? existing : {
          id: createId(), uid, projectId: id, intent: 'import_transcription', importSource: { operationId: owner.operationId, result: source },
          retentionOrigin: project!.retentionOrigin,
          snapshotExpiresAt, snapshotCleanupAt: snapshotExpiresAt, snapshotRetention,
          selection: { x_posts: 0, linkedin_posts: 0 }, slots: [], status: 'queued', createdAt: now, updatedAt: now,
          deadline: project!.deadline, period: project!.period, transcriptionAttempts: 0, transcriptReady: false, errorCode: null,
        };
        const jobRef = jobs.doc(generationJobId(id, batch.id));
        const previous = sameImport ? (await transaction.get(jobRef)).data() as Job | undefined : undefined;
        const priorEventRef = previous?.claimId ? account(uid).collection('usageEvents').doc(generationEventId(id, batch.id, 'transcribe', null, previous.attempt!)) : undefined;
        const prior = priorEventRef ? (await transaction.get(priorEventRef)).data() : undefined;
        if (previous?.importOwner?.attempt === owner.attempt && previous.importOwner.workerId === owner.workerId && previous.importOwner.operationId === owner.operationId) return null;
        if (priorEventRef && !finalAttemptRecorded(prior) && prior?.status !== 'discarded') transaction.set(priorEventRef, { status: 'interrupted', endedAt: now, errorCode: 'transcription_interrupted' }, { merge: true });
        // Missing dispatch evidence is ambiguous too: only positive no-dispatch proof permits retry.
        if (previous?.claimId && prior?.providerStartedAt !== null || batch.transcriptionAttempts - (batch.transcriptionPreDispatchReleases ?? 0) >= maxAttempts) {
          batch.transcriptionFailure = { code: 'transcription_interrupted', retryable: true };
          batch.errorCode = 'transcription_interrupted';
          finishBatch(transaction, batch, project!, usage, processing, now);
          return null;
        }
        if (!sameImport && existing) transaction.set(historyRef(uid, id, existing.id ?? 'batch'), existing);
        if (transcript?.stagedImport && !sameImport) transaction.delete(transcriptRef(uid, id));
        batch.transcriptionAttempts++;
        batch.status = 'transcribing';
        batch.transcriptionStage = 'preparing_audio';
        batch.updatedAt = now;
        const claim: GenerationClaim = {
          project: { ...project!, sourceSha256: source.sourceSha256, storagePath: source.storagePath, source: { ...project!.source, bytes: source.bytes, durationSeconds: source.durationSeconds } },
          batch, importOwner: owner, workerId: owner.workerId, claimId: createId(), stage: 'transcribe', slot: null,
          attempt: batch.transcriptionAttempts, startedAt: now, leaseUntil: intake!.availableAt,
        };
        const keyHash = sha256Hex(`import:${owner.operationId}`);
        transaction.set(batchRef(uid, id), { ...batch, keyHash, fingerprint: generationRequestFingerprint(batch.selection, undefined, batch.intent) });
        transaction.set(jobRef, { uid, projectId: id, batchId: batch.id, availableAt: intake!.availableAt, claimId: claim.claimId, workerId: owner.workerId, importOwner: owner, stage: 'transcribe', slotId: null, attempt: claim.attempt, startedAt: now });
        transaction.update(projectRef(uid, id), { preparation: 'transcribing', transcriptionStage: 'preparing_audio', updatedAt: now });
        recordRunningEvent(transaction, claim, now);
        return claim;
      });
    },
    async lookup(uid, projectId, key, selection, brandRequest, intent, controls, now = Date.now()) {
      const project = (await projectRef(uid, projectId).get()).data() as Project | undefined;
      if (!project || project.status === 'deleted') throw new GenerationError(404, 'project_not_found', 'Project not found.');
      const existing = (await batchRef(uid, projectId).get()).data() as (GenerationBatch & { keyHash?: string; fingerprint?: string }) | undefined;
      return resolveIdempotentBatch(uid, projectId, sha256Hex(key), generationRequestFingerprint(selection, brandRequest, intent, controls), existing, now);
    },
    async start(uid, projectId, key, selection, now, brand, intent, controls) {
      return db.runTransaction(async (transaction) => {
        const project = (await transaction.get(projectRef(uid, projectId))).data() as Project | undefined;
        if (!project || project.status === 'deleted') throw new GenerationError(404, 'project_not_found', 'Project not found.');
        const existing = (await transaction.get(batchRef(uid, projectId))).data() as (GenerationBatch & { keyHash?: string; fingerprint?: string }) | undefined;
        const keyHash = sha256Hex(key);
        const requestFingerprint = generationRequestFingerprint(selection, brand?.request, intent, controls?.request);
        const replayed = await resolveIdempotentBatch(uid, projectId, keyHash, requestFingerprint, existing, now, transaction);
        if (replayed) return replayed;
        if (controls) validateControlsWindow(controls.snapshot, project.source.durationSeconds);
        if (project.status === 'queued' || project.status === 'importing') throw new GenerationError(409, 'source_not_ready', 'Wait for the source import to finish.');
        if (isActiveBatch(existing)) throw new GenerationError(409, 'generation_in_progress', 'Wait for the current generation to finish.');
        const savedTranscript = (await transaction.get(transcriptRef(uid, projectId))).data() as SavedTranscript | undefined;
        const access = (await transaction.get(grantRef(uid))).data();
        const retention = await readRetentionContext(db, uid, access, [project.sourceRetention, savedTranscript?.retention, existing?.retentionOrigin], transaction);
        const cached = liveTranscript(savedTranscript, now, retention);
        const hasSource = sourceAvailable(project, now, retention);
        if (!hasSource && (!cached || (selection.short_videos ?? 0) > 0)) throw new GenerationError(409, sourceUnavailableReason(project, now, retention), 'Import the original video again for these outputs.');
        if (!intent && project.preparation && !cached) throw new GenerationError(409, 'transcript_not_ready', 'Prepare the transcript before creating content.');
        const plan = grant(access, now);
        const funding = resolveAccess(access, now).funding;
        const threadSettings = selection.x_posts > 0 ? threadControls(controls?.snapshot) : undefined;
        if (threadSettings && !isSharedCreditGrant(plan)) throw new GenerationError(403, 'generation_threads_unavailable', 'Threads require shared creation credits.');
        if (!intent && !cached && transcriptionSourceRejected(existing)) throw new GenerationError(409, 'transcription_not_retryable', 'This video cannot be transcribed within the supported audio limits. Use another source.');
        if (intent && !cached) {
          const state = transcriptionAvailability(project, existing, cached, true, now, retention);
          if (!state.retryAvailable) throw new GenerationError(409, state.reason, state.reason === 'transcription_not_retryable' ? 'This transcription failure needs attention before retrying. Check the source or contact support.' : 'Only a failed transcription can be retried.');
        }
        const period = periodOf(plan);
        const ledgers = await readLedgers(transaction, db, uid, [period, project.period, ...funding.map(periodOf), ...sourceOwners(project).map(owner => owner.period)], true);
        const usage = ledgers.get(period)!;
        const processing = runtime((await transaction.get(runtimeRef(uid))).data());
        if (!(intent && cached) && processing.queued >= operationalLimits.queuedProjects) throw new GenerationError(429, 'queue_full', 'Your waiting project limit has been reached.');
        const consumedSource = project.sourceAllowanceConsumed || existing?.slots.some(slot => slot.status === 'ready');
        // Only older imports can still need first-delivery source settlement.
        const reserveSource = !intent && !consumedSource;
        if (!intent && project.reservedSourceSeconds > 0) releaseFunding(ledgers, sourceOwners(project), 'sourceSeconds');
        const sourceSeconds = reserveSource ? Math.ceil(project.source.durationSeconds!) : 0;
        if (sourceSeconds > 0 && (isSharedCreditGrant(plan) ? available(funding, ledgers, 'sourceSeconds') < sourceSeconds : usage.reserved.sourceSeconds! + usage.consumed.sourceSeconds! + sourceSeconds > plan.limits.sourceSeconds)) throw new GenerationError(403, 'allowance_exceeded', 'Not enough source allowance remains.');
        const sourceFunding = isSharedCreditGrant(plan) ? reserve(funding, ledgers, 'sourceSeconds', sourceSeconds) : undefined;
        if (!sourceFunding) usage.reserved.sourceSeconds! += sourceSeconds;
        const batchId = createId();
        const slots: Slot[] = [];
        for (const feature of Object.keys(selection) as Array<keyof Selection>) {
          const count = selection[feature] ?? 0;
          if (count && !plan.features.includes(feature)) throw new GenerationError(403, 'feature_not_in_plan', 'A requested output is not included in your plan.');
          const key = isSharedCreditGrant(plan) ? 'creationCredits' : feature;
          const credits = feature === 'x_posts' && threadSettings ? threadSettings.maxPosts : creationCreditCosts[feature];
          const amount = count * (isSharedCreditGrant(plan) ? credits : 1);
          const limit = isSharedCreditGrant(plan) ? plan.limits.creationCredits : plan.limits[feature];
          if (isSharedCreditGrant(plan) ? available(funding, ledgers, 'creationCredits') < amount : usage.reserved[key]! + usage.consumed[key]! + amount > limit) throw new GenerationError(403, 'allowance_exceeded', 'Not enough creation allowance remains.');
          if (!isSharedCreditGrant(plan)) usage.reserved[key]! += amount;
          for (let index = 1; index <= count; index++) {
            const owners = isSharedCreditGrant(plan) ? reserve(funding, ledgers, 'creationCredits', credits) : undefined;
            slots.push({ id: createId(), feature, ordinal: index, status: 'pending', attempts: 0, errorCode: null, ...(feature === 'x_posts' && threadSettings ? { maxCredits: credits } : {}), ...(owners ? { charge: { credits, period, allocations: owners } } : {}) });
          }
        }
        const retentionOrigin = admittedRetention(access, now, retention);
        const snapshotRetention = retentionPolicy('output', retentionOrigin, retention);
        const snapshotExpiresAt = snapshotRetention.promisedUntil;
        const batch: GenerationBatch = { snapshotExpiresAt, snapshotCleanupAt: snapshotExpiresAt, snapshotRetention, retentionOrigin, ...(isSharedCreditGrant(plan) ? { accounting: { mode: 'shared_credits', period } } : {}), ...(brand ? { brand: brand.snapshot } : {}), ...(controls ? { controls: controls.snapshot } : {}), ...(intent ? { intent } : {}), id: batchId, uid, projectId, selection, slots, status: intent && cached ? 'completed' : 'queued', createdAt: now, updatedAt: now, deadline: now + operationalLimits.projectLifetimeHours * 3_600_000, period, transcriptionAttempts: 0, transcriptReady: cached, errorCode: null };
        if (existing) {
          transaction.set(historyRef(uid, projectId, existing.id ?? 'batch'), existing);
          if (existing.keyHash) transaction.set(requestRef(uid, projectId, existing.keyHash), { batchId: existing.id ?? 'batch', fingerprint: existing.fingerprint });
        }
        transaction.set(batchRef(uid, projectId), { ...batch, keyHash, fingerprint: requestFingerprint });
        transaction.create(requestRef(uid, projectId, keyHash), { batchId, fingerprint: requestFingerprint });
        if (!(intent && cached)) {
          transaction.create(jobs.doc(generationJobId(projectId, batchId)), { uid, projectId, batchId, availableAt: now, claimId: null, workerId: null });
          transaction.set(runtimeRef(uid), { ...processing, queued: processing.queued + 1 });
        }
        if (!intent) {
          transaction.update(projectRef(uid, projectId), { ...(!consumedSource ? { period, sourceFunding: sourceFunding ?? FieldValue.delete() } : {}), reservedSourceSeconds: sourceSeconds, sourceAllowanceConsumed: Boolean(consumedSource) });
          writeLedgers(transaction, db, uid, ledgers);
        } else if (consumedSource && !project.sourceAllowanceConsumed) {
          // Preserve known legacy delivery across a zero-output transcription batch.
          transaction.update(projectRef(uid, projectId), { sourceAllowanceConsumed: true });
        }
        return batch;
      });
    },
    async availability(uid, projectId, now) {
      const project = (await projectRef(uid, projectId).get()).data() as Project | undefined;
      if (!project || project.status === 'deleted') throw new GenerationError(404, 'project_not_found', 'Project not found.');
      const [batchDoc, transcriptDoc, planDoc] = await Promise.all([batchRef(uid, projectId).get(), transcriptRef(uid, projectId).get(), grantRef(uid).get()]);
      const batch = batchDoc.data() as GenerationBatch | undefined;
      const transcript = transcriptDoc.data() as SavedTranscript | undefined;
      const plan = planDoc.data();
      const retention = await readRetentionContext(db, uid, plan, [project.sourceRetention, transcript?.retention]);
      const hasTranscript = liveTranscript(transcript, now, retention);
      const hasSource = sourceAvailable(project, now, retention);
      const resolved = resolveAccess(plan, now);
      const activePlan = resolved.grant;
      const ledgers: Ledgers = new Map(await Promise.all(resolved.funding.map(async grant => [periodOf(grant), readCounters((await ledgerRef(db, uid, periodOf(grant)).get()).data(), true)] as const)));
      const creationRemaining = available(resolved.funding, ledgers, 'creationCredits');
      const usage = activePlan ? ledgers.get(periodOf(activePlan)) ?? readCounters((await ledgerRef(db, uid, periodOf(activePlan)).get()).data(), isSharedCreditGrant(activePlan)) : emptyCounters();
      const sourceAllowanceAvailable = !activePlan || project.sourceAllowanceConsumed || batch?.slots.some(slot => slot.status === 'ready') || (isSharedCreditGrant(activePlan) ? available(resolved.funding, ledgers, 'sourceSeconds') + sourceOwners(project).filter(owner => ledgers.has(owner.period)).reduce((sum, owner) => sum + owner.amount, 0) >= Math.ceil(project.source.durationSeconds ?? 0) : usage.reserved.sourceSeconds! + usage.consumed.sourceSeconds! - (project.period === periodOf(activePlan) ? project.reservedSourceSeconds : 0) + Math.ceil(project.source.durationSeconds ?? 0) <= activePlan.limits.sourceSeconds);
      const activeBatch = isActiveBatch(batch);
      const outputs = Object.fromEntries(generationFeatures.map(feature => {
        const reason = !activePlan ? 'subscription_required'
          : !activePlan.features.includes(feature) ? 'feature_not_in_plan'
          : activeBatch ? 'generation_in_progress'
          : !hasSource && (!hasTranscript || feature === 'short_videos') ? sourceUnavailableReason(project, now, retention)
          : project.preparation && !hasTranscript ? 'transcript_not_ready'
          : !hasTranscript && transcriptionSourceRejected(batch) ? 'transcription_not_retryable'
          : !sourceAllowanceAvailable || (isSharedCreditGrant(activePlan) ? creationCreditCosts[feature] > creationRemaining : usage.reserved[feature]! + usage.consumed[feature]! >= activePlan.limits[feature]) ? 'allowance_exceeded'
          : 'available';
        return [feature, { available: reason === 'available', reason }];
      })) as GenerationAvailability['outputs'];
      const sourceExpires = sourceExpiry(project, retention);
      const transcriptExpires: number | null = transcript ? transcriptExpiry(transcript, retention) : null;
      const moments = hasTranscript ? readSavedMoments(transcript?.moments) : undefined;
      return {
        access: buildCapabilities(plan, now, [], trialEnabled).subscription,
        ...(resolved.lifecycle ? { lifecycle: resolved.lifecycle } : {}),
        ...(activePlan && isSharedCreditGrant(activePlan) ? { credits: { remaining: creationRemaining, costs: { ...creationCreditCosts } } } : {}),
        transcription: transcriptionAvailability(project, batch, hasTranscript, Boolean(activePlan), now, retention),
        sourceAvailable: hasSource, transcriptAvailable: hasTranscript, activeBatch, outputs,
        sourceExpiresAt: sourceExpires === null ? null : new Date(sourceExpires).toISOString(),
        transcriptExpiresAt: transcriptExpires !== null && Number.isFinite(transcriptExpires) ? new Date(transcriptExpires).toISOString() : null,
        ...(transcript?.retention ? { transcriptRetentionMode: resolveRetention({ kind: 'transcript', retention: transcript.retention }, now, retention).mode } : {}),
        ...(moments ? { moments } : {}),
      };
    },
    async batch(uid, projectId, now = Date.now()) {
      const project = (await projectRef(uid, projectId).get()).data() as Project | undefined;
      if (!project || project.status === 'deleted') return null;
      const batch = (await batchRef(uid, projectId).get()).data() as GenerationBatch | undefined;
      return batch ? retainedBatch(uid, batch, now) : null;
    },
    async outputs(uid, projectId, now, feature, limit) {
      const project = (await projectRef(uid, projectId).get()).data() as Project | undefined;
      if (!project || project.status === 'deleted') throw new GenerationError(404, 'project_not_found', 'Project not found.');
      let query: Query = outputRefs(uid, projectId);
      if (feature) query = query.where('feature', '==', feature);
      if (limit !== undefined) query = query.orderBy('createdAt', 'desc').limit(limit);
      const outputs = (await query.get()).docs.map(doc => doc.data() as GeneratedOutput);
      const access = (await grantRef(uid).get()).data();
      const retention = await readRetentionContext(db, uid, access, outputs.map(output => output.retention));
      return outputs.map(output => retainedOutput(output, now, retention)).filter((output): output is GeneratedOutput => output !== null)
        .sort((left, right) => left.createdAt - right.createdAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    },
    async output(uid, projectId, outputId, now) {
      const project = (await projectRef(uid, projectId).get()).data() as Project | undefined;
      if (!project || project.status === 'deleted') return null;
      const output = (await outputRefs(uid, projectId).doc(outputId).get()).data() as GeneratedOutput | undefined;
      if (!output) return null;
      const access = (await grantRef(uid).get()).data();
      const retention = await readRetentionContext(db, uid, access, [output.retention]);
      return retainedOutput(output, now, retention);
    },
    async referencesAssets(uid, projectId, outputId, paths) {
      const output = (await outputRefs(uid, projectId).doc(outputId).get()).data() as GeneratedOutput | undefined;
      if (!output) return false;
      if (output.assets !== undefined && !Array.isArray(output.assets)) throw new Error('Invalid stored asset ownership.');
      return output.assets?.some(asset => paths.includes(asset.storagePath)) ?? false;
    },
    async asset(uid, projectId, outputId, assetId, now) {
      const output = await this.output(uid, projectId, outputId, now);
      return output?.assets?.find(asset => asset.id === assetId) ?? null;
    },
    async transcript(uid, projectId, now = Date.now()) {
      const [saved, project, access] = await Promise.all([transcriptRef(uid, projectId).get(), projectRef(uid, projectId).get(), grantRef(uid).get()]);
      const transcript = saved.data() as SavedTranscript | undefined;
      const retention = await readRetentionContext(db, uid, access.data(), [transcript?.retention]);
      if (project.data()?.status === 'deleted' || !project.exists || !liveTranscript(transcript, now, retention)) return null;
      return validateTranscript(transcript, project.data()!.source.durationSeconds);
    },
    async claim(workerId, now, leaseMilliseconds) {
      for (let page = 0; page < 10; page++) {
        let query = jobs.where('availableAt', '<=', now).orderBy('availableAt').limit(pageSize);
        if (cursor) query = query.startAfter(cursor);
        const candidates = await traceWorkerAwait('generation.jobs-query', () => query.get(), {}, true);
        if (candidates.empty) { cursor = undefined; return null; }
        for (const candidate of candidates.docs) {
          cursor = candidate;
          let corruptBatch: { projectId: string; batchId: string } | undefined;
          const result = await traceWorkerAwait('generation.claim-transaction', () => db.runTransaction(async (transaction) => {
            corruptBatch = undefined;
            const job = (await transaction.get(candidate.ref)).data() as Job | undefined;
            if (!job || job.availableAt > now) return null;
            const project = (await transaction.get(projectRef(job.uid, job.projectId))).data() as Project | undefined;
            const batch = (await transaction.get(batchRef(job.uid, job.projectId))).data() as GenerationBatch | undefined;
            if (!project || !batch || (job.batchId ?? 'batch') !== (batch.id ?? 'batch')) { transaction.delete(candidate.ref); return null; }
            if (batch.intent === 'import_transcription' && project.status === 'importing') return null;
            const processing = runtime((await transaction.get(runtimeRef(job.uid))).data());
            if (processing.active && processing.active !== project.id) return null;
            const usage = await batchLedgers(transaction, job.uid, batch, project);
            const plan = (await transaction.get(grantRef(job.uid))).data();
            const allowed = acceptedWorkAllowed(plan, batch.period, batch.slots.filter(slot => slot.status === 'pending').map(slot => slot.feature));
            const reservationState = checkReservations(batch, project, usage);
            const reserved = reservationState === 'ok';
            const transcript = (await transaction.get(transcriptRef(job.uid, job.projectId))).data() as SavedTranscript | undefined;
            const retention = await readRetentionContext(db, job.uid, plan, [project.sourceRetention, transcript?.retention, batch.retentionOrigin], transaction);
            const hasTranscript = liveTranscript(transcript, now, retention);
            const hasSource = sourceAvailable(project, now, retention);
            if (reserved && batch.transcriptReady && hasTranscript && !hasSource) {
              for (const slot of batch.slots) {
                if (slot.status !== 'pending' || slot.feature !== 'short_videos') continue;
                slot.status = 'failed'; slot.errorCode = 'source_expired';
                safeReleaseSlotFunding(usage, slot, batch);
              }
            }
            if (job.claimId) {
              const priorEvent = account(job.uid).collection('usageEvents').doc(generationEventId(job.projectId, job.batchId, job.stage!, job.slotId ?? null, job.attempt!));
              const prior = (await transaction.get(priorEvent)).data();
              // A lost provider response needs an explicit retry, not another hidden paid request.
              if (batch.intent && prior?.providerStartedAt !== null) {
                if (!finalAttemptRecorded(prior) && prior?.status !== 'discarded') transaction.set(priorEvent, { status: 'interrupted', endedAt: now, errorCode: 'transcription_interrupted' }, { merge: true });
                batch.transcriptionFailure = { code: 'transcription_interrupted', retryable: true };
                failPending(batch, usage, 'transcription_interrupted');
                if (processing.active !== project.id && batch.intent !== 'import_transcription') processing.queued = Math.max(0, processing.queued - 1);
                finishBatch(transaction, batch, project, usage, processing, now);
                return null;
              }
              // A lease can expire between claim and graceful release. Only positive
              // durable no-dispatch evidence exempts that attempt from the budget,
              // even when a late failure already marked its expired claim discarded.
              if (prior?.providerStartedAt === null && allowed && reserved && project.status !== 'deleted' && batch.deadline > now) {
                if (job.stage === 'transcribe' && !batch.transcriptReady && hasSource && batch.transcriptionAttempts === job.attempt && (batch.transcriptionPreDispatchReleases ?? 0) < maxPreDispatchReleases) {
                  batch.transcriptionPreDispatchReleases = (batch.transcriptionPreDispatchReleases ?? 0) + 1;
                } else if (job.stage === 'generate' && batch.transcriptReady && hasTranscript) {
                  const abandoned = batch.slots.find(entry => entry.id === job.slotId);
                  if (abandoned?.status === 'pending' && abandoned.attempts === job.attempt && !correctionUnsaved(abandoned) && (abandoned.feature !== 'short_videos' || hasSource) && (abandoned.preDispatchReleases ?? 0) < maxPreDispatchReleases) abandoned.preDispatchReleases = (abandoned.preDispatchReleases ?? 0) + 1;
                }
              }
              if (!finalAttemptRecorded(prior) && prior?.status !== 'discarded') transaction.set(priorEvent, { status: 'interrupted', endedAt: now, errorCode: 'worker_interrupted' }, { merge: true });
            }
            const slot = batch.transcriptReady ? batch.slots.find((entry) => entry.status === 'pending') ?? null : null;
            const attempts = batch.transcriptReady ? slot?.attempts ?? maxAttempts : batch.transcriptionAttempts;
            const chargedAttempts = attempts - (batch.transcriptReady ? slot?.preDispatchReleases ?? 0 : batch.transcriptionPreDispatchReleases ?? 0);
            if ((chargedAttempts >= maxAttempts || correctionUnsaved(slot)) && batch.transcriptReady && slot && allowed && reserved && project.status !== 'deleted' && hasTranscript && batch.deadline > now) {
              slot.status = 'failed'; slot.errorCode = correctionUnsaved(slot) ? 'length_correction_interrupted' : 'attempts_exhausted';
              safeReleaseSlotFunding(usage, slot, batch);
              advanceBatch(transaction, candidate.ref, job, batch, project, usage, processing, now);
              return null;
            }
            if (reservationState === 'corrupt' || project.status === 'deleted' || (batch.transcriptReady ? !hasTranscript || !slot : !hasSource) || batch.deadline <= now || !allowed || !reserved || chargedAttempts >= maxAttempts) {
              const code = reservationState === 'corrupt' ? 'corrupt_slot_charge'
                : !allowed ? 'subscription_required'
                : !reserved ? 'allowance_exceeded'
                : project.status === 'deleted' ? 'project_deleted'
                : batch.intent === 'import_transcription' && !batch.transcriptReady && batch.deadline <= now ? 'transcription_expired'
                : batch.intent === 'import_transcription' && !batch.transcriptReady && chargedAttempts >= maxAttempts ? 'transcription_attempts_exhausted'
                : !batch.transcriptReady && !hasSource ? 'source_expired'
                : batch.transcriptReady && !hasTranscript ? 'transcript_unavailable'
                : batch.transcriptReady && !slot && !hasSource && batch.slots.some(entry => entry.errorCode === 'source_expired') ? 'source_expired'
                : 'generation_expired';
              if (reservationState === 'corrupt') corruptBatch = { projectId: project.id, batchId: batch.id ?? 'batch' };
              if (batch.intent === 'import_transcription' && !batch.transcriptReady && ['subscription_required', 'allowance_exceeded', 'transcription_expired', 'transcription_attempts_exhausted', 'corrupt_slot_charge'].includes(code)) batch.transcriptionFailure = { code, retryable: code !== 'corrupt_slot_charge' };
              failPending(batch, usage, code);
              if (processing.active !== project.id && batch.intent !== 'import_transcription') processing.queued = Math.max(0, processing.queued - 1);
              finishBatch(transaction, batch, project, usage, processing, now);
              return null;
            }
            const stage = batch.transcriptReady ? 'generate' as const : 'transcribe' as const;
            const attempt = attempts + 1;
            if (slot) slot.attempts = attempt;
            else batch.transcriptionAttempts = attempt;
            if (processing.active !== project.id && batch.intent !== 'import_transcription') processing.queued = Math.max(0, processing.queued - 1);
            processing.active = project.id;
            batch.status = stage === 'transcribe' ? 'transcribing' : 'generating';
            if (stage === 'transcribe') batch.transcriptionStage = 'preparing_audio';
            batch.updatedAt = now;
            const claimId = createId();
            const leaseUntil = now + leaseMilliseconds;
            const claimedTranscriptExpiry: number | null = hasTranscript ? transcriptExpiry(transcript!, retention) : null;
            const claim: GenerationClaim = { project: { ...project, sourceExpiresAt: sourceExpiry(project, retention) }, batch, workerId, claimId, stage, slot, attempt, startedAt: now, leaseUntil, transcriptExpiresAt: claimedTranscriptExpiry !== null && Number.isFinite(claimedTranscriptExpiry) ? claimedTranscriptExpiry : null };
            if (!hasSource) writeLedgers(transaction, db, job.uid, usage);
            transaction.set(runtimeRef(job.uid), processing);
            transaction.set(batchRef(job.uid, job.projectId), batch, { merge: true });
            transaction.set(candidate.ref, { ...job, importOwner: null, claimId, workerId, availableAt: leaseUntil, stage, slotId: slot?.id ?? null, attempt, startedAt: now });
            if (project.preparation && stage === 'transcribe') transaction.update(projectRef(project.uid, project.id), { preparation: 'transcribing', transcriptionStage: 'preparing_audio', updatedAt: now });
            recordRunningEvent(transaction, claim, now);
            return claim;
          }));
          if (corruptBatch) {
            workerEvent('generation.corrupt_batch_failed', { projectId: corruptBatch.projectId, batchId: corruptBatch.batchId, code: 'corrupt_slot_charge' }, 'error');
          }
          if (result) return result;
        }
        if (candidates.size < pageSize) { cursor = undefined; return null; }
      }
      return null;
    },
    async markProviderInvoked(claim, metadata, now) {
      return db.runTransaction(async (transaction) => {
        const job = (await transaction.get(jobs.doc(generationJobId(claim.project.id, claim.batch.id)))).data() as Job | undefined;
        const resources = await claimResources(transaction, claim, now);
        const existingEvent = (await transaction.get(eventRef(claim))).data();
        if (!validClaim(job, claim, now) || !resources.available) return false;
        if (claim.stage === 'transcribe') {
          transaction.set(batchRef(claim.project.uid, claim.project.id), { transcriptionStage: 'transcribing', updatedAt: now }, { merge: true });
          if (resources.project?.preparation) transaction.update(projectRef(claim.project.uid, claim.project.id), { transcriptionStage: 'transcribing', updatedAt: now });
        }
        const slot = resources.batch?.slots.find(entry => entry.id === claim.slot?.id);
        // A saved plan settles the correction, so only a reuse of it may proceed.
        if (slot?.lengthCorrectionStarted && (metadata.lengthCorrection || !slot.plan)) return false;
        // Reserve the single correction before dispatch, including crash/lease recovery.
        if (metadata.lengthCorrection) {
          if (!slot || claim.stage !== 'generate') return false;
          slot.lengthCorrectionStarted = true;
          transaction.set(batchRef(claim.project.uid, claim.project.id), { slots: resources.batch!.slots }, { merge: true });
        }
        // Keep observed call details, but the in-flight correction makes totals unknown.
        transaction.set(eventRef(claim), {
          ...(metadata.lengthCorrection ? { units: { ...metadata.lengthCorrection.usage, inputTokens: null, outputTokens: null, nonCachedInputTokens: null, cacheReadTokens: null, cacheWriteTokens: null }, lengthCorrectionStarted: true } : {}),
          providerStartedAt: typeof existingEvent?.providerStartedAt === 'number' ? existingEvent.providerStartedAt : now,
          provider: metadata.provider, model: metadata.model, promptVersion: metadata.promptVersion ?? null,
          cost: { status: 'unknown', amountMicros: null, currency: 'USD', rateSnapshot: metadata.rates },
        }, { merge: true });
        return true;
      });
    },
    async savePlan(claim, plan, now) {
      return db.runTransaction(async (transaction) => {
        const job = (await transaction.get(jobs.doc(generationJobId(claim.project.id, claim.batch.id)))).data() as Job | undefined;
        const resources = await claimResources(transaction, claim, now);
        const slot = resources.batch?.slots.find(entry => entry.id === claim.slot?.id);
        if (!validClaim(job, claim, now) || !resources.available || !slot) return false;
        slot.plan = { value: plan.value, ...(plan.focus ? { focus: plan.focus } : {}), usage: plan.usage, provider: plan.provider, model: plan.model, rates: plan.rates, promptVersion: plan.promptVersion };
        transaction.set(batchRef(claim.project.uid, claim.project.id), { slots: resources.batch!.slots }, { merge: true });
        // The paid plan stays billed to this attempt even if its worker never reports back.
        transaction.set(eventRef(claim), { units: plan.usage, cost: estimateCost(plan.usage, plan.rates, claim.stage) }, { merge: true });
        return true;
      });
    },
    async markMomentsInvoked(claim, metadata, now) {
      return db.runTransaction(async (transaction) => {
        const job = (await transaction.get(jobs.doc(generationJobId(claim.project.id, claim.batch.id)))).data() as Job | undefined;
        const resources = await claimResources(transaction, claim, now);
        if (!validClaim(job, claim, now) || !resources.available) return false;
        const ref = account(claim.project.uid).collection('usageEvents').doc(generationEventId(claim.project.id, claim.batch.id, 'moments', null, claim.attempt));
        transaction.set(ref, {
          uid: claim.project.uid, projectId: claim.project.id, batchId: claim.batch.id ?? 'batch',
          stage: 'moments', outputId: null, attempt: claim.attempt,
          provider: metadata.provider, model: metadata.model, promptVersion: metadata.promptVersion ?? null,
          credentialSource: 'platform', status: 'running', providerStartedAt: now, startedAt: now, endedAt: null, errorCode: null,
          cost: { status: 'unknown', amountMicros: null, currency: 'USD', rateSnapshot: metadata.rates },
        }, { merge: true });
        return true;
      });
    },
    async renew(claim, now, leaseMilliseconds) {
      return db.runTransaction(async (transaction) => {
        const job = (await transaction.get(jobs.doc(generationJobId(claim.project.id, claim.batch.id)))).data() as Job | undefined;
        const resources = await claimResources(transaction, claim, now);
        if (!validClaim(job, claim, now) || !resources.available) return false;
        if (claim.importOwner) return true;
        claim.project.sourceExpiresAt = sourceExpiry(resources.project!, resources.retention);
        const renewedTranscriptExpiry: number | null = resources.transcript ? transcriptExpiry(resources.transcript, resources.retention) : null;
        claim.transcriptExpiresAt = renewedTranscriptExpiry !== null && Number.isFinite(renewedTranscriptExpiry) ? renewedTranscriptExpiry : null;
        transaction.update(jobs.doc(generationJobId(claim.project.id, claim.batch.id)), { availableAt: now + leaseMilliseconds });
        return true;
      });
    },
    async saveTranscript(claim, result, now) {
      const transcript = validateTranscript(result.value, claim.project.source.durationSeconds!);
      let moments: ReturnType<typeof validateSuggestedMoments> = [];
      if (result.value.moments?.length) {
        try { moments = validateSuggestedMoments(result.value.moments, transcript, claim.project.source.durationSeconds!); }
        catch (error) {
          workerEvent('generation.moments_invalid', { projectId: claim.project.id, batchId: claim.batch.id ?? 'batch', code: safeWorkerCode(error) }, 'warn');
          moments = [];
        }
      }
      return db.runTransaction(async (transaction) => {
        const verified = await verifyClaimTransaction(transaction, claim, now);
        if (!verified) return discardIfNotFinal(transaction, claim, now, result, 'stale_generation');
        const { jobRef, job, project, batch, retention, usage } = verified;
        const processing = batch.intent ? runtime((await transaction.get(runtimeRef(project.uid))).data()) : undefined;
        const policy = retentionPolicy('transcript', batch.retentionOrigin, retention);
        transaction.set(transcriptRef(project.uid, project.id), { ...transcript, ...(moments.length ? { moments } : {}), ...(claim.importOwner ? { stagedImport: { operationId: claim.importOwner.operationId, sourceSha256: claim.project.sourceSha256!, durationSeconds: claim.project.source.durationSeconds! } } : {}), ...(claim.project.sourceSha256 ? { sourceSha256: claim.project.sourceSha256 } : {}), retention: policy, createdAt: now, expiresAt: policy.promisedUntil, cleanupAt: policy.promisedUntil });
        if (batch.intent) {
          batch.transcriptReady = true;
          batch.transcriptionFailure = null;
          batch.errorCode = null;
          finishBatch(transaction, batch, project, usage, processing!, now);
        } else {
          transaction.set(batchRef(project.uid, project.id), { transcriptReady: true, transcriptionFailure: null, transcriptionStage: FieldValue.delete(), status: 'generating', updatedAt: now }, { merge: true });
          if (project.preparation) transaction.update(projectRef(project.uid, project.id), { transcriptionStage: FieldValue.delete(), updatedAt: now });
          transaction.set(jobRef, { ...job, availableAt: now, claimId: null, workerId: null });
        }
        recordEvent(transaction, claim, now, 'succeeded', result, null);
        return true;
      });
    },
    async recordMomentsEvent(claim, outcome, now) {
      const startedAt = outcome.startedAt ?? claim.startedAt;
      const ref = account(claim.project.uid).collection('usageEvents').doc(generationEventId(claim.project.id, claim.batch.id, 'moments', null, claim.attempt));
      await db.runTransaction(async (transaction) => {
        const job = (await transaction.get(jobs.doc(generationJobId(claim.project.id, claim.batch.id)))).data() as Job | undefined;
        transaction.set(ref, {
          uid: claim.project.uid, projectId: claim.project.id, batchId: claim.batch.id ?? 'batch',
          stage: 'moments', outputId: null, attempt: claim.attempt,
          provider: outcome.provider, model: outcome.model, promptVersion: outcome.promptVersion ?? null,
          credentialSource: 'platform', providerStartedAt: startedAt, status: validClaim(job, claim, now) ? outcome.status : 'discarded',
          startedAt, endedAt: now,
          units: { ...outcome.usage, processingMilliseconds: Math.max(0, now - startedAt) },
          cost: estimateCost(outcome.usage, outcome.rates, 'moments'),
          errorCode: outcome.errorCode,
        }, { merge: true });
      });
    },
    async saveOutput(claim, result, now) {
      const feature = claim.slot!.feature;
      let text: string;
      let thread: ReturnType<typeof validateXThread> | null = null;
      let threadSettings: ReturnType<typeof threadControls>;
      let longForm: ReturnType<typeof validateLongForm> | null = null;
      let carousel: ReturnType<typeof validateCarousel> | null = null;
      let video: ReturnType<typeof validateShortVideo> | null = null;
      switch (feature) {
        case 'short_videos': {
          const transcript = await this.transcript(claim.project.uid, claim.project.id, now);
          if (!transcript) throw new GenerationError(502, 'transcript_unavailable', 'The saved transcript is unavailable.');
          video = validateShortVideo(result.value, transcript, claim.project.source.durationSeconds!, claim.batch.controls);
          text = video.text;
          break;
        }
        case 'carousels': {
          carousel = validateCarousel(result.value, claim.batch.controls);
          text = carousel.text;
          break;
        }
        case 'blogs':
        case 'newsletters': {
          longForm = validateLongForm(result.value, feature);
          text = longForm.text;
          break;
        }
        case 'x_posts': {
          threadSettings = threadControls(claim.batch.controls);
          if (threadSettings) {
            thread = validateXThread(result.value, threadSettings);
            text = thread.text;
          } else {
            text = validatePost({ text: result.value }, 'x_posts');
          }
          break;
        }
        case 'linkedin_posts': {
          text = validatePost({ text: result.value }, 'linkedin_posts');
          break;
        }
        default: {
          const _exhaustive: never = feature;
          throw new Error(`Unsupported feature: ${String(_exhaustive)}`);
        }
      }
      const content = { text, data: thread?.content ?? longForm?.content ?? carousel?.content ?? video?.content };
      if (carousel && (!Array.isArray(result.assets) || result.assets.length !== carousel.content.slides.length || result.assets.some((asset, index) => asset.id !== `slide-${index + 1}` || asset.storagePath !== assetPath(claim.project.uid, claim.project.id, claim.slot!.id, claim.attempt, index + 1) || asset.contentType !== 'image/png' || asset.width !== carouselLimits.width || asset.height !== carouselLimits.height || !Number.isSafeInteger(asset.bytes) || asset.bytes <= 0 || asset.bytes > carouselLimits.maxImageBytes))) throw new GenerationError(502, 'carousel_render_failed', 'Every carousel image is required before delivery.');
      if (video && (!Array.isArray(result.assets) || result.assets.length !== 1 || result.assets.some((asset) => {
        const planned = shortVideoDuration(video.content);
        const maxRendered = Math.min(shortVideoLimits.maxSeconds, planned + video.content.segments.length * 2 * shortVideoLimits.maxCutPaddingSeconds);
        return asset.id !== 'clip' || asset.storagePath !== videoPath(claim.project.uid, claim.project.id, claim.slot!.id, claim.attempt) || asset.contentType !== 'video/mp4' || asset.width !== shortVideoLimits.width || asset.height !== shortVideoLimits.height || !Number.isSafeInteger(asset.bytes) || asset.bytes <= 0 || asset.bytes >= shortVideoLimits.maxBytes || !Number.isFinite(asset.durationSeconds) || asset.durationSeconds! < planned - 0.15 - video.content.segments.length / shortVideoLimits.framesPerSecond || asset.durationSeconds! > maxRendered + 0.15;
      }))) throw new GenerationError(502, 'video_render_failed', 'A validated video file is required before delivery.');
      return db.runTransaction(async (transaction) => {
        const verified = await verifyClaimTransaction(transaction, claim, now);
        if (!verified) return discardIfNotFinal(transaction, claim, now, result, 'stale_generation');
        const { jobRef, job, project, batch, plan, retention, usage } = verified;
        const slot = batch.slots.find((entry) => entry.id === claim.slot!.id)!;
        if (slot.status !== 'pending') return false;
        delete slot.plan;
        const processing = runtime((await transaction.get(runtimeRef(project.uid))).data());
        const contentFingerprint = outputFingerprint(feature, content);
        const sameFeature = outputRefs(project.uid, project.id).where('feature', '==', feature);
        const previous = await transaction.get(contentFingerprint !== null ? sameFeature.where('contentFingerprint', '==', contentFingerprint) : sameFeature);
        const priorRetention = await readRetentionContext(db, project.uid, plan, previous.docs.map(doc => (doc.data() as GeneratedOutput).retention), transaction);
        // Projects from before the stored counter count their saved outputs once, here; quarantined outputs are hidden, so they do not count.
        const draftCount = typeof project.draftCount === 'number' ? project.draftCount : (await transaction.get(outputRefs(project.uid, project.id).count())).data().count
          - (await transaction.get(outputRefs(project.uid, project.id).where('retentionCleanupError', '==', 'retention_facts_unavailable').count())).data().count;
        const canonical = canonicalOutput(feature, content);
        const duplicate = previous.docs.some(document => {
          const saved = document.data() as GeneratedOutput;
          return retainedOutput(saved, now, priorRetention) !== null && canonical !== null && canonicalOutput(feature, saved) === canonical;
        });
        if (duplicate) {
          safeReleaseSlotFunding(usage, slot, batch);
          slot.status = 'failed'; slot.errorCode = 'duplicate_generated_output';
          batch.updatedAt = now;
          recordEvent(transaction, claim, now, 'failed', result, 'duplicate_generated_output');
          advanceBatch(transaction, jobRef, job, batch, project, usage, processing, now, true);
          return false;
        }
        const charge = slotCharge(slot, batch);
        const delivered = thread ? thread.content.posts.length : charge.amount;
        if (thread && (!batch.accounting || delivered > charge.amount)) throw new GenerationError(502, 'invalid_generation_controls', 'The delivered thread exceeds its accepted reservation.');
        settleFunding(usage, slotOwners(slot, batch), charge.key, delivered);
        if (thread) { slot.deliveredCredits = delivered; slot.deliveredPosts = delivered; }
        // Imports accepted before import-time settlement can still hold a legacy reservation.
        if (!project.sourceAllowanceConsumed && project.reservedSourceSeconds > 0) {
          settleFunding(usage, sourceOwners(project), 'sourceSeconds');
          transaction.update(projectRef(project.uid, project.id), { reservedSourceSeconds: 0, sourceAllowanceConsumed: true });
        }
        transaction.update(projectRef(project.uid, project.id), { draftCount: draftCount + 1 });
        const policy = retentionPolicy('output', batch.retentionOrigin, retention);
        slot.status = 'ready'; slot.errorCode = null;
        batch.updatedAt = now;
        // The user's own focus names the draft; otherwise the label the model wrote with it.
        const focus = batch.controls?.focus ? focusLabel(batch.controls.focus) : result.focus;
        transaction.set(outputRefs(project.uid, project.id).doc(slot.id), { id: slot.id, feature: slot.feature, text, ...(focus ? { focus } : {}), ...(contentFingerprint ? { contentFingerprint } : {}), ...(thread ? { data: thread.content, deliveredPosts: delivered, credits: delivered, requestedMaxPosts: threadSettings!.maxPosts } : {}), ...(longForm ? { data: longForm.content } : {}), ...(carousel ? { data: carousel.content, assets: result.assets } : {}), ...(video ? { data: video.content, assets: result.assets } : {}), createdAt: now, expiresAt: policy.promisedUntil, cleanupAt: policy.promisedUntil, retention: policy, model: result.model, promptVersion: result.promptVersion ?? null });
        recordEvent(transaction, claim, now, 'succeeded', result, null);
        advanceBatch(transaction, jobRef, job, batch, { ...project, reservedSourceSeconds: 0 }, usage, processing, now);
        return true;
      });
    },
    async fail(claim, failure, now) {
      return db.runTransaction(async (transaction) => {
        const jobRef = jobs.doc(generationJobId(claim.project.id, claim.batch.id));
        const job = (await transaction.get(jobRef)).data() as Job | undefined;
        if (!validClaim(job, claim, now)) return discardIfNotFinal(transaction, claim, now, failure, failure.code);
        const resources = await claimResources(transaction, claim, now);
        if (!resources.project || !resources.batch || !resources.importOwned || (resources.batch.id ?? 'batch') !== (claim.batch.id ?? 'batch')) return discardIfNotFinal(transaction, claim, now, failure, failure.code);
        const project = resources.project;
        const batch = resources.batch;
        const usage = resources.usage;
        const processing = runtime((await transaction.get(runtimeRef(project.uid))).data());
        const event = (await transaction.get(eventRef(claim))).data();
        const slot = batch.slots.find(entry => entry.id === claim.slot?.id);
        // Only durable proof of no dispatch can waive a shutdown attempt. Keep its
        // ordinal unique so stale claims, usage events and asset paths stay fenced.
        const preDispatchReleases = slot ? slot.preDispatchReleases ?? 0 : batch.transcriptionPreDispatchReleases ?? 0;
        if (failure.code === 'worker_shutdown' && event?.providerStartedAt === null && resources.available && !correctionUnsaved(slot) && preDispatchReleases < maxPreDispatchReleases) {
          if (slot) slot.preDispatchReleases = preDispatchReleases + 1;
          else batch.transcriptionPreDispatchReleases = preDispatchReleases + 1;
          recordEvent(transaction, claim, now, 'interrupted', failure, failure.code);
          transaction.set(jobRef, { ...job, availableAt: now + 1_000, claimId: null, workerId: null });
          transaction.set(batchRef(project.uid, project.id), { ...batch, updatedAt: now }, { merge: true });
          return true;
        }
        const chargedAttempt = claim.attempt - (slot ? slot.preDispatchReleases ?? 0 : batch.transcriptionPreDispatchReleases ?? 0);
        recordEvent(transaction, claim, now, 'failed', failure, failure.code);
        if (failure.retryable && !correctionUnsaved(slot) && (!batch.intent || batch.intent === 'import_transcription' && event?.providerStartedAt === null) && resources.available && chargedAttempt < maxAttempts && batch.deadline > now) {
          transaction.set(jobRef, { ...job, availableAt: now + boundedBackoff(chargedAttempt), claimId: null, workerId: null });
          transaction.set(batchRef(project.uid, project.id), { errorCode: failure.code, updatedAt: now }, { merge: true });
          return true;
        }
        if (claim.stage === 'transcribe') batch.transcriptionFailure = { code: failure.code, retryable: failure.retryable, ...(rejectsTranscriptionSource(failure.code, failure.validation) ? { sourceRejectedVersion: transcriptionSourceRulesVersion } : {}) };
        if (claim.stage === 'transcribe' || !resources.authorized || !resources.reserved) failPending(batch, usage, failure.code);
        else {
          slot!.status = 'failed'; slot!.errorCode = failure.code;
          safeReleaseSlotFunding(usage, slot!, batch);
        }
        batch.updatedAt = now;
        advanceBatch(transaction, jobRef, job!, batch, project, usage, processing, now);
        return true;
      });
    },
    async cleanup(now, signal) {
      for (const kind of ['transcripts', 'outputs', 'generation'] as const) {
        if (signal?.aborted) return;
        const candidateField = kind === 'generation' ? 'snapshotCleanupAt' : 'cleanupAt';
        let query = db.collectionGroup(kind).where(candidateField, '<=', now).limit(pageSize);
        const after = cleanupCursors.get(kind);
        if (after) query = query.startAfter(after);
        const due = await query.get();
        for (const candidate of due.docs) {
          if (signal?.aborted) return;
          const match = /^accounts\/([^/]+)\/projects\/([^/]+)\/(?:transcripts|outputs|generation)\/([^/]+)$/.exec(candidate.ref.path);
          if (!match) continue;
          const [, uid, projectId] = match;
          try {
            await db.runTransaction(async transaction => {
              const saved = await transaction.get(candidate.ref);
              if (!saved.exists) return;
              const value = saved.data()!;
              const project = (await transaction.get(projectRef(uid, projectId))).data() as Project | undefined;
              const access = (await transaction.get(grantRef(uid))).data();
              const policy = kind === 'generation' ? value.snapshotRetention : value.retention;
              const retention = await readRetentionContext(db, uid, access, [policy], transaction);
              const state = resolveRetention({ kind: kind === 'transcripts' ? 'transcript' : 'output', retention: policy }, now, retention);
              // A quarantined output is hidden and never cleaned up, so it leaves draftCount here, once.
              const counted = kind === 'outputs' && project && project.status !== 'deleted' && typeof project.draftCount === 'number' && value.retentionCleanupError !== 'retention_facts_unavailable';
              if (project && project.status !== 'deleted' && !state.valid) {
                transaction.update(candidate.ref, { [candidateField]: null, retentionCleanupError: 'retention_facts_unavailable' });
                if (counted) transaction.update(projectRef(uid, projectId), { draftCount: FieldValue.increment(-1) });
                workerEvent('cleanup.quarantined', { projectId, code: 'retention_facts_unavailable' }, 'error');
                return;
              }
              if (project && project.status !== 'deleted' && state.available) {
                transaction.update(candidate.ref, { [candidateField]: state.expiresAt, ...(kind === 'generation' ? { snapshotExpiresAt: state.expiresAt } : { expiresAt: state.expiresAt }) });
                return;
              }
              if (kind === 'generation') {
                transaction.update(candidate.ref, { brand: FieldValue.delete(), controls: FieldValue.delete(), slots: ((value.slots ?? []) as Slot[]).map(({ plan: _plan, ...slot }) => slot), snapshotCleanupAt: null });
              } else {
                transaction.delete(candidate.ref);
                if (counted) transaction.update(projectRef(uid, projectId), { draftCount: FieldValue.increment(-1) });
                if (kind === 'outputs') {
                  if (value.assets !== undefined && !Array.isArray(value.assets)) throw new Error('Invalid output assets.');
                  queueStorageCleanup(transaction, db.collection('assetCleanup').doc(sha256Hex(candidate.ref.path)), (value.assets ?? []).map((asset: OutputAsset) => asset.storagePath), now);
                }
              }
            });
          } catch (error) {
            workerEvent('cleanup.failed', { projectId, phase: kind, code: safeWorkerCode(error) }, 'error');
          }
        }
        if (due.size === pageSize) cleanupCursors.set(kind, due.docs.at(-1)!);
        else cleanupCursors.delete(kind);
      }
      if (signal?.aborted) return;
      let deletedQuery = db.collectionGroup('projects').where('deletedAt', '>', 0).limit(pageSize);
      const afterDeleted = cleanupCursors.get('projects');
      if (afterDeleted) deletedQuery = deletedQuery.startAfter(afterDeleted);
      const deleted = await deletedQuery.get();
      for (const entry of deleted.docs) {
        if (signal?.aborted) return;
        try {
          await db.runTransaction(async transaction => {
            const project = (await transaction.get(entry.ref)).data();
            if (project?.status !== 'deleted') return;
            const children = await Promise.all(['outputs', 'transcripts', 'generation', 'generationRequests'].map(name => transaction.get(entry.ref.collection(name).limit(pageSize))));
            const paths = children[0].docs.flatMap(doc => {
              const assets = doc.data().assets;
              if (assets !== undefined && !Array.isArray(assets)) throw new Error('Invalid output assets.');
              return (assets ?? []).map((asset: OutputAsset) => asset.storagePath);
            });
            queueStorageCleanup(transaction, db.collection('assetCleanup').doc(`${entry.id}-deleted-payload-${createId()}`), paths, now);
            for (const page of children) for (const doc of page.docs) transaction.delete(doc.ref);
            if (children.every(page => page.empty)) transaction.delete(entry.ref);
          });
        } catch (error) {
          workerEvent('cleanup.failed', { projectId: entry.id, phase: 'deleted project', code: safeWorkerCode(error) }, 'error');
        }
      }
      if (deleted.size === pageSize) cleanupCursors.set('projects', deleted.docs.at(-1)!);
      else cleanupCursors.delete('projects');
      if (signal?.aborted) return;
      if (storage) await runStorageCleanup(db, storage, now, async (owner, paths) => {
        return db.runTransaction(async transaction => {
          const project = (await transaction.get(projectRef(owner.uid, owner.projectId))).data() as Project | undefined;
          const batch = (await transaction.get(batchRef(owner.uid, owner.projectId))).data() as GenerationBatch | undefined;
          const outputIds = [...new Set(paths.map(path => /\/outputs\/([^/]+)\//.exec(path)?.[1]).filter((id): id is string => !!id))];
          const outputs = await Promise.all(outputIds.map(id => transaction.get(outputRefs(owner.uid, owner.projectId).doc(id))));
          if (outputs.some(doc => { const assets = doc.exists ? doc.data()!.assets : undefined; return Array.isArray(assets) && assets.some((asset: OutputAsset) => paths.includes(asset.storagePath)); })) return false;
          if (project && project.status !== 'deleted') {
            if (project.status === 'source_ready' && [project.storagePath, project.thumbnailStoragePath].some(path => path && paths.includes(path))) return false;
            if (['queued', 'importing'].includes(project.status) && project.importUpload && project.importUpload.operationId === project.importOperationId && paths.includes(project.importUpload.storagePath)) return false;
            if (project.status === 'importing' && paths.some(path => path.includes(`/source/attempt-${project.attempts}.`))) return false;
          }
          if (batch && isActiveBatch(batch) && batch.slots.some(slot => slot.status === 'pending' && paths.some(path => path.includes(`/outputs/${slot.id}/attempt-${slot.attempts}/`)))) return false;
          return true;
        });
      }, { signal });
    },
  };
}
