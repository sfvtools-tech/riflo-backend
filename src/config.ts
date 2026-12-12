// Keep public trial intake disabled until retention and abuse release gates are met.
export function readTrialConfig(env: Record<string, string | undefined>): boolean {
  const value = env.TRIAL_ENABLED;
  if (value !== undefined && value !== 'true' && value !== 'false') throw new Error('TRIAL_ENABLED must be true or false.');
  return value === 'true';
}
export function readTrialAbuseKey(env: Record<string, string | undefined>): Buffer | undefined {
  const value = env.TRIAL_ABUSE_HMAC_KEY;
  if (value === undefined) return undefined;
  if (!/^[a-fA-F0-9]{64,}$/.test(value) || value.length % 2) throw new Error('TRIAL_ABUSE_HMAC_KEY must contain at least 32 bytes encoded as hexadecimal.');
  return Buffer.from(value, 'hex');
}
export const hasEmulatorHost = (env: Record<string, string | undefined>) => Object.entries(env).some(([key, value]) => key.endsWith('_EMULATOR_HOST') && Boolean(value?.trim()));
export function assertEmulatorEnvironment(env: Record<string, string | undefined>): void {
  if (hasEmulatorHost(env) && !['development', 'test'].includes(env.NODE_ENV ?? '')) {
    throw new Error('Firebase emulators require NODE_ENV=development or test.');
  }
}
export function readPositiveInt(env: Record<string, string | undefined>, name: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!raw.trim() || !Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`${name} must be a positive whole number.`);
  return value;
}
export const streamDefaults = { streamMaxMilliseconds: 300_000, streamMaxActive: 100, streamMaxPerAccount: 5, streamMaxTimeoutMilliseconds: 2_147_483_647 } as const;
export const readStreamConfig = (env: Record<string, string | undefined>) => ({
  streamMaxMilliseconds: readPositiveInt(env, 'STREAM_MAX_MILLISECONDS', streamDefaults.streamMaxMilliseconds, streamDefaults.streamMaxTimeoutMilliseconds),
  streamMaxActive: readPositiveInt(env, 'STREAM_MAX_ACTIVE', streamDefaults.streamMaxActive),
  streamMaxPerAccount: readPositiveInt(env, 'STREAM_MAX_PER_ACCOUNT', streamDefaults.streamMaxPerAccount),
});
