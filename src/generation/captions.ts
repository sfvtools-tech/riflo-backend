/// <reference lib="es2024.string" />
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { availableParallelism } from 'node:os';
import sharp from 'sharp';
import { resolveBrandFont, type ResolvedBrandFont } from '../brand/fonts.js';
import type { BrandProfile } from '../brand/service.js';
import { contrastRatio, resolveCaptionColour } from '../brand/visual.js';
import { captionStyleNames, type CaptionStyleName, shortVideoLimits, transcriptLimits } from './config.js';
import { GenerationError, type ShortVideoContent, type Transcript } from './service.js';
import { captionWordSeparator, sentenceEndPattern, transcriptWordSeparators } from './short-video-source.js';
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
} as const;

// Frames at 30 fps; easing is ease-out cubic.
export const transition = { enterFrames: 7, changeFrames: 5, exitFrames: 4, risePixels: 28, startScale: 0.72 } as const;

export const captionLimits = {
  words: 900,
  characters: 24_000,
  phrases: 900,
  pngBytes: 256 * 1024,
  // Each state adds up to 7 entrance or 5 change PNGs, plus 4 exit PNGs per gap.
  totalBytes: 192 * 1024 * 1024,
  manifestBytes: 512 * 1024,
  preparationMilliseconds: 45_000,
};

export type CaptionCue = { startFrame: number; endFrame: number; lines: string[]; page: number; keywordWordIndex?: number };
export type RenderSegment = { startSeconds: number; endSeconds: number };
export const escapePangoText = (text: string) => text.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]!);
const fail = (reason: string): never => {
  workerEvent('captions.failed', { code: reason }, 'warn');
  throw new GenerationError(502, 'caption_render_failed', 'The original speech captions could not be prepared within readable limits.');
};
const transparent = { r: 0, g: 0, b: 0, alpha: 0 } as const;
const transparentCanvas = () => sharp({ create: { width: captionLayout.width, height: captionLayout.height, channels: 4, background: transparent } });

export function segmentFrameCount(segment: RenderSegment) {
  if (!Number.isFinite(segment.startSeconds) || !Number.isFinite(segment.endSeconds) || segment.endSeconds <= segment.startSeconds) fail('invalid_segment_bounds');
  return Math.max(1, Math.floor((segment.endSeconds - segment.startSeconds) * fps));
}

// Manually wrapped lines stay crisp; only oversized single words shrink to fit.
// Production installs no emoji font (Noto text + CJK only), so emoji would render as empty boxes: drop them.
// ©, ®, ™ stay (no emoji presentation unless followed by U+FE0F).
const captionEmoji = /(?:\p{Emoji_Presentation}|\p{Regional_Indicator}|\p{Extended_Pictographic}\ufe0f)(?:\p{Emoji_Modifier}|\ufe0f|\u200d(?:\p{Extended_Pictographic}\ufe0f?|\p{Emoji_Presentation}))*|\ufe0f?\u20e3/gu;
async function lineImage(text: string, style: CaptionStyle, encodePng = true): Promise<{ data: Buffer; info: { width: number; height: number } }> {
  try {
    const image = sharp({
      limitInputPixels: 4_000_000,
      text: {
        text: `<span foreground="${style.colour}">${text}</span>`,
        font: `${style.font} Bold ${style.size ?? 48}`,
        ...(style.fontfile ? { fontfile: style.fontfile } : {}),
        dpi: 72,
        rgba: true,
        wrap: 'none',
        align: 'centre',
        spacing: 4,
      },
    }).timeout({ seconds: 2 });
    return await (encodePng ? image.png() : image.raw()).toBuffer({ resolveWithObject: true });
  } catch (error) {
    return fail('text_render_failed');
  }
}

