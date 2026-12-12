import { HttpError, isRecord, isValidTimestampMs } from '../shared/id.js';
import { isGrant, isSharedCreditGrant, isUtcIsoDate, type Grant, type SharedCreditGrant } from './constants.js';
import { isPlan, planGrant, trialGrant, upgradeOffering, type Plan } from './plans.js';
import { isAccountRetention, type AccountRetention } from './retention.js';

export type { Plan };
export const lifecycleCommandTypes = ['activate_paid', 'renew', 'upgrade', 'cancel', 'downgrade', 'withdraw'] as const;
export type LifecycleErrorCode = 'invalid_lifecycle' | 'lifecycle_conflict' | 'lifecycle_corrupt';
export type LifecycleRecord = {
  retention?: AccountRetention;
  kind: 'lifecycle'; version: 1; revision: number; withdrawnAt: string | null;
  trial: SharedCreditGrant | null;
  paid: { plan: Plan; grant: SharedCreditGrant; cancelAtPeriodEnd: boolean; nextPlan: Plan | null } | null;
};
export type LifecycleCommand = { expectedRevision: number } & (
  { type: 'activate_paid' | 'renew'; plan: Plan; periodId: string; startsAt: string; expiresAt: string }
  | { type: 'upgrade' | 'cancel' | 'downgrade' | 'withdraw' }
);
export class LifecycleError extends HttpError {
  declare readonly code: LifecycleErrorCode;
  constructor(status: number, code: LifecycleErrorCode, message: string) {
    super(status, code, message);
  }
}
const active = (grant: Grant, now: number) => Date.parse(grant.startsAt) <= now && Date.parse(grant.expiresAt) > now;
export function isLifecycle(value: unknown): value is LifecycleRecord {
  if (!isRecord(value)) return false;
  const record = value as LifecycleRecord;
  if (record.kind !== 'lifecycle' || record.version !== 1 || !Number.isSafeInteger(record.revision) || record.revision < 0 || (record.withdrawnAt !== null && !isUtcIsoDate(record.withdrawnAt))) return false;
  if (record.retention !== undefined && !isAccountRetention(record.retention)) return false;
  if (record.trial !== null && (!isGrant(record.trial) || !isSharedCreditGrant(record.trial))) return false;
  if (record.paid !== null && (
    !isRecord(record.paid)
    || !isPlan(record.paid.plan)
    || !isGrant(record.paid.grant)
    || !isSharedCreditGrant(record.paid.grant)
    || typeof record.paid.cancelAtPeriodEnd !== 'boolean'
    || (record.paid.nextPlan !== null && !isPlan(record.paid.nextPlan))
    || (record.paid.cancelAtPeriodEnd && record.paid.nextPlan !== null)
    || record.paid.nextPlan === record.paid.plan
  )) return false;
  return !record.trial || !record.paid || record.trial.allowancePeriodId !== record.paid.grant.allowancePeriodId;
}
const empty = (): LifecycleRecord => ({ kind: 'lifecycle', version: 1, revision: 0, withdrawnAt: null, trial: null, paid: null });
function validated(record: LifecycleRecord): LifecycleRecord {
  if (!isLifecycle(record)) throw new LifecycleError(409, 'lifecycle_conflict', 'This transition would create invalid account access.');
  return record;
}

export function startTrial(value: unknown, periodId: string, now: number): LifecycleRecord {
  if (value != null && !isLifecycle(value)) throw new LifecycleError(409, 'lifecycle_conflict', 'This account requires explicit access migration.');
  const record = value == null ? empty() : value as LifecycleRecord;
  if (record.trial || record.paid || record.withdrawnAt !== null) return record;
  if (!isValidTimestampMs(now)) throw new LifecycleError(400, 'invalid_lifecycle', 'Provide a valid trial start.');
  const trial = trialGrant(periodId, now);
  if (!isGrant(trial)) throw new LifecycleError(400, 'invalid_lifecycle', 'Provide a valid trial identity.');
  return validated({ ...record, trial, revision: record.revision + 1 });
}

