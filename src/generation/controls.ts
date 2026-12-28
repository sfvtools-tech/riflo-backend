/// <reference lib="es2024.string" />
import type { Firestore } from 'firebase-admin/firestore';
import { readWithTimeout, safeDroppedFields } from '../brand/service.js';
import { HttpError, isRecord } from '../shared/id.js';
import { safeWorkerCode, workerEvent } from '../worker-health.js';
import { draftFocusMaxCharacters, focusMaxCharacters, shortVideoLimits, threadLimits } from './config.js';
import type { GenerationFeature, Selection } from './service.js';

export const controlsBodyLimit = 12_000;
const lengthChoices = ['auto', 'short', 'medium', 'long'] as const;
export type Length = typeof lengthChoices[number];
export const controlChoices = {
  x_posts: { length: ['auto', 'short', 'standard'], mode: ['single', 'thread'], maxPosts: Array.from({ length: threadLimits.maxPosts - threadLimits.minPosts + 1 }, (_, i) => threadLimits.minPosts + i), numbering: ['include', 'exclude'] },
  linkedin_posts: { length: lengthChoices },
  blogs: { length: lengthChoices },
  newsletters: { length: lengthChoices },
  carousels: { density: ['auto', 'standard', 'light'], theme: ['auto', 'dark', 'light'] },
  short_videos: { duration: shortVideoLimits.durationChoices, editing: ['auto', 'continuous'], captions: [true, false] },
} as const;
export type FormatControls = {
  [Feature in keyof typeof controlChoices]: {
    [Key in keyof typeof controlChoices[Feature]]?: (typeof controlChoices[Feature][Key] extends readonly (infer Choice)[] ? Choice : never) | (Key extends 'duration' ? null : never);
  };
};
// null means Riflo picks the clip length. Saved defaults from before null kept "auto".
const nullable = (feature: string, key: string) => feature === 'short_videos' && key === 'duration';
export type GenerationDefaults = Partial<FormatControls>;
export type GenerationControls = { focus?: string; sourceWindow?: { startSeconds: number; endSeconds: number }; formats?: GenerationDefaults };
export type ControlsSnapshot = GenerationControls & {
  version: 1;
  status: 'resolved' | 'unavailable';
  formats: GenerationDefaults;
  origins: Partial<Record<GenerationFeature, Record<string, 'explicit' | 'saved' | 'builtin'>>>;
};
export type ControlsContext = { request: GenerationControls; snapshot: ControlsSnapshot };
export type ControlsAvailability = {
  version: 1; available: boolean; threadAvailable: boolean; choices: typeof controlChoices; focusMaxCharacters: number; minVideoWindowSeconds: number;
  defaults: GenerationDefaults; builtins: GenerationDefaults; defaultsStatus: 'resolved' | 'unavailable';
};
export const builtinControls: GenerationDefaults = {
  x_posts: { length: 'auto', mode: 'single' }, linkedin_posts: { length: 'auto' },
  blogs: { length: 'auto' }, newsletters: { length: 'auto' },
  carousels: { density: 'auto', theme: 'auto' },
  short_videos: { duration: null, editing: 'auto', captions: true },
};
export function shortVideoSettings(controls?: ControlsSnapshot) {
  const video = controls?.formats.short_videos;
  return { captions: video?.captions !== false, editing: video?.editing ?? 'auto' };
}
export type ThreadControls = {
  mode: 'thread';
  maxPosts: NonNullable<FormatControls['x_posts']['maxPosts']>;
  numbering: NonNullable<FormatControls['x_posts']['numbering']>;
  length?: FormatControls['x_posts']['length'];
};
export function threadControls(controls?: ControlsSnapshot): ThreadControls | undefined {
  const x = controls?.formats.x_posts;
  if (x?.mode !== 'thread') return undefined;
  if (x.maxPosts === undefined || x.numbering === undefined) {
    throw new HttpError(502, 'invalid_generation_controls', 'The accepted thread settings are invalid.');
  }
  return { mode: 'thread', maxPosts: x.maxPosts, numbering: x.numbering, ...(x.length !== undefined ? { length: x.length } : {}) };
}
export function isValidRange(start: unknown, end: unknown, max = Number.POSITIVE_INFINITY): boolean {
  return typeof start === 'number' && typeof end === 'number' && Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start && end <= max;
}
function invalid(message = 'Choose supported generation controls.'): never {
  throw new HttpError(400, 'invalid_generation_controls', message);
}
function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) invalid();
  return value;
}
function parseFormats(value: unknown, { lenient, requireCompleteThread, dropped }: { lenient: boolean; requireCompleteThread: boolean; dropped?: string[] }): GenerationDefaults {
  const input = object(value);
  for (const key of Object.keys(input)) {
    if (Object.hasOwn(controlChoices, key)) continue;
    if (!lenient) invalid();
    dropped?.push(key);
  }
  const result: Record<string, Record<string, unknown>> = {};
  // Stable field order is part of normalized request fingerprinting.
  for (const feature of Object.keys(controlChoices) as GenerationFeature[]) {
    if (!Object.hasOwn(input, feature)) continue;
    if (!isRecord(input[feature])) {
      if (!lenient) invalid();
      dropped?.push(feature);
      continue;
    }
    const supplied = input[feature] as Record<string, unknown>;
    const choices = controlChoices[feature] as Record<string, readonly unknown[]>;
    for (const key of Object.keys(supplied)) {
      if (Object.hasOwn(choices, key)) continue;
      if (!lenient) invalid();
      dropped?.push(`${feature}.${key}`);
    }
    const fields: Record<string, unknown> = {};
    for (const key of Object.keys(choices)) {
      if (!Object.hasOwn(supplied, key)) continue;
      if (lenient && nullable(feature, key) && supplied[key] === 'auto') {
        fields[key] = null;
        continue;
      }
      if (!choices[key]!.includes(supplied[key]) && !(nullable(feature, key) && supplied[key] === null)) {
        if (!lenient) invalid();
        dropped?.push(`${feature}.${key}`);
        continue;
      }
      fields[key] = supplied[key];
    }
    if (requireCompleteThread && feature === 'x_posts' && fields.mode === 'thread' && (fields.maxPosts === undefined || fields.numbering === undefined)) {
      invalid('Choose the maximum posts and numbering before saving thread defaults.');
    }
    if (Object.keys(fields).length) result[feature] = fields;
  }
  return result as GenerationDefaults;
}
export function parseGenerationDefaults(value: unknown, lenient = false, dropped?: string[]): GenerationDefaults {
  return parseFormats(value, { lenient, requireCompleteThread: !lenient, dropped });
}
export function parseGenerationControls(value: unknown, selection: Selection): GenerationControls {
  if (value === undefined) return {};
  const input = object(value);
  if (Object.keys(input).some(key => !['focus', 'sourceWindow', 'formats'].includes(key))) invalid();
  const result: GenerationControls = {};
  if (Object.hasOwn(input, 'focus')) {
    if (typeof input.focus !== 'string' || input.focus.length > focusMaxCharacters || !input.focus.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(input.focus)) {
      invalid(`Focus must be at most ${focusMaxCharacters} characters.`);
    }
    if (input.focus.trim()) result.focus = input.focus.trim();
  }
  if (Object.hasOwn(input, 'sourceWindow')) {
    const window = object(input.sourceWindow);
    if (Object.keys(window).length !== 2 || !isValidRange(window.startSeconds, window.endSeconds)) {
      invalid('Choose a finite, ordered source window.');
    }
    const startSeconds = window.startSeconds as number;
    const endSeconds = window.endSeconds as number;
    if ((selection.short_videos ?? 0) > 0 && endSeconds - startSeconds < shortVideoLimits.minSeconds - 1e-9) {
      invalid('A video source window must span at least ten seconds.');
    }
    result.sourceWindow = { startSeconds, endSeconds };
  }
  if (Object.hasOwn(input, 'formats')) {
    const formats = object(input.formats);
    if (Object.keys(formats).some(feature => !(selection[feature as GenerationFeature] ?? 0))) invalid('Only customize selected formats.');
    const parsed = parseFormats(formats, { lenient: false, requireCompleteThread: false });
    if ((selection.x_posts ?? 0) > 1 && parsed.x_posts?.mode === 'thread') invalid('Create one X thread at a time.');
    if (Object.keys(parsed).length) result.formats = parsed;
  }
  return result;
}
export function validateControlsWindow(controls: GenerationControls, duration: number | null | undefined) {
  if (controls.sourceWindow && (!Number.isFinite(duration) || controls.sourceWindow.endSeconds > duration!)) invalid('The source window must fit within the original video.');
}
export async function readGenerationDefaults(uid: string, read?: GenerationDefaultsService['get']): Promise<{ status: 'resolved' | 'unavailable'; defaults: GenerationDefaults }> {
  if (!read) return { status: 'resolved', defaults: {} };
  try {
    return { status: 'resolved', defaults: (await readWithTimeout(read(uid), 'Generation defaults read')) ?? {} };
  } catch (error) {
    workerEvent('generation_defaults.read_failed', { code: safeWorkerCode(error) }, 'warn');
    return { status: 'unavailable', defaults: {} };
  }
}
export function resolveGenerationControls(request: GenerationControls, selection: Selection, saved: Awaited<ReturnType<typeof readGenerationDefaults>>): ControlsSnapshot {
  const formats: Record<string, Record<string, unknown>> = {};
  const origins: ControlsSnapshot['origins'] = {};
  for (const feature of Object.keys(controlChoices) as GenerationFeature[]) {
    if (!(selection[feature] ?? 0)) continue;
    const explicit = request.formats?.[feature] as Record<string, unknown> | undefined;
    const defaults = saved.defaults[feature] as Record<string, unknown> | undefined;
    const builtin = builtinControls[feature] as Record<string, unknown>;
    const fields: Record<string, unknown> = {};
    const fieldOrigins: Record<string, 'explicit' | 'saved' | 'builtin'> = {};
    for (const key of Object.keys(controlChoices[feature])) {
      let origin: 'explicit' | 'saved' | 'builtin' = 'builtin';
      let value = builtin[key];
      if (explicit && Object.hasOwn(explicit, key)) {
        origin = 'explicit';
        value = explicit[key];
      } else if (defaults && Object.hasOwn(defaults, key)) {
        origin = 'saved';
        value = defaults[key];
      }
      if (value !== undefined) {
        fields[key] = value;
        fieldOrigins[key] = origin;
      }
    }
    if (feature === 'x_posts' && fields.mode === 'single') {
      delete fields.maxPosts;
      delete fields.numbering;
      delete fieldOrigins.maxPosts;
      delete fieldOrigins.numbering;
    }
    if (feature === 'x_posts' && fields.mode === 'thread') {
      if ((selection.x_posts ?? 0) > 1) invalid('Create one X thread at a time.');
      if (fields.maxPosts === undefined || fields.numbering === undefined) {
        invalid('Choose the maximum posts and numbering before generating a thread.');
      }
    }
    formats[feature] = fields;
    origins[feature] = fieldOrigins;
  }
  return { version: 1, status: saved.status, ...(request.focus ? { focus: request.focus } : {}), ...(request.sourceWindow ? { sourceWindow: { ...request.sourceWindow } } : {}), formats: formats as GenerationDefaults, origins };
}
export function createGenerationDefaultsService(store: { read(uid: string): Promise<unknown>; save(uid: string, defaults: GenerationDefaults): Promise<void> }) {
  return {
    async get(uid: string): Promise<GenerationDefaults | null> {
      const saved = await store.read(uid);
      if (saved === null || saved === undefined) return null;
      const dropped: string[] = [];
      let defaults: GenerationDefaults;
      try { defaults = parseGenerationDefaults(saved, true, dropped); }
      catch { throw new HttpError(503, 'generation_defaults_unavailable', 'Generation defaults are temporarily unavailable.'); }
      if (dropped.length) workerEvent('generation_defaults.stored_fields_dropped', { validationField: safeDroppedFields(dropped) }, 'warn');
      return defaults;
    },
    async replace(uid: string, input: unknown) {
      const defaults = parseGenerationDefaults(input);
      await store.save(uid, defaults);
      return defaults;
    },
  };
}
export type GenerationDefaultsService = ReturnType<typeof createGenerationDefaultsService>;
export function createGenerationDefaultsStore(db: Firestore) {
  const ref = (uid: string) => db.collection('accounts').doc(uid).collection('settings').doc('generation');
  return {
    read: async (uid: string) => (await ref(uid).get()).data() ?? null,
    save: async (uid: string, defaults: GenerationDefaults) => { await ref(uid).set(defaults); },
  };
}

/** The user's own focus as a draft label: one line, at most 80 characters, cut at the last word that fits. */
export function focusLabel(value: string): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length <= draftFocusMaxCharacters) return text;
  const space = text.lastIndexOf(' ', draftFocusMaxCharacters);
  // One word longer than the limit is cut mid-word, never mid-character.
  return space > 0 ? text.slice(0, space) : text.slice(0, draftFocusMaxCharacters).replace(/[\uD800-\uDBFF]$/, '');
}