type CaptionPart = { text: string; prefix: string; startFrame: number; endFrame: number; keyword: boolean; wordIndex: number };
type CaptionStyle = ResolvedBrandFont & { colour: string; size?: number };
type StyledCue = CaptionCue & { parts: CaptionPart[]; spokenWordIndex: number };
type CaptionStyleSpec = {
  layout: 'line' | 'stack';
  keywordFont?: string;
  keywordItalic: boolean;
  keywordSize: number;
  keywordBackground?: { padX: number; padY: number; wordGap: number };
  breakAfterKeyword: boolean;
  singleLineHeight: number;
};
const captionStyles = {
  line: { layout: 'line', keywordItalic: false, keywordSize: 48, breakAfterKeyword: false, singleLineHeight: 80 },
  accent: { layout: 'stack', keywordFont: 'Playfair Display', keywordItalic: true, keywordSize: 112, breakAfterKeyword: true, singleLineHeight: 160 },
  box: { layout: 'line', keywordItalic: false, keywordSize: 48, keywordBackground: { padX: 12, padY: 8, wordGap: 8 * 1024 }, breakAfterKeyword: false, singleLineHeight: 160 },
} satisfies Record<CaptionStyleName, CaptionStyleSpec>;
const maxCaptionHeight = 160;
const captionHeightLimit = (lines: string[], spec: CaptionStyleSpec) => lines.length === 1 ? spec.singleLineHeight : maxCaptionHeight;
const stackTypography = { leadSize: 40, leadHeight: 44, leadSpacing: 3000, keywordHeight: 106, gap: 8 };
const boxRadius = 10;
type RenderStyle = { spec: CaptionStyleSpec; text: CaptionStyle; keywordFont: ResolvedBrandFont; accent: string };

// One builder for drawing, measuring and word masks. A soft break preserves the bidi paragraph.
function wordsMarkup(cue: StyledCue, style: RenderStyle, parts = cue.parts, mask = false) {
  const { spec, accent } = style;
  const ink = contrastRatio(accent, '#000000') >= contrastRatio(accent, '#ffffff') ? '#000000' : '#ffffff';
  return parts.map((part, index) => {
    // Upcoming words are invisible (alpha 1/65536) but keep their space: words reveal one by one with no layout shift.
    const spoken = part.wordIndex <= cue.spokenWordIndex;
    const colour = mask || !spoken ? '#ffffff' : !part.keyword ? '#ffffff' : spec.keywordBackground ? ink : accent;
    const { text, prefix } = part;
    const gap = prefix !== '\u2028' && (part.keyword || parts[index - 1]?.keyword) ? spec.keywordBackground?.wordGap ?? 0 : 0;
    const spacing = !prefix && index > 0 && gap ? `<span letter_spacing="${spec.keywordBackground!.padX * 2 * 1024}">&#x200B;</span>` : prefix ? gap ? `<span letter_spacing="${gap}">${escapePangoText(prefix)}</span>` : escapePangoText(prefix) : '';
    const typography = part.keyword ? ` size="${spec.keywordSize * 1024}"` : '';
    const content = `<span${typography} foreground="${colour}"${mask ? ` alpha="${part.keyword ? '100%' : '1'}"` : spoken ? '' : ' alpha="1"'}>${escapePangoText(text)}</span>`;
    return spacing + (part.keyword && spec.keywordItalic ? `<i>${content}</i>` : content);
  }).join('');
}
const fitImage = async (rendered: Awaited<ReturnType<typeof lineImage>>, width: number, height: number) =>
  rendered.info.width <= width && rendered.info.height <= height ? rendered
    : sharp(rendered.data).resize({ width, height, fit: 'inside', withoutEnlargement: true }).png().toBuffer({ resolveWithObject: true });

