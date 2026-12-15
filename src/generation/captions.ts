/// <reference lib="es2024.string" />
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { resolveBrandFont, type ResolvedBrandFont } from '../brand/fonts.js';
import type { BrandProfile } from '../brand/service.js';
import { contrastRatio, resolveBrandPalette, resolveCaptionColour } from '../brand/visual.js';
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

// Frames at 30 fps; easing is ease-out cubic.
export const transition = { enterFrames: 7, changeFrames: 5, exitFrames: 4, risePixels: 28, startScale: 0.72 } as const;

export const captionLimits = {
  words: 900,
  characters: 24_000,
  phrases: 900,
  pngBytes: 256 * 1024,
  // Transition frames add up to ~4 PNGs per caption state.
  totalBytes: 192 * 1024 * 1024,
  manifestBytes: 512 * 1024,
  preparationMilliseconds: 45_000,
};

export type CaptionCue = { startFrame: number; endFrame: number; lines: string[]; markup: string; keywordWordIndex?: number };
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
async function lineImage(text: string, style: CaptionStyle, encodePng = true, markup = false) {
  const image = sharp({
    limitInputPixels: 4_000_000,
    text: {
      text: `<span foreground="${style.colour}">${markup ? text : escapePangoText(text)}</span>`,
      font: `${style.font} Bold ${style.size ?? 48}`,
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

type CaptionPart = { text: string; prefix: string; startFrame: number; endFrame: number; keyword: boolean; wordIndex: number };
type CaptionStyle = ResolvedBrandFont & { colour: string; size?: number };
type StyledCue = CaptionCue & { parts: CaptionPart[]; spokenWordIndex: number };
const span = (part: CaptionPart, cue: StyledCue, colour: string, text = part.text) => `<span foreground="${colour}" alpha="${part.wordIndex <= cue.spokenWordIndex ? '100%' : '45%'}">${escapePangoText(text)}</span>`;
const fitImage = async (rendered: Awaited<ReturnType<typeof lineImage>>, width: number, height: number) =>
  rendered.info.width <= width && rendered.info.height <= height ? rendered
    : sharp(rendered.data).resize({ width, height, fit: 'inside', withoutEnlargement: true }).png().toBuffer({ resolveWithObject: true });
async function renderLine(cue: StyledCue, style: CaptionStyle, _keywordFont: ResolvedBrandFont, _accent: string) {
  return lineImage(cue.markup, style, true, true);
}
async function renderAccent(cue: StyledCue, style: CaptionStyle, keywordFont: ResolvedBrandFont, accent: string) {
  const keyword = cue.parts.find(part => part.keyword);
  if (!keyword) return renderLine(cue, style, keywordFont, accent);
  const lead = cue.parts.filter(part => !part.keyword).map(part => span(part, cue, '#ffffff', part.text.toUpperCase())).join(' ');
  const leadImage = lead ? await fitImage(await lineImage(`<span letter_spacing="3000">${lead}</span>`, { ...style, size: 40 }, true, true), captionLayout.maxLineWidth, 44) : undefined;
  const keywordText = cue.parts.filter(part => part.keyword).map(part => part.text).join('');
  const text = keywordText.charAt(0).toUpperCase() + keywordText.slice(1);
  const keyImage = await fitImage(await lineImage(`<i>${span(keyword, cue, accent, text)}</i>`, { ...keywordFont, colour: accent, size: 112 }, true, true), captionLayout.maxLineWidth, 106);
  const height = (leadImage ? leadImage.info.height + 8 : 0) + keyImage.info.height;
  const width = Math.max(leadImage?.info.width ?? 0, keyImage.info.width);
  return sharp({ create: { width, height, channels: 4, background: transparent } }).composite([
    ...(leadImage ? [{ input: leadImage.data, left: Math.floor((width - leadImage.info.width) / 2), top: 0 }] : []),
    { input: keyImage.data, left: Math.floor((width - keyImage.info.width) / 2), top: height - keyImage.info.height },
  ]).png().toBuffer({ resolveWithObject: true });
}
// Box = the plain line, unchanged, with a rounded block composited behind the keyword: no reserved
// space when it is hidden and no layout shift when it appears.
const boxPadX = 12, boxPadY = 8, boxWordGap = 8 * 1024; // pango units: extra space after every word, always
async function renderBox(cue: StyledCue, style: CaptionStyle, keywordFont: ResolvedBrandFont, accent: string) {
  const keyword = cue.parts.find(part => part.keyword);
  if (!keyword) return renderLine(cue, style, keywordFont, accent);
  const boxed = keyword.wordIndex <= cue.spokenWordIndex;
  const ink = contrastRatio(accent, '#111111') >= contrastRatio(accent, '#ffffff') ? '#111111' : '#ffffff';
  const markup = (colour: (part: CaptionPart) => string, alpha?: (part: CaptionPart) => string) => cue.parts.map(part => `${part.prefix ? `<span letter_spacing="${boxWordGap}">${escapePangoText(part.prefix)}</span>` : ''}${alpha
    ? `<span foreground="${colour(part)}" alpha="${alpha(part)}">${escapePangoText(part.text)}</span>` : span(part, cue, colour(part))}`).join('');
  const text = await lineImage(markup(part => part.keyword && boxed ? ink : '#ffffff'), style, true, true);
  const { width, height } = text.info;
  if (!boxed) return extendSides(text, boxPadX, boxPadY);
  // Same layout with only the keyword inked locates it exactly.
  const mask = await lineImage(markup(() => '#ffffff', part => part.keyword ? '100%' : '1'), style, false, true);
  let minX = width, maxX = -1, minY = height;
  for (let i = 3; i < mask.data.length; i += 4) if (mask.data[i]! > 128) {
    const x = (i >> 2) % width, y = Math.floor((i >> 2) / width);
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y);
  }
  if (maxX < 0) return extendSides(text, boxPadX, boxPadY);
  const lines = cue.parts.filter(part => part.prefix.includes('\u2028')).length + 1, lineHeight = height / lines;
  const row = Math.min(lines - 1, Math.floor(minY / lineHeight));
  const boxWidth = maxX - minX + 1 + boxPadX * 2, boxTop = Math.round(row * lineHeight), boxHeight = Math.round(lineHeight) + boxPadY * 2;
  return sharp({ create: { width: width + boxPadX * 2, height: height + boxPadY * 2, channels: 4, background: transparent } }).composite([
    { input: Buffer.from(`<svg width="${boxWidth}" height="${boxHeight}"><rect width="${boxWidth}" height="${boxHeight}" rx="10" fill="${accent}"/></svg>`), left: minX, top: boxTop },
    { input: text.data, left: boxPadX, top: boxPadY },
  ]).png().toBuffer({ resolveWithObject: true });
}
// Constant margins so a box at any edge never changes the image size.
const extendSides = async (image: Awaited<ReturnType<typeof lineImage>>, x: number, y: number) =>
  sharp(image.data).extend({ left: x, right: x, top: y, bottom: y, background: transparent }).png().toBuffer({ resolveWithObject: true });
const captionRenderers = { line: renderLine, accent: renderAccent, box: renderBox };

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
  const captionStyle = plan.edit?.captionStyle ?? 'line';
  const keywordFont = captionStyle === 'accent' ? await resolveBrandFont(brand?.fonts?.[0] ?? 'Playfair Display', { bold: true, signal }) : font;
  const deadline = now() + captionLimits.preparationMilliseconds;
  const check = () => { signal.throwIfAborted(); if (now() > deadline) fail('preparation_timeout'); };
  const colour = resolveCaptionColour(brand);
  const accent = captionStyle === 'box' ? resolveBrandPalette(brand?.colours).accent ?? '#FFD400'
    : colour.toLowerCase() === '#ffffff' ? '#FFD400' : colour;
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
  const cues: StyledCue[] = [];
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
  const phrases: StyledCue[] = [];
  for (const group of groups.values()) {
    let previousWordIndex = -1;
    type Part = CaptionPart;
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
          parts: page.parts,
          spokenWordIndex: state.wordIndex,
          ...(state.keyword ? { keywordWordIndex: state.wordIndex } : {}),
          markup: page.parts.map(part => `${escapePangoText(part.prefix)}<span foreground="${part.keyword ? accent : '#ffffff'}" alpha="${part.wordIndex <= state.wordIndex ? '100%' : '45%'}">${escapePangoText(part.text)}</span>`).join(''),
        });
        if (phrases.length > captionLimits.phrases) fail('phrase_limit_exceeded');
      }
      phrase = undefined;
    };
    for (const word of group) {
      const { wordIndex } = word;
      const text = word.text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
      if (!text) continue;
      if (captionStyle === 'accent' && phrase?.parts.some(part => part.keyword)) flush();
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
        if (!plan.edit && sentenceEndPattern.test(word.text) && cursor === units.length) flush();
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
  // Motion between states (docs/short-video-effects.md): a new page eases in and rises, a word
  // brightening or a box appearing crossfades, and a page fades out before a gap.
  const { width, height } = captionLayout, size = width * height * 4, stride = width * 4;
  const blankRaw = Buffer.alloc(size);
  const ease = (x: number) => 1 - (1 - x) ** 3;
  // Ease-out-back: passes 1 (about +8%) and settles, which reads as a pop rather than a fade.
  const back = (x: number) => 1 + 2.70158 * (x - 1) ** 3 + 1.70158 * (x - 1) ** 2;
  // Scale the whole page about the canvas centre, cropping any overshoot.
  const scaled = async (pixels: Buffer, scale: number) => {
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
    const image = await sharp(pixels, { raw: { width, height, channels: 4 } }).resize(w, h).raw().toBuffer();
    if (scale <= 1) return sharp(image, { raw: { width: w, height: h, channels: 4 } }).extend({ left: Math.floor((width - w) / 2), right: Math.ceil((width - w) / 2), top: Math.floor((height - h) / 2), bottom: Math.ceil((height - h) / 2), background: transparent }).raw().toBuffer();
    return sharp(image, { raw: { width: w, height: h, channels: 4 } }).extract({ left: Math.floor((w - width) / 2), top: Math.floor((h - height) / 2), width, height }).raw().toBuffer();
  };
  // Premultiplied mix so the soft shadow edges fade without dark fringes; `rise` shifts `to` down.
  const mix = (from: Buffer, to: Buffer, t: number, rise = 0) => {
    const out = Buffer.alloc(size);
    for (let i = 0; i < size; i += 4) {
      const j = i - rise * stride, ta = j >= 0 ? to[j + 3]! * t : 0, fa = from[i + 3]! * (1 - t), a = ta + fa;
      if (a < 0.5) continue;
      for (let c = 0; c < 3; c++) out[i + c] = Math.round(((j >= 0 ? to[j + c]! * ta : 0) + from[i + c]! * fa) / a);
      out[i + 3] = Math.round(a);
    }
    return sharp(out, { raw: { width, height, channels: 4 } }).png().toBuffer();
  };
  const timeline: Array<{ name: string; frames: number }> = [];
  const tween = async (prefix: string, count: number, frame: (x: number) => Promise<Buffer>) => {
    for (let k = 0; k < count; k++) {
      const name = `${prefix}-t${k}.png`;
      await save(name, await frame((k + 1) / (count + 1)));
      timeline.push({ name, frames: 1 });
    }
  };
  let frame = 0, previous: Buffer | undefined;
  for (const [index, cue] of cues.entries()) {
    check();
    const gap = cue.startFrame - frame;
    if (previous && gap > 0) {
      const out = Math.min(transition.exitFrames, gap), from = previous;
      await tween(`caption-${index - 1}-out`, out, x => mix(from, blankRaw, ease(x)));
      timeline.push({ name: 'caption-blank.png', frames: gap - out });
    } else if (gap > 0) timeline.push({ name: 'caption-blank.png', frames: gap });
    // A soft line break keeps both manually wrapped lines in one bidi paragraph.
    const rendered = await captionRenderers[captionStyle](cue, style, keywordFont, accent);
    check();
    if (rendered.info.width > captionLayout.maxLineWidth || rendered.info.height > (captionStyle === 'line' && cue.lines.length === 1 ? captionLayout.maxLineHeight : captionLayout.maxTwoLineHeight)) fail('rendered_cue_overflow');
    const bytes = await renderCaptionOverlay(rendered);
    await save(`caption-${index}.png`, bytes);
    const current = await sharp(bytes).ensureAlpha().raw().toBuffer();
    const entering = !previous || gap > 0 || cue.lines !== cues[index - 1]!.lines, from = entering ? blankRaw : previous!;
    const count = Math.min(entering ? transition.enterFrames : transition.changeFrames, cue.endFrame - cue.startFrame - 1);
    await tween(`caption-${index}`, Math.max(0, count), async x => entering
      ? mix(blankRaw, await scaled(current, transition.startScale + (1 - transition.startScale) * back(x)), Math.min(1, ease(x) * 1.6), Math.round(transition.risePixels * (1 - ease(x))))
      : mix(from, current, ease(x)));
    timeline.push({ name: `caption-${index}.png`, frames: cue.endFrame - cue.startFrame - Math.max(0, count) });
    previous = current; frame = cue.endFrame;
  }
  const tail = Math.max(1, frameOffset - frame), out = Math.min(transition.exitFrames, tail - 1), last = previous!;
  await tween(`caption-${cues.length - 1}-out`, out, x => mix(last, blankRaw, ease(x)));
  const manifest = ['ffconcat version 1.0'];
  const entry = (name: string, frames: number) => { if (frames > 0) manifest.push(`file ${name}`, `option framerate ${fps}`, `duration ${(frames / fps).toFixed(9)}`); };
  for (const item of timeline) entry(item.name, item.frames);
  entry('caption-blank.png', tail - out);
  manifest.push('file caption-blank.png', `option framerate ${fps}`);
  const manifestText = manifest.join('\n') + '\n';
  if (Buffer.byteLength(manifestText) > captionLimits.manifestBytes) fail('manifest_size_exceeded');
  const path = join(directory, 'captions.ffconcat');
  await writeFile(path, manifestText, { flag: 'wx', signal });
  check();
  const pages = cues.filter((cue, index) => index === 0 || cue.lines !== cues[index - 1]!.lines).map(cue => ({
    startFrame: cue.startFrame,
    lines: cue.lines,
    keywords: cues.filter(state => state.lines === cue.lines && state.keywordWordIndex !== undefined)
      .map(state => ({ wordIndex: state.keywordWordIndex!, startFrame: state.startFrame })),
  }));
  return { path, cues, pages };
}
