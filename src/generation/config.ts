import { accessSync, constants } from 'node:fs';
import { isAbsolute } from 'node:path';

export type GenerationConfig = {
  anthropicKey: string; deepgramKey: string; ffmpegPath: string; textModel: string; videoModel: string; newsletterModel: string; transcriptionModel: string;
  transcriptionLanguage: string; maxOutputTokens: number; longFormMaxOutputTokens?: number; stageTimeoutMilliseconds: number; videoRenderTimeoutMilliseconds?: number;
  /** Set when GENERATION_SHORT_VIDEO_ELEMENTS=1: the optional motion-graphics stage for short videos. */
  elements?: { headlessShellPath: string };
  videoRates: GenerationConfig['rates'];
  newsletterRates: GenerationConfig['rates'];
  rates: {
    inputMicrosPerMillion: number | null; outputMicrosPerMillion: number | null;
    cacheReadMicrosPerMillion: number | null; cacheWriteMicrosPerMillion: number | null;
    transcriptionMicrosPerMinute: number | null;
  };
};

function integer(value: string | undefined, fallback: number | null, name: string, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!value.trim() || !Number.isSafeInteger(number) || number < 0 || number > maximum) throw new Error(`${name} must be a nonnegative whole number within its supported range.`);
  return number;
}
// Standard synchronous API prices (including 5m ephemeral cache-write at 1.25x input).
export const knownAnthropicModels: Readonly<Record<string, {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  thinking: { type: 'adaptive' };
  effort: 'low' | 'medium' | 'high';
}>> = {
  'claude-sonnet-5-5': { input: 2_000_000, output: 10_000_000, cacheRead: 100_000, cacheWrite: 2_500_000, thinking: { type: 'adaptive' }, effort: 'medium' },
  'claude-opus-5-5': { input: 4_000_000, output: 20_000_000, cacheRead: 200_000, cacheWrite: 5_000_000, thinking: { type: 'adaptive' }, effort: 'medium' },
};

