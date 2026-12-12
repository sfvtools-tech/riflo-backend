import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { grantPeriod, SHARED_PERIOD_PREFIX } from './accepted-work.js';
import { emptyCounters, readCounters, type AllowanceKey, type Counters } from './counters.js';
import type { SharedCreditGrant } from './constants.js';

export type { AllowanceKey };
export type FundingErrorCode = 'invalid_allocation' | 'insufficient_funding' | 'invalid_settlement' | 'reservation_unavailable' | 'allowance_exceeded';
export class FundingError extends Error {
  constructor(public readonly code: FundingErrorCode, message: string) {
    super(message);
    this.name = 'FundingError';
  }
}
export type Allocation = { period: string; amount: number; limit: number };
export type Ledgers = Map<string, Counters>;
export const ledgerRef = (db: Firestore, uid: string, period: string) => db.collection('accounts').doc(uid).collection('allowances').doc(period);

export function allocations(value: readonly Allocation[] | undefined, period: string, amount: number, limit = 0): Allocation[] {
  if (!value) return amount > 0 ? [{ period, amount, limit }] : [];
  if (!Array.isArray(value) || value.length > 2 || new Set(value.map(entry => entry.period)).size !== value.length || value.some(entry => !entry || typeof entry.period !== 'string' || !/^[A-Za-z0-9_-]{8,160}$/.test(entry.period) || !Number.isSafeInteger(entry.amount) || entry.amount <= 0 || !Number.isSafeInteger(entry.limit) || entry.limit < entry.amount) || value.reduce((sum, entry) => sum + entry.amount, 0) !== amount) throw new FundingError('invalid_allocation', 'Invalid accepted funding allocation.');
  return value.map(entry => ({ ...entry }));
}

export async function readLedgers(transaction: Transaction, db: Firestore, uid: string, periods: Iterable<string>, requireCredits = false): Promise<Ledgers> {
  const unique = [...new Set(periods)];
  const result: Ledgers = new Map();
  if (!unique.length) return result;
  const snapshots = await transaction.getAll(...unique.map(period => ledgerRef(db, uid, period)));
  for (let i = 0; i < unique.length; i++) {
    const period = unique[i]!;
    result.set(period, readCounters(snapshots[i]!.data(), requireCredits && period.startsWith(SHARED_PERIOD_PREFIX)));
  }
  return result;
}
export function writeLedgers(transaction: Transaction, db: Firestore, uid: string, ledgers: Ledgers) {
  for (const [period, usage] of ledgers) transaction.set(ledgerRef(db, uid, period), usage);
}
export function available(grants: readonly SharedCreditGrant[], ledgers: Ledgers, key: 'creationCredits' | 'sourceSeconds') {
  return grants.reduce((sum, grant) => {
    const usage = ledgers.get(grantPeriod(grant)) ?? emptyCounters();
    return sum + Math.max(0, grant.limits[key] - usage.reserved[key] - usage.consumed[key]);
  }, 0);
}
export function reserve(grants: readonly SharedCreditGrant[], ledgers: Ledgers, key: 'creationCredits' | 'sourceSeconds', amount: number): Allocation[] {
  if (!Number.isSafeInteger(amount) || amount < 0 || available(grants, ledgers, key) < amount) throw new FundingError('insufficient_funding', 'Insufficient funding.');
  let remaining = amount;
  const result: Allocation[] = [];
  for (const grant of grants) {
    const period = grantPeriod(grant);
    const usage = ledgers.get(period)!;
    const take = Math.min(remaining, Math.max(0, grant.limits[key] - usage.reserved[key] - usage.consumed[key]));
    if (take > 0) { result.push({ period, amount: take, limit: grant.limits[key] }); usage.reserved[key] += take; remaining -= take; }
  }
  return result;
}
export function covered(ledgers: Ledgers, owners: readonly Allocation[], key: AllowanceKey) {
  return owners.every(entry => {
    const reserved = ledgers.get(entry.period)?.reserved[key];
    return reserved !== undefined && Number.isFinite(reserved) && reserved >= entry.amount;
  });
}
export function releaseFunding(ledgers: Ledgers, owners: readonly Allocation[], key: AllowanceKey) {
  for (const owner of owners) {
    const usage = ledgers.get(owner.period)!;
    usage.reserved[key] = Math.max(0, usage.reserved[key] - owner.amount);
  }
}
export function settleFunding(ledgers: Ledgers, owners: readonly Allocation[], key: AllowanceKey, actual = owners.reduce((sum, owner) => sum + owner.amount, 0)) {
  if (!Number.isSafeInteger(actual) || actual < 0) throw new FundingError('invalid_settlement', 'Invalid funding settlement.');
  if (!covered(ledgers, owners, key)) throw new FundingError('reservation_unavailable', 'The original reservation is unavailable.');
  let remaining = actual;
  const charges = owners.map(owner => {
    const amount = Math.min(remaining, owner.amount);
    remaining -= amount;
    return { ...owner, amount };
  });
  if (remaining > 0) {
    for (const charge of charges) {
      const usage = ledgers.get(charge.period)!;
      const extra = Math.min(remaining, Math.max(0, charge.limit - usage.consumed[key] - usage.reserved[key]));
      charge.amount += extra; remaining -= extra;
    }
    if (remaining > 0) throw new FundingError('allowance_exceeded', 'Settlement exceeds the original allowance.');
  }
  releaseFunding(ledgers, owners, key);
  for (const charge of charges) ledgers.get(charge.period)!.consumed[key] += charge.amount;
}
