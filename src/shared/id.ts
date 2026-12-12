import { createHash } from 'node:crypto';
export { v7 as createId } from 'uuid';

export const isStableId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(value);
export const isValidUid = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 128 && !value.includes('/') && value !== '.' && value !== '..';
export const isValidTimestampMs = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
export const isSha256Hex = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');
export const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])]));
}

export const fingerprint = (value: unknown): string => sha256Hex(JSON.stringify(canonicalize(value)));

export const boundedBackoff = (attempt: number, baseMs = 1000, maxMs = 30 * 60_000): number =>
  Math.min(maxMs, baseMs * 2 ** Math.min(Math.max(0, attempt), 12));

export type HttpErrorOptions = {
  retryAfterSeconds?: number;
  allowance?: { requiredSeconds: number; remainingSeconds: number };
  idempotencyNotCommitted?: boolean;
};

export class HttpError extends Error {
  readonly retryAfterSeconds?: number;
  readonly allowance?: { requiredSeconds: number; remainingSeconds: number };
  idempotencyNotCommitted?: boolean;
  constructor(readonly status: number, readonly code: string, message: string, options?: HttpErrorOptions) {
    super(message);
    if (options?.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds;
    if (options?.allowance !== undefined) this.allowance = options.allowance;
    if (options?.idempotencyNotCommitted !== undefined) this.idempotencyNotCommitted = options.idempotencyNotCommitted;
  }
}

export function markIdempotencyNotCommitted(error: unknown): void {
  if (error instanceof HttpError && error.status !== 401 && !['request_unresolved', 'idempotency_conflict', 'operation_superseded'].includes(error.code)) {
    error.idempotencyNotCommitted = true;
  }
}