function modelRates(env: NodeJS.ProcessEnv, model: string, prefix: string, fallback?: GenerationConfig['rates']): GenerationConfig['rates'] {
  const known = Object.hasOwn(knownAnthropicModels, model) ? knownAnthropicModels[model] : undefined;
  return {
    inputMicrosPerMillion: integer(env[`${prefix}INPUT_MICROS_PER_MILLION`], fallback?.inputMicrosPerMillion ?? known?.input ?? null, `${prefix}INPUT_MICROS_PER_MILLION`),
    outputMicrosPerMillion: integer(env[`${prefix}OUTPUT_MICROS_PER_MILLION`], fallback?.outputMicrosPerMillion ?? known?.output ?? null, `${prefix}OUTPUT_MICROS_PER_MILLION`),
    cacheReadMicrosPerMillion: integer(env[`${prefix}CACHE_READ_MICROS_PER_MILLION`], fallback?.cacheReadMicrosPerMillion ?? known?.cacheRead ?? null, `${prefix}CACHE_READ_MICROS_PER_MILLION`),
    cacheWriteMicrosPerMillion: integer(env[`${prefix}CACHE_WRITE_MICROS_PER_MILLION`], fallback?.cacheWriteMicrosPerMillion ?? known?.cacheWrite ?? null, `${prefix}CACHE_WRITE_MICROS_PER_MILLION`),
    transcriptionMicrosPerMinute: integer(env.DEEPGRAM_MICROS_PER_MINUTE, null, 'DEEPGRAM_MICROS_PER_MINUTE'),
  };
}
export function readGenerationConfig(env: NodeJS.ProcessEnv): GenerationConfig | undefined {
  if (!env.ANTHROPIC_API_KEY && !env.DEEPGRAM_API_KEY) return undefined;
  const anthropicKey = env.ANTHROPIC_API_KEY?.trim();
  const deepgramKey = env.DEEPGRAM_API_KEY?.trim();
  const ffmpegPath = env.FFMPEG_PATH?.trim();
  if (!anthropicKey || !deepgramKey || !ffmpegPath) throw new Error('Generation requires ANTHROPIC_API_KEY, DEEPGRAM_API_KEY and FFMPEG_PATH.');
  if (!isAbsolute(ffmpegPath)) throw new Error('FFMPEG_PATH must be an absolute path.');
  const textModel = env.ANTHROPIC_TEXT_MODEL?.trim() ?? anthropicDefaults.textModel;
  const videoModel = env.ANTHROPIC_VIDEO_MODEL?.trim() ?? anthropicDefaults.longFormModel;
  const newsletterModel = env.ANTHROPIC_NEWSLETTER_MODEL?.trim() ?? anthropicDefaults.longFormModel;
  const transcriptionModel = env.DEEPGRAM_MODEL?.trim() ?? 'nova-3';
  const transcriptionLanguage = env.DEEPGRAM_LANGUAGE?.trim() ?? 'multi';
  if (![textModel, videoModel, newsletterModel, transcriptionModel].every(model => /^[a-z0-9][a-z0-9.-]{0,99}$/.test(model)) || !/^[a-z-]{2,20}$/.test(transcriptionLanguage)) throw new Error('Generation model and language settings are invalid.');
  const maxOutputTokens = integer(env.GENERATION_MAX_OUTPUT_TOKENS, anthropicDefaults.textMaxTokens, 'GENERATION_MAX_OUTPUT_TOKENS', anthropicDefaults.maxTokensLimit)!;
  const stageTimeoutMilliseconds = integer(env.GENERATION_STAGE_TIMEOUT_MS, anthropicDefaults.stageTimeoutMilliseconds, 'GENERATION_STAGE_TIMEOUT_MS', 600_000)!;
  const videoRenderTimeoutMilliseconds = integer(env.GENERATION_VIDEO_RENDER_TIMEOUT_MS, anthropicDefaults.videoRenderTimeoutMilliseconds, 'GENERATION_VIDEO_RENDER_TIMEOUT_MS', 1_800_000)!;
  const longFormMaxOutputTokens = integer(env.GENERATION_LONG_FORM_MAX_OUTPUT_TOKENS, anthropicDefaults.longFormMaxTokens, 'GENERATION_LONG_FORM_MAX_OUTPUT_TOKENS', anthropicDefaults.maxTokensLimit)!;
  if (longFormMaxOutputTokens < 256 || maxOutputTokens < 256 || stageTimeoutMilliseconds < 1000 || videoRenderTimeoutMilliseconds < 1000) throw new Error('Generation token and timeout bounds are too small.');
  const rates = modelRates(env, textModel, 'ANTHROPIC_');
  let elements: GenerationConfig['elements'];
  if (env.GENERATION_SHORT_VIDEO_ELEMENTS?.trim() === '1') {
    const headlessShellPath = env.PRODUCER_HEADLESS_SHELL_PATH?.trim();
    if (!headlessShellPath || !isAbsolute(headlessShellPath)) throw new Error('GENERATION_SHORT_VIDEO_ELEMENTS=1 requires an absolute PRODUCER_HEADLESS_SHELL_PATH.');
    try { accessSync(headlessShellPath, constants.X_OK); }
    catch { throw new Error('PRODUCER_HEADLESS_SHELL_PATH is not an executable file.'); }
    elements = { headlessShellPath };
  }
  return {
    ...(elements ? { elements } : {}),
    anthropicKey, deepgramKey, ffmpegPath,
    textModel, videoModel, newsletterModel, transcriptionModel, transcriptionLanguage, maxOutputTokens, stageTimeoutMilliseconds, videoRenderTimeoutMilliseconds,
    longFormMaxOutputTokens,
    rates,
    videoRates: modelRates(env, videoModel, 'ANTHROPIC_VIDEO_', videoModel === textModel ? rates : undefined),
    newsletterRates: modelRates(env, newsletterModel, 'ANTHROPIC_NEWSLETTER_', newsletterModel === textModel ? rates : undefined),
  };
}

