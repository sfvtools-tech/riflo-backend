import { boundedBackoff, createId } from '../shared/id.js';
import { FieldValue, type DocumentReference, type Firestore, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { safeWorkerCode, workerEvent } from '../worker-health.js';

export const storageCleanupLimits = Object.freeze({ pageSize: 50, pathsPerClaim: 10, leaseMilliseconds: 180_000, retryMilliseconds: 1_000, maxRetryMilliseconds: 3_600_000, requestMilliseconds: 15_000 });
const GRPC_NOT_FOUND = '5';
const GRPC_FAILED_PRECONDITION = '9';
type Owner = { uid: string; projectId: string };
// Add-only historical set: decoupled from mutable sourceFormats so older stored sources remain cleanable.
const cleanupSourceExtensions = new Set([
  'video', 'mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'ts', 'mpeg', 'mpg', 'ogv', 'flv', 'asf', 'wmv', '3gp', '3g2',
  'm4a', 'mp3', 'wav', 'aac', 'ogg', 'flac', 'jpg',
]);
const cleanupPathPattern = /^accounts\/([^/]+)\/projects\/([^/]+)\/(?:source\/attempt-[1-9]\d*\.([^/]+)|outputs\/([^/]+)\/attempt-[1-9]\d*\/(?:slide-[1-9]\d*\.png|clip\.mp4))$/;

/** Only immutable, attempt-specific Riflo objects can enter the deletion queue. */
export function cleanupOwner(paths: unknown): Owner | undefined {
  if (!Array.isArray(paths) || !paths.length) return undefined;
  let owner: Owner | undefined;
  for (const path of paths) {
    if (typeof path !== 'string') return undefined;
    const match = cleanupPathPattern.exec(path);
    if (!match || [match[1], match[2], match[4]].some(id => id === '.' || id === '..')) return undefined;
    if (match[3] && !cleanupSourceExtensions.has(match[3])) return undefined;
    const next = { uid: match[1], projectId: match[2] };
    if (owner && (owner.uid !== next.uid || owner.projectId !== next.projectId)) return undefined;
    owner = next;
  }
  return owner;
}

export function queueStorageCleanup(write: { set: (ref: DocumentReference, data: Record<string, unknown>, options: { merge: true }) => unknown }, ref: DocumentReference, paths: string[], now: number, recheckAt?: number) {
  if (!paths.length) return;
  const owner = cleanupOwner(paths);
  // The calling transaction has already irreversibly removed these attempts.
  write.set(ref, {
    paths: FieldValue.arrayUnion(...new Set(paths)), createdAt: now, nextCheckAt: now, nextPath: 0,
    ...(owner ? { owner } : {}),
    ...(recheckAt !== undefined ? { recheckAt } : {}),
  }, { merge: true });
}

export function cleanupFailure(error: unknown): { code: string; quarantine: boolean } {
  const code = safeWorkerCode(error);
  return { code, quarantine: ['400', '403', '409', '412'].includes(code) };
}

export function cleanupRetry(attempts: number) {
  return boundedBackoff(attempts - 1, storageCleanupLimits.retryMilliseconds, storageCleanupLimits.maxRetryMilliseconds);
}

// One cursor per database; this also adopts pre-scheduling manifests in bounded pages.
const legacyCursors = new WeakMap<Firestore, QueryDocumentSnapshot>();
export async function runStorageCleanup(
  db: Firestore,
  storage: { remove(path: string): Promise<void> },
  now: number | (() => number),
  canDelete?: (owner: Owner, paths: string[]) => Promise<boolean>,
  options?: { signal?: AbortSignal },
) {
  const nowMs = () => typeof now === 'function' ? now() : now;
  const signal = options?.signal;
  if (signal?.aborted) return;
  const queue = db.collection('assetCleanup');
  let legacyQuery = queue.orderBy('__name__').limit(storageCleanupLimits.pageSize);
  const cursor = legacyCursors.get(db);
  if (cursor) legacyQuery = legacyQuery.startAfter(cursor);
  const legacy = await legacyQuery.get();
  if (legacy.size === storageCleanupLimits.pageSize) legacyCursors.set(db, legacy.docs.at(-1)!);
  else legacyCursors.delete(db);
  for (const doc of legacy.docs) {
    if (signal?.aborted) return;
    const data = doc.data();
    const at = nowMs();
    const schedule = data.status === 'quarantined'
      ? (data.nextCheckAt !== undefined ? { nextCheckAt: FieldValue.delete() } : undefined)
      : Number.isFinite(data.nextCheckAt) ? undefined
      : data.nextCheckAt === undefined ? { nextCheckAt: at }
      : { status: 'quarantined', quarantinedAt: at, lastErrorCode: 'invalid_manifest', nextCheckAt: FieldValue.delete() };
    if (!schedule) continue;
    try {
      await doc.ref.update(schedule, { lastUpdateTime: doc.updateTime });
      if ('status' in schedule) workerEvent('cleanup.quarantined', { projectId: doc.id, code: 'invalid_manifest' }, 'error');
    } catch (error) { if (![GRPC_NOT_FOUND, GRPC_FAILED_PRECONDITION].includes(safeWorkerCode(error))) throw error; }
  }
  if (signal?.aborted) return;
  const startedAt = nowMs();
  const pending = await queue.where('nextCheckAt', '<=', startedAt).orderBy('nextCheckAt').limit(storageCleanupLimits.pageSize).get();
  workerEvent('cleanup.backlog', { phase: 'storage cleanup', backlog: pending.size, dueAgeMilliseconds: pending.empty ? 0 : Math.max(0, startedAt - pending.docs[0].data().nextCheckAt) });
  let remaining = storageCleanupLimits.pageSize;
  for (const entry of pending.docs) {
    if (remaining <= 0 || signal?.aborted) break;
    const claimId = createId();
    const claim = await db.runTransaction(async transaction => {
      const doc = await transaction.get(entry.ref);
      if (!doc.exists) return undefined;
      const data = doc.data()!;
      if (data.status === 'quarantined') {
        transaction.update(doc.ref, { nextCheckAt: FieldValue.delete() });
        return undefined;
      }
      const at = nowMs();
      const owner = cleanupOwner(data.paths);
      const valid = owner && (!data.owner || (data.owner.uid === owner.uid && data.owner.projectId === owner.projectId))
        && Number.isFinite(data.nextCheckAt) && (data.recheckAt === undefined || Number.isFinite(data.recheckAt))
        && (data.attempts === undefined || Number.isSafeInteger(data.attempts) && data.attempts >= 0)
        && (data.leaseUntil === undefined || Number.isFinite(data.leaseUntil))
        && (data.nextPath === undefined || Number.isSafeInteger(data.nextPath) && data.nextPath >= 0 && data.nextPath < data.paths.length);
      if (!valid) {
        transaction.update(doc.ref, { status: 'quarantined', quarantinedAt: at, lastErrorCode: 'invalid_manifest', nextCheckAt: FieldValue.delete() });
        return 'invalid_manifest' as const;
      }
      if (data.nextCheckAt > at) return undefined;
      if ((data.leaseUntil ?? 0) > at) {
        transaction.update(doc.ref, { nextCheckAt: data.leaseUntil });
        return undefined;
      }
      // Move a leased record out of the due page so crashed workers cannot starve it.
      transaction.update(doc.ref, { claimId, leaseUntil: at + storageCleanupLimits.leaseMilliseconds, nextCheckAt: at + storageCleanupLimits.leaseMilliseconds });
      return { ...data, recheckAt: data.recheckAt as number | undefined, owner, paths: data.paths as string[], start: data.nextPath ?? 0, attempts: (data.attempts ?? 0) + 1 };
    });
    if (claim === 'invalid_manifest') {
      workerEvent('cleanup.quarantined', { projectId: entry.id, code: 'invalid_manifest' }, 'error');
      continue;
    }
    if (!claim) continue;
    // Even a new marker may have been merged with old path-only entries. The
    // store must prove every path belongs to an irreversibly abandoned attempt.
    if (!canDelete || !await canDelete(claim.owner, claim.paths)) {
      const quarantined = await db.runTransaction(async transaction => {
        const current = await transaction.get(entry.ref);
        if (current.data()?.claimId !== claimId) return false;
        transaction.update(entry.ref, { status: 'quarantined', quarantinedAt: nowMs(), lastErrorCode: 'unverified_deletion', claimId: FieldValue.delete(), leaseUntil: FieldValue.delete(), nextCheckAt: FieldValue.delete() });
        return true;
      });
      if (quarantined) workerEvent('cleanup.quarantined', { projectId: entry.id, code: 'unverified_deletion' }, 'error');
      continue;
    }
    const end = Math.min(claim.paths.length, claim.start + storageCleanupLimits.pathsPerClaim, claim.start + remaining);
    remaining -= end - claim.start;
    let failure: ReturnType<typeof cleanupFailure> | undefined;
    let completed = claim.start;
    try {
      for (const path of claim.paths.slice(claim.start, end)) {
        if (signal?.aborted) break;
        await storage.remove(path);
        completed++;
      }
    } catch (error) { failure = cleanupFailure(error); }
    const reported = await db.runTransaction(async transaction => {
      const current = await transaction.get(entry.ref);
      const data = current.data();
      if (!data || data.claimId !== claimId) return false;
      const at = nowMs();
      const changed = JSON.stringify(data.paths) !== JSON.stringify(claim.paths) || (data.nextPath ?? 0) !== claim.start || data.recheckAt !== claim.recheckAt;
      const release = { claimId: FieldValue.delete(), leaseUntil: FieldValue.delete() };
      if (changed) { transaction.update(entry.ref, { ...release, nextCheckAt: at, nextPath: 0 }); return false; }
      if (failure) {
        transaction.update(entry.ref, { ...release, attempts: claim.attempts, lastErrorCode: failure.code,
          ...(failure.quarantine ? { status: 'quarantined', quarantinedAt: at, nextCheckAt: FieldValue.delete() } : { nextCheckAt: at + cleanupRetry(claim.attempts) }) });
        return true;
      } else if (completed < claim.paths.length) transaction.update(entry.ref, { ...release, nextPath: completed, nextCheckAt: at });
      else if (claim.recheckAt !== undefined && claim.recheckAt + storageCleanupLimits.requestMilliseconds > at) {
        transaction.update(entry.ref, { ...release, nextPath: 0, nextCheckAt: claim.recheckAt + storageCleanupLimits.requestMilliseconds, attempts: 0, lastErrorCode: FieldValue.delete() });
      } else transaction.delete(entry.ref);
      return false;
    });
    if (reported && failure) {
      workerEvent(failure.quarantine ? 'cleanup.quarantined' : 'cleanup.retry', { projectId: entry.id, code: failure.code, attempt: claim.attempts }, failure.quarantine ? 'error' : 'warn');
    }
  }
}
