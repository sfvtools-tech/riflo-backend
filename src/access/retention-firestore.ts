import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { isLifecycle, resolveAccess } from './lifecycle.js';
import { isGrant, isSharedCreditGrant } from './constants.js';
import { HttpError } from '../shared/id.js';
import { initialRetentionDeadline, isOwnedPaidTenure, isRetentionOrigin, type PaidTenure, type RetentionContext, type RetentionOrigin, type RetentionPolicy, type RetentionKind } from './retention.js';

export const retentionTenureRef = (db: Firestore, uid: string, id: string) => db.collection('accounts').doc(uid).collection('retentionTenures').doc(id);
const retentionUnavailable = () => new HttpError(409, 'retention_unavailable', 'Account storage settings are unavailable. Contact support.');
function accountRetention(access: unknown) {
  const lifecycle = isLifecycle(access) ? access : null;
  return { lifecycle, state: lifecycle ? lifecycle.retention : isGrant(access) ? access.retention : undefined };
}

export async function readRetentionContext(db: Firestore, uid: string, access: unknown, origins: readonly (RetentionOrigin | undefined)[], transaction?: Transaction): Promise<RetentionContext> {
  const { lifecycle, state } = accountRetention(access);
  const ids = new Set(origins.filter((origin): origin is Extract<RetentionOrigin, { kind: 'paid' }> => isRetentionOrigin(origin) && origin.kind === 'paid').map(origin => origin.tenureId));
  if (state?.paidTenureId) ids.add(state.paidTenureId);
  if (state?.trialPromotion) ids.add(state.trialPromotion.tenureId);
  const uniqueIds = [...ids];
  const refs = uniqueIds.map(id => retentionTenureRef(db, uid, id));
  const snapshots = refs.length ? await (transaction ? transaction.getAll(...refs) : db.getAll(...refs)) : [];
  const tenures = new Map<string, PaidTenure>();
  for (let i = 0; i < uniqueIds.length; i++) {
    const id = uniqueIds[i]!;
    const saved = snapshots[i]!.data();
    if (isOwnedPaidTenure(saved, uid, id)) tenures.set(id, saved);
  }
  const promotionRequired = lifecycle !== null && lifecycle.trial !== null && lifecycle.paid !== null;
  const promotion = state?.trialPromotion ?? (state && !promotionRequired ? null : undefined);
  return { uid, tenures, promotion };
}

export function admittedRetention(access: unknown, now: number, context: RetentionContext): RetentionOrigin {
  const { lifecycle, state } = accountRetention(access);
  const grant = resolveAccess(access, now).grant;
  if (!state || !grant) throw retentionUnavailable();
  if (lifecycle && isSharedCreditGrant(grant) && grant.allowancePeriodId === lifecycle.trial?.allowancePeriodId) return { kind: 'trial', startsAt: Date.parse(grant.startsAt) };
  const tenure = state.paidTenureId ? context.tenures.get(state.paidTenureId) : undefined;
  if (!tenure || tenure.uid !== context.uid || tenure.startsAt > now || tenure.paidAccessEndsAt <= now) throw retentionUnavailable();
  return { kind: 'paid', tenureId: tenure.id };
}

export function retentionPolicy(kind: RetentionKind, origin: RetentionOrigin | undefined, context: RetentionContext, importedAt?: number): RetentionPolicy {
  if (!isRetentionOrigin(origin)) throw retentionUnavailable();
  const deadline = initialRetentionDeadline(kind, origin, context, importedAt);
  if (deadline === null) throw retentionUnavailable();
  return { ...origin, version: 1, promisedUntil: deadline };
}
