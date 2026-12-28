import { faceCrop, fallbackFace, isWide, keptTime, sampleFace, renderShots, splitCrop, splitPair } from './face.js';
import { punchSchedule, zoomFilter } from './effects.js';
import { decodedMediaLimitsFromEnvironment, type DecodedMediaLimits } from '../projects/adapters.js';
import { allowedSourceFormats, runMediaTool } from '../shared/media-tool.js';
import { rethrowScratchMediaError, stageSourceScratch } from './audio.js';
import { captionLayout, captionLimits, prepareCaptions, segmentFrameCount, type RenderSegment } from './captions.js';
import { videoPath } from './asset-paths.js';
import { mkdir, readFile, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Readable } from 'node:stream';
import { shortVideoLimits } from './config.js';
import { shortVideoSettings } from './controls.js';
import { shortVideoDuration, tightenShortVideoPlan, validateShortVideo } from './validation.js';
import { GenerationError, type EditFrames, type GenerationClaim, type LegacyShortVideoContent, type OutputAsset, type ShortVideoContent, type ShortVideoSegment, type Transcript } from './service.js';
import { isPreconditionFailed } from '../storage/thread.js';
import { safeWorkerCode, workerEvent } from '../worker-health.js';
import { traceWorkerAwait, workerTrace } from '../worker-trace.js';
import { resolveBrandFont } from '../brand/fonts.js';
import { resolveCaptionColour, resolveGraphicsSurface } from '../brand/visual.js';
import { fontMetrics } from './elements/font-metrics.js';
import type { ElementsInput, ElementsRenderer, ElementsResult, ShortWord } from './elements/types.js';

const waveformSampleRate = 8000;
const edgeFadeSeconds = 1 / shortVideoLimits.framesPerSecond;
const loudnormTarget = 'loudnorm=I=-14:TP=-1.0:LRA=11';
// The grain after the vignette dithers its gradient, so the vignette's own (costly) dither is off.
const finishFilters = 'eq=contrast=1.05:saturation=1.08,vignette=angle=PI/10:dither=0,noise=alls=2:allf=t+u';
const seamCaptionY = 960 - captionLayout.height / 2;
/** The wide layout's cards on a landscape source: the whole frame on top, the close-up below, captions centred in the gap. */
export function wideCards(width: number, height: number) {
  const top = { x: 48, y: 150, width: 984, height: Math.round(984 * height / width / 2) * 2 }, closeY = top.y + top.height + 190;
  return { top, close: { x: 48, y: closeY, width: 984, height: 1920 - 150 - closeY }, captionY: top.y + top.height + 95 - captionLayout.height / 2 };
}
type Rect = { x: number; y: number; width: number; height: number };
/** The expand transition: 10 frames into a wide stretch and 10 out of it, eased in and out. */
export const morphFrames = 10;
export const morphEase = (p: number) => p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2;
/** The picture at ease e (0 the normal crop, 1 the wide cards): the close-up rect, its source crop and corner radius, and the top card's y, which follows the rect and never crosses it. */
export function wideMorph(source: { width: number; height: number }, face: { cx: number; cy: number; height: number }, close: Rect, cards: ReturnType<typeof wideCards>, e: number) {
  const lerp = (a: number, b: number) => a + (b - a) * e, even = (v: number) => Math.round(v / 2) * 2;
  const rect = { x: Math.round(lerp(0, cards.close.x)), y: Math.round(lerp(0, cards.close.y)), width: even(lerp(1080, cards.close.width)), height: even(lerp(1920, cards.close.height)) };
  const height = lerp(source.height, close.height), width = Math.min(source.width, height * rect.width / rect.height), eyeY = (face.cy - face.height * 0.15) * source.height;
  const crop = { width: Math.floor(width), height: Math.floor(height), x: Math.floor(Math.max(0, Math.min(source.width - width, face.cx * source.width - width / 2))), y: Math.floor(Math.max(0, Math.min(source.height - height, eyeY - height / 3))) };
  return { rect, crop, radius: lerp(0, 32), topY: rect.y - cards.close.y + cards.top.y };
}
/** Where the expand plays: in where the frame before a wide stretch is a normal one, out where the frame after is; never at the clip's ends or beside a split. */
export function wideTransitions(wides: Array<{ startFrame: number; endFrame: number }>, splits: Array<{ startFrame: number; endFrame: number }>, total: number) {
  const inSplit = (frame: number) => splits.some(s => frame >= s.startFrame && frame < s.endFrame);
  return wides.flatMap(w => [
    ...(w.startFrame > 0 && !inSplit(w.startFrame - 1) ? [{ startFrame: w.startFrame, into: true }] : []),
    ...(w.endFrame < total && !inSplit(w.endFrame) ? [{ startFrame: w.endFrame - morphFrames, into: false }] : []),
  ]);
}
/** Wide stretches widened by a transition's length where one plays, so a punch ends (or is dropped) before the morph, never beside it. */
export function punchClear(wides: Array<{ startFrame: number; endFrame: number }>, transitions: ReturnType<typeof wideTransitions>) {
  return wides.map(w => ({ startFrame: w.startFrame - (transitions.some(t => t.into && t.startFrame === w.startFrame) ? morphFrames : 0), endFrame: w.endFrame + (transitions.some(t => !t.into && t.startFrame === w.endFrame - morphFrames) ? morphFrames : 0) }));
}
// A source face box in output pixels, through a crop scaled into an output rectangle and clamped to it.
function panelFace(face: { cx: number; cy: number; width: number; height: number }, source: { width: number; height: number }, crop: { x: number; y: number; width: number; height: number }, box: { x: number; y: number; width: number; height: number }) {
  const scale = box.height / crop.height;
  const left = Math.max(0, ((face.cx - face.width / 2) * source.width - crop.x) * scale), right = Math.min(box.width, ((face.cx + face.width / 2) * source.width - crop.x) * scale);
  const upper = Math.max(0, ((face.cy - face.height / 2) * source.height - crop.y) * scale), lower = Math.min(box.height, ((face.cy + face.height / 2) * source.height - crop.y) * scale);
  return { x: Math.round(left + box.x), y: Math.round(upper + box.y), width: Math.round(right - left), height: Math.round(lower - upper) };
}
const elementsFonts = fileURLToPath(new URL('./elements/fonts/', import.meta.url));
// ponytail: calibration-knob: design ~90 s, stills and two reviews ~100 s, render ~120 s. The upload (190 s watchdog)
// keeps its reserve, and the stage is skipped below the minimum rather than failing the render.
const elementsLimits = { maxMilliseconds: 420_000, minimumMilliseconds: 180_000, uploadReserveMilliseconds: 200_000 };

export type VideoElements = { renderer: ElementsRenderer; design: (input: ElementsInput) => Promise<ElementsResult> };
export type VideoRenderOptions = { deadline?: number; onUsage?: (calls: ElementsResult['usage']) => void; /** The source this claim already staged; render then reads it instead of downloading again. */ localSource?: string };

export type VideoStorage = { uploadFile: (path: string, localPath: string, signal: AbortSignal) => Promise<void>; remove: (path: string) => Promise<void> };

/** Final output frames: picture joins include J/L offsets; captions follow audio. */
export type VideoTimeline = {
  fps: number;
  durationFrames: number;
  firstFrame: 0;
  cuts: Array<{ frame: number; segmentIndex: number; zoom: number; change: 'punch-in' | 'zoom-out' | 'cut' }>;
  visualEvents: Array<{ type: 'zoom_in' | 'zoom_out'; frame: number; segmentIndex: number }>;
  captionPages: Array<{ startFrame: number; lines: string[]; keywords: Array<{ wordIndex: number; startFrame: number }> }>;
  audioSegments: Array<{ startFrame: number; endFrame: number; sourceStartSeconds: number }>;
};

/** Maps source-time words onto the short's clock; words that fell in cuts are dropped. */
export function shortClockWords(words: Transcript['words'], segments: VideoTimeline['audioSegments'], fps: number): ShortWord[] {
  return words.flatMap(word => {
    const segment = segments.find(s => word.start >= s.sourceStartSeconds && word.start < s.sourceStartSeconds + (s.endFrame - s.startFrame) / fps);
    if (!segment) return [];
    const shift = segment.startFrame / fps - segment.sourceStartSeconds;
    const end = Math.min(word.end, segment.sourceStartSeconds + (segment.endFrame - segment.startFrame) / fps);
    return [{ text: word.text, start: word.start + shift, end: end + shift }];
  }).sort((a, b) => a.start - b.start);
}

