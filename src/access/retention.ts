import { isRecord, isStableId, isValidTimestampMs, isValidUid } from '../shared/id.js';

export const DAY_MS = 86_400_000;
export const PAID_RETENTION_MS = 60 * DAY_MS;
export type RetentionOrigin = { kind: 'trial'; startsAt: number } | { kind: 'paid'; tenureId: string };
export type RetentionPolicy = RetentionOrigin & { version: 1; promisedUntil: number; deletedAt?: number };
export type PaidTenure = { id: string; uid: string; startsAt: number; paidAccessEndsAt: number; revision: number };
export type TrialPromotion = { at: number; tenureId: string };
export type AccountRetention = { version: 1; paidTenureId: string | null; trialPromotion?: TrialPromotion };
export type RetentionContext = { uid: string; tenures: ReadonlyMap<string, PaidTenure>; promotion: TrialPromotion | null | undefined };
export type RetentionKind = 'source' | 'transcript' | 'output';
export type RetentionResource = { kind: RetentionKind; retention?: unknown; importedAt?: number };
export function isAccountRetention(value: unknown): value is AccountRetention {
  return isRecord(value) && value.version === 1 && (value.paidTenureId === null || isStableId(value.paidTenureId))
    && (value.trialPromotion === undefined || isRecord(value.trialPromotion) && isValidTimestampMs(value.trialPromotion.at) && isStableId(value.trialPromotion.tenureId));
}
export function isRetentionOrigin(value: unknown): value is RetentionOrigin {
  return isRecord(value) && (value.kind === 'trial' ? isValidTimestampMs(value.startsAt) : value.kind === 'paid' && isStableId(value.tenureId));
}
export function isRetentionPolicy(value: unknown): value is RetentionPolicy {
  return isRecord(value) && value.version === 1 && isValidTimestampMs(value.promisedUntil)
    && (value.deletedAt === undefined || isValidTimestampMs(value.deletedAt))
    && isRetentionOrigin(value);
}
export function isPaidTenure(value: unknown): value is PaidTenure {
  return isRecord(value) && isStableId(value.id) && isValidUid(value.uid)
    && isValidTimestampMs(value.startsAt) && isValidTimestampMs(value.paidAccessEndsAt) && value.startsAt < value.paidAccessEndsAt
    && isValidTimestampMs(value.paidAccessEndsAt + PAID_RETENTION_MS) && Number.isSafeInteger(value.revision) && (value.revision as number) >= 0;
}
export function isOwnedPaidTenure(value: unknown, uid: string, id: string): value is PaidTenure {
  return isPaidTenure(value) && value.uid === uid && value.id === id;
}
function tenure(context: RetentionContext | undefined, id: string) {
  const value = context?.tenures.get(id);
  return context && isOwnedPaidTenure(value, context.uid, id) ? value : null;
}
function evaluateRetention(
  kind: RetentionKind,
  origin: RetentionOrigin,
  promisedUntil: number | undefined,
  importedAt: number | undefined,
  context?: RetentionContext,
): { deadline: number; paid: PaidTenure | null } | null {
  let paid: PaidTenure | null = null;
  let deadline: number | undefined;
  if (origin.kind === 'trial') {
    const base = origin.startsAt + (kind === 'source' ? 14 : 30) * DAY_MS;
    deadline = promisedUntil === undefined ? base : Math.max(promisedUntil, base);
    const promotion = context?.promotion;
    // Missing account history cannot prove that trial content was never upgraded.
    if (promotion === undefined) return null;
    if (promotion !== null) {
      if (!isValidTimestampMs(promotion.at) || !isStableId(promotion.tenureId)) return null;
      if (promotion.at < origin.startsAt) return null;
      if (deadline > promotion.at) paid = tenure(context, promotion.tenureId);
      if (deadline > promotion.at && (!paid || paid.startsAt > promotion.at || paid.paidAccessEndsAt <= promotion.at)) return null;
    }
  } else {
    paid = tenure(context, origin.tenureId);
    if (!paid) return null;
    deadline = promisedUntil;
  }
  if (paid) {
    if (kind === 'source' && !isValidTimestampMs(importedAt)) return null;
    const paidDeadline = (kind === 'source' ? importedAt! : paid.paidAccessEndsAt) + PAID_RETENTION_MS;
    deadline = deadline === undefined ? paidDeadline : Math.max(deadline, paidDeadline);
  }
  if (deadline === undefined || !isValidTimestampMs(deadline)) return null;
  return { deadline, paid };
}
export function initialRetentionDeadline(kind: RetentionKind, origin: RetentionOrigin, context: RetentionContext, importedAt?: number): number | null {
  if (!isRetentionOrigin(origin)) return null;
  return evaluateRetention(kind, origin, undefined, importedAt, context)?.deadline ?? null;
}
export function retentionDeadline(resource: RetentionResource, context?: RetentionContext): number | null {
  if (!isRetentionPolicy(resource.retention)) return null;
  return evaluateRetention(resource.kind, resource.retention, resource.retention.promisedUntil, resource.importedAt, context)?.deadline ?? null;
}
export function resolveRetention(resource: RetentionResource, now: number, context?: RetentionContext) {
  const invalid = { available: false, valid: false, expiresAt: null, mode: 'fixed' as const };
  if (!isValidTimestampMs(now)) return invalid;
  if (!isRetentionPolicy(resource.retention)) return invalid;
  const evaluated = evaluateRetention(resource.kind, resource.retention, resource.retention.promisedUntil, resource.importedAt, context);
  if (!evaluated) return invalid;
  const { deadline, paid } = evaluated;
  return { available: resource.retention.deletedAt === undefined && deadline > now, valid: true, expiresAt: deadline, mode: paid && resource.kind !== 'source' && paid.paidAccessEndsAt > now ? 'while_paid' as const : 'fixed' as const };
}