export function transitionLifecycle(value: unknown, command: LifecycleCommand, now = Date.now()): LifecycleRecord {
  if (value != null && !isLifecycle(value)) throw new LifecycleError(409, 'lifecycle_conflict', 'This account requires explicit access migration.');
  if (!isValidTimestampMs(now)) throw new LifecycleError(400, 'invalid_lifecycle', 'Provide a valid transition time.');
  const record = value == null ? empty() : value as LifecycleRecord;
  if (!Number.isSafeInteger(command.expectedRevision) || command.expectedRevision !== record.revision) throw new LifecycleError(409, 'lifecycle_conflict', 'Account access has changed.');
  if (record.withdrawnAt !== null) throw new LifecycleError(409, 'lifecycle_conflict', 'Access was explicitly withdrawn.');
  let paid = record.paid;
  const requireActivePaid = () => {
    if (!paid) throw new LifecycleError(409, 'lifecycle_conflict', 'A paid period is required.');
    if (!active(paid.grant, now)) throw new LifecycleError(409, 'lifecycle_conflict', 'The current paid period is inactive.');
    return paid;
  };
  switch (command.type) {
    case 'activate_paid':
    case 'renew': {
      if (!isPlan(command.plan) || command.type === 'activate_paid' && paid && Date.parse(paid.grant.expiresAt) > now || command.type === 'renew' && !paid) throw new LifecycleError(409, 'lifecycle_conflict', 'This paid transition does not match account state.');
      const grant = planGrant(command.plan, command.periodId, command.startsAt, command.expiresAt);
      if (!isGrant(grant) || Date.parse(command.startsAt) > now || Date.parse(command.expiresAt) <= now || command.periodId === record.trial?.allowancePeriodId || command.periodId === paid?.grant.allowancePeriodId || paid && Date.parse(command.startsAt) < Date.parse(paid.grant.expiresAt)) throw new LifecycleError(409, 'lifecycle_conflict', 'Provide a current, new non-overlapping allowance period.');
      if (command.type === 'renew' && (paid!.cancelAtPeriodEnd || paid!.nextPlan && paid!.nextPlan !== command.plan)) throw new LifecycleError(409, 'lifecycle_conflict', 'Renewal conflicts with the saved plan change.');
      paid = { plan: command.plan, grant, cancelAtPeriodEnd: false, nextPlan: null };
      break;
    }
    case 'withdraw':
      return validated({ ...record, withdrawnAt: new Date(now).toISOString(), revision: record.revision + 1 });
    case 'upgrade': {
      const current = requireActivePaid();
      if (current.cancelAtPeriodEnd) throw new LifecycleError(409, 'lifecycle_conflict', 'Cancelled paid access cannot be upgraded.');
      if (current.plan !== 'lower') throw new LifecycleError(409, 'lifecycle_conflict', 'This plan cannot be upgraded.');
      paid = { ...current, plan: 'higher', grant: { ...current.grant, limits: { creationCredits: current.grant.limits.creationCredits + upgradeOffering.creationCredits, sourceSeconds: current.grant.limits.sourceSeconds + upgradeOffering.sourceSeconds } }, nextPlan: null };
      break;
    }
    case 'cancel': {
      const current = requireActivePaid();
      paid = { ...current, cancelAtPeriodEnd: true, nextPlan: null };
      break;
    }
    case 'downgrade': {
      const current = requireActivePaid();
      if (current.cancelAtPeriodEnd || current.plan !== 'higher') throw new LifecycleError(409, 'lifecycle_conflict', 'This plan cannot be downgraded.');
      paid = { ...current, nextPlan: 'lower' };
      break;
    }
    default: {
      const _exhaustive: never = command;
      void _exhaustive;
      throw new LifecycleError(409, 'lifecycle_conflict', 'Unsupported account transition.');
    }
  }
  return validated({ ...record, paid, revision: record.revision + 1 });
}

export function resolveAccess(value: unknown, now: number) {
  if (value == null) value = empty();
  if (!isLifecycle(value)) {
    const grant = isGrant(value) && active(value, now) ? value : null;
    return { grant, funding: grant && isSharedCreditGrant(grant) ? [grant] : [], lifecycle: undefined };
  }
  const withdrawn = value.withdrawnAt !== null;
  const trial = value.trial;
  const paid = value.paid;
  const trialActive = !withdrawn && !!trial && active(trial, now);
  const paidActive = !withdrawn && !!paid && active(paid.grant, now);
  const deadlines = [trial, paid?.grant].filter((grant): grant is SharedCreditGrant => !!grant).flatMap(grant => [grant.startsAt, grant.expiresAt]).filter(date => Date.parse(date) > now).sort((a, b) => Date.parse(a) - Date.parse(b));
  return {
    grant: paidActive ? paid!.grant : trialActive ? trial! : null,
    funding: [trialActive ? trial : null, paidActive ? paid!.grant : null].filter((grant): grant is SharedCreditGrant => !!grant),
    lifecycle: {
      trial: { state: withdrawn ? 'unavailable' as const : !trial ? paid ? 'unavailable' as const : 'eligible' as const : trialActive ? 'active' as const : 'expired' as const, startsAt: trial?.startsAt ?? null, expiresAt: trial?.expiresAt ?? null },
      paid: { state: withdrawn ? 'withdrawn' as const : !paid ? 'none' as const : paidActive ? 'active' as const : Date.parse(paid.grant.startsAt) > now ? 'scheduled' as const : 'expired' as const, plan: paid?.plan ?? null, startsAt: paid?.grant.startsAt ?? null, expiresAt: paid?.grant.expiresAt ?? null, cancelAtPeriodEnd: paid?.cancelAtPeriodEnd ?? false, nextPlan: paid?.nextPlan ?? null },
      nextChangeAt: deadlines[0] ?? null,
    },
  };
}
