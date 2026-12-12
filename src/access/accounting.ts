import { grantPeriod } from './accepted-work.js';
import type { FeatureId } from './constants.js';
import { emptyCounters, readCounters, type AllowanceKey, type Counters } from './counters.js';
import { resolveAccess } from './lifecycle.js';
import { allocations, FundingError, releaseFunding, settleFunding, type Allocation, type Ledgers } from './funding.js';

export { emptyCounters, readCounters, type AllowanceKey, type Counters };
export type CreditAccounting = { mode: 'shared_credits'; period: string };
export type CreditCharge = { credits: number; period: string; allocations?: Allocation[] };
type ChargedSlot = { feature: FeatureId; charge?: CreditCharge };
type ChargedBatch = { period: string; accounting?: CreditAccounting };
type SourceProject = { period: string; reservedSourceSeconds: number; sourceFunding?: Allocation[]; sourceAllowanceLimit?: number };

export function slotCharge(slot: ChargedSlot, batch: ChargedBatch): { key: AllowanceKey; amount: number; owners: Allocation[] } {
  if (!batch.accounting) {
    if (slot.charge) throw new Error('Unexpected credit charge on legacy work.');
    return { key: slot.feature, amount: 1, owners: allocations(undefined, batch.period, 1) };
  }
  if (batch.accounting.mode !== 'shared_credits' || batch.accounting.period !== batch.period || slot.charge?.period !== batch.period || !Number.isSafeInteger(slot.charge.credits) || slot.charge.credits <= 0) throw new Error('Invalid accepted credit charge.');
  return { key: 'creationCredits', amount: slot.charge.credits, owners: allocations(slot.charge.allocations, batch.period, slot.charge.credits) };
}

export const slotOwners = (slot: ChargedSlot, batch: ChargedBatch) => slotCharge(slot, batch).owners;
export function releaseSlotFunding(ledgers: Ledgers, slot: ChargedSlot, batch: ChargedBatch) {
  const charge = slotCharge(slot, batch);
  releaseFunding(ledgers, charge.owners, charge.key);
}
export function sourceOwners(project: SourceProject) {
  return project.reservedSourceSeconds === 0 ? [] : allocations(project.sourceFunding, project.period, project.reservedSourceSeconds, project.sourceAllowanceLimit ?? 0);
}
export function settleSourceAllowance(ledgers: Ledgers, project: SourceProject, access: unknown, now: number, durationSeconds: number, dryRun = false): boolean {
  const actual = Math.ceil(durationSeconds);
  if (!Number.isSafeInteger(actual) || actual < 0) return false;
  if (project.sourceFunding) {
    try { settleFunding(dryRun ? structuredClone(ledgers) : ledgers, sourceOwners(project), 'sourceSeconds', actual); return true; }
    catch (error) {
      if (error instanceof FundingError && error.code === 'allowance_exceeded') return false;
      throw error;
    }
  }
  const allowance = ledgers.get(project.period);
  if (!allowance) return false;
  const adjusted = allowance.reserved.sourceSeconds - project.reservedSourceSeconds + actual;
  const current = resolveAccess(access, now).grant;
  const limit = project.sourceAllowanceLimit ?? (current && grantPeriod(current) === project.period ? current.limits.sourceSeconds : null);
  if (actual > project.reservedSourceSeconds && (limit === null || adjusted + allowance.consumed.sourceSeconds > limit)) return false;
  if (!dryRun) {
    allowance.reserved.sourceSeconds -= project.reservedSourceSeconds;
    allowance.consumed.sourceSeconds += actual;
  }
  return true;
}
