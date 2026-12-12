import { sha256Hex } from '../shared/id.js';
import { isGrant, isSharedCreditGrant, type FeatureId, type Grant, type SharedCreditGrant } from './constants.js';
import { isLifecycle } from './lifecycle.js';

export const SHARED_PERIOD_PREFIX = 'shared-';
export const grantPeriod = (grant: Grant) => isSharedCreditGrant(grant) ? `${SHARED_PERIOD_PREFIX}${grant.allowancePeriodId}` : sha256Hex(`${grant.startsAt}/${grant.expiresAt}`);

export function acceptedWorkAllowed(value: unknown, period: string, features: readonly FeatureId[] = []): boolean {
  // Renewal or expiry does not retract reserved work; removing access still does.
  if (isLifecycle(value)) {
    if (value.withdrawnAt !== null) return false;
    const grants = [value.trial, value.paid?.grant].filter((grant): grant is SharedCreditGrant => !!grant);
    const admitted = grants.find(grant => grantPeriod(grant) === period);
    // A renewed period retains authority for already reserved work.
    return admitted ? features.every(feature => admitted.features.includes(feature)) : value.paid !== null;
  }
  return isGrant(value) && (grantPeriod(value) !== period || features.every(feature => value.features.includes(feature)));
}
