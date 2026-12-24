import { traceWorkerAwait, workerTrace } from '../worker-trace.js';
import { workerEvent, safeWorkerCode } from '../worker-health.js';
import { anthropicDefaults, suggestedMomentLimits } from './config.js';
import { readValidationIssue } from './diagnostics.js';
import { createId, HttpError } from '../shared/id.js';
import { isRetryableHttpStatus } from '../projects/source.js';
import { GenerationError, unknownUsage, type GenerationProviders, type GenerationStore, type MomentsEventOutcome, type RateSnapshot, type GenerationUsage, type ShortVideoContent, type Transcript, type CarouselContent, type EditFrames, type ShortVideoSegment, type GenerationClaim, type OutputAsset, type ProviderRequest, type AttemptResult, type GenerationValue } from './service.js';
import { validateCarousel, validateShortVideo } from './validation.js';

export function addTextCalls(usage: GenerationUsage, calls: NonNullable<GenerationUsage['textCalls']>): GenerationUsage {
  const total: GenerationUsage = { ...usage, textCalls: [...usage.textCalls ?? [], ...calls] };
  for (const key of ['inputTokens', 'outputTokens', 'nonCachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) {
    total[key] = calls.reduce<number | null>((sum, call) => sum === null || call.usage[key] === null ? null : sum + call.usage[key]!, usage[key]);
  }
  return total;
}

export function createGenerationWorker({ store, providers, now = Date.now, workerId = createId(), leaseMilliseconds = 60_000, stageTimeoutMilliseconds = anthropicDefaults.stageTimeoutMilliseconds, renderTimeoutMilliseconds, renderCarousel, renderVideo, stageSource, deleteAsset }: {
  store: GenerationStore; providers: GenerationProviders; now?: () => number; workerId?: string; leaseMilliseconds?: number; stageTimeoutMilliseconds?: number;
  renderTimeoutMilliseconds?: { carousels?: number; short_videos?: number };
  renderCarousel?: (plan: CarouselContent, claim: GenerationClaim, signal: AbortSignal) => Promise<OutputAsset[]>;
  renderVideo?: (plan: ShortVideoContent, claim: GenerationClaim, transcript: Transcript, signal: AbortSignal, options: { deadline: number; onUsage: (calls: NonNullable<GenerationUsage['textCalls']>) => void; localSource?: string }) => Promise<OutputAsset[]>;
  /** Stages a short video's source once per claim: stills for the edit turn, then the same file for render. */
  stageSource?: (claim: GenerationClaim, signal: AbortSignal) => Promise<{ source: string; frames: (segments: ShortVideoSegment[], signal: AbortSignal) => Promise<EditFrames>; cleanup: () => Promise<void> }>;
  deleteAsset?: (path: string) => Promise<void>;
}) {
    async function runClaim(claim: GenerationClaim, shutdown?: AbortSignal, localSource?: string) {
      const started = now();
      const trace = { projectId: claim.project.id, batchId: claim.batch.id ?? 'batch', slotId: claim.slot?.id ?? 'transcript', stage: claim.stage, attempt: claim.attempt };
      let metadata: { provider: string; model: string | null; rates: RateSnapshot | null; promptVersion?: string | null } = { provider: claim.stage === 'transcribe' ? 'deepgram' : 'anthropic', model: null, rates: null, promptVersion: null };
      if (shutdown?.aborted) {
        await traceWorkerAwait('generation.save-failure', () => store.fail(claim, { code: 'worker_shutdown', retryable: true, usage: unknownUsage(), ...metadata }, now()), trace);
        return true;
      }
      workerTrace('generation:claimed', trace);
      workerEvent('generation.claimed', trace);
      const controller = new AbortController();
      const stop = () => controller.abort();
      shutdown?.addEventListener('abort', stop, { once: true });
      let finished = false;
      let saveAttempted = false;
      let leaseLost = false;
      let pendingRenewal: Promise<void> | undefined;
      let completed: { usage: GenerationUsage; provider: string; model: string; rates: RateSnapshot | null; promptVersion: string | null } | undefined;
      let rendered: OutputAsset[] = [];
      const stagingStop = new AbortController();
      let staging: Promise<Awaited<ReturnType<NonNullable<typeof stageSource>>> | undefined> | undefined;
      const cleanupAssets = async () => {
        if (!store.referencesAssets) return;
        try { if (await traceWorkerAwait('generation.check-saved-assets', () => store.referencesAssets!(claim.project.uid, claim.project.id, claim.slot!.id, rendered.map(asset => asset.storagePath)), trace)) return; }
        catch { return; }
        for (const asset of rendered) {
          await traceWorkerAwait('generation.delete-unused-asset', async () => deleteAsset?.(asset.storagePath), trace).catch(() => undefined);
        }
      };
      const stageWatchdog = stageTimeoutMilliseconds + anthropicDefaults.stageTimeoutSlackMilliseconds;
      const stale = (): never => { throw new GenerationError(409, 'stale_generation', 'This processing attempt is no longer active.'); };
      const checkActive = () => {
        if (leaseLost) stale();
        if (shutdown?.aborted) throw new GenerationError(503, 'worker_shutdown', 'Worker is shutting down.', true);
        if (controller.signal.aborted) throw new GenerationError(503, 'generation_interrupted', 'This processing attempt was interrupted.', true);
      };
      let fixedDeadline = Math.min(claim.batch.deadline, now() + stageTimeoutMilliseconds);
      const effectiveDeadline = () => {
        const sourceDeadline = (claim.stage === 'transcribe' || claim.slot?.feature === 'short_videos') && Number.isFinite(claim.project.sourceExpiresAt) ? claim.project.sourceExpiresAt! : claim.batch.deadline;
        const transcriptDeadline = claim.stage === 'generate' && Number.isFinite(claim.transcriptExpiresAt) ? claim.transcriptExpiresAt! : claim.batch.deadline;
        return Math.min(fixedDeadline, sourceDeadline, transcriptDeadline);
      };
      let timeout = setTimeout(() => controller.abort(), Math.max(1, fixedDeadline - now()));
      let resourceTimeout: ReturnType<typeof setTimeout> | undefined;
      const armResources = () => {
        if (resourceTimeout) clearTimeout(resourceTimeout);
        if (finished || controller.signal.aborted) return;
        resourceTimeout = setTimeout(renewResources, Math.max(1, effectiveDeadline() - now()));
      };
      const renewResources = () => {
        if (finished || controller.signal.aborted || pendingRenewal) return;
        pendingRenewal = (async () => {
          try {
            if (!await traceWorkerAwait('generation.renew', () => store.renew(claim, now(), leaseMilliseconds), trace, true)) { leaseLost = true; controller.abort(); }
            else if (effectiveDeadline() <= now()) controller.abort();
            else armResources();
          } catch (error) {
            workerEvent('generation.renew_failed', { ...trace, code: safeWorkerCode(error) }, 'warn');
            controller.abort();
          }
        })().finally(() => { pendingRenewal = undefined; });
      };
      // Local import work shares the intake lease; it never starts another heartbeat.
      if (!claim.importOwner) armResources();
      const heartbeat = claim.importOwner ? undefined : setInterval(renewResources, Math.max(10, Math.floor(leaseMilliseconds / 3)));
      const onRequest = async (value: ProviderRequest) => {
        metadata = value;
        checkActive();
        if (!await traceWorkerAwait('generation.mark-provider', () => store.markProviderInvoked(claim, value, now()), trace)) { leaseLost = true; stale(); }
      };
      try {
        checkActive();
        if (claim.stage === 'transcribe') {
          const result = await traceWorkerAwait('generation.transcribe', () => providers.transcribe(claim.project, controller.signal, onRequest, localSource), trace, false, stageWatchdog);
          completed = result;
          const remainingBudget = effectiveDeadline() - now();
          if (providers.extractMoments && !controller.signal.aborted && !shutdown?.aborted && claim.project.source.durationSeconds && remainingBudget >= 5_000) {
            const momentTimeout = Math.min(suggestedMomentLimits.timeoutMilliseconds, remainingBudget - 2_000);
            const momentSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(momentTimeout)]);
            const momentsStartedAt = now();
            const recordMoments = async (outcome: MomentsEventOutcome) => {
              if (!store.recordMomentsEvent) return;
              await traceWorkerAwait('generation.record-moments-event', () => store.recordMomentsEvent!(claim, outcome, now()), trace)
                .catch((err) => workerEvent('generation.moments_event_failed', { ...trace, code: safeWorkerCode(err) }, 'warn'));
            };
            let invoked = false;
            const onMomentsRequest = async (request: ProviderRequest) => {
              if (momentSignal.aborted) return false;
              const ok = !store.markMomentsInvoked || await traceWorkerAwait('generation.mark-moments', () => store.markMomentsInvoked!(claim, request, now()), trace);
              if (ok) invoked = true;
              return ok;
            };
            try {
              const moments = !momentSignal.aborted ? await traceWorkerAwait('generation.extract-moments', () => providers.extractMoments!(result.value, claim.project.source.durationSeconds!, momentSignal, onMomentsRequest), trace, false, momentTimeout + 5_000) : null;
              if (moments) {
                if (moments.value.length) result.value = { ...result.value, moments: moments.value };
                await recordMoments({
                  status: 'succeeded', errorCode: null, usage: moments.usage,
                  provider: moments.provider, model: moments.model, rates: moments.rates,
                  promptVersion: moments.promptVersion, startedAt: momentsStartedAt,
                });
              }
            } catch (error) {
              workerEvent('generation.moments_skipped', { ...trace, code: safeWorkerCode(error) }, 'warn');
              const failed = error instanceof GenerationError ? error : undefined;
              if (invoked) await recordMoments({
                status: 'failed',
                errorCode: error instanceof GenerationError || error instanceof HttpError ? error.code : 'moments_extraction_failed',
                usage: failed?.usage ?? unknownUsage(),
                provider: 'anthropic',
                model: failed?.model ?? null,
                rates: failed?.rates ?? null,
                promptVersion: failed?.promptVersion ?? null,
                startedAt: momentsStartedAt,
              });
            }
          }
          saveAttempted = true;
          const saved = await traceWorkerAwait('generation.save-transcript', () => store.saveTranscript(claim, result, now()), trace);
          workerEvent(saved ? 'generation.transcript_saved' : 'generation.result_discarded', { ...trace, elapsedMilliseconds: now() - started });
        } else {
          const transcript = await traceWorkerAwait('generation.read-transcript', () => store.transcript(claim.project.uid, claim.project.id, now()), trace);
          if (!transcript) throw new GenerationError(502, 'transcript_unavailable', 'The saved transcript is unavailable.');
          const previousOutputs = await traceWorkerAwait('generation.read-previous-outputs', () => store.outputs(claim.project.uid, claim.project.id, now(), claim.slot!.feature, 50), trace);
          checkActive();
          const feature = claim.slot!.feature;
          const renders = feature === 'carousels' || feature === 'short_videos';
          const plan = renders ? claim.slot!.plan : undefined;
          let result: AttemptResult<GenerationValue> | undefined;
          if (plan) {
            try {
              const value = feature === 'carousels' ? validateCarousel(plan.value, claim.batch.controls).content : validateShortVideo(plan.value, transcript, claim.project.source.durationSeconds!, claim.batch.controls).content;
              // The attempt that paid for the plan already recorded its usage.
              result = { ...plan, value, usage: { ...unknownUsage(), inputTokens: 0, outputTokens: 0, nonCachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } };
              completed = result;
              workerEvent('generation.plan_reused', trace);
            } catch (error) {
              workerEvent('generation.plan_discarded', { ...trace, code: safeWorkerCode(error) }, 'warn');
            }
            // Rendering is real work: a crash mid-render must use up an attempt like a provider call does.
            if (result) await onRequest({ provider: plan.provider, model: plan.model, rates: plan.rates, promptVersion: plan.promptVersion });
          }
          if (!result) {
            // Download the source while Claude picks the selection; any staging failure leaves the edit and render as they were.
            const stagingSignal = AbortSignal.any([controller.signal, stagingStop.signal]);
            staging = feature === 'short_videos' && stageSource ? stageSource(claim, stagingSignal).catch(error => {
              // An abort is the claim ending, not a skipped stage.
              if (!stagingSignal.aborted) workerEvent('generation.source_stage_skipped', { ...trace, code: safeWorkerCode(error) }, 'warn');
              return undefined;
            }) : undefined;
            const frames = staging && (async (segments: ShortVideoSegment[], signal: AbortSignal) => {
              const staged = await staging;
              if (!staged) throw new Error('Source is not staged.');
              return staged.frames(segments, signal);
            });
            result = await traceWorkerAwait('generation.provider', () => providers.generate(transcript, claim.slot!, claim.batch.selection, controller.signal, onRequest, { controls: claim.batch.controls, actualDurationSeconds: claim.project.source.durationSeconds ?? undefined, brand: claim.batch.brand, previousOutputs, deadline: effectiveDeadline(), ...(frames ? { frames } : {}) }), trace, false, stageWatchdog);
            completed = result;
            if (renders && store.savePlan && !await traceWorkerAwait('generation.save-plan', () => store.savePlan!(claim, result!, now()), trace)) { leaseLost = true; stale(); }
          }
          if (renders) {
            checkActive();
            if (!await traceWorkerAwait('generation.renew', () => store.renew(claim, now(), leaseMilliseconds), trace, true)) { leaseLost = true; stale(); }
            const renderBudget = feature === 'carousels'
              ? renderTimeoutMilliseconds?.carousels ?? anthropicDefaults.carouselRenderTimeoutMilliseconds
              : renderTimeoutMilliseconds?.short_videos ?? anthropicDefaults.videoRenderTimeoutMilliseconds;
            fixedDeadline = Math.min(claim.batch.deadline, now() + renderBudget);
            clearTimeout(timeout);
            timeout = setTimeout(() => controller.abort(), Math.max(1, fixedDeadline - now()));
            if (!claim.importOwner) armResources();
            if (effectiveDeadline() <= now()) { controller.abort(); checkActive(); }
            const renderWatchdog = renderBudget + anthropicDefaults.stageTimeoutSlackMilliseconds;
            if (feature === 'carousels') {
              if (!renderCarousel) throw new GenerationError(503, 'carousel_not_configured', 'Carousel rendering is not configured.');
              rendered = await traceWorkerAwait('generation.render-carousel', () => renderCarousel(result!.value as CarouselContent, claim, controller.signal), trace, false, renderWatchdog);
            } else {
              if (!renderVideo) throw new GenerationError(503, 'video_not_configured', 'Video rendering is not configured.');
              // Graphics calls bill on this attempt: fold them into the usage that both success and failure save.
              const onUsage = (calls: NonNullable<GenerationUsage['textCalls']>) => { result!.usage = addTextCalls(result!.usage, calls); };
              const localSource = (await staging)?.source;
              rendered = await traceWorkerAwait('generation.render-video', () => renderVideo(result!.value as ShortVideoContent, claim, transcript, controller.signal, { deadline: effectiveDeadline(), onUsage, ...(localSource ? { localSource } : {}) }), trace, false, renderWatchdog);
            }
            result.assets = rendered;
          }
          saveAttempted = true;
          const saved = await traceWorkerAwait('generation.save-output', () => store.saveOutput(claim, result!, now()), trace);
          workerEvent(saved ? 'generation.output_saved' : 'generation.result_discarded', { ...trace, elapsedMilliseconds: now() - started });
          if (!saved && rendered.length) await cleanupAssets();
        }
      } catch (error) {
        if (saveAttempted && store.batch) {
          try {
            const current = await store.batch(claim.project.uid, claim.project.id, now());
            // A lost database reply can hide a committed save; keep its canonical state and assets intact.
            if (current && (current.id ?? 'batch') === (claim.batch.id ?? 'batch') && (
              claim.stage === 'transcribe'
                ? current.transcriptReady && current.transcriptionAttempts === claim.attempt
                : current.slots.some(slot => slot.id === claim.slot?.id && slot.status === 'ready' && slot.attempts === claim.attempt)
            )) return true;
          } catch { /* Fall through to canonical claim fencing via store.fail(). */ }
        }
        const validation = error instanceof GenerationError ? readValidationIssue(error) : undefined;
        const shutdownInterrupted = Boolean(shutdown?.aborted) && !leaseLost;
        const failure = { code: shutdownInterrupted ? 'worker_shutdown' : error instanceof HttpError ? error.code : controller.signal.aborted && !leaseLost ? 'generation_interrupted' : 'generation_failed', retryable: shutdownInterrupted ? true : error instanceof GenerationError ? error.retryable : error instanceof HttpError ? error.code !== 'invalid_generation_controls' && isRetryableHttpStatus(error.status, error.code) : true, usage: completed?.usage ?? (error instanceof GenerationError ? error.usage : unknownUsage()), ...(validation ? { validation } : {}), ...(completed ? { provider: completed.provider, model: completed.model, rates: completed.rates, promptVersion: completed.promptVersion } : { ...metadata, model: error instanceof GenerationError ? error.model ?? metadata.model : metadata.model, promptVersion: error instanceof GenerationError ? error.promptVersion ?? metadata.promptVersion : metadata.promptVersion }) };
        const saved = await traceWorkerAwait('generation.save-failure', () => store.fail(claim, failure, now()), trace);
        // Resolve an ambiguous delivery commit before retiring its immutable media paths.
        if (rendered.length) await cleanupAssets();
        workerEvent('generation.attempt_failed', { ...trace, code: failure.code, ...(validation ? { validationReason: validation.reason, validationField: validation.field } : {}), worked: saved, elapsedMilliseconds: now() - started }, 'warn');
      } finally {
        finished = true;
        clearInterval(heartbeat); clearTimeout(timeout); if (resourceTimeout) clearTimeout(resourceTimeout);
        shutdown?.removeEventListener('abort', stop);
        stagingStop.abort();
        await (await staging)?.cleanup().catch(() => undefined);
        await pendingRenewal;
        workerTrace('generation:attempt-finished', trace);
      }
      return true;
    }
  return {
    runClaim,
    async runOnce(shutdown?: AbortSignal) {
      if (shutdown?.aborted) return false;
      const claim = await traceWorkerAwait('generation.claim', () => store.claim(workerId, now(), leaseMilliseconds), {}, true);
      return claim ? runClaim(claim, shutdown) : false;
    },
    async cleanup(signal?: AbortSignal) { await store.cleanup(now(), signal); },
  };
}