async function wordRectangle(cue: StyledCue, style: RenderStyle) {
  const mask = await lineImage(wordsMarkup(cue, style, cue.parts, true), style.text, false);
  const { width, height } = mask.info;
  let minX = width, maxX = -1, minY = height;
  for (let i = 3; i < mask.data.length; i += 4) if (mask.data[i]! > 128) {
    const x = (i >> 2) % width, y = Math.floor((i >> 2) / width);
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y);
  }
  if (maxX < 0) return;
  const lineHeight = height / cue.lines.length;
  const row = Math.min(cue.lines.length - 1, Math.floor(minY / lineHeight));
  return { left: minX, top: Math.round(row * lineHeight), width: maxX - minX + 1, height: Math.round(lineHeight) };
}
async function renderContent(cue: StyledCue, style: RenderStyle) {
  const { spec } = style;
  const keyword = cue.parts.find(part => part.keyword);
  if (spec.layout === 'stack' && keyword) {
    const trailing = cue.parts.slice(cue.parts.indexOf(keyword) + 1).filter(part => attachedPunctuation(part.text));
    const leadParts = cue.parts.filter(part => !part.keyword && !trailing.includes(part));
    const keywordWithPunctuation = keyword.text + trailing.map(part => part.text).join('');
    const lead = leadParts.map((part, index) => ({ ...part, text: part.text.toUpperCase(), prefix: index ? wordSeparator(leadParts.slice(0, index).map(part => part.text).join(''), part.text, ' ') : '' }));
    const tracking = lead.every(part => /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}0-9\p{M}\p{P}\p{Z}\p{S}]*$/u.test(part.text)) ? stackTypography.leadSpacing : 0;
    const leadImage = lead.length ? await fitImage(await lineImage(`<span letter_spacing="${tracking}">${wordsMarkup(cue, style, lead)}</span>`, { ...style.text, size: stackTypography.leadSize }), captionLayout.maxLineWidth, stackTypography.leadHeight) : undefined;
    // Keep ellipses and expressive punctuation; strip only closing commas, colons and a single period.
    const bare = keywordWithPunctuation.replace(/[,;:，；：]+$/u, '').replace(/(?<![.。])[.。]$/u, '') || keywordWithPunctuation;
    const keywordText = /[./?]/u.test(bare.replace(/[?!.…。]+$/u, "")) || /\p{Lu}/u.test(bare.slice(1)) ? bare : bare.replace(/\p{L}/u, letter => letter.toUpperCase());
    const keyImage = await fitImage(await lineImage(wordsMarkup(cue, style, [{ ...keyword, text: keywordText, prefix: '' }]), { ...style.keywordFont, colour: style.accent, size: spec.keywordSize }), captionLayout.maxLineWidth, stackTypography.keywordHeight);
    const height = (leadImage ? leadImage.info.height + stackTypography.gap : 0) + keyImage.info.height;
    const width = Math.max(leadImage?.info.width ?? 0, keyImage.info.width);
    return sharp({ create: { width, height, channels: 4, background: transparent } }).composite([
      ...(leadImage ? [{ input: leadImage.data, left: Math.floor((width - leadImage.info.width) / 2), top: 0 }] : []),
      { input: keyImage.data, left: Math.floor((width - keyImage.info.width) / 2), top: height - keyImage.info.height },
    ]).png().toBuffer({ resolveWithObject: true });
  }
  const text = await lineImage(wordsMarkup(cue, style), style.text);
  if (!keyword || !spec.keywordBackground) return text;
  const { padX: x, padY: y } = spec.keywordBackground;
  const rectangle = keyword.wordIndex <= cue.spokenWordIndex ? await wordRectangle(cue, style) : undefined;
  const boxWidth = rectangle ? rectangle.width + x * 2 : 0, boxHeight = rectangle ? rectangle.height + y * 2 : 0;
  return sharp({ create: { width: text.info.width + x * 2, height: text.info.height + y * 2, channels: 4, background: transparent } }).composite([
    ...(rectangle ? [{ input: Buffer.from(`<svg width="${boxWidth}" height="${boxHeight}"><rect width="${boxWidth}" height="${boxHeight}" rx="${boxRadius}" fill="${style.accent}"/></svg>`), left: rectangle.left, top: rectangle.top }] : []),
    { input: text.data, left: x, top: y },
  ]).png().toBuffer({ resolveWithObject: true });
}

// Crisp shadowed typography on a transparent canvas — legible over bright or dark footage
// without an opaque black banner.
const captionOutline = { blur: 1.4, strength: 6 };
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
  // Outline: a blurred alpha pushed to near-solid acts as a dilation, so text holds up on light footage.
  const [halo, drop, outline] = await Promise.all([
    sharp(shadowSource).blur(1.6).png().toBuffer(),
    sharp(shadowSource).blur(4.5).png().toBuffer(),
    sharp(shadowSource).blur(captionOutline.blur).linear([1, 1, 1, captionOutline.strength], [0, 0, 0, 0]).png().toBuffer(),
  ]);
  const shadowHeight = height + shadowMargin * 2;
  const baseLeft = Math.max(0, left - shadowMargin);
  const baseTop = Math.max(0, top - shadowMargin);
  const dropTop = Math.max(0, Math.min(captionLayout.height - shadowHeight, baseTop + 3));
  return transparentCanvas().composite([
    { input: drop, left: baseLeft, top: dropTop },
    { input: halo, left: baseLeft, top: baseTop },
    ...(captionOutline.strength ? [{ input: outline, left: baseLeft, top: baseTop }] : []),
    { input: rendered.data, left, top },
  ]).timeout({ seconds: 2 }).png().toBuffer();
}

