import { acceptedSourceLimits, sourceBoundsError } from '../access/source-limits.js';
import { createId, HttpError } from '../shared/id.js';
import { matchesImportReceipt, type ProjectStore, type JobClaim, type ImportResult, type ImportProgress } from './service.js';
import { intakeStageTimeoutMilliseconds, isRetryableHttpStatus, SourceImportError, sourceAttemptPaths } from './source.js';
import { traceWorkerAwait } from '../worker-trace.js';
import { safeWorkerCode, workerEvent } from '../worker-health.js';

export function createIntakeWorker({ store, importSource, deleteSource, now = Date.now, workerId = createId(), leaseMilliseconds = 60_000, stageTimeoutMilliseconds = intakeStageTimeoutMilliseconds }: {
  store: ProjectStore;
  importSource: (claim: JobClaim, signal: AbortSignal, onProgress?: (progress: ImportProgress) => void) => Promise<ImportResult>;
  deleteSource?: (path: string) => Promise<void>;
  now?: () => number;
  workerId?: string;
  leaseMilliseconds?: number;
  stageTimeoutMilliseconds?: number;
}) {
  return {
    async runOnce(shutdown?: AbortSignal) {
      if (shutdown?.aborted) return false;
      const claim = await traceWorkerAwait('intake.claim', () => store.claim(workerId, now(), leaseMilliseconds), {}, true);
      if (!claim) return false;
      if (shutdown?.aborted) {
        await store.fail(claim, { code: 'worker_shutdown', retryable: true, bytes: 0 }, now());
        return true;
      }
      const started = now();
      const trace = { projectId: claim.project.id, attempt: claim.attempt };
      workerEvent('intake.claimed', trace);
      const controller = new AbortController();
      const stop = () => controller.abort();
      shutdown?.addEventListener('abort', stop, { once: true });
      if (shutdown?.aborted) controller.abort();
      let leaseLost = false;
      let finished = false;
      let result: ImportResult | undefined;
      let pendingRenewal: Promise<void> | undefined;
      let latest: ImportProgress | undefined;
      let savingProgress = false;
      let progressClosed = false;
      let lastStage: ImportProgress['stage'] | undefined;
      const flushProgress = async () => {
        if (!store.progress || !latest || savingProgress || progressClosed || controller.signal.aborted) return;
        const snapshot = latest;
        latest = undefined;
        savingProgress = true;
        lastStage = snapshot.stage;
        try { await store.progress(claim, snapshot, now()); }
        catch { /* Progress is advisory; the existing heartbeat owns lease failure handling. */ }
        finally { savingProgress = false; }
      };
      const reportProgress = (progress: ImportProgress) => {
        if (progressClosed) return;
        latest = progress;
        if (progress.stage !== lastStage) void flushProgress();
      };
      // Keep one snapshot and one write in flight, independent of source chunk count.
      const progressTimer = setInterval(() => { void flushProgress(); }, 2000);
      const stageLimit = Math.max(1, Math.min(claim.project.deadline - now(), stageTimeoutMilliseconds));
      const stageTimeout = new SourceImportError('source_processing_timeout', true);
      const deadline = setTimeout(() => controller.abort(stageTimeout), stageLimit);
      const heartbeat = setInterval(() => {
        if (finished || pendingRenewal || controller.signal.aborted) return;
        pendingRenewal = (async () => {
          try {
            if (!await traceWorkerAwait('intake.renew', () => store.renew(claim, now(), leaseMilliseconds), trace, true)) { leaseLost = true; controller.abort(); }
          } catch (error) {
            workerEvent('intake.renew_failed', { ...trace, code: safeWorkerCode(error) }, 'warn');
            leaseLost = true; controller.abort();
          }
        })().finally(() => { pendingRenewal = undefined; });
      }, Math.max(10, Math.floor(leaseMilliseconds / 3)));
      const deleteIfUnowned = async (storagePath: string) => {
        const current = await store.get(claim.project.uid, claim.project.id);
        if (current?.storagePath !== storagePath && current?.importUpload?.storagePath !== storagePath) await deleteSource?.(storagePath);
      };
      try {
        const limits = acceptedSourceLimits(claim.project);
        result = await traceWorkerAwait('intake.import', () => importSource(claim, controller.signal, reportProgress), trace, false, stageLimit + 10_000);
        const resumed = matchesImportReceipt(claim.project.importUpload, claim.project.importOperationId, result);
        if (sourceBoundsError(result, limits, true) || (!resumed && !sourceAttemptPaths(claim.project.uid, claim.project.id, claim.attempt).includes(result.storagePath))) {
          throw new SourceImportError('invalid_video', false, result.bytes);
        }
        if (leaseLost) throw new SourceImportError('stale_import', true, result.bytes);
        if (controller.signal.aborted) throw new SourceImportError(shutdown?.aborted ? 'worker_shutdown' : controller.signal.reason === stageTimeout ? 'source_processing_timeout' : 'import_interrupted', true, result.bytes);
        progressClosed = true;
        const saved = await traceWorkerAwait('intake.save-source', () => store.complete(claim, result!, now()), trace);
        workerEvent(saved ? 'intake.source_saved' : 'intake.result_discarded', { ...trace, elapsedMilliseconds: now() - started });
        if (!saved) await deleteIfUnowned(result.storagePath);
      } catch (error) {
        progressClosed = true;
        if (result) {
          let current;
          try { current = await store.get(claim.project.uid, claim.project.id); }
          catch (lookupError) {
            workerEvent('intake.post_error_lookup_failed', { ...trace, code: safeWorkerCode(lookupError) }, 'warn');
            return true;
          }
          // A lost database reply can hide a successful save; keep its file intact.
          if (current?.storagePath === result.storagePath && current.status === 'source_ready') return true;
        }
        // The store rejects stale ownership but can release a claim whose access was removed.
        const timedOut = controller.signal.reason === stageTimeout;
        const code = shutdown?.aborted && !result ? 'worker_shutdown'
          : timedOut && !result && (!(error instanceof SourceImportError || error instanceof HttpError) || error.code === 'import_interrupted') ? 'source_processing_timeout'
          : error instanceof SourceImportError || error instanceof HttpError ? error.code : 'source_import_failed';
        const retryable = shutdown?.aborted && !result || (timedOut && code === 'source_processing_timeout') ? true
          : error instanceof SourceImportError ? error.retryable
          : error instanceof HttpError ? isRetryableHttpStatus(error.status, error.code) : true;
        const saved = await traceWorkerAwait('intake.save-failure', () => store.fail(claim, { code, retryable, bytes: error instanceof SourceImportError ? error.bytes : result?.bytes ?? 0 }, now()), trace);
        if (result && sourceAttemptPaths(claim.project.uid, claim.project.id, claim.attempt).includes(result.storagePath)) {
          try { await deleteIfUnowned(result.storagePath); }
          catch { /* Keep uncertain canonical ownership for the durable cleanup pass. */ }
        }
        workerEvent('intake.attempt_failed', { ...trace, code, worked: saved, elapsedMilliseconds: now() - started }, 'warn');
      } finally {
        finished = true;
        progressClosed = true;
        clearInterval(progressTimer);
        clearInterval(heartbeat);
        clearTimeout(deadline);
        shutdown?.removeEventListener('abort', stop);
        await pendingRenewal;
      }
      return true;
    },
    async cleanup(signal?: AbortSignal) {
      if (signal?.aborted) return;
      for (const expired of await store.expiredSources(now())) {
        if (signal?.aborted) return;
        try {
          // Invalidate pending work before queuing physical deletion.
          await store.remove(expired.uid, expired.id, now(), true, expired);
        } catch (error) {
          workerEvent('cleanup.failed', { projectId: expired.id, phase: 'source', code: safeWorkerCode(error) }, 'error');
        }
      }
    },
  };
}
