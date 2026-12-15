/// <reference lib="es2024.string" />
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { resolveBrandFont, type ResolvedBrandFont } from '../brand/fonts.js';
import type { BrandProfile } from '../brand/service.js';
import { resolveCaptionColour } from '../brand/visual.js';
import { shortVideoLimits, transcriptLimits } from './config.js';
import { GenerationError, type ShortVideoContent, type Transcript } from './service.js';
import { sentenceEndPattern, transcriptWordSeparators } from './short-video-source.js';
import { workerEvent } from '../worker-health.js';

const fps = shortVideoLimits.framesPerSecond;
// 9:16 safe zone on 1080x1920: keep inside top 15% (288px), bottom 25% (1440px), right 10% (972px).
// Centered 864x176 box at (108, 1264) spans x=[108..972], y=[1264..1440]: clears platform UI on all sides
// and sits cleanly below centered 16:9 footage (y=656..1264) with zero overlap.
export const captionLayout = {
  x: 108,
  y: 1264,
  width: 864,
  height: 176,
  maxLineWidth: 780,
  maxLineHeight: 80,
  maxTwoLineHeight: 160,
  maxWordsPerPhrase: 4,
  maxPhraseDurationSeconds: 1.6,
  pauseBreakSeconds: 0.3,
} as const;

export const captionLimits = {
  words: 900,
  characters: 24_000,
  phrases: 900,
  pngBytes: 256 * 1024,
  totalBytes: 48 * 1024 * 1024,
  manifestBytes: 96 * 1024,
  preparationMilliseconds: 45_000,
};

export type CaptionCue = { startFrame: number; endFrame: number; lines: string[]; markup: string };
export type RenderSegment = { startSeconds: number; endSeconds: number };
export const escapePangoText = (text: string) => text.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]!);
const fail = (reason: string): never => {
  workerEvent('captions.failed', { code: reason }, 'warn');
  throw new GenerationError(502, 'caption_render_failed', 'The original speech captions could not be prepared within readable limits.');
};
const isPunctuationOnly = (text: string) => /^[\p{P}\p{S}]+$/u.test(text);
const transparent = { r: 0, g: 0, b: 0, alpha: 0 } as const;
const transparentCanvas = () => sharp({ create: { width: captionLayout.width, height: captionLayout.height, channels: 4, background: transparent } });

export function segmentFrameCount(segment: RenderSegment) {
  if (!Number.isFinite(segment.startSeconds) || !Number.isFinite(segment.endSeconds) || segment.endSeconds <= segment.startSeconds) fail('invalid_segment_bounds');
  return Math.max(1, Math.floor((segment.endSeconds - segment.startSeconds) * fps));
}

// Fixed-size, manually wrapped lines keep captions crisp and readable on phones without shrinking.
async function lineImage(text: string, style: { font: string; fontfile?: string; colour: string }, encodePng = true, markup = false) {
  const image = sharp({
    limitInputPixels: 4_000_000,
    text: {
      text: `<span foreground="${style.colour}">${markup ? text : escapePangoText(text)}</span>`,
      font: `${style.font} Bold 48`,
      ...(style.fontfile ? { fontfile: style.fontfile } : {}),
      dpi: 72,
      rgba: true,
      wrap: 'none',
      align: 'centre',
      spacing: 4,
    },
  }).timeout({ seconds: 2 });
  return (encodePng ? image.png() : image.raw()).toBuffer({ resolveWithObject: true });
}

