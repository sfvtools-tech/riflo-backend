import { featureIds, type SharedCreditGrant } from './constants.js';
import { DAY_MS } from './retention.js';

// Offering quantities only. These do not activate access or raise processing caps.
export const plans = {
  lower: { priceUsd: 39, creationCredits: 120, sourceSeconds: 300 * 60 },
  higher: { priceUsd: 69, creationCredits: 250, sourceSeconds: 600 * 60 },
};
export type Plan = keyof typeof plans;
export const isPlan = (value: unknown): value is Plan => typeof value === 'string' && Object.hasOwn(plans, value);
export const trialOffering = { days: 7, creationCredits: 15, sourceSeconds: 45 * 60 };
// Approved within-period additions remain fixed when future plan quantities change.
export const upgradeOffering = { creationCredits: 130, sourceSeconds: 18_000 };

const creditGrant = (allowancePeriodId: string, startsAt: string, expiresAt: string, { creationCredits, sourceSeconds }: SharedCreditGrant['limits']): SharedCreditGrant =>
  ({ status: 'active', accounting: 'shared_credits', allowancePeriodId, startsAt, expiresAt, features: [...featureIds], limits: { creationCredits, sourceSeconds } });

export const planGrant = (plan: Plan, allowancePeriodId: string, startsAt: string, expiresAt: string): SharedCreditGrant =>
  creditGrant(allowancePeriodId, startsAt, expiresAt, plans[plan]);

export const trialGrant = (periodId: string, now: number): SharedCreditGrant =>
  creditGrant(periodId, new Date(now).toISOString(), new Date(now + trialOffering.days * DAY_MS).toISOString(), trialOffering);