const visibleText = (text: string) => /[^\p{Cf}\p{Default_Ignorable_Code_Point}\p{Z}]/u.test(text) ? text : '';
const attachedPunctuation = (text: string) => /^[,.;:!?。，！？；：…]+$/u.test(text);
const wordSeparator = (previous: string, current: string, separator: string) => /^[—–]$/u.test(current) || /[—–]$/u.test(previous) ? ' ' : attachedPunctuation(current) ? '' : captionWordSeparator(previous.replace(/\p{P}+$/u, ''), current, separator);
const minimumPageFrames = 12;
const defaultPhrase = { words: 4, seconds: 1.6, pause: 0.3 };
async function layoutCues(plan: ShortVideoContent, transcript: Transcript, resolved: RenderSegment[], style: RenderStyle, check: () => void) {
  const { spec } = style;
  const fits = async (parts: CaptionPart[], lines: string[]) => {
    check();
    const cue: StyledCue = { parts, lines, page: 0, startFrame: 0, endFrame: 1, spokenWordIndex: Infinity };
    const keyword = parts.some(part => part.keyword);
    // Measure single words before shrinking so oversized words get their own page.
    const image = spec.layout === 'stack' && keyword && parts.length > 1 ? await renderContent(cue, style)
      : await lineImage(wordsMarkup(cue, style), style.text, false);
    const padding = keyword ? spec.keywordBackground : undefined;
    check();
    return image.info.width + (padding?.padX ?? 0) * 2 <= captionLayout.maxLineWidth
      && image.info.height + (padding?.padY ?? 0) * 2 <= captionHeightLimit(lines, spec);
  };
  if (resolved.length !== plan.segments.length) fail('segment_count_mismatch');
  let wordsUsed = 0, charactersUsed = 0, frameOffset = 0;
  const cues: StyledCue[] = [];
  const selectedWords = new Set<number>();
  const separators = transcriptWordSeparators(transcript);
  const segmentFrames = resolved.map(segmentFrameCount);
  let previousStart = -Infinity;
  const timedWords = transcript.words.map(word => {
    if (!Number.isFinite(word.start) || !Number.isFinite(word.end) || word.end < word.start) fail('invalid_word_timing');
    const start = previousStart = Math.max(previousStart, word.start);
    return { ...word, start, end: Math.max(start, word.end) };
  });
  for (const [index, word] of timedWords.entries()) word.end = Math.min(word.end, timedWords[index + 1]?.start ?? Infinity);
  const groups = new Map<number, Array<{ wordIndex: number; text: string; start: number; end: number; startFrame: number; endFrame: number; keyword: boolean }>>();
  let defaultGroup = -1;
  for (const [segmentIndex, segment] of plan.segments.entries()) {
    let defaultWords = 0, defaultStart = 0, previousEnd = 0;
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
      const text = word.text.replace(/\p{Cs}/gu, '').replace(captionEmoji, '').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f]/gu, '').replace(/\p{M}{9,}/gu, marks => [...marks].slice(0, 8).join('')).replace(/\s+/gu, ' ').trim();
      if (text.length > transcriptLimits.maxWordCharacters) fail('invalid_word_text');
      wordsUsed++; charactersUsed += text.length;
      if (wordsUsed > captionLimits.words || charactersUsed > captionLimits.characters) fail('text_limit_exceeded');
      const timing = timedWords[wordIndex]!;
      const startFrame = Math.max(firstFrame, Math.min(lastFrame - 1, firstFrame + Math.floor((timing.start - renderCut.startSeconds) * fps + 1e-9)));
      // Both edges round down, so back-to-back words never look like an ASR overlap (which spreads frames evenly).
      const endFrame = Math.max(startFrame + 1, Math.min(lastFrame, firstFrame + Math.floor((timing.end - renderCut.startSeconds) * fps + 1e-9)));
      if (!plan.edit) {
        if (visibleText(text) && !attachedPunctuation(text)) {
          if (!defaultWords || defaultWords >= defaultPhrase.words || word.start - previousEnd >= defaultPhrase.pause || word.end - defaultStart > defaultPhrase.seconds) {
            defaultGroup++; defaultWords = 0; defaultStart = word.start;
          }
          defaultWords++;
          previousEnd = word.end;
        }
        if (sentenceEndPattern.test(text)) defaultWords = 0;
      }
      const key = editIndex ?? defaultGroup;
      const group = groups.get(key) ?? [];
      group.push({ wordIndex, text, start: word.start, end: word.end, startFrame, endFrame, keyword: editIndex !== undefined && plan.edit!.phrases[editIndex]!.keyword === wordIndex });
      groups.set(key, group);
    }
    frameOffset = lastFrame;
  }
  const phrases: StyledCue[] = [];
  let pageNumber = 0;
  for (const group of groups.values()) {
    let previousWordIndex = -1;
    let phrase: { lines: string[]; parts: CaptionPart[] } | undefined;
    const balanced = async (input: CaptionPart[]) => {
      if (spec.layout !== 'line') return;
      let result: { parts: CaptionPart[]; lines: string[] } | undefined;
      const parts = input.map((part, index) => ({ ...part, prefix: index && !attachedPunctuation(part.text) ? wordSeparator(input.slice(0, index).map(part => part.text).join(''), part.text, separators[part.wordIndex] ?? ' ') : '' }));
      let best = Infinity;
      for (let split = 1; split < parts.length; split++) {
        if (attachedPunctuation(parts[split]!.text)) continue;
        const candidate = parts.map((part, index) => ({ ...part, prefix: index === split ? '\u2028' : part.prefix }));
        const lines = [candidate.slice(0, split), candidate.slice(split)].map(row => row.map((part, index) => (index ? part.prefix : '') + part.text).join(''));
        if (!await fits(candidate, lines)) continue;
        const widths = await Promise.all([candidate.slice(0, split), candidate.slice(split)].map(async row => {
          const cue = { parts: row, lines: [''], page: 0, startFrame: 0, endFrame: 1, spokenWordIndex: Infinity };
          return (await lineImage(wordsMarkup(cue, style, row.map((part, index) => ({ ...part, prefix: index ? part.prefix : '' }))), style.text, false)).info.width;
        }));
        const difference = Math.abs(widths[0]! - widths[1]!);
        if (difference < best) { best = difference; result = { parts: candidate, lines }; }
      }
      return result;
    };
    const flush = async () => {
      if (!phrase) return;
      const page = phrase;
      if (page.lines.length === 2) { const result = await balanced(page.parts); if (result) Object.assign(page, result); }
      const states = page.parts.filter((part, index) => index === 0 || part.wordIndex !== page.parts[index - 1]!.wordIndex);
      for (const [index, state] of states.entries()) {
        const endFrame = states[index + 1]?.startFrame ?? Math.max(...page.parts.map(part => part.endFrame));
        phrases.push({
          startFrame: state.startFrame,
          endFrame: Math.max(state.startFrame + 1, endFrame),
          page: pageNumber,
          lines: page.lines,
          parts: page.parts,
          spokenWordIndex: state.wordIndex,
          ...(state.keyword ? { keywordWordIndex: state.wordIndex } : {}),
        });
        if (phrases.length > captionLimits.phrases) fail('phrase_limit_exceeded');
      }
      pageNumber++;
      phrase = undefined;
    };
    for (const [wordPosition, word] of group.entries()) {
      const { wordIndex } = word;
      const text = visibleText(word.text);
      const separator = wordIndex === previousWordIndex + 1 ? separators[wordIndex]! : ' ';
      previousWordIndex = wordIndex;
      if (!text) continue;
      if (spec.breakAfterKeyword && !attachedPunctuation(text) && phrase?.parts.some(part => part.keyword)) await flush();
      check();
      const part: CaptionPart = { text, prefix: wordSeparator(phrase?.parts.map(part => part.text).join('') ?? '', text, separator), wordIndex, keyword: word.keyword, startFrame: word.startFrame, endFrame: word.endFrame };
      const fitsAlone = await fits([{ ...part, prefix: '' }], [text]);
      if (!fitsAlone) await flush();
      if (phrase) {
        const last = phrase.lines.length - 1;
        const lines = [...phrase.lines];
        lines[last] += part.prefix + part.text;
        if (attachedPunctuation(text) || await fits([...phrase.parts, part], lines)) phrase.lines = lines;
        else {
          part.prefix = '\u2028';
          if (last === 0 && await fits([...phrase.parts, part], [...phrase.lines, part.text])) phrase.lines.push(part.text);
          else {
            const result = await balanced([...phrase.parts, part]);
            if (result) { phrase = result; Object.assign(part, phrase.parts.pop()!); }
            else await flush();
          }
        }
      }
      if (!phrase) { phrase = { lines: [part.text], parts: [] }; part.prefix = ''; }
      phrase.parts.push(part);
      if (!fitsAlone && !attachedPunctuation(group[wordPosition + 1]?.text ?? '')) await flush();
    }
    await flush();
  }
  // Coalesce sub-frame starts on a page: all those words light together, without one-frame flashes.
  for (const cue of phrases) {
    const previous = cues.at(-1);
    if (previous && previous.page === cue.page && cue.startFrame - previous.startFrame < 2) {
      previous.endFrame = Math.max(previous.endFrame, cue.endFrame);
      previous.spokenWordIndex = cue.spokenWordIndex;
      if (cue.keywordWordIndex !== undefined) previous.keywordWordIndex = cue.keywordWordIndex;
    } else cues.push({ ...cue });
  }
  // Separate pages borrow two frames from the following hold when starts collide, where available.
  for (let index = 0; index < cues.length; index++) {
    const cue = cues[index]!;
    cue.startFrame = Math.min(frameOffset - 1, Math.max(cue.startFrame, index && cue.startFrame <= cues[index - 1]!.startFrame ? cues[index - 1]!.startFrame + 2 : 0));
    if (index) cues[index - 1]!.endFrame = Math.min(cues[index - 1]!.endFrame, cue.startFrame);
    cue.endFrame = Math.max(cue.startFrame + 1, cue.endFrame);
  }
  if (!cues.length) fail('no_cues');
  let pageStart = 0;
  for (const [index, cue] of cues.entries()) {
    if (index === 0 || cue.page !== cues[index - 1]!.page) pageStart = cue.startFrame;
    const next = cues[index + 1];
    if (!next || next.page !== cue.page) cue.endFrame = Math.min(next?.startFrame ?? frameOffset, Math.max(cue.endFrame, pageStart + minimumPageFrames));
  }
  return { cues, frameOffset };
}