// Crisp shadowed white typography on a transparent canvas — legible over bright or dark footage
// without an opaque black banner.
async function renderCaptionOverlay(rendered: { data: Buffer; info: { width: number; height: number } }) {
  const { width, height } = rendered.info;
  const left = Math.floor((captionLayout.width - width) / 2);
  const top = Math.floor((captionLayout.height - height) / 2);
  const shadowMargin = 8;
  const shadowSource = await sharp(rendered.data)
    .ensureAlpha()
    .extend({ top: shadowMargin, bottom: shadowMargin, left: shadowMargin, right: shadowMargin, background: transparent })
    .linear([0, 0, 0, 0.92], [0, 0, 0, 0])
    .png()
    .toBuffer();
  const [halo, drop] = await Promise.all([
    sharp(shadowSource).blur(1.6).png().toBuffer(),
    sharp(shadowSource).blur(4.5).png().toBuffer(),
  ]);
  const shadowHeight = height + shadowMargin * 2;
  const baseLeft = Math.max(0, left - shadowMargin);
  const baseTop = Math.max(0, top - shadowMargin);
  const dropTop = Math.max(0, Math.min(captionLayout.height - shadowHeight, baseTop + 3));
  return transparentCanvas().composite([
    { input: drop, left: baseLeft, top: dropTop },
    { input: halo, left: baseLeft, top: baseTop },
    { input: rendered.data, left, top },
  ]).timeout({ seconds: 2 }).png().toBuffer();
}