export const anthropicDefaults = {
  textModel: 'claude-sonnet-5-5',
  longFormModel: 'claude-opus-5-5',
  textMaxTokens: 2400,
  videoMaxTokens: 16_000,
  longFormMaxTokens: 6144,
  maxTokensLimit: 16_384,
  stageTimeoutMilliseconds: 180_000,
  carouselRenderTimeoutMilliseconds: 180_000,
  // Baseline render (~10 min worst case) plus the optional graphics stage, which is skipped when time runs short.
  videoRenderTimeoutMilliseconds: 900_000,
  stageTimeoutSlackMilliseconds: 10_000,
} as const;

export const transcriptLimits = {
  maxCharacters: 100_000,
  maxWords: 12_000,
  maxWordCharacters: 200,
  maxJsonBytes: 750_000,
} as const;

export const shortPostLimits = { x_posts: 280, linkedin_posts: 3000 } as const;
export const threadLimits = { minPosts: 2, maxPosts: 10 } as const;

export const longFormFields = {
  blogs: ['title', 'bodyMarkdown'],
  newsletters: ['subject', 'previewText', 'bodyMarkdown'],
} as const;

export const longFormLimits = {
  blogs: { maxWords: 1200, maxCharacters: 16_000, titleCharacters: 120 },
  newsletters: { maxWords: 1500, maxCharacters: 21_000, subjectCharacters: 100, previewCharacters: 160 },
} as const;

export const carouselLimits = { minSlides: 5, maxSlides: 10, titleCharacters: 80, titleWords: 12, bodyCharacters: 240, bodyWords: 45, width: 1080, height: 1080, maxImageBytes: 5_000_000 } as const;
export const lightCarouselLimits = { titleCharacters: 60, titleWords: 9, bodyCharacters: 160, bodyWords: 28 } as const;
export const carouselTextLimits = (density?: 'auto' | 'standard' | 'light') => density === 'light' ? lightCarouselLimits : carouselLimits;

export const focusMaxCharacters = 500;
/** Draft labels in the draft list, whether the model wrote them or they come from the user's focus. */
export const draftFocusMaxCharacters = 80;
const videoFps = 30;
const videoDurations = [15, 30, 45, 60, 90] as const;
// Caption styles Claude may pick for a short video. Add a name here, its spec in captions.ts
// (the compiler requires one) and its section in skills/short-video/effects/captions.md.
export const captionStyleNames = ['line', 'accent', 'box'] as const;
export type CaptionStyleName = (typeof captionStyleNames)[number];
export const cutReasons = ['pre_roll', 'retake', 'false_start', 'unfinished', 'filler'] as const;
export const cameraMoves = ['punch', 'push', 'quick', 'pull'] as const;
export const moveCurves = ['ease-out', 'ease-in-out', 'ease-in'] as const;

export const shortVideoLimits = {
  minSeconds: 10,
  maxSeconds: videoDurations[videoDurations.length - 1] as number,
  maxSegments: 3,
  tightenGapSeconds: 0.5,
  maxRenderSegments: 24,
  durationChoices: videoDurations,
  width: 1080,
  height: 1920,
  framesPerSecond: videoFps,
  maxBytes: 150_000_000,
  minCutPaddingSeconds: 2 / videoFps,
  maxCutPaddingSeconds: 4 / videoFps,
  crossfadeSeconds: 2 / videoFps,
  // Camera-move scale ranges the edit plan picks from: a hard punch, and an eased push, quick zoom or pull.
  punchScale: [1.1, 1.25],
  zoomScale: [1.05, 1.3],
  quickZoomFrames: 10,
  jlCutSeconds: 5 / videoFps,
  // The wide layout (whole frame above a close-up) only where the face is at most this share of the source height.
  wideMaxFace: 0.45,
} as const;

export const suggestedMomentLimits = {
  maxCount: 5,
  minSeconds: shortVideoLimits.minSeconds,
  maxSeconds: shortVideoLimits.maxSeconds,
  titleCharacters: 80,
  hookCharacters: 140,
  payoffCharacters: 140,
  summaryCharacters: 200,
  maxOutputTokens: 2048,
  timeoutMilliseconds: 30_000,
} as const;
