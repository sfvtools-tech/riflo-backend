import type { Firestore } from 'firebase-admin/firestore';
import { createId, fingerprint, HttpError, isStableId } from '../shared/id.js';
import { SHARED_PERIOD_PREFIX } from './accepted-work.js';
import { ledgerRef } from './funding.js';
import { isLifecycle, LifecycleError, startTrial, transitionLifecycle, type LifecycleCommand } from './lifecycle.js';
import { retentionTenureRef } from './retention-firestore.js';
import { isOwnedPaidTenure, isPaidTenure, PAID_RETENTION_MS, type PaidTenure } from './retention.js';
import { isTrialSubjectKey, trialBindingRef, trialClaimRef } from './trial-abuse.js';

export function createLifecycleStore(db: Firestore, { now = Date.now }: { now?: () => number } = {}) {
  const ref = (uid: string) => db.collection('subscriptionGrants').doc(uid);
  return {
    async get(uid: string) { return (await ref(uid).get()).data() ?? null; },
    async startTrial(uid: string, startedAt: number, subjectKey?: string) {
      const periodId = createId();
      return db.runTransaction(async transaction => {
        const saved = (await transaction.get(ref(uid))).data();
        let next = startTrial(saved, periodId, startedAt);
        if (next === saved) return next;
        if (subjectKey !== undefined) {
          if (!isTrialSubjectKey(subjectKey)) throw new Error('Invalid trial subject key.');
          const claim = trialClaimRef(db, subjectKey);
          const binding = trialBindingRef(db, uid);
          const [claimed, bound] = await transaction.getAll(claim, binding);
          if (claimed.exists || bound.exists) throw new HttpError(403, 'trial_already_used', 'This sign-in has already used its trial. Paid access remains available.');
          transaction.create(claim, { version: 1, startedAt });
          transaction.create(binding, { version: 1, subjectKey });
        }
        if (!next.retention) next = { ...next, retention: { version: 1, paidTenureId: null } };
        transaction.set(ref(uid), next);
        return next;
      });
    },
    async transition(uid: string, eventId: string, command: LifecycleCommand) {
      if (!isStableId(eventId)) throw new LifecycleError(400, 'invalid_lifecycle', 'Provide a stable transition identity.');
      const receipt = db.collection('accounts').doc(uid).collection('lifecycleTransitions').doc(eventId);
      const payload = fingerprint(command);
      return db.runTransaction(async transaction => {
        const prior = (await transaction.get(receipt)).data();
        if (prior) {
          if (prior.fingerprint !== payload) throw new LifecycleError(409, 'lifecycle_conflict', 'This transition identity has a different payload.');
          if (!isLifecycle(prior.result)) throw new LifecycleError(503, 'lifecycle_corrupt', 'Saved lifecycle transition receipt is invalid.');
          return prior.result;
        }
        const saved = (await transaction.get(ref(uid))).data();
        const at = now();
        let next = transitionLifecycle(saved, command, at);
        let tenureWrite: PaidTenure | undefined;
        const savedRetention = isLifecycle(saved) ? saved.retention : undefined;
        if (next.paid && (command.type === 'activate_paid' || command.type === 'renew')) {
          const existingId = savedRetention?.paidTenureId;
          const existing = existingId ? (await transaction.get(retentionTenureRef(db, uid, existingId))).data() : undefined;
          const priorTenure = existingId && isOwnedPaidTenure(existing, uid, existingId) ? existing : undefined;
          if (existingId && !priorTenure) throw new LifecycleError(409, 'lifecycle_conflict', 'Paid retention history is unavailable.');
          const continued = priorTenure && priorTenure.paidAccessEndsAt + PAID_RETENTION_MS > at ? priorTenure : undefined;
          const id = continued ? continued.id : createId();
          tenureWrite = { id, uid, startsAt: continued ? continued.startsAt : Date.parse(next.paid.grant.startsAt), paidAccessEndsAt: Date.parse(next.paid.grant.expiresAt), revision: continued ? continued.revision + 1 : 0 };
          if (!isPaidTenure(tenureWrite)) throw new LifecycleError(409, 'lifecycle_conflict', 'This transition would create invalid retention history.');
          const promotion = savedRetention?.trialPromotion;
          // Survival is assessed when activation commits, never retroactively from billing dates.
          next = { ...next, retention: { version: 1, paidTenureId: id, ...(promotion ? { trialPromotion: promotion } : next.trial ? { trialPromotion: { at, tenureId: id } } : {}) } };
          if (!isLifecycle(next)) throw new LifecycleError(409, 'lifecycle_conflict', 'This transition would create invalid retention history.');
        } else if (command.type === 'withdraw' && savedRetention?.paidTenureId) {
          const existingId = savedRetention.paidTenureId;
          const existing = (await transaction.get(retentionTenureRef(db, uid, existingId))).data();
          if (isOwnedPaidTenure(existing, uid, existingId) && existing.paidAccessEndsAt > at) {
            const clampedEnd = Math.max(at, existing.startsAt + 1, savedRetention.trialPromotion?.tenureId === existingId ? savedRetention.trialPromotion.at + 1 : 0);
            if (clampedEnd < existing.paidAccessEndsAt) {
              const clamped: PaidTenure = { ...existing, paidAccessEndsAt: clampedEnd, revision: existing.revision + 1 };
              if (!isPaidTenure(clamped)) throw new LifecycleError(409, 'lifecycle_conflict', 'This transition would create invalid retention history.');
              tenureWrite = clamped;
            }
          }
        }
        if ('periodId' in command) {
          const owner = ledgerRef(db, uid, `${SHARED_PERIOD_PREFIX}${command.periodId}`);
          const identity = db.collection('accounts').doc(uid).collection('allowancePeriods').doc(command.periodId);
          const [existingOwner, existingIdentity] = await transaction.getAll(owner, identity);
          if (existingOwner!.exists || existingIdentity!.exists) throw new LifecycleError(409, 'lifecycle_conflict', 'This allowance period has already been used.');
          transaction.create(identity, { eventId, startsAt: command.startsAt, expiresAt: command.expiresAt });
        }
        if (tenureWrite) transaction.set(retentionTenureRef(db, uid, tenureWrite.id), tenureWrite);
        transaction.set(ref(uid), next);
        transaction.create(receipt, { fingerprint: payload, appliedAt: at, result: next });
        return next;
      });
    },
  };
}