const { width: canvasWidth, height: canvasHeight } = captionLayout, size = canvasWidth * canvasHeight * 4, stride = canvasWidth * 4;
const blankRaw = Buffer.alloc(size);
const ease = (x: number) => 1 - (1 - x) ** 3;
// Ease-out-back: passes 1 (about +8%) and settles, which reads as a pop rather than a fade.
const popOvershoot = 1.70158, enterOpacity = 1.6;
const back = (x: number) => 1 + (popOvershoot + 1) * (x - 1) ** 3 + popOvershoot * (x - 1) ** 2;
// Scale the whole page about the canvas centre, cropping any overshoot.
const scaled = async (pixels: Buffer, scale: number) => {
  const w = Math.max(1, Math.round(canvasWidth * scale)), h = Math.max(1, Math.round(canvasHeight * scale));
  const image = await sharp(pixels, { raw: { width: canvasWidth, height: canvasHeight, channels: 4 } }).resize(w, h).raw().toBuffer();
  if (scale <= 1) return sharp(image, { raw: { width: w, height: h, channels: 4 } }).extend({ left: Math.floor((canvasWidth - w) / 2), right: Math.ceil((canvasWidth - w) / 2), top: Math.floor((canvasHeight - h) / 2), bottom: Math.ceil((canvasHeight - h) / 2), background: transparent }).raw().toBuffer();
  return sharp(image, { raw: { width: w, height: h, channels: 4 } }).extract({ left: Math.floor((w - canvasWidth) / 2), top: Math.floor((h - canvasHeight) / 2), width: canvasWidth, height: canvasHeight }).raw().toBuffer();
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
  return out;
};

