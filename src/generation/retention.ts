import type { Project } from '../projects/service.js';
import type { GeneratedOutput, Transcript } from './service.js';

import { resolveRetention, retentionDeadline, type RetentionPolicy, type RetentionContext } from '../access/retention.js';
export * from '../access/retention.js';

export type SavedTranscript = Transcript & { stagedImport?: { operationId: string; sourceSha256: string; durationSeconds: number }; sourceSha256?: string; createdAt?: number; expiresAt?: number; retention?: RetentionPolicy };
export function sourceExpiry(project: Pick<Project, 'sourceRetention' | 'importedAt'>, context?: RetentionContext): number | null {
  return retentionDeadline({ kind: 'source', retention: project.sourceRetention, importedAt: project.importedAt }, context);
}
export function retainedOutput(output: GeneratedOutput, now: number, context?: RetentionContext): GeneratedOutput | null {
  const resolved = resolveRetention({ kind: 'output', retention: output.retention }, now, context);
  return resolved.available && resolved.expiresAt !== null ? { ...output, expiresAt: resolved.expiresAt, retentionMode: resolved.mode } : null;
}
export function sourceAvailable(project: Project, now: number, context?: RetentionContext) {
  return project.status === 'source_ready' && Boolean(project.storagePath) && resolveRetention({ kind: 'source', retention: project.sourceRetention, importedAt: project.importedAt }, now, context).available;
}
export function sourceUnavailableReason(
  project: Pick<Project, 'status' | 'sourceExpiresAt' | 'sourceRetention' | 'importedAt'>,
  now: number,
  context?: RetentionContext,
): 'requires_reimport' | 'source_not_ready' {
  const expiresAt = sourceExpiry(project, context) ?? project.sourceExpiresAt;
  return project.status === 'source_expired' || project.sourceRetention?.deletedAt !== undefined || (expiresAt !== null && expiresAt <= now) ? 'requires_reimport' : 'source_not_ready';
}
export function transcriptExpiry(transcript: SavedTranscript, context?: RetentionContext): number | null {
  return retentionDeadline({ kind: 'transcript', retention: transcript.retention }, context);
}
export function liveTranscript(transcript: SavedTranscript | undefined, now: number, context?: RetentionContext): transcript is SavedTranscript {
  if (!transcript || transcript.stagedImport) return false;
  return resolveRetention({ kind: 'transcript', retention: transcript.retention }, now, context).available;
}
