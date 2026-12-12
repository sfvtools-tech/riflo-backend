import {
  featureIds,
  isGrant,
  isSharedCreditGrant,
  isUtcIsoDate,
  legacySourceLimits,
  quotaKeys,
  sharedCreditQuotaKeys,
  type FeatureId,
  type Grant,
  type LegacyGrant,
  type QuotaKey,
  type SharedCreditGrant,
} from './constants.js';
import { resolveSourceLimits } from './source-limits.js';
import { isLifecycle, resolveAccess } from './lifecycle.js';

export {
  featureIds,
  isGrant,
  isSharedCreditGrant,
  isUtcIsoDate,
  legacySourceLimits,
  quotaKeys,
  sharedCreditQuotaKeys,
  type FeatureId,
  type Grant,
  type LegacyGrant,
  type QuotaKey,
  type SharedCreditGrant,
};

// Backend catalogue: change future admissions here; accepted slot charges are immutable.
export const creationCreditCosts: Record<FeatureId, number> = {
  x_posts: 1, linkedin_posts: 1, blogs: 1, newsletters: 1, carousels: 2, short_videos: 4,
};

export const generationBatchLimits: Record<FeatureId, number> = {
  x_posts: 2,
  linkedin_posts: 1,
  blogs: 1,
  newsletters: 1,
  carousels: 1,
  short_videos: 1,
};

// Processing and API responses use the same bounds.
export const operationalLimits = {
  ...legacySourceLimits,
  activeProjects: 1,
  queuedProjects: 2,
  transientRetries: 2,
  importRetryCooldownSeconds: 60,
  projectLifetimeHours: 24,
};

function lifecycleAccessReason(
  lifecycle: NonNullable<ReturnType<typeof resolveAccess>['lifecycle']>,
  hasGrant: boolean,
  trialEnabled: boolean,
) {
  if (hasGrant) return 'active';
  switch (lifecycle.paid.state) {
    case 'active': return 'active';
    case 'scheduled': return 'subscription_not_started';
    case 'expired': return 'subscription_expired';
    case 'withdrawn': return 'subscription_required';
    case 'none':
      if (trialEnabled && lifecycle.trial.state === 'eligible') return 'trial_eligible';
      if (lifecycle.trial.state === 'expired') return 'trial_expired';
      return 'subscription_required';
    default: {
      const _exhaustive: never = lifecycle.paid.state;
      return _exhaustive;
    }
  }
}

export function buildCapabilities(rawGrant: unknown, now: Date | number = new Date(), implementedFeatures: readonly FeatureId[] = [], trialEnabled = false) {
  const nowMs = typeof now === 'number' ? now : now.getTime();
  const resolved = resolveAccess(rawGrant, nowMs);
  const lifecycle = isLifecycle(rawGrant) || trialEnabled && rawGrant == null ? resolved.lifecycle : undefined;
  const grant = lifecycle ? resolved.grant : isGrant(rawGrant) ? rawGrant : null;
  const reason = lifecycle ? lifecycleAccessReason(lifecycle, Boolean(grant), trialEnabled)
    : rawGrant == null ? 'subscription_required'
    : !grant ? 'invalid_subscription'
    : nowMs < Date.parse(grant.startsAt) ? 'subscription_not_started'
    : nowMs >= Date.parse(grant.expiresAt) ? 'subscription_expired'
    : 'active';
  const active = reason === 'active';
  const features = Object.fromEntries(featureIds.map((id) => {
    const implemented = implementedFeatures.includes(id);
    // A paid plan does not make an unfinished or unconfigured feature available.
    const entitled = active && grant!.features.includes(id);
    return [id, {
      implemented,
      entitled,
      available: entitled && implemented,
      reason: entitled ? implemented ? 'available' : 'not_implemented' : active ? 'feature_not_in_plan' : reason,
    }];
  }));
  return {
    subscription: { active, reason, expiresAt: grant?.expiresAt ?? lifecycle?.paid.expiresAt ?? lifecycle?.trial.expiresAt ?? null },
    ...(lifecycle ? { lifecycle, intake: { available: active || trialEnabled && lifecycle.trial.state === 'eligible', reason: active ? 'available' : trialEnabled && lifecycle.trial.state === 'eligible' ? 'trial_eligible' : reason } } : {}),
    features,
    ...(grant && isSharedCreditGrant(grant) ? { accounting: { mode: 'shared_credits' as const, ...(!lifecycle ? { periodId: grant.allowancePeriodId } : {}), creditCosts: { ...creationCreditCosts } } } : {}),
    limits: active ? lifecycle ? { sourceSeconds: resolved.funding.reduce((sum, entry) => sum + entry.limits.sourceSeconds, 0), creationCredits: resolved.funding.reduce((sum, entry) => sum + entry.limits.creationCredits, 0) } : { ...grant!.limits } : null,
    operationalLimits: { ...operationalLimits, ...resolveSourceLimits(rawGrant, nowMs, trialEnabled) },
    generationBatchLimits,
  };
}
