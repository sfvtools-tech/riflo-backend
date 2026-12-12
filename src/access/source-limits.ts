import { isRecord } from '../shared/id.js';
import { legacySourceLimits, type SourceLimits } from './constants.js';
import { resolveAccess } from './lifecycle.js';
import type { Plan } from './plans.js';

export { legacySourceLimits, type SourceLimits };
export const sourcePlanLimits: Readonly<Record<Plan | 'trial', Readonly<SourceLimits>>> = Object.freeze({
  trial: Object.freeze({ maxSourceSeconds: 1800, maxSourceBytes: 3_000_000_000 }),
  lower: Object.freeze({ maxSourceSeconds: 2700, maxSourceBytes: 5_000_000_000 }),
  higher: Object.freeze({ maxSourceSeconds: 3600, maxSourceBytes: 6_000_000_000 }),
});
const maxAcceptedSourceLimits: Readonly<SourceLimits> = Object.freeze({ maxSourceSeconds: 7200, maxSourceBytes: 6 * 1024 ** 3 });

export function resolveSourceLimits(access: unknown, now: number, trialEnabled = true): SourceLimits {
  const lifecycle = resolveAccess(access, now).lifecycle;
  if (lifecycle?.paid.state === 'active' && lifecycle.paid.plan) return { ...sourcePlanLimits[lifecycle.paid.plan] };
  if (lifecycle && (lifecycle.trial.state === 'active' || trialEnabled && lifecycle.trial.state === 'eligible')) return { ...sourcePlanLimits.trial };
  return { ...legacySourceLimits };
}

// Only absent historical snapshots use the old ceiling. Corrupt explicit snapshots fail closed.
export function acceptedSourceLimits(project: { sourceLimits?: SourceLimits }): SourceLimits {
  if (project.sourceLimits === undefined) return { ...legacySourceLimits };
  const limits = project.sourceLimits;
  if (!isRecord(limits) || Object.keys(limits).some(key => !['maxSourceSeconds', 'maxSourceBytes'].includes(key)) || !Number.isSafeInteger(limits.maxSourceSeconds) || limits.maxSourceSeconds <= 0 || limits.maxSourceSeconds > maxAcceptedSourceLimits.maxSourceSeconds || !Number.isSafeInteger(limits.maxSourceBytes) || limits.maxSourceBytes <= 0 || limits.maxSourceBytes > maxAcceptedSourceLimits.maxSourceBytes) throw new Error('Invalid accepted source limits.');
  return { ...limits };
}

export function sourceBoundsError(source: { bytes: number | null; durationSeconds: number | null }, limits: SourceLimits, requireValues = false): 'invalid_video' | 'source_too_large' | 'source_too_long' | null {
  if (source.bytes !== null || requireValues) {
    if (!Number.isSafeInteger(source.bytes) || source.bytes! <= 0) return 'invalid_video';
    if (source.bytes! > limits.maxSourceBytes) return 'source_too_large';
  }
  if (source.durationSeconds !== null || requireValues) {
    if (!Number.isFinite(source.durationSeconds) || source.durationSeconds! <= 0) return 'invalid_video';
    if (source.durationSeconds! > limits.maxSourceSeconds) return 'source_too_long';
  }
  return null;
}

// Mono 16kHz signed 16-bit PCM plus a bounded WAV header.
export const sourceAudioBytes = (limits: SourceLimits) => limits.maxSourceSeconds * 32_000 + 64_000;
