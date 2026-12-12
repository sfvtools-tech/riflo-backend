import { createHmac } from 'node:crypto';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { HttpError, isRecord, isSha256Hex, isValidTimestampMs, sha256Hex } from '../shared/id.js';
import { resolveAccess } from './lifecycle.js';
import { trialOffering } from './plans.js';
import { DAY_MS } from './retention.js';

// Claims are supplied only by the verified Firebase Admin token boundary.
export type RequestIdentity = { uid: string; exp?: number; email_verified?: boolean; firebase?: { sign_in_provider?: string; identities?: Record<string, unknown> } };
const trialWorkLimits = { minute: 10, hour: 60, commands: 120 } as const;
export const isTrialSubjectKey = isSha256Hex;
export const trialOwnerKey = (uid: string) => sha256Hex(`riflo:trial-owner:v1:${uid}`);
export const trialClaimRef = (db: Firestore, subjectKey: string) => db.collection('trialAbuseClaims').doc(subjectKey);
export const trialBindingRef = (db: Firestore, uid: string) => db.collection('trialAbuseBindings').doc(trialOwnerKey(uid));
export function trialSubjectKey(identity: RequestIdentity, key?: Buffer): string {
  if (!key || key.length < 32) throw new HttpError(503, 'trial_not_configured', 'Trial verification is awaiting setup.');
  const subjects = identity.firebase?.identities?.['google.com'];
  if (identity.email_verified !== true || identity.firebase?.sign_in_provider !== 'google.com' || !Array.isArray(subjects) || subjects.length !== 1 || typeof subjects[0] !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(subjects[0])) {
    throw new HttpError(403, 'trial_identity_required', 'Sign in with a verified Google account to start a trial.');
  }
  return createHmac('sha256', key).update(`riflo:trial-google-subject:v1:${subjects[0]}`).digest('hex');
}

export function createTrialAbuseStore(db: Firestore, key?: Buffer) {
  return {
    async prepare(identity: RequestIdentity, now: number, options: { countCommand?: boolean } = {}) {
      const command = options.countCommand ?? false;
      if (!isValidTimestampMs(now)) throw new Error('Invalid trial work clock.');
      await db.runTransaction(async transaction => {
        const raw = (await transaction.get(db.collection('subscriptionGrants').doc(identity.uid))).data();
        const access = resolveAccess(raw, now);
        const trial = access.lifecycle?.trial.state;
        // Classification is transactional: paid activation/another first import may race.
        if (!access.lifecycle || access.lifecycle.paid.state === 'active' || trial !== 'eligible' && trial !== 'active') return;
        const subject = trial === 'eligible' ? trialSubjectKey(identity, key) : undefined;
        const bound = await transaction.get(trialBindingRef(db, identity.uid));
        const binding = bound.data();
        if (subject && bound.exists) throw new HttpError(403, 'trial_already_used', 'This sign-in has already used its trial. Paid access remains available.');
        if (bound.exists && (!isRecord(binding) || binding.version !== 1 || !isTrialSubjectKey(binding.subjectKey))) throw new Error('Invalid trial identity binding.');
        const rateKey = subject ?? (bound.exists ? binding!.subjectKey as string : `uid-${trialOwnerKey(identity.uid)}`);
        if (subject && (await transaction.get(trialClaimRef(db, subject))).exists) throw new HttpError(403, 'trial_already_used', 'This Google sign-in has already used its trial. Paid access remains available.');
        const ref = db.collection('trialAbuseRates').doc(rateKey);
        const saved = (await transaction.get(ref)).data();
        if (saved && (saved.version !== 1 || ['minute', 'hour'].some(name => !isRecord(saved[name]) || !isValidTimestampMs(saved[name].startsAt) || !Number.isSafeInteger(saved[name].count) || (saved[name].count as number) < 0))) throw new Error('Invalid trial rate state.');
        const window = (name: 'minute' | 'hour', duration: number) => {
          const value = saved?.[name];
          return value && value.startsAt + duration > now
            ? { startsAt: value.startsAt as number, count: value.count as number } : { startsAt: now, count: 0 };
        };
        const workCount = saved?.workCount === undefined ? 0 : saved.workCount;
        if (!Number.isSafeInteger(workCount) || workCount < 0) throw new Error('Invalid trial command state.');
        if (command && workCount >= trialWorkLimits.commands) throw new HttpError(403, 'trial_work_limited', 'The trial processing request limit has been reached. Paid access remains available.');
        const minute = window('minute', 60_000);
        const hour = window('hour', 3_600_000);
        const blockedUntil = Math.max(minute.count >= trialWorkLimits.minute ? minute.startsAt + 60_000 : 0, hour.count >= trialWorkLimits.hour ? hour.startsAt + 3_600_000 : 0);
        if (blockedUntil > now) throw new HttpError(429, 'trial_rate_limited', 'Trial requests are arriving too quickly. Wait before trying again.', { retryAfterSeconds: Math.ceil((blockedUntil - now) / 1000) });
        // Keep the cumulative ceiling beyond the trial deadline, including the first pre-activation import.
        const expiresAt = Math.max(now + DAY_MS, saved?.expiresAt instanceof Timestamp ? saved.expiresAt.toMillis() : 0, command ? (access.lifecycle?.trial.expiresAt ? Date.parse(access.lifecycle.trial.expiresAt) : now + trialOffering.days * DAY_MS) + DAY_MS : 0);
        transaction.set(ref, { version: 1, workCount: workCount + (command ? 1 : 0), minute: { ...minute, count: minute.count + 1 }, hour: { ...hour, count: hour.count + 1 }, expiresAt: Timestamp.fromMillis(expiresAt) });
      });
    },
  };
}