type CaptionLayer = { data: Buffer; left: number; top: number; width: number; height: number; wordIndex?: number };
async function renderCaptionLayers(cue: StyledCue, style: RenderStyle): Promise<CaptionLayer[]> {
  let rendered = await renderContent(cue, style);
  const maxHeight = captionHeightLimit(cue.lines, style.spec);
  if (cue.parts.length === 1 || attachedPunctuation(cue.parts.at(-1)!.text)) rendered = await fitImage(rendered, captionLayout.maxLineWidth, maxHeight);
  if (rendered.info.width > captionLayout.maxLineWidth || rendered.info.height > maxHeight) fail('rendered_cue_overflow');
  const bytes = await renderCaptionOverlay(rendered);
  const data = await sharp(bytes).ensureAlpha().raw().toBuffer();
  return [{ data, left: 0, top: 0, width: canvasWidth, height: canvasHeight }];
}
async function composeLayers(layers: CaptionLayer[]) {
  if (!layers.length) return blankRaw;
  const only = layers[0]!;
  if (layers.length === 1 && only.left === 0 && only.top === 0 && only.width === canvasWidth && only.height === canvasHeight) return only.data;
  return transparentCanvas().composite(layers.map(layer => ({ input: layer.data, raw: { width: layer.width, height: layer.height, channels: 4 as const }, left: layer.left, top: layer.top }))).raw().toBuffer();
}
// Default frame motion: page pop/rise, word crossfade, then fade into a gap.
async function captionFrame(previous: CaptionLayer[], current: CaptionLayer[], t: number, motion: 'enter' | 'change' | 'fade') {
  const pixels = await composeLayers(current);
  return motion === 'enter'
    ? mix(blankRaw, await scaled(pixels, transition.startScale + (1 - transition.startScale) * back(t)), Math.min(1, ease(t) * enterOpacity), Math.round(transition.risePixels * (1 - ease(t))))
    : mix(await composeLayers(previous), pixels, ease(t));
}
async function parallel<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = await Promise.allSettled(Array.from({ length: Math.min(availableParallelism(), items.length) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await run(items[index]!); }
  }));
  // Drain in-flight work before propagating errors, so callers may safely remove scratch files.
  for (const worker of workers) if (worker.status === 'rejected') throw worker.reason;
  return results;
}
const encodeFrame = (pixels: Buffer) => sharp(pixels, { raw: { width: canvasWidth, height: canvasHeight, channels: 4 } }).png().toBuffer();
async function tween(prefix: string, count: number, frame: (t: number) => Promise<Buffer>, append: (name: string, pixels: Buffer, frames: number, png?: Buffer) => Promise<void>) {
  const frames = await parallel(Array.from({ length: count }, (_, k) => k), async k => {
    const pixels = await frame((k + 1) / (count + 1));
    return { pixels, png: await encodeFrame(pixels) };
  });
  for (const [k, value] of frames.entries()) await append(`${prefix}-t${k}.png`, value.pixels, 1, value.png);
}

