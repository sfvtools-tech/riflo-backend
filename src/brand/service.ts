/// <reference lib="es2024.string" />
import { HttpError, isRecord } from '../shared/id.js';
import { workerEvent } from '../worker-health.js';
import { brandFonts, type BrandFont } from './fonts.js';
export { brandFonts, type BrandFont };

export type BrandProfile = {
  name?: string;
  description?: string;
  audience?: string;
  voice?: string;
  language?: string;
  spelling?: string;
  writingExample?: string;
  avoidPhrases?: string[];
  colours?: string[];
  fonts?: string[];
};

export type BrandStore = {
  read: (uid: string) => Promise<BrandProfile | null>;
  save: (uid: string, profile: BrandProfile) => Promise<void>;
};

export class BrandError extends HttpError {}

export const brandLanguages = ['English', 'Spanish', 'French', 'German', 'Portuguese', 'Hindi'] as const;

const brandWritingLimits = {
  name: 120, description: 2000, audience: 1000, voice: 1000,
  language: 80, spelling: 80, writingExample: 8000,
  avoidPhrases: { count: 30, length: 120 },
} as const;
export const brandWritingFields = Object.keys(brandWritingLimits) as (keyof typeof brandWritingLimits)[];

export const hexColourPattern = /^#[0-9a-f]{6}$/i;

export const brandLimits = {
  ...brandWritingLimits,
  colours: { count: 8, length: 7 },
  fonts: { count: 1, length: 100 },
} as const;

const multilineBrandFields: readonly (keyof typeof brandLimits)[] = ['description', 'audience', 'voice', 'writingExample'];

// JSON can encode one string character as six bytes (\\uXXXX), including field names.
export const brandBodyLimit = 2 + Object.entries(brandLimits).reduce((bytes, [field, limit]) => {
  const valueBytes = typeof limit === 'number' ? limit * 6 + 2 : 2 + limit.count * (limit.length * 6 + 3);
  return bytes + field.length * 6 + 4 + valueBytes;
}, 0);

function invalid(field?: string): never {
  throw new BrandError(400, 'invalid_request', field ? `Check the brand setting: ${field}.` : 'Send a brand profile with supported settings.');
}

function cleanText(value: unknown, length: number, multiline = false): string | null {
  if (typeof value !== 'string' || value.length > length || !value.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value) || (!multiline && /[\t\r\n]/u.test(value))) return null;
  return value.trim();
}

export function parseBrandProfile(input: unknown, lenient = false, dropped?: string[]): BrandProfile {
  if (!isRecord(input)) invalid();
  const result: Record<string, string | string[]> = {};
  for (const [field, value] of Object.entries(input)) {
    if (!Object.hasOwn(brandLimits, field)) {
      if (!lenient) invalid();
      dropped?.push(field);
      continue;
    }
    const key = field as keyof typeof brandLimits;
    const limit = brandLimits[key];
    if (typeof limit === 'number') {
      const cleaned = cleanText(value, limit, multilineBrandFields.includes(key));
      if (cleaned === null) {
        if (!lenient) invalid(field);
        dropped?.push(field);
        continue;
      }
      if (cleaned) result[field] = cleaned;
    } else {
      if (!Array.isArray(value)) {
        if (!lenient) invalid(field);
        dropped?.push(field);
        continue;
      }
      if (!lenient && value.length > limit.count) invalid(field);
      const items: string[] = [];
      let fieldDropped = value.length > limit.count;
      for (const item of value) {
        const cleaned = cleanText(item, limit.length);
        const validItem = cleaned !== null && cleaned.length > 0
          && (field !== 'colours' || hexColourPattern.test(cleaned))
          && (field !== 'fonts' || (brandFonts as readonly string[]).includes(cleaned));
        if (!validItem) {
          if (!lenient) invalid(field);
          fieldDropped = true;
          continue;
        }
        if (items.length < limit.count) items.push(cleaned);
        else fieldDropped = true;
      }
      if (fieldDropped) dropped?.push(field);
      if (items.length || value.length === 0) result[field] = items;
    }
  }
  return result;
}

export const safeDroppedFields = (fields: readonly string[]) =>
  fields.map(field => /^[a-zA-Z0-9_.-]+$/.test(field) ? field : 'unknown').join(' ').slice(0, 100);

export async function readWithTimeout<T>(task: Promise<T>, label: string, ms = 1500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out.`), { code: 'timeout' })), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createBrandService(store: BrandStore) {
  return {
    async get(uid: string) {
      const saved = await store.read(uid);
      if (saved === null) return null;
      const dropped: string[] = [];
      let profile: BrandProfile;
      try { profile = parseBrandProfile(saved, true, dropped); }
      catch { throw new BrandError(503, 'brand_unavailable', 'Your brand settings are temporarily unavailable.'); }
      if (dropped.length) workerEvent('brand.stored_fields_dropped', { validationField: safeDroppedFields(dropped) }, 'warn');
      return profile;
    },
    async replace(uid: string, input: unknown) {
      const profile = parseBrandProfile(input);
      await store.save(uid, profile);
      return profile;
    },
  };
}

export type BrandService = ReturnType<typeof createBrandService>;