/** Maps a source-frame face (fractions of the source) into the 1080x1920 output piece: base crop, punch crop, then scale-and-pad. */
export function outputFace(face: { cx: number; cy: number; width: number; height: number }, source: { width: number; height: number }, cropX: number, punchX: number, punchY: number, pieceWidth: number, pieceHeight: number) {
  const scale = Math.min(1080 / pieceWidth, 1920 / pieceHeight);
  const padX = (1080 - pieceWidth * scale) / 2, padY = (1920 - pieceHeight * scale) / 2;
  const left = Math.max(0, ((face.cx - face.width / 2) * source.width - cropX - punchX) * scale + padX);
  const top = Math.max(0, ((face.cy - face.height / 2) * source.height - punchY) * scale + padY);
  const right = Math.min(1080, ((face.cx + face.width / 2) * source.width - cropX - punchX) * scale + padX);
  const bottom = Math.min(1920, ((face.cy + face.height / 2) * source.height - punchY) * scale + padY);
  return right > left && bottom > top ? { x: Math.round(left), y: Math.round(top), width: Math.round(right - left), height: Math.round(bottom - top) } : null;
}

/** One entry per caption page on the short's clock, from its first cue's start to its last cue's end. */
/** Adds each font's metrics; a font whose tables do not parse is dropped (onDrop), and no font left is an error. */
export async function measuredFonts(fonts: Record<string, Omit<ElementsInput['fonts'][string], 'metrics'>>, onDrop: (error: unknown) => void): Promise<ElementsInput['fonts']> {
  const measured = await Promise.all(Object.entries(fonts).map(async ([family, font]) => {
    try { return [[family, { ...font, metrics: await fontMetrics(font.path) }] as const]; } catch (error) { onDrop(error); return []; }
  }));
  if (!measured.flat().length) throw new Error('No graphics font has readable metrics.');
  return Object.fromEntries(measured.flat());
}

// Split screens move the captions to the seam; split edges are page edges, so a page is never cut.
function seamPages(pages: Array<{ from: number; to: number; text: string }>, spans: Array<[number, number]>, box: NonNullable<ElementsInput['captionBox']>) {
  return pages.map(page => spans.some(([a, b]) => (page.from + page.to) / 2 >= a && (page.from + page.to) / 2 < b) ? { ...page, box } : page);
}

const frameEdges = (allowed: number[], total: number) => [...new Set([0, total, ...allowed.filter(e => e > 0 && e < total)])].sort((a, b) => a - b);
const joinRuns = (runs: Array<{ startFrame: number; endFrame: number }>) => runs.reduce<Array<{ startFrame: number; endFrame: number }>>((joined, { startFrame, endFrame }) => {
  const last = joined.at(-1);
  if (last && last.endFrame >= startFrame) last.endFrame = Math.max(last.endFrame, endFrame);
  else joined.push({ startFrame, endFrame });
  return joined;
}, []);

/**
 * Split stretches in the short's frames: two-person runs join (across camera changes and cuts) and snap inward to the
 * allowed edges; a gap under `minimum` (also at either end) is bridged unless a single mark lies in it; single marks
 * (snapped outward) are cut out; leftovers under `minimum` go. So no split and no single is shorter than `minimum`.
 */
export function splitStretches(runs: Array<{ startFrame: number; endFrame: number }>, allowed: number[], singles: Array<[number, number]>, total: number, minimum: number) {
  const edges = frameEdges(allowed, total);
  let pieces = joinRuns(runs);
  pieces = pieces.map(p => ({ startFrame: edges.find(e => e >= p.startFrame)!, endFrame: edges.findLast(e => e <= p.endFrame)! })).filter(p => p.endFrame > p.startFrame);
  const marks = singles.filter(([from, to]) => to - from >= minimum).map(([from, to]) => [edges.findLast(e => e <= from)!, edges.find(e => e >= to)!] as const);
  const free = (from: number, to: number) => to - from < minimum && !marks.some(([a, b]) => a < to && b > from);
  if (pieces[0] && free(0, pieces[0].startFrame)) pieces[0].startFrame = 0;
  if (pieces.at(-1) && free(pieces.at(-1)!.endFrame, total)) pieces.at(-1)!.endFrame = total;
  pieces = pieces.reduce<typeof pieces>((joined, p) => {
    const last = joined.at(-1);
    if (last && free(last.endFrame, p.startFrame)) last.endFrame = p.endFrame;
    else joined.push({ ...p });
    return joined;
  }, []);
  for (const [from, to] of marks) pieces = pieces.flatMap(p => to <= p.startFrame || from >= p.endFrame ? [p] : [{ startFrame: p.startFrame, endFrame: from }, { startFrame: to, endFrame: p.endFrame }]);
  return pieces.filter(p => p.endFrame - p.startFrame >= minimum);
}

/**
 * Wide stretches in the short's frames: each wide mark kept only where a close-up can frame (runs joined across cuts and
 * camera changes) and never inside a split, then snapped inward to the allowed edges; pieces under `minimum` go.
 */
export function wideStretches(marks: Array<[number, number]>, runs: Array<{ startFrame: number; endFrame: number }>, splits: Array<{ startFrame: number; endFrame: number }>, allowed: number[], total: number, minimum: number) {
  const edges = frameEdges(allowed, total);
  const joined = joinRuns(runs).map(({ startFrame, endFrame }) => [startFrame, endFrame] as [number, number]);
  // Page edges floor word starts and `at` ceils them: a mark starts a frame early so a page it starts on is kept.
  let pieces = marks.flatMap(([from, to]) => joined.map(([a, b]) => [Math.max(from - 1, a), Math.min(to, b)] as [number, number]));
  for (const split of splits) pieces = pieces.flatMap(([a, b]) => split.endFrame <= a || split.startFrame >= b ? [[a, b] as [number, number]] : [[a, split.startFrame], [split.endFrame, b]] as Array<[number, number]>);
  // Touching pieces join, and so do pieces a gap too short for an out and an in apart when a close-up frames the gap and no split is in it.
  const bridge = (from: number, to: number) => to - from < 2 * morphFrames && joined.some(([a, b]) => a <= from && b >= to) && !splits.some(s => s.startFrame < to && s.endFrame > from);
  const kept = pieces.map(([a, b]) => ({ startFrame: edges.find(e => e >= a)!, endFrame: edges.findLast(e => e <= b)! })).filter(p => p.endFrame - p.startFrame >= minimum)
    .reduce<Array<{ startFrame: number; endFrame: number }>>((kept, p) => { const last = kept.at(-1); if (last && (last.endFrame >= p.startFrame || bridge(last.endFrame, p.startFrame))) last.endFrame = p.endFrame; else kept.push(p); return kept; }, []);
  // A few pad frames at either end of the short join too, so no expand plays at its very start or end.
  if (kept[0] && bridge(0, kept[0].startFrame)) kept[0].startFrame = 0;
  if (kept.at(-1) && bridge(kept.at(-1)!.endFrame, total)) kept.at(-1)!.endFrame = total;
  return kept;
}