async function writeCaptionStream(cues: StyledCue[], frameOffset: number, style: RenderStyle, directory: string, check: () => void, saveFile: (name: string, bytes: Buffer | string) => Promise<void>) {
  let totalBytes = 0;
  const save = async (name: string, bytes: Buffer) => {
    check();
    totalBytes += bytes.length;
    if (bytes.length > captionLimits.pngBytes || totalBytes > captionLimits.totalBytes) fail('png_size_exceeded');
    await saveFile(name, bytes);
    check();
  };
  const blank = await transparentCanvas().timeout({ seconds: 2 }).png().toBuffer();
  await save('caption-blank.png', blank);
  const timeline: Array<{ name: string; frames: number }> = [];
  let previousPixels: Buffer | undefined;
  const append = async (name: string, pixels: Buffer, frames: number, png?: Buffer) => {
    if (frames <= 0) return;
    if (previousPixels?.equals(pixels)) { timeline.at(-1)!.frames += frames; return; }
    if (name !== 'caption-blank.png') await save(name, png ?? await encodeFrame(pixels));
    timeline.push({ name, frames });
    previousPixels = pixels;
  };
  let frame = 0, previous: CaptionLayer[] = [];
  // Keep only one CPU-sized batch of full-page pixels resident at a time.
  for (let first = 0; first < cues.length; first += availableParallelism()) {
    const states = await parallel(cues.slice(first, first + availableParallelism()), async cue => {
      check();
      const layers = await renderCaptionLayers(cue, style);
      check();
      return layers;
    });
    for (const [offset, current] of states.entries()) {
      check();
      const index = first + offset, cue = cues[index]!;
      const gap = cue.startFrame - frame;
      if (previous.length && gap > 0) {
        const out = Math.min(transition.exitFrames, gap);
        await tween(`caption-${index - 1}-out`, out, x => captionFrame(previous, [], x, 'fade'), append);
        await append('caption-blank.png', blankRaw, gap - out);
      } else if (gap > 0) await append('caption-blank.png', blankRaw, gap);
      const entering = !previous.length || gap > 0 || cue.page !== cues[index - 1]!.page;
      const count = Math.max(0, Math.min(entering ? transition.enterFrames : transition.changeFrames, cue.endFrame - cue.startFrame - 1));
      await tween(`caption-${index}`, count, x => captionFrame(previous, current, x, entering ? 'enter' : 'change'), append);
      await append(`caption-${index}.png`, await composeLayers(current), cue.endFrame - cue.startFrame - count);
      previous = current; frame = cue.endFrame;
    }
  }
  const tail = Math.max(0, frameOffset - frame), out = Math.max(0, Math.min(transition.exitFrames, tail - 1));
  await tween(`caption-${cues.length - 1}-out`, out, x => captionFrame(previous, [], x, 'fade'), append);
  await append('caption-blank.png', blankRaw, tail - out);
  const manifest = ['ffconcat version 1.0'];
  const entry = (name: string, frames: number) => { if (frames > 0) manifest.push(`file ${name}`, `option framerate ${fps}`, `duration ${(frames / fps).toFixed(9)}`); };
  for (const item of timeline) entry(item.name, item.frames);
  // Repeat the final file so ffconcat honours its preceding duration.
  manifest.push(`file ${timeline.at(-1)!.name}`, `option framerate ${fps}`);
  const manifestText = manifest.join('\n') + '\n';
  if (Buffer.byteLength(manifestText) > captionLimits.manifestBytes) fail('manifest_size_exceeded');
  const path = join(directory, 'captions.ffconcat');
  await saveFile('captions.ffconcat', manifestText);
  check();
  const pages = cues.filter((cue, index) => index === 0 || cue.page !== cues[index - 1]!.page).map(cue => ({
    startFrame: cue.startFrame,
    lines: cue.lines,
    keywords: cues.filter(state => state.page === cue.page && state.keywordWordIndex !== undefined)
      .map(state => ({ wordIndex: state.keywordWordIndex!, startFrame: state.startFrame })),
  }));
  return { path, cues, pages };
}

