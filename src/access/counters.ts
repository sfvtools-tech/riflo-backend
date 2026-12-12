import { isRecord } from '../shared/id.js';
import { quotaKeys, type QuotaKey } from './constants.js';

export type AllowanceKey = QuotaKey | 'creationCredits';
export type Counters = { reserved: Record<AllowanceKey, number>; consumed: Record<AllowanceKey, number> };

const allowanceKeys: readonly AllowanceKey[] = [...quotaKeys, 'creationCredits'];
const zeroed = () => Object.fromEntries(allowanceKeys.map(key => [key, 0])) as Record<AllowanceKey, number>;
export const emptyCounters = (): Counters => ({ reserved: zeroed(), consumed: zeroed() });

export function readCounters(value: unknown, requireCredits = false): Counters {
  if (value === undefined) return emptyCounters();
  if (!isRecord(value)) throw new Error('Invalid allowance counters.');
  const result = emptyCounters();
  for (const field of ['reserved', 'consumed'] as const) {
    const counts = Object.getOwnPropertyDescriptor(value, field)?.value;
    if (!isRecord(counts)) throw new Error('Invalid allowance counters.');
    for (const key of quotaKeys) {
      if (!Number.isSafeInteger(counts[key]) || (counts[key] as number) < 0) throw new Error('Invalid allowance counters.');
      result[field][key] = counts[key] as number;
    }
    if (requireCredits && counts.creationCredits === undefined) throw new Error('Missing credit counters.');
    if (counts.creationCredits !== undefined) {
      if (!Number.isSafeInteger(counts.creationCredits) || (counts.creationCredits as number) < 0) throw new Error('Invalid credit counters.');
      result[field].creationCredits = counts.creationCredits as number;
    }
  }
  return result;
}