/** 4 stills (JPEG within 512x512) spread evenly over the kept selection, for the edit turn; none for a portrait source, whose edit never uses them. */
export async function editFrames(source: string, segments: ShortVideoSegment[], directory: string, ffmpeg: string, ffprobe: string, maxPixels: number, signal: AbortSignal): Promise<EditFrames> {
  const { width, height } = await sampleFace(source, segments, directory, ffmpeg, ffprobe, maxPixels, signal, true);
  const frames: EditFrames['frames'] = [];
  for (let i = 0; i < 4 && isWide(width, height); i++) {
    const time = keptTime(segments, (i + 0.5) / 4), path = join(directory, `edit-frame-${i}.jpg`);
    await runMediaTool(ffmpeg, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', allowedSourceFormats, '-max_pixels', String(maxPixels), '-ss', time.toFixed(3), '-i', source, '-map', '0:V:0', '-frames:v', '1', '-vf', 'scale=512:512:force_original_aspect_ratio=decrease:force_divisible_by=2', '-q:v', '5', '-y', path], { signal, timeout: 15_000 });
    frames.push({ seconds: Math.round(time * 1000) / 1000, data: await readFile(path) });
  }
  return { width, height, frames };
}

/** Stages the source once for a claim that will call Claude, so the edit turn can see stills and render does not download it again. */
export function createEditSource({ readSource, ffmpegPath, ffprobePath, decodedMediaLimits = decodedMediaLimitsFromEnvironment() }: {
  readSource: (path: string) => Readable | Promise<Readable>; ffmpegPath: string; ffprobePath: string; decodedMediaLimits?: Pick<DecodedMediaLimits, 'maxPixels'>;
}) {
  return async (claim: GenerationClaim, signal: AbortSignal) => {
    // ponytail: 4 MB scratch reserve covers the stills; render reserves its own output space.
    const scratch = await stageSourceScratch(claim.project, readSource, 4 * 1024 * 1024, signal, 'video.edit-source-read', { projectId: claim.project.id, slotId: claim.slot?.id, attempt: claim.attempt });
    return { source: scratch.source, cleanup: scratch.cleanup, frames: (segments: ShortVideoSegment[], stop: AbortSignal) => editFrames(scratch.source, segments, scratch.directory, ffmpegPath, ffprobePath, decodedMediaLimits.maxPixels, AbortSignal.any([signal, stop])) };
  };
}

export function captionPages(cues: Array<{ startFrame: number; endFrame: number; lines: string[]; page: number }>, fps: number) {
  const pages = new Map<number, { from: number; to: number; text: string }>();
  for (const cue of cues) {
    const page = pages.get(cue.page);
    if (page) page.to = cue.endFrame / fps;
    else pages.set(cue.page, { from: cue.startFrame / fps, to: cue.endFrame / fps, text: cue.lines.join(' ') });
  }
  return [...pages.values()];
}

export type ResolvedCutSegment = RenderSegment & {
  tailCrossfadeHeadroom: number;
  headCrossfadeHeadroom: number;
};

export type LoudnormStats = {
  inputI: number;
  inputTp: number;
  inputLra: number;
  inputThresh: number;
  targetOffset: number;
};

// Slide a 10ms RMS energy window across PCM samples and pick the quietest cut offset inside [minOffset, maxOffset].
export function findQuietestOffset(
  samples: Int16Array,
  sampleRate: number,
  minOffsetSeconds: number,
  maxOffsetSeconds: number,
  prefer: 'min' | 'max' = 'min',
): number {
  const windowSamples = Math.max(1, Math.round(sampleRate * 0.01));
  const minIndex = Math.max(0, Math.min(samples.length, Math.floor(minOffsetSeconds * sampleRate)));
  const maxIndex = Math.max(minIndex, Math.min(samples.length, Math.ceil(maxOffsetSeconds * sampleRate)));
  if (samples.length === 0 || maxIndex <= minIndex) return prefer === 'min' ? minOffsetSeconds : maxOffsetSeconds;
  const step = Math.max(1, Math.floor(windowSamples / 2));
  // Shortened tail windows would bias RMS, so only full windows compete when the samples allow one.
  const lastStart = samples.length - (samples.length >= windowSamples ? windowSamples : 1);
  let bestIndex = prefer === 'min' ? minIndex : maxIndex;
  let bestEnergy = Number.POSITIVE_INFINITY;
  for (let start = minIndex; start <= Math.min(maxIndex, lastStart); start += step) {
    const end = Math.min(samples.length, start + windowSamples);
    let sum = 0;
    for (let index = start; index < end; index++) {
      const value = samples[index]!;
      sum += value * value;
    }
    const rms = Math.sqrt(sum / (end - start));
    const better = rms < bestEnergy - 1e-6 || (Math.abs(rms - bestEnergy) <= 1e-6 && (prefer === 'max' ? start > bestIndex : start < bestIndex));
    if (better) {
      bestEnergy = rms;
      bestIndex = start;
    }
  }
  const snapped = bestIndex / sampleRate;
  return Math.max(minOffsetSeconds, Math.min(maxOffsetSeconds, snapped));
}

export function parseLoudnormStats(stderr: string): LoudnormStats | null {
  const start = stderr.lastIndexOf('{');
  const end = stderr.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(stderr.slice(start, end + 1)) as Record<string, unknown>;
    const inputI = Number(parsed.input_i);
    const inputTp = Number(parsed.input_tp);
    const inputLra = Number(parsed.input_lra);
    const inputThresh = Number(parsed.input_thresh);
    const targetOffset = Number(parsed.target_offset);
    if (![inputI, inputTp, inputLra, inputThresh, targetOffset].every(Number.isFinite)) return null;
    // Pass 2 rejects measurements outside ffmpeg's loudnorm option ranges; fall back to unmeasured audio instead.
    if (inputI <= -70 || inputI > 0 || inputLra < 0 || inputLra > 99 || inputTp < -99 || inputTp > 99
      || inputThresh < -99 || inputThresh > 0 || targetOffset < -99 || targetOffset > 99) return null;
    return { inputI, inputTp, inputLra, inputThresh, targetOffset };
  } catch {
    return null;
  }
}

