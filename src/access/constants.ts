import { isRecord, isStableId } from '../shared/id.js';
import { isAccountRetention, type AccountRetention } from './retention.js';

export const featureIds = ['x_posts', 'linkedin_posts', 'blogs', 'newsletters', 'carousels', 'short_videos'] as const;
export type FeatureId = typeof featureIds[number];
export const quotaKeys = ['sourceSeconds', ...featureIds] as const;
export type QuotaKey = typeof quotaKeys[number];
export const sharedCreditQuotaKeys = ['sourceSeconds', 'creationCredits'] as const;

export type LegacyGrant = {
  retention?: AccountRetention;
  status: 'active';
  startsAt: string;
  expiresAt: string;
  features: FeatureId[];
  limits: Record<QuotaKey, number>;
};

export type SharedCreditGrant = Omit<LegacyGrant, 'limits'> & {
  accounting: 'shared_credits';
  allowancePeriodId: string;
  limits: { sourceSeconds: number; creationCredits: number };
};

export type Grant = LegacyGrant | SharedCreditGrant;
export const isSharedCreditGrant = (grant: Grant): grant is SharedCreditGrant => 'accounting' in grant && grant.accounting === 'shared_credits';

export type SourceLimits = { maxSourceSeconds: number; maxSourceBytes: number };
export const legacySourceLimits: Readonly<SourceLimits> = Object.freeze({ maxSourceSeconds: 1800, maxSourceBytes: 2 * 1024 ** 3 });

export function isUtcIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return false;
  if (!Number.isFinite(Date.parse(value))) return false;
  // JavaScript accepts dates such as February 30 by moving them into March.
  return new Date(value).toISOString() === value.replace(/(?<=:\d{2})Z$/, '.000Z');
}

export function isGrant(value: unknown): value is Grant {
  if (!isRecord(value) || value.kind === 'lifecycle' || value.status !== 'active' || !Array.isArray(value.features) || !isRecord(value.limits)) return false;
  if (!value.features.every((id) => featureIds.includes(id)) || new Set(value.features).size !== value.features.length) return false;

  if (value.retention !== undefined && !isAccountRetention(value.retention)) return false;

  const limits = value.limits;
  const keys = value.accounting === 'shared_credits' ? sharedCreditQuotaKeys : quotaKeys;
  if (value.accounting !== undefined && value.accounting !== 'shared_credits') return false;
  if (value.accounting === 'shared_credits' && !isStableId(value.allowancePeriodId)) return false;
  if (value.accounting === undefined && value.allowancePeriodId !== undefined) return false;
  if (!keys.every((key) => Number.isSafeInteger(limits[key]) && (limits[key] as number) >= 0)) return false;

  if (!isUtcIsoDate(value.startsAt) || !isUtcIsoDate(value.expiresAt)) return false;
  return Date.parse(value.startsAt) < Date.parse(value.expiresAt);
}