export async function prepareCaptions(
  plan: ShortVideoContent,
  transcript: Transcript,
  directory: string,
  signal: AbortSignal,
  renderSegments?: RenderSegment[],
  brand?: BrandProfile,
  now: () => number = Date.now,
) {
  const font: ResolvedBrandFont = await resolveBrandFont(brand?.fonts?.[0], { bold: true, signal });
  const deadline = now() + captionLimits.preparationMilliseconds;
  const check = () => { signal.throwIfAborted(); if (now() > deadline) fail('preparation_timeout'); };
  const colour = resolveCaptionColour(brand);
  const accent = colour.toLowerCase() === '#ffffff' ? '#FFD400' : colour;
  const style = { ...font, colour: '#ffffff' };
  const fits = async (text: string, maxHeight: number = captionLayout.maxLineHeight) => {
    check();
    const image = await lineImage(text, style, false);
    check();
    return image.info.width <= captionLayout.maxLineWidth && image.info.height <= maxHeight;
  };
  const resolved = renderSegments ?? plan.segments;
  if (resolved.length !== plan.segments.length) fail('segment_count_mismatch');
  let wordsUsed = 0, charactersUsed = 0, frameOffset = 0;
  const cues: CaptionCue[] = [];
  const selectedWords = new Set<number>();
  const separators = transcriptWordSeparators(transcript);
  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const segmentFrames = resolved.map(segmentFrameCount);
  const groups = new Map<number, Array<{ wordIndex: number; text: string; start: number; end: number; startFrame: number; endFrame: number; keyword: boolean }>>();
  for (const [segmentIndex, segment] of plan.segments.entries()) {
    check();
    const renderCut = resolved[segmentIndex]!;
    const firstFrame = frameOffset;
    const lastFrame = frameOffset + segmentFrames[segmentIndex]!;
    for (const [wordIndex, word] of transcript.words.entries()) {
      if (!Number.isFinite(word.start) || !Number.isFinite(word.end) || word.end < word.start) fail('invalid_word_timing');
      if (selectedWords.has(wordIndex) || word.start < segment.startSeconds || word.end > segment.endSeconds) continue;
      // An instantaneous word at adjacent cut boundaries belongs to the first cut only.
      selectedWords.add(wordIndex);
      const editIndex = plan.edit?.phrases.findIndex(({ from, to }) => wordIndex >= from && wordIndex <= to);
      // Tightening can fall back to the original selection; cut words have no caption page.
      if (editIndex === -1) continue;
      const text = word.text.replace(/\s+/gu, ' ').trim();
      if (!text || text.length > transcriptLimits.maxWordCharacters || !text.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(text)) fail('invalid_word_text');
      wordsUsed++; charactersUsed += text.length;
      if (wordsUsed > captionLimits.words || charactersUsed > captionLimits.characters) fail('text_limit_exceeded');
      const startFrame = Math.max(firstFrame, Math.min(lastFrame - 1, firstFrame + Math.floor((word.start - renderCut.startSeconds) * fps + 1e-9)));
      const endFrame = Math.max(startFrame + 1, Math.min(lastFrame, firstFrame + Math.ceil((word.end - renderCut.startSeconds) * fps - 1e-9)));
      const key = editIndex ?? segmentIndex;
      const group = groups.get(key) ?? [];
      group.push({ wordIndex, text, start: word.start, end: word.end, startFrame, endFrame, keyword: editIndex !== undefined && plan.edit!.phrases[editIndex]!.keyword === wordIndex });
      groups.set(key, group);
    }
    frameOffset = lastFrame;
  }
  const phrases: CaptionCue[] = [];
  for (const group of groups.values()) {
    let previousWordIndex = -1;
    type Part = { text: string; prefix: string; startFrame: number; endFrame: number; keyword: boolean; wordIndex: number };
    let phrase: { start: number; end: number; lines: string[]; words: number; parts: Part[] } | undefined;
    const flush = () => {
      if (!phrase) return;
      const page = phrase;
      const states = page.parts.filter((part, index) => index === 0 || part.wordIndex !== page.parts[index - 1]!.wordIndex);
      for (const [index, state] of states.entries()) {
        const endFrame = states[index + 1]?.startFrame ?? Math.max(...page.parts.map(part => part.endFrame));
        phrases.push({
          startFrame: state.startFrame,
          endFrame: Math.max(state.startFrame + 1, endFrame),
          lines: page.lines,
          markup: page.parts.map(part => `${escapePangoText(part.prefix)}<span foreground="${part.keyword ? accent : '#ffffff'}" alpha="${part.wordIndex <= state.wordIndex ? '100%' : '45%'}">${escapePangoText(part.text)}</span>`).join(''),
        });
        if (phrases.length > captionLimits.phrases) fail('phrase_limit_exceeded');
      }
      phrase = undefined;
    };
    for (const word of group) {
      const { wordIndex, text } = word;
      const separator = wordIndex === previousWordIndex + 1 ? separators[wordIndex]! : ' ';
      previousWordIndex = wordIndex;
      const punctuation = isPunctuationOnly(text);
      const units = [...graphemes.segment(text)].map(part => part.segment);
      let cursor = 0;
      while (cursor < units.length) {
        check();
        let take = units.length - cursor;
        if (!await fits(units.slice(cursor).join(''))) {
          let low = 1, high = take, best = 0;
          while (low <= high) {
            const middle = Math.floor((low + high) / 2);
            if (await fits(units.slice(cursor, cursor + middle).join(''))) { best = middle; low = middle + 1; }
            else high = middle - 1;
          }
          if (!best) fail('grapheme_overflow');
          take = best;
        }
        const part = units.slice(cursor, cursor + take).join('');
        const start = word.start + (word.end - word.start) * cursor / units.length;
        const end = word.start + (word.end - word.start) * (cursor + take) / units.length;
        const hitsWordLimit = !punctuation && phrase && cursor === 0 && phrase.words >= captionLayout.maxWordsPerPhrase;
        if (!plan.edit && phrase && !punctuation && (hitsWordLimit || start - phrase.end >= captionLayout.pauseBreakSeconds || end - phrase.start > captionLayout.maxPhraseDurationSeconds)) flush();
        let prefix = cursor === 0 ? separator : '';
        if (phrase) {
          const last = phrase.lines.length - 1;
          const candidate = phrase.lines[last]! + (cursor === 0 ? separator : '') + part;
          if (await fits(last === 0 ? candidate : `${phrase.lines[0]}\u2028${candidate}`, last === 0 ? captionLayout.maxLineHeight : captionLayout.maxTwoLineHeight)) phrase.lines[last] = candidate;
          else if (last === 0 && await fits(`${phrase.lines[0]}\u2028${part}`, captionLayout.maxTwoLineHeight)) { phrase.lines.push(part); prefix = '\u2028'; }
          else flush();
        }
        if (!phrase) { phrase = { start, end, lines: [part], words: punctuation ? 0 : 1, parts: [] }; prefix = ''; }
        else {
          phrase.start = Math.min(phrase.start, start);
          phrase.end = Math.max(phrase.end, end);
          if (!punctuation && cursor === 0) phrase.words++;
        }
        const span = word.endFrame - word.startFrame;
        phrase.parts.push({ text: part, prefix, wordIndex, keyword: word.keyword,
          startFrame: word.startFrame + Math.min(span - 1, Math.floor(span * cursor / units.length)),
          endFrame: word.startFrame + Math.max(1, Math.ceil(span * (cursor + take) / units.length)),
        });
        cursor += take;
        if (!plan.edit && sentenceEndPattern.test(part)) flush();
      }
    }
    flush();
  }
  // Overlapping ASR ranges share their available frames, in order, rather than hiding a word.
  for (let index = 0; index < phrases.length;) {
    let next = index + 1;
    let endFrame = phrases[index]!.endFrame;
    while (next < phrases.length && phrases[next]!.startFrame < endFrame) { endFrame = Math.max(endFrame, phrases[next]!.endFrame); next++; }
    const startFrame = phrases[index]!.startFrame;
    const count = next - index;
    if (endFrame - startFrame < count) fail('overlapping_phrases_overflow');
    for (let position = 0; position < count; position++) {
      cues.push({
        ...phrases[index + position]!,
        startFrame: startFrame + Math.floor((endFrame - startFrame) * position / count),
        endFrame: startFrame + Math.floor((endFrame - startFrame) * (position + 1) / count),
      });
    }
    index = next;
  }
  if (!cues.length) fail('no_cues');
  let totalBytes = 0;
  const save = async (name: string, bytes: Buffer) => {
    check();
    totalBytes += bytes.length;
    if (bytes.length > captionLimits.pngBytes || totalBytes > captionLimits.totalBytes) fail('png_size_exceeded');
    await writeFile(join(directory, name), bytes, { flag: 'wx', signal });
    check();
  };
  const blank = await transparentCanvas().timeout({ seconds: 2 }).png().toBuffer();
  await save('caption-blank.png', blank);
  for (const [index, cue] of cues.entries()) {
    check();
    // A soft line break keeps both manually wrapped lines in one bidi paragraph.
    const rendered = await lineImage(cue.markup, style, true, true);
    check();
    if (rendered.info.width > captionLayout.maxLineWidth || rendered.info.height > (cue.lines.length === 1 ? captionLayout.maxLineHeight : captionLayout.maxTwoLineHeight)) fail('rendered_cue_overflow');
    const bytes = await renderCaptionOverlay(rendered);
    await save(`caption-${index}.png`, bytes);
  }
  const manifest = ['ffconcat version 1.0'];
  const entry = (name: string, frames: number) => { if (frames > 0) manifest.push(`file ${name}`, `option framerate ${fps}`, `duration ${(frames / fps).toFixed(9)}`); };
  let frame = 0;
  for (const [index, cue] of cues.entries()) {
    entry('caption-blank.png', cue.startFrame - frame);
    entry(`caption-${index}.png`, cue.endFrame - cue.startFrame);
    frame = cue.endFrame;
  }
  entry('caption-blank.png', Math.max(1, frameOffset - frame));
  manifest.push('file caption-blank.png', `option framerate ${fps}`);
  const manifestText = manifest.join('\n') + '\n';
  if (Buffer.byteLength(manifestText) > captionLimits.manifestBytes) fail('manifest_size_exceeded');
  const path = join(directory, 'captions.ffconcat');
  await writeFile(path, manifestText, { flag: 'wx', signal });
  check();
  return { path, cues };
}