export async function resolveCutSegments(
  plan: ShortVideoContent,
  transcript: Transcript,
  actualDurationSeconds: number,
  readPcm: (startSeconds: number, durationSeconds: number, tag: string) => Promise<Int16Array | null>,
  sourceWindow?: { startSeconds: number; endSeconds: number },
): Promise<ResolvedCutSegment[]> {
  const minPad = shortVideoLimits.minCutPaddingSeconds;
  const maxPad = shortVideoLimits.maxCutPaddingSeconds;
  const windowMin = sourceWindow ? Math.max(0, sourceWindow.startSeconds) : 0;
  const windowMax = sourceWindow ? Math.min(actualDurationSeconds, sourceWindow.endSeconds) : actualDurationSeconds;
  let remainingBudget = Math.max(0, shortVideoLimits.maxSeconds - shortVideoDuration(plan));
  const resolved: ResolvedCutSegment[] = [];

  for (let index = 0; index < plan.segments.length; index++) {
    const segment = plan.segments[index]!;
    // A hook-first clip's opening line is later in the source than the piece after it, so the two are not source neighbours.
    const previousSegment = index > 0 && plan.segments[index - 1]!.startSeconds <= segment.startSeconds ? plan.segments[index - 1]! : undefined;
    const nextSegment = index + 1 < plan.segments.length && plan.segments[index + 1]!.startSeconds >= segment.startSeconds ? plan.segments[index + 1]! : undefined;
    const previousRenderEnd = previousSegment ? resolved[index - 1]!.endSeconds : windowMin;

    let prevWordEnd = windowMin;
    let nextWordStart = windowMax;
    for (const word of transcript.words) {
      if (word.end <= segment.startSeconds + 1e-9 && word.end > prevWordEnd) prevWordEnd = word.end;
      if (word.start >= segment.endSeconds - 1e-9 && word.start < nextWordStart) nextWordStart = word.start;
    }

    const headGapLimit = previousSegment ? (previousSegment.endSeconds + segment.startSeconds) / 2 : windowMin;
    const tailGapLimit = nextSegment ? (segment.endSeconds + nextSegment.startSeconds) / 2 : windowMax;
    const safeMinStart = Math.max(windowMin, prevWordEnd, previousRenderEnd, headGapLimit);
    const safeMaxEnd = Math.min(windowMax, nextWordStart, tailGapLimit);

    const maxHeadPad = Math.min(maxPad, Math.max(0, segment.startSeconds - safeMinStart), remainingBudget);
    let renderStart = segment.startSeconds;
    if (maxHeadPad >= 0.01) {
      const searchMin = segment.startSeconds - maxHeadPad;
      const samples = await readPcm(searchMin, maxHeadPad, `head-${index}`);
      if (samples && samples.length > 0) {
        // Inside [searchMin .. segment.startSeconds], distance from speech start is (maxHeadPad - offset).
        // Prefer the ideal 2..4 frame padding zone when available, choosing the quietest valley closest to 2 frames on ties.
        // A tight gap still keeps one frame of pad so silent ties never collapse it to 0ms.
        const zoneEnd = maxHeadPad - (maxHeadPad >= minPad ? minPad : Math.min(maxHeadPad, edgeFadeSeconds));
        const offset = findQuietestOffset(samples, waveformSampleRate, 0, zoneEnd, 'max');
        renderStart = Math.max(safeMinStart, Math.min(segment.startSeconds, searchMin + offset));
      } else {
        renderStart = segment.startSeconds - Math.min(minPad, maxHeadPad);
      }
      remainingBudget = Math.max(0, remainingBudget - (segment.startSeconds - renderStart));
    }

    const maxTailPad = Math.min(maxPad, Math.max(0, safeMaxEnd - segment.endSeconds), remainingBudget);
    let renderEnd = segment.endSeconds;
    if (maxTailPad >= 0.01) {
      const samples = await readPcm(segment.endSeconds, maxTailPad, `tail-${index}`);
      if (samples && samples.length > 0) {
        // Frame flooring trims the tail, so a tight gap keeps at least one frame of pad after the final word.
        const zoneStart = maxTailPad >= minPad ? minPad : Math.min(maxTailPad, edgeFadeSeconds);
        const offset = findQuietestOffset(samples, waveformSampleRate, zoneStart, maxTailPad, 'min');
        renderEnd = Math.max(segment.endSeconds, Math.min(safeMaxEnd, segment.endSeconds + offset));
      } else {
        renderEnd = segment.endSeconds + Math.min(minPad, maxTailPad);
      }
      remainingBudget = Math.max(0, remainingBudget - (renderEnd - segment.endSeconds));
    }

    // The render keeps whole frames (segmentFrameCount floors). When that would shave the last kept word, round up
    // into silence (tail, then head); with no silence, give the rounding back from the pads; with neither, let under
    // a frame of the next cut word in (else the previous one's tail), under the edge fade.
    const frame = 1 / shortVideoLimits.framesPerSecond;
    const span = renderEnd - renderStart;
    const extra = Math.ceil(span / frame - 1e-6) * frame - span;
    // Under a millisecond is timestamp noise, not speech.
    if (extra > 1e-9 && renderEnd + extra - frame < segment.endSeconds - 1e-3) {
      const tailRoom = Math.max(0, safeMaxEnd - renderEnd), headRoom = Math.max(0, renderStart - safeMinStart);
      const pads = segment.startSeconds - renderStart + renderEnd - segment.endSeconds;
      // ponytail: at the length cap with no pads the floor still clips; fine until shorts hit the cap with tight joins.
      if (extra <= remainingBudget + 1e-9 && (tailRoom + headRoom >= extra - 1e-9 || pads < frame - extra - 1e-9)) {
        const tail = Math.min(extra, tailRoom), head = Math.min(extra - tail, headRoom);
        const leakTail = Math.min(extra - tail - head, Math.max(0, Math.min(windowMax, nextSegment?.startSeconds ?? windowMax) - renderEnd - tail));
        const leakHead = Math.min(extra - tail - head - leakTail, Math.max(0, renderStart - head - Math.max(windowMin, previousRenderEnd)));
        renderStart -= head + leakHead;
        renderEnd += tail + leakTail;
        remainingBudget = Math.max(0, remainingBudget - extra);
      } else {
        const head = Math.min(frame - extra, segment.startSeconds - renderStart);
        renderStart += head;
        renderEnd -= frame - extra - head;
      }
    }

    resolved.push({
      startSeconds: renderStart,
      endSeconds: renderEnd,
      headCrossfadeHeadroom: Math.max(0, renderStart - Math.max(windowMin, prevWordEnd, headGapLimit)),
      tailCrossfadeHeadroom: Math.max(0, Math.min(windowMax, nextWordStart, tailGapLimit) - renderEnd),
    });
  }

  return resolved;
}

// Positive = J (picture changes late), negative = L (picture changes early).
// Moving both endpoints preserves source-time lip sync away from the displaced join.
export function jlCutOffsets(segments: RenderSegment[], sourceStart: number, sourceEnd: number, shots?: Transcript['shots']): number[] {
  const fps = shortVideoLimits.framesPerSecond;
  const offset = Math.round(shortVideoLimits.jlCutSeconds * fps);
  const frames = segments.map(segmentFrameCount);
  let direction = 1;
  return segments.slice(0, -1).map((segment, index) => {
    const next = segments[index + 1]!;
    if (!shots?.some(shot => !shot.face && ((segment.endSeconds > shot.start && segment.endSeconds <= shot.end)
      || (next.startSeconds >= shot.start && next.startSeconds < shot.end)))) return 0;
    if (frames[index]! < 3 * offset || frames[index + 1]! < 3 * offset) return 0;
    const seconds = offset / fps;
    if (direction > 0 ? segment.startSeconds + frames[index]! / fps + seconds > sourceEnd + 1e-9
      : next.startSeconds - seconds < sourceStart - 1e-9) return 0;
    const result = direction * offset;
    direction *= -1;
    return result;
  });
}

function buildAudioGraph(
  segments: ResolvedCutSegment[],
  frameDurations: number[],
  crossfadeJoins: boolean[],
  audioLeads: number[],
  audioTrails: number[],
  audioStarts: number[],
  loudnormFilter?: string,
) {
  const filters: string[] = [];
  const totalDuration = frameDurations.reduce((sum, seconds) => sum + seconds, 0);
  const xfade = shortVideoLimits.crossfadeSeconds;

  for (let index = 0; index < segments.length; index++) {
    const duration = frameDurations[index]! + audioLeads[index]! + audioTrails[index]!;
    const chain = [`atrim=start=${audioStarts[index]!.toFixed(6)}:duration=${duration.toFixed(6)}`, 'asetpts=PTS-STARTPTS'];
    // If an adjacent join has no crossfade headroom, apply a 1-frame micro-fade so it never clicks.
    if (index > 0 && !crossfadeJoins[index - 1] && duration > edgeFadeSeconds * 2) {
      chain.push(`afade=t=in:st=0:d=${edgeFadeSeconds.toFixed(6)}:curve=qsin`);
    }
    if (index + 1 < segments.length && !crossfadeJoins[index] && duration > edgeFadeSeconds * 2) {
      chain.push(`afade=t=out:st=${(duration - edgeFadeSeconds).toFixed(6)}:d=${edgeFadeSeconds.toFixed(6)}:curve=qsin`);
    }
    filters.push(`[${index}:a:0]${chain.join(',')}[a${index}]`);
  }

  let currentAudio = '[a0]';
  for (let index = 1; index < segments.length; index++) {
    const out = `[aj${index}]`;
    if (crossfadeJoins[index - 1]) {
      filters.push(`${currentAudio}[a${index}]acrossfade=d=${xfade.toFixed(6)}:c1=qsin:c2=qsin${out}`);
    } else {
      filters.push(`${currentAudio}[a${index}]concat=n=2:v=0:a=1${out}`);
    }
    currentAudio = out;
  }

  const tailChain: string[] = [];
  if (totalDuration > edgeFadeSeconds * 3) {
    tailChain.push(
      `afade=t=in:st=0:d=${edgeFadeSeconds.toFixed(6)}:curve=qsin`,
      `afade=t=out:st=${Math.max(0, totalDuration - edgeFadeSeconds).toFixed(6)}:d=${edgeFadeSeconds.toFixed(6)}:curve=qsin`,
    );
  }
  if (loudnormFilter) tailChain.push(loudnormFilter);
  if (tailChain.length > 0) {
    filters.push(`${currentAudio}${tailChain.join(',')}[audio]`);
  } else {
    filters.push(`${currentAudio}acopy[audio]`);
  }
  return filters;
}