export async function prepareCaptions(
  plan: ShortVideoContent, transcript: Transcript, directory: string, signal: AbortSignal,
  renderSegments?: RenderSegment[], brand?: BrandProfile, now: () => number = Date.now,
) {
  const spec: CaptionStyleSpec = captionStyles[plan.edit?.captionStyle ?? captionStyleNames[0]];
  const font = await resolveBrandFont(brand?.fonts?.[0], { bold: true, signal });
  const keywordFont = spec.keywordFont ? await resolveBrandFont(brand?.fonts?.[0] ?? spec.keywordFont, { bold: true, signal }) : font;
  const accent = resolveCaptionColour(brand, !!spec.keywordBackground);
  const style: RenderStyle = { spec, text: { ...font, colour: '#ffffff' }, keywordFont, accent };
  const deadline = now() + captionLimits.preparationMilliseconds;
  const check = () => { signal.throwIfAborted(); if (now() > deadline) fail('preparation_timeout'); };
  const written: string[] = [];
  const saveFile = async (name: string, bytes: Buffer | string) => {
    const path = join(directory, name);
    const file = await open(path, 'wx');
    written.push(path);
    try { await file.writeFile(bytes, { signal }); } finally { await file.close(); }
  };
  try {
    const { cues, frameOffset } = await layoutCues(plan, transcript, renderSegments ?? plan.segments, style, check);
    return await writeCaptionStream(cues, frameOffset, style, directory, check, saveFile);
  }
  catch (error) {
    await Promise.all(written.map(path => rm(path, { force: true })));
    if (error instanceof GenerationError || signal.aborted || (error instanceof Error && 'code' in error)) throw error;
    return fail('render_failed');
  }
}