export function createVideoRenderer({ storage, readSource, ffmpegPath, ffprobePath, onTimeline, elements, now = Date.now, decodedMediaLimits = decodedMediaLimitsFromEnvironment() }: {
  storage: VideoStorage; readSource: (path: string) => Readable | Promise<Readable>; ffmpegPath: string; ffprobePath: string;
  decodedMediaLimits?: Pick<DecodedMediaLimits, 'maxPixels'>;
  onTimeline?: (timeline: VideoTimeline) => void;
  /** Optional motion-graphics stage; any failure in it ships the plain short. */
  elements?: VideoElements;
  now?: () => number;
}) {
  const { maxPixels } = decodedMediaLimits;
  return async (value: ShortVideoContent | LegacyShortVideoContent, claim: GenerationClaim, transcript: Transcript, signal: AbortSignal, options: VideoRenderOptions = {}): Promise<OutputAsset[]> => {
    const actualDurationSeconds = claim.project.source.durationSeconds!;
    const original = validateShortVideo(value, transcript, actualDurationSeconds, claim.batch?.controls).content;
    const trace = { projectId: claim.project.id, slotId: claim.slot?.id, attempt: claim.attempt };
    const plan = tightenShortVideoPlan(original, transcript, claim.batch?.controls, trace);
    if (!claim.project.storagePath) throw new GenerationError(409, 'source_not_ready', 'The original video is no longer available.');
    let uploadStarted = false;
    let path: string | undefined;
    let scratch: Awaited<ReturnType<typeof stageSourceScratch>> | undefined;
    try {
      scratch = await stageSourceScratch(claim.project, readSource, shortVideoLimits.maxBytes, signal, 'video.source-read', trace, options.localSource);
      path = videoPath(claim.project.uid, claim.project.id, claim.slot!.id, claim.attempt);
      const { directory, source, bytes } = scratch;
      const output = join(directory, 'clip.mp4');
      workerTrace('video.source-bytes', { ...trace, bytes });

      const readPcm = async (startSeconds: number, durationSeconds: number, tag: string): Promise<Int16Array | null> => {
        const pcmPath = join(directory, `wave-${tag}.pcm`);
        try {
          await runMediaTool(ffmpegPath, [
            '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', allowedSourceFormats,
            '-ss', startSeconds.toFixed(6), '-t', durationSeconds.toFixed(6), '-i', source,
            '-map', '0:a:0', '-ac', '1', '-ar', String(waveformSampleRate), '-f', 's16le', '-acodec', 'pcm_s16le', '-y', pcmPath,
          ], { signal, timeout: 15_000 });
          const raw = await readFile(pcmPath);
          const count = Math.floor(raw.byteLength / 2);
          const samples = new Int16Array(count);
          for (let index = 0; index < count; index++) samples[index] = raw.readInt16LE(index * 2);
          return samples;
        } catch (error) {
          if (signal.aborted) throw error;
          workerEvent('video.pcm_skipped', { ...trace, code: safeWorkerCode(error) }, 'warn');
          return null;
        } finally {
          await unlink(pcmPath).catch(() => undefined);
        }
      };

      const renderSegments = await traceWorkerAwait(
        'video.waveform-cuts',
        () => resolveCutSegments(plan, transcript, actualDurationSeconds, readPcm, claim.batch?.controls?.sourceWindow),
        trace,
        false,
        30_000,
      );

      const fps = shortVideoLimits.framesPerSecond;
      const halfCrossfade = shortVideoLimits.crossfadeSeconds / 2;
      const frameCounts = renderSegments.map(segmentFrameCount);
      const frameDurations = frameCounts.map(frames => frames / fps);
      const renderedDuration = frameDurations.reduce((sum, seconds) => sum + seconds, 0);

      const crossfadeJoins = renderSegments.slice(0, -1).map((segment, index) => {
        const next = renderSegments[index + 1]!;
        return segment.tailCrossfadeHeadroom >= halfCrossfade && next.headCrossfadeHeadroom >= halfCrossfade;
      });
      const audioLeads = renderSegments.map((_, index) => (index > 0 && crossfadeJoins[index - 1] ? halfCrossfade : 0));
      const audioTrails = renderSegments.map((_, index) => (index + 1 < renderSegments.length && crossfadeJoins[index] ? halfCrossfade : 0));

      const window = claim.batch?.controls?.sourceWindow;
      // Include the possible J/L handles before deciding which joins may move.
      const handle = Math.round(shortVideoLimits.jlCutSeconds * fps) / fps;
      const shotSegments = renderSegments.map(s => ({ startSeconds: Math.max(window?.startSeconds ?? 0, s.startSeconds - handle),
        endSeconds: Math.min(actualDurationSeconds, window?.endSeconds ?? actualDurationSeconds, s.startSeconds + segmentFrameCount(s) / fps + handle) })).sort((a, b) => a.startSeconds - b.startSeconds).reduce<RenderSegment[]>((merged, segment) => {
          const previous = merged.at(-1);
          if (previous && segment.startSeconds <= previous.endSeconds) previous.endSeconds = Math.max(previous.endSeconds, segment.endSeconds);
          else merged.push(segment);
          return merged;
        }, []);
      const shots = await traceWorkerAwait('video.render-shots', () => renderShots(source, shotSegments, directory, ffmpegPath, maxPixels, signal), trace);
      const offsets = [0, ...jlCutOffsets(renderSegments, window?.startSeconds ?? 0,
        Math.min(actualDurationSeconds, window?.endSeconds ?? actualDurationSeconds), shots), 0];
      const videoFrames = frameCounts.map((frames, index) => frames + offsets[index + 1]! - offsets[index]!);
      const inputLeads = audioLeads.map((lead, index) => Math.max(lead, -offsets[index]! / fps));
      const audioStarts = inputLeads.map((lead, index) => lead - audioLeads[index]!);

      // Seek each excerpt so a short clip does not require decoding the entire source.
      const segmentInputs = renderSegments.flatMap((segment, index) => {
        const seekStart = Math.max(0, segment.startSeconds - inputLeads[index]!);
        const seekDuration = frameDurations[index]! + inputLeads[index]! + Math.max(audioTrails[index]!, offsets[index + 1]! / fps);
        return ['-protocol_whitelist', 'file,pipe', '-format_whitelist', allowedSourceFormats, '-max_pixels', String(maxPixels), '-ss', seekStart.toFixed(6), '-t', seekDuration.toFixed(6), '-i', source];
      });

      // Pass 1: measure integrated loudness (-14 LUFS social target) on the assembled audio chain.
      let loudnormFilter: string | undefined;
      try {
        const measureFilters = buildAudioGraph(
          renderSegments,
          frameDurations,
          crossfadeJoins,
          audioLeads,
          audioTrails,
          audioStarts,
          `${loudnormTarget}:print_format=json`,
        );
        const { stderr } = await traceWorkerAwait('video.loudnorm-measure', () => runMediaTool(ffmpegPath, [
          '-nostdin', '-v', 'info', ...segmentInputs,
          '-filter_complex', measureFilters.join(';'), '-map', '[audio]', '-vn',
          '-f', 'null', join(directory, 'loudnorm.null'),
        ], { signal, timeout: 60_000, maxBuffer: 256 * 1024 }), trace, false, 70_000);
        const stats = parseLoudnormStats(stderr);
        if (stats) {
          loudnormFilter = `${loudnormTarget}:measured_I=${stats.inputI.toFixed(2)}:measured_TP=${stats.inputTp.toFixed(2)}:measured_LRA=${stats.inputLra.toFixed(2)}:measured_thresh=${stats.inputThresh.toFixed(2)}:offset=${stats.targetOffset.toFixed(2)}:linear=true,aresample=48000`;
        } else {
          workerEvent('video.loudnorm_skipped', { ...trace, code: 'invalid_stats' }, 'warn');
        }
      } catch (error) {
        if (signal.aborted) throw error;
        workerEvent('video.loudnorm_skipped', { ...trace, code: safeWorkerCode(error) }, 'warn');
      }

      const captions = shortVideoSettings(claim.batch?.controls).captions
        ? await traceWorkerAwait('video.captions', () => prepareCaptions(plan, transcript, directory, signal, renderSegments, claim.batch?.brand?.profile), trace, false, captionLimits.preparationMilliseconds)
          .catch(error => {
            if (signal.aborted) throw error;
            workerEvent('video.captions_skipped', { ...trace, code: safeWorkerCode(error) }, 'warn');
            return undefined;
          })
        : undefined;

      const framing = await sampleFace(source, renderSegments, directory, ffmpegPath, ffprobePath, maxPixels, signal, Boolean(shots));
      // HLG (iPhone default) and PQ sources look washed out unless mapped to SDR bt709. ffmpeg 8+ swscale converts without zimg but clips above reference white (no highlight roll-off).
      const toSdr = ['arib-std-b67', 'smpte2084'].includes(framing.colorTransfer as string) ? ':out_transfer=bt709:out_primaries=bt709:out_color_matrix=bt709' : '';
      // Split screens: on sources wider than 9:16, wherever render-time detection frames two people, by default, on the short's own frame clock.
      const pairs = new Map((isWide(framing.width, framing.height) ? shots ?? [] : []).map(s => [s, splitPair(framing.width, framing.height, s)]));
      // Wide cards: only on landscape sources, on shots whose face is small enough and whose close-up can frame.
      const cards = framing.width > framing.height ? wideCards(framing.width, framing.height) : undefined;
      const closes = new Map(cards ? (shots ?? []).map(s => [s, s.face && s.face.height <= shortVideoLimits.wideMaxFace ? splitCrop(framing.width, framing.height, s.face, cards.close, false) : null]) : []);
      const bases = videoFrames.map((_, index) => videoFrames.slice(0, index).reduce((sum, count) => sum + count, 0));
      const totalFrames = videoFrames.reduce((sum, count) => sum + count, 0);
      // The short's frame edge at a source time (a time in a cut gap maps to the next piece's first frame).
      // A hook-first clip plays its later opening pieces before the rest, so a time maps within its own group;
      // at the hook's start an end edge belongs to the rest.
      const rest = renderSegments.findIndex((segment, index) => index > 0 && segment.startSeconds < renderSegments[index - 1]!.startSeconds);
      const at = (t: number, end = false) => {
        const hook = rest > 0 && (end ? t > original.segments[0]!.startSeconds : t >= original.segments[0]!.startSeconds);
        const [from, to] = rest < 0 ? [0, renderSegments.length] : hook ? [0, rest] : [rest, renderSegments.length];
        let frame = bases[from]!;
        for (let index = from; index < to; index++) frame += Math.min(videoFrames[index]!, Math.max(0, Math.ceil((t - renderSegments[index]!.startSeconds) * fps - 1e-9) - offsets[index]!));
        return frame;
      };
      const onClock = <T>(values: Map<NonNullable<typeof shots>[number], T | null | undefined>) => renderSegments.flatMap((segment, index) => [...values].flatMap(([shot, value]) => {
        const frame = (t: number) => Math.min(videoFrames[index]!, Math.max(0, Math.round((t - segment.startSeconds) * fps) - offsets[index]!));
        return value && frame(shot.end) > frame(shot.start) ? [{ startFrame: bases[index]! + frame(shot.start), endFrame: bases[index]! + frame(shot.end), value, shot }] : [];
      }));
      const paired = onClock(pairs), closeUps = onClock(closes);
      const pages = captions ? captionPages(captions.cues, fps) : undefined;
      let splits: Array<{ startFrame: number; endFrame: number }> = [], wides: typeof splits = [];
      if (paired.length || closeUps.length) {
        const wordEdges = new Set(transcript.words.flatMap(w => [at(w.start), at(w.end, true)]));
        // With captions, layouts switch only where a caption page does, so a page never moves mid-way.
        const edges = pages ? pages.flatMap(p => [Math.round(p.from * fps), Math.round(p.to * fps)]).filter(f => [f - 1, f, f + 1].some(e => wordEdges.has(e))) : [...wordEdges];
        const marks = (layout: string) => (plan.edit?.layouts ?? []).filter(item => item.layout === layout).map(({ from, to }) => [at(transcript.words[from]!.start), at(transcript.words[to]!.end, true)] as [number, number]);
        splits = splitStretches(paired, edges, marks('single'), totalFrames, 2 * fps);
        // A split wins over a wide mark.
        wides = wideStretches(marks('wide'), closeUps, splits, edges, totalFrames, 2 * fps);
      }
      const pairAt = (frame: number) => (paired.find(p => frame >= p.startFrame && frame < p.endFrame)
        ?? paired.toSorted((a, b) => Math.max(a.startFrame - frame, frame - a.endFrame) - Math.max(b.startFrame - frame, frame - b.endFrame))[0])!.value;
      const transitions = wideTransitions(wides, splits, totalFrames);
      const stretches = punchSchedule({ ...plan, segments: original.segments }, { ...transcript, shots }, renderSegments, offsets, framing, [...splits, ...punchClear(wides, transitions)].sort((a, b) => a.startFrame - b.startFrame));
      const splitSpans: Array<[number, number]> = [], wideSpans: Array<[number, number]> = [];
      const morphAt = (frame: number) => {
        const into = transitions.find(t => frame >= t.startFrame && frame < t.startFrame + morphFrames);
        const p = into && (frame - into.startFrame + 1) / (morphFrames + 1);
        return into ? morphEase(into.into ? p! : 1 - p!) : undefined;
      };
      const inputs = [...segmentInputs];
      const pictureShots: ElementsInput['shots'] = [];
      if (captions) inputs.push('-protocol_whitelist', 'file,pipe', '-f', 'concat', '-safe', '0', '-i', captions.path);
      const videoFilters = renderSegments.flatMap((segment, index) => {
        const lead = inputLeads[index]! + offsets[index]! / fps;
        const frames = videoFrames[index]!;
        // Keep seek-relative PTS so picture and shot boundaries share the same frame clock.
        const chain = `[${index}:V:0]trim=start=${lead.toFixed(6)},setpts=PTS-${lead.toFixed(6)}/TB,fps=${fps}:start_time=0,trim=end_frame=${frames},setpts=PTS-STARTPTS`;
        const points = [...new Set([0, frames, ...stretches[index]!.flatMap(p => [p.startFrame, p.endFrame]), ...[...splits, ...wides].flatMap(p => [p.startFrame, p.endFrame]).map(f => f - bases[index]!).filter(f => f > 0 && f < frames),
          // Each transition frame is its own piece.
          ...transitions.flatMap(t => Array.from({ length: morphFrames + 1 }, (_, k) => t.startFrame + k - bases[index]!)).filter(f => f > 0 && f < frames),
          ...(shots ?? []).flatMap(s => [s.start, s.end]).map(t => Math.round((t - segment.startSeconds) * fps) - offsets[index]!).filter(f => f > 0 && f < frames)])].sort((a, b) => a - b);
        const ranges = points.slice(0, -1).map((start, i) => ({ start, end: points[i + 1]! }));
        const parts = [`${chain},split=${ranges.length}${ranges.map((_, i) => `[part${index}_${i}]`).join('')}`];
        ranges.forEach((range, i) => {
          const id = `${index}_${i}`;
          const time = segment.startSeconds + (range.start + offsets[index]!) / fps;
          const shot = shots?.find(s => range.start >= Math.round((s.start - segment.startSeconds) * fps) - offsets[index]! && range.start < Math.round((s.end - segment.startSeconds) * fps) - offsets[index]!);
          const pictureFrame = bases[index]!, start = pictureFrame + range.start;
          // A short gap bridged inside a split borrows the nearest two-person crops.
          const split = splits.some(p => start >= p.startFrame && start < p.endFrame) ? pairAt(start) : undefined;
          if (split) {
            const { faces: pair, crops: [top, bottom] } = split;
            const from = (pictureFrame + range.start) / fps, to = (pictureFrame + range.end) / fps;
            // A split across a camera change is one span, so a caption page is not cut there.
            if (splitSpans.at(-1)?.[1] === from) splitSpans.at(-1)![1] = to;
            else splitSpans.push([from, to]);
            pictureShots.push({ from, to, zoom: 1, face: panelFace(pair[0]!, framing, top, { x: 0, y: 0, width: 1080, height: 960 }), face2: panelFace(pair[1]!, framing, bottom, { x: 0, y: 960, width: 1080, height: 960 }) });
            const crop = (box: typeof top) => `crop=${box.width}:${box.height}:${box.x}:${box.y},scale=1080:960,setsar=1`;
            parts.push(`[part${id}]trim=start_frame=${range.start}:end_frame=${range.end},setpts=PTS-STARTPTS,split=2[top${id}][bottom${id}]`,
              `[top${id}]${crop(top)}[topp${id}]`, `[bottom${id}]${crop(bottom)}[bottomp${id}]`,
              // Left person on top, right person below, a thin dark seam between.
              `[topp${id}][bottomp${id}]vstack,drawbox=x=0:y=957:w=1080:h=6:color=black@0.9:t=fill,setsar=1[piece${id}]`);
            return;
          }
          const close = wides.some(p => start >= p.startFrame && start < p.endFrame) ? closeUps.find(p => start >= p.startFrame && start < p.endFrame) : undefined;
          if (close) {
            const { top, close: bottom } = cards!, face = close.shot.face!, e = morphAt(start);
            // Static wide pieces use the close-up crop as is; transition frames are framed between the normal crop and it.
            const morph = e === undefined ? { rect: bottom, crop: close.value, radius: 32, topY: top.y } : wideMorph(framing, face, close.value, cards!, e);
            // The top card is drawn even while it is above the frame; overlay clips it.
            const upper = { ...top, y: morph.topY };
            const from = (pictureFrame + range.start) / fps, to = (pictureFrame + range.end) / fps;
            if (wideSpans.at(-1)?.[1] === from) wideSpans.at(-1)![1] = to;
            else wideSpans.push([from, to]);
            const face2 = panelFace(face, framing, { x: 0, y: 0, width: framing.width, height: framing.height }, upper);
            pictureShots.push({ from, to, zoom: 1, face: panelFace(face, framing, morph.crop, morph.rect), ...(face2.y >= 0 ? { face2 } : {}) });
            // Rounded corners: one mask frame per card, which alphamerge repeats for the whole piece.
            const mask = (box: Rect, r: number, name: string) => `color=black:s=${box.width}x${box.height}:r=${fps}:d=1,trim=end_frame=1,format=gray,geq=lum='255*clip(${r + 0.5}-hypot(max(0,abs(X-${(box.width - 1) / 2})-${box.width / 2 - r}),max(0,abs(Y-${(box.height - 1) / 2})-${box.height / 2 - r})),0,1)'[${name}m${id}]`;
            const card = (name: string, filters: string[], box: Rect, r: number) => r < 1 ? [`[${name}${id}]${[...filters, `scale=${box.width}:${box.height}`, 'setsar=1'].join(',')}[${name}c${id}]`]
              : [mask(box, r, name), `[${name}${id}]${[...filters, `scale=${box.width}:${box.height}`, 'setsar=1', 'format=yuva420p'].join(',')}[${name}f${id}]`, `[${name}f${id}][${name}m${id}]alphamerge[${name}c${id}]`];
            const { rect, crop } = morph;
            // An HDR source goes to SDR first, so the 8-bit cards and darkening work on SDR values; the final conversion is then a no-op.
            parts.push(`[part${id}]trim=start_frame=${range.start}:end_frame=${range.end},setpts=PTS-STARTPTS${toSdr ? `,scale=w=iw:h=ih${toSdr}` : ''},split=3[wb${id}][wc${id}][wt${id}]`,
              // A blurred, darkened copy of the scene behind the cards, blurred small to keep it cheap.
              `[wb${id}]scale=135:240:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=135:240,boxblur=5:2,lutyuv=y=16+(val-16)*0.45,scale=1080:1920:flags=bilinear,setsar=1[wbg${id}]`,
              ...card('wt', [], top, 32), ...card('wc', [`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`], rect, morph.radius),
              `[wbg${id}][wtc${id}]overlay=${top.x}:${upper.y}[wo${id}]`, `[wo${id}][wcc${id}]overlay=${rect.x}:${rect.y},setsar=1[piece${id}]`);
            return;
          }
          // Never letterbox: a no-speaker shot (card, screen) keeps the portrait crop of the nearest speaker shot.
          const near = shot?.face ? shot : shots?.filter(s => s.face).sort((a, b) => Math.abs(a.start - time) - Math.abs(b.start - time))[0];
          const anchor = shots ? (near?.face ? { ...near.face, found: true } : fallbackFace) : framing.face;
          const localCrop = faceCrop(framing.width, framing.height, anchor);
          const face = { ...anchor, cx: (anchor.cx * framing.width - localCrop.x) / localCrop.width };
          const move = stretches[index]!.find(p => range.start >= p.startFrame && range.start < p.endFrame), level = move ? Math.max(move.level, move.from ?? 1) : 1;
          let filter = `[part${id}]trim=start_frame=${range.start}:end_frame=${range.end},setpts=PTS-STARTPTS,crop=${localCrop.width}:${localCrop.height}:${localCrop.x}:0`;
          const tightWidth = localCrop.width / level, tightHeight = localCrop.height / level;
          let x = 0, y = 0;
          if (level > 1) {
            const eyeY = face.found ? face.cy - face.height * 0.15 : face.cy;
            const side = face.cx < 0.5 ? 0.56 : 0.44;
            x = Math.max(0, Math.min(localCrop.width - tightWidth, face.cx * localCrop.width - tightWidth * side));
            y = Math.max(0, Math.min(localCrop.height - tightHeight, eyeY * localCrop.height - 0.40 * tightHeight));
            // ponytail: an eased move reports its tightest framing (level) to the graphics stage, so the face box is the tightest one during the ramp; report per frame if graphics need it.
            filter += move!.move === 'punch' ? `,crop=iw/${level.toFixed(8)}:ih/${level.toFixed(8)}:${x.toFixed(3)}:${y.toFixed(3)}`
              : `,${zoomFilter(move!, range.start - move!.startFrame, localCrop.width, localCrop.height, face.cx * localCrop.width, side, eyeY * localCrop.height)}`;
          }
          // The graphics stage gets only faces the detector found in this shot, never the borrowed or fallback anchor.
          const seen = (shots ? shot?.face : anchor.found) ? anchor : null;
          pictureShots.push({ from: (pictureFrame + range.start) / fps, to: (pictureFrame + range.end) / fps, zoom: level, face: seen && outputFace(seen, framing, localCrop.x, x, y, tightWidth, tightHeight) });
          // Every static camera piece has identical dimensions and SAR.
          parts.push(`${filter},scale=1080:1920:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1[piece${id}]`);
        });
        // Restore the frame clock after concat, including single-frame pieces.
        parts.push(`${ranges.map((_, i) => `[piece${index}_${i}]`).join('')}concat=n=${ranges.length}:v=1:a=0,settb=1/${fps},setpts=N[v${index}]`);
        return parts;
      });
      const audioFilters = buildAudioGraph(renderSegments, frameDurations, crossfadeJoins, audioLeads, audioTrails, audioStarts, loudnormFilter);
      const selectedVideo = renderSegments.map((_, index) => `[v${index}]`).join('');
      const filters = [
        ...videoFilters,
        ...audioFilters,
        `${selectedVideo}concat=n=${renderSegments.length}:v=1:a=0[video]`,
        // Finish the scaled picture before adding black bars or captions.
        `[video]scale=${shortVideoLimits.width}:${shortVideoLimits.height}:force_original_aspect_ratio=decrease:force_divisible_by=2${toSdr},${finishFilters},pad=${shortVideoLimits.width}:${shortVideoLimits.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps}[${captions ? 'scaled' : 'out'}]`,
      ];
      if (captions) {
        // While a split piece shows, the captions sit centred on the seam, in a wide piece in the gap between the cards; half-frame-early edges keep rounding off frame times.
        const during = (spans: Array<[number, number]>) => spans.map(([a, b]) => `gte(t,${(a - 0.5 / fps).toFixed(4)})*lt(t,${(b - 0.5 / fps).toFixed(4)})`).join('+') || '0';
        // During a transition they glide between their usual place and the gap on the picture's eased curve.
        const gapY = cards?.captionY ?? captionLayout.y;
        const glides = transitions.flatMap(t => Array.from({ length: morphFrames }, (_, k) => [during([[(t.startFrame + k) / fps, (t.startFrame + k + 1) / fps]]), captionLayout.y + (gapY - captionLayout.y) * morphAt(t.startFrame + k)!]));
        const y = splitSpans.length || wideSpans.length ? `'if(${during(splitSpans)},${seamCaptionY},${glides.map(([when, at]) => `if(${when},${at},`).join('')}if(${during(wideSpans)},${gapY},${captionLayout.y}))${')'.repeat(glides.length)}'` : captionLayout.y;
        filters.push(`[${renderSegments.length}:v]fps=${fps}[cap]`, `[scaled][cap]overlay=x=${captionLayout.x}:y=${y}:eof_action=pass:repeatlast=0[out]`);
      }

      let timeline: VideoTimeline;
      {
        let pictureFrame = 0, audioFrame = 0;
        const cuts: VideoTimeline['cuts'] = [];
        const visualEvents: VideoTimeline['visualEvents'] = [];
        const audioSegments = renderSegments.map((segment, index) => {
          if (index > 0) cuts.push({ frame: pictureFrame, segmentIndex: index, zoom: 1, change: 'cut' });
          for (const stretch of stretches[index]!) {
            // Only visible jumps count: a push starts gradually, a pull ends on the normal frame and a move followed by one starting from its zoom never zooms out.
            if (stretch.move !== 'push' && (stretch.startFrame > 0 || !stretches[index - 1]?.some(p => p.endFrame === videoFrames[index - 1])))
              visualEvents.push({ type: 'zoom_in', frame: pictureFrame + stretch.startFrame, segmentIndex: index });
            if (stretch.move !== 'pull' && !stretches[index]!.some(p => p.from && p.startFrame === stretch.endFrame) && (stretch.endFrame < videoFrames[index]! || !stretches[index + 1]?.some(p => p.startFrame === 0)))
              visualEvents.push({ type: 'zoom_out', frame: pictureFrame + stretch.endFrame, segmentIndex: index });
          }
          pictureFrame += videoFrames[index]!;
          const startFrame = audioFrame;
          audioFrame += frameCounts[index]!;
          return { startFrame, endFrame: audioFrame, sourceStartSeconds: segment.startSeconds };
        });
        visualEvents.sort((a, b) => a.frame - b.frame);
        timeline = { fps, durationFrames: audioFrame, firstFrame: 0, cuts, visualEvents, captionPages: captions?.pages ?? [], audioSegments };
        onTimeline?.(timeline);
      }

      await traceWorkerAwait('video.encode', () => runMediaTool(ffmpegPath, [
        '-nostdin', '-v', 'error', ...inputs,
        '-filter_complex', filters.join(';'), '-map', '[out]', '-map', '[audio]',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-maxrate', '8M', '-bufsize', '16M',
        '-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-movflags', '+faststart', '-map_metadata', '-1', '-map_chapters', '-1', '-fs', String(shortVideoLimits.maxBytes), output,
      ], { signal, timeout: 180_000 }), trace, false, 190_000);

      const measure = async (file: string, probeSignal: AbortSignal) => {
        const { stdout } = await runMediaTool(ffprobePath, ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_entries', 'format=duration,format_name:stream=codec_type,codec_name,width,height', '-of', 'json', file], { signal: probeSignal, timeout: 30_000 });
        const metadata = JSON.parse(stdout) as { format?: { duration?: string; format_name?: string }; streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number }> };
        const durationSeconds = Number(metadata.format?.duration);
        const size = (await stat(file)).size;
        if (!Number.isFinite(durationSeconds) || Math.abs(durationSeconds - renderedDuration) > 0.15 || durationSeconds > shortVideoLimits.maxSeconds + 0.1 || size <= 0 || size >= shortVideoLimits.maxBytes || !metadata.format?.format_name?.split(',').includes('mp4') || !metadata.streams?.some((stream) => stream.codec_type === 'video' && stream.codec_name === 'h264' && stream.width === shortVideoLimits.width && stream.height === shortVideoLimits.height) || !metadata.streams.some((stream) => stream.codec_type === 'audio' && stream.codec_name === 'aac')) throw new Error('Rendered video did not meet its bounds.');
        return { file, durationSeconds, size };
      };
      let shipped = await measure(output, signal);

      if (elements) {
        const budget = Math.min(elementsLimits.maxMilliseconds, (options.deadline ?? Infinity) - now() - elementsLimits.uploadReserveMilliseconds);
        const elementsDirectory = join(directory, 'elements');
        const skip = (code: string) => workerEvent('video.elements_skipped', { ...trace, code }, 'warn');
        if (budget < elementsLimits.minimumMilliseconds) skip('elements_budget');
        // The producer refuses media under dot-segment paths.
        else if (elementsDirectory.split(/[\\/]/).some(part => part.startsWith('.'))) skip('elements_scratch_path');
        else {
          const stageSignal = AbortSignal.any([signal, AbortSignal.timeout(budget)]);
          try {
            await mkdir(elementsDirectory);
            const brand = claim.batch?.brand?.profile;
            const brandFont = await resolveBrandFont(brand?.fonts?.[0], { bold: true, signal: stageSignal });
            const brandName = brandFont.fontfile ? brandFont.font.split(',')[0]!.trim() : undefined;
            const fonts = await measuredFonts({
              'Noto Sans': { path: join(elementsFonts, 'NotoSans-Bold.ttf'), weight: 700, style: 'normal' },
              'Barlow Condensed': { path: join(elementsFonts, 'BarlowCondensed-Bold.ttf'), weight: 700, style: 'normal' },
              'Instrument Serif': { path: join(elementsFonts, 'InstrumentSerif-Italic.ttf'), weight: 400, style: 'italic' },
              ...(brandName ? { [brandName]: { path: brandFont.fontfile!, weight: 700, style: 'normal' } } : {}),
            }, error => workerEvent('video.elements_font_dropped', { ...trace, code: safeWorkerCode(error) }, 'warn'));
            const brandFamily = brandName && Object.hasOwn(fonts, brandName) ? brandName : 'Noto Sans';
            const { surface, muted } = resolveGraphicsSurface(brand);
            const input: ElementsInput = {
              shortPath: output,
              durationSeconds: shipped.durationSeconds,
              words: shortClockWords(transcript.words, timeline.audioSegments, fps),
              shots: pictureShots,
              ...(captions ? {
                captionBox: { x: captionLayout.x, y: captionLayout.y, width: captionLayout.width, height: captionLayout.height },
                captionPages: seamPages(seamPages(pages!, splitSpans, { x: captionLayout.x, y: seamCaptionY, width: captionLayout.width, height: captionLayout.height }), wideSpans, { x: captionLayout.x, y: cards?.captionY ?? captionLayout.y, width: captionLayout.width, height: captionLayout.height }),
              } : {}),
              brandVariables: {
                '--brand-font': `"${brandFamily}", "Noto Sans"`,
                '--brand-ink': '#ffffff',
                '--brand-accent': resolveCaptionColour(brand),
                '--brand-surface': surface,
                '--brand-muted': muted,
                '--brand-line': 'color-mix(in srgb, var(--brand-ink) 22%, transparent)',
              },
              fonts,
              directory: elementsDirectory,
              signal: stageSignal,
            };
            const designed = await traceWorkerAwait('video.elements-design', () => elements.design(input), trace, false, budget);
            options.onUsage?.(designed.usage);
            if (designed.composition) {
              const graphics = join(elementsDirectory, 'graphics.mp4');
              await traceWorkerAwait('video.elements-render', () => elements.renderer.render(designed.composition!, input, graphics), trace, false, budget);
              shipped = await measure(graphics, stageSignal);
            }
            workerEvent('video.elements_applied', { ...trace, status: designed.composition?.mode ?? 'none' });
          } catch (error) {
            // Only design throws GenerationError with calls; render and measure failures are plain errors.
            const calls = error instanceof GenerationError ? error.usage.textCalls : undefined;
            if (calls?.length) options.onUsage?.(calls);
            signal.throwIfAborted();
            skip(stageSignal.aborted ? 'elements_timeout' : safeWorkerCode(error));
          }
        }
      }
      const { durationSeconds, size } = shipped;
      signal.throwIfAborted();
      const uploadPath = path;
      uploadStarted = true;
      try { await traceWorkerAwait('video.upload', () => storage.uploadFile(uploadPath, shipped.file, signal), trace, false, 190_000); }
      catch (error) {
        // A rejected creation belongs to an earlier attempt and must survive cleanup.
        if (isPreconditionFailed(error)) uploadStarted = false;
        throw error;
      }
      workerTrace('video.output-measured', { ...trace, bytes: size, durationSeconds, cuts: renderSegments.length });
      return [{ id: 'clip', storagePath: path, contentType: 'video/mp4', bytes: size, width: shortVideoLimits.width, height: shortVideoLimits.height, durationSeconds }];
    } catch (error) {
      if (uploadStarted && path) await storage.remove(path).catch(() => undefined);
      rethrowScratchMediaError(error, signal, { code: signal.aborted ? 'generation_interrupted' : 'video_render_failed', message: 'The original video clip could not be prepared.' });
    } finally {
      await scratch?.cleanup();
    }
  };
}
