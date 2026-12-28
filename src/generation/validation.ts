import { maxShots } from './face.js';
import { buildVisualRanges, wideRanges } from './prompts/short-video.js';
import { shortVideoSentences, transcriptWordSeparators, type VideoSentenceRow } from './short-video-source.js';
/// <reference lib="es2024.string" />
import twitterText from 'twitter-text';
import { isRecord } from '../shared/id.js';
import { workerEvent, type WorkerFields } from '../worker-health.js';
import { GenerationError, type ShortVideoContent, type ShortVideoEdit, type ShortVideoSegment, type Shot, type LongFormContent, type SuggestedMoment, type Transcript, type XThreadContent } from './service.js';
import { cameraMoves, captionStyleNames, carouselLimits, cutReasons, moveCurves, carouselTextLimits, longFormFields, longFormLimits, shortPostLimits, shortVideoLimits, suggestedMomentLimits, threadLimits, transcriptLimits } from './config.js';
import type { ValidationIssue, LengthViolation } from './diagnostics.js';
import { isValidRange, shortVideoSettings, validateControlsWindow, type ControlsSnapshot, type ThreadControls } from './controls.js';

const forbiddenMarkup = /<[^>]+>|!\[|\]\(|https?:\/\/|www\.|```|\u0000/i;
const forbiddenPostMarkup = /<[^>]+>|```/i;
const forbiddenPostStyle = /\*\*[^*\n]+\*\*|__[^_\n]+__|^#{1,6}\s|(?:^|\s)#[A-Za-z][A-Za-z0-9_]{1,}/m;
const forbiddenLongFormStyle = /\*\*[^*\n]+\*\*|__[^_\n]+__|^#\s/m;
const forbiddenSlideControl = /[\x00-\x09\x0b-\x1f\x7f-\u009f]/;
const forbiddenSlideStyle = /\*\*|__|^#{1,6}\s/m;
const forbiddenSlideMarkup = /[\x00-\x09\x0b-\x1f\x7f-\u009f]|\*\*|__|^#{1,6}\s/m;

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function findAvoidedPhrase(text: string, phrases?: readonly string[]): string | null {
  if (!phrases?.length || !text) return null;
  for (const raw of phrases) {
    const phrase = raw.trim();
    if (!phrase) continue;
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(phrase)}(?![\\p{L}\\p{N}_])`, 'iu');
    if (pattern.test(text)) return phrase;
  }
  return null;
}

function invalid(message: string, validation: ValidationIssue, code = 'invalid_generated_output') {
  const error = new GenerationError(502, code, message);
  error.validation = validation;
  return error;
}

// Preserve the public first issue while supplying every hard-length violation to
// the one correction call. Called only after all nonlength checks have passed.
function throwLengthErrors(errors: GenerationError[], threadNumbering?: 'include' | 'exclude', postCount?: number) {
  if (!errors.length) return;
  const first = errors[0]!;
  first.lengthViolations = errors.map(error => {
    const issue = error.validation!;
    const path = issue.field === 'slideTitle' || issue.field === 'slideBody'
      ? `slides[${issue.index}].${issue.field === 'slideTitle' ? 'title' : 'body'}`
      : issue.index !== undefined && issue.field === 'text' ? `posts[${issue.index}]` : issue.field;
    const violation: LengthViolation = { ...issue, path };
    if (threadNumbering !== undefined) {
      const reserve = threadNumbering === 'include' ? `${issue.index! + 1}/${postCount} `.length : 0;
      Object.assign(violation, { numberingCharacters: reserve, rawActual: issue.actual! - reserve, rawLimit: issue.limit! - reserve });
    }
    return violation;
  });
  throw first;
}

export function shortVideoDuration(content: { segments: Array<{ startSeconds: number; endSeconds: number }> }) {
  return content.segments.reduce((seconds, segment) => seconds + segment.endSeconds - segment.startSeconds, 0);
}

export function eligibleTranscript(transcript: Transcript, controls?: ControlsSnapshot, actualDurationSeconds?: number): Transcript {
  if (!controls?.sourceWindow) return transcript;
  validateControlsWindow(controls, actualDurationSeconds);
  const source = validateTranscript(transcript, actualDurationSeconds!);
  const { startSeconds, endSeconds } = controls.sourceWindow;
  const separators = transcriptWordSeparators(source);
  const selected = source.words.map((word, index) => ({ word, index })).filter(({ word }) => word.start >= startSeconds && word.end <= endSeconds);
  const words = selected.map(({ word }) => word);
  if (!words.length) throw new GenerationError(422, 'source_window_empty', 'The selected source window contains no complete spoken words.');
  return { text: selected.map(({ word, index }, position) => (position ? index === selected[position - 1]!.index + 1 ? separators[index]! : ' ' : '') + word.text).join(''), words };
}

// Enumerate exact usable timestamps for constrained selection, using all source
// words so an overlap outside a requested window cannot disappear from the check.
export function shortVideoBoundaries(transcript: Transcript, actualDurationSeconds: number, controls?: ControlsSnapshot) {
  const source = validateTranscript(transcript, actualDurationSeconds);
  if (controls?.sourceWindow) validateControlsWindow(controls, actualDurationSeconds);
  const window = controls?.sourceWindow ?? { startSeconds: 0, endSeconds: actualDurationSeconds };
  const candidates = [...new Set(source.words.flatMap(word => [word.start, word.end]))].sort((a, b) => a - b);
  const safe = new Set<number>();
  let cursor = 0;
  let latestEnd = -1;
  for (const boundary of candidates) {
    while (cursor < source.words.length && source.words[cursor]!.start < boundary) {
      latestEnd = Math.max(latestEnd, source.words[cursor++]!.end);
    }
    if (latestEnd <= boundary && boundary >= window.startSeconds && boundary <= Math.min(window.endSeconds, actualDurationSeconds)) safe.add(boundary);
  }
  const sentences = shortVideoSentences(source);
  const eligible = sentences.filter(sentence => sentence.complete && sentence.start >= window.startSeconds && sentence.end <= Math.min(window.endSeconds, actualDurationSeconds));
  const startSeconds = [...new Set(eligible.map(sentence => sentence.start).filter(time => safe.has(time)))];
  const endSeconds = [...new Set(eligible.map(sentence => sentence.end).filter(time => safe.has(time)))];
  if (!startSeconds.length || !endSeconds.length) throw new GenerationError(422, controls?.sourceWindow ? 'source_window_conflict' : 'insufficient_source', 'The source contains no usable punctuated sentence boundaries.');
  const starts = new Set(startSeconds);
  const ends = new Set(endSeconds);
  const rows: VideoSentenceRow[] = sentences.map(sentence => [starts.has(sentence.start) ? sentence.start : null, ends.has(sentence.end) ? sentence.end : null, sentence.text]);
  return { startSeconds, endSeconds, sentences: rows };

}

export function prepareProviderShortVideoSelection(value: unknown, transcript: Transcript, actualDurationSeconds: number, boundaries: ReturnType<typeof shortVideoBoundaries>, controls?: ControlsSnapshot) {
  const prepared = prepareShortVideoSelection(value, transcript, actualDurationSeconds, controls);
  for (const [index, segment] of prepared.content.segments.entries()) {
    for (const field of ['startSeconds', 'endSeconds'] as const) {
      if (!boundaries[field].includes(segment[field])) throw invalid('The clip must use an allowed sentence boundary.', { reason: 'word_boundary', field, index, actual: segment[field] });
    }
  }
  return prepared;
}

export function validateShortVideo(value: unknown, transcript: Transcript, actualDurationSeconds: number, controls?: ControlsSnapshot) {
  return checkShortVideo(value, transcript, actualDurationSeconds, false, controls);
}

export function prepareShortVideoSelection(value: unknown, transcript: Transcript, actualDurationSeconds: number, controls?: ControlsSnapshot) {
  return checkShortVideo(value, transcript, actualDurationSeconds, true, controls);
}

function checkShortVideo(value: unknown, transcript: Transcript, actualDurationSeconds: number, checkTranscript: boolean, controls?: ControlsSnapshot) {
  if (controls?.sourceWindow) validateControlsWindow(controls, actualDurationSeconds);
  if (!isRecord(value)) throw invalid('The clip selection is invalid.', { reason: 'invalid_shape', field: 'segments' });
  const plan = value;
  if (Object.keys(plan).length !== (Object.hasOwn(plan, 'edit') ? 3 : 2) || !Object.hasOwn(plan, 'status') || !Array.isArray(plan.segments)) throw invalid('The clip selection is invalid.', { reason: 'invalid_shape', field: 'segments' });
  const segments = plan.segments as unknown[];
  if (plan.status === 'insufficient_source') {
    if (segments.length !== 0) throw invalid('An insufficient source response must not select a clip.', { reason: 'insufficient_source_has_content', field: 'segments', actual: segments.length, limit: 0 });
    throw new GenerationError(422, 'insufficient_source', 'The source does not contain a suitable clip.');
  }
  if (plan.status !== 'ok') throw invalid('The clip selection is invalid.', { reason: 'invalid_status', field: 'status' });
  const maxSegments = shortVideoSettings(controls).editing === 'continuous' ? 1 : shortVideoLimits.maxSegments;
  if (segments.length < 1 || segments.length > maxSegments) throw invalid('The clip selection does not match the accepted editing choice.', { reason: 'item_count', field: 'segments', actual: segments.length, limit: maxSegments });
  if (!Number.isFinite(actualDurationSeconds) || actualDurationSeconds <= 0) throw invalid('The clip selection is invalid.', { reason: 'invalid_source_duration', field: 'sourceDuration' });
  if (checkTranscript) transcript = validateTranscript(transcript, actualDurationSeconds);
  let previousEnd = -1, previousWord = -1, openingStart = 0, openingWord = 0, hookStart = Infinity, hookWord = Infinity;
  const selectedSegments = segments.map((value, index) => {
    if (!isRecord(value)) throw invalid('The clip selection is invalid.', { reason: 'invalid_shape', field: 'segment', index });
    const { startSeconds, endSeconds } = value;
    if (Object.keys(value).length !== 2 || !isValidRange(startSeconds, endSeconds, actualDurationSeconds)) throw invalid('The clip ranges must be within the source and in their original order.', { reason: 'invalid_timestamps', field: 'segment', index });
    const start = startSeconds as number;
    const end = endSeconds as number;
    const window = controls?.sourceWindow;
    if (window && (start < window.startSeconds || end > window.endSeconds)) throw invalid('The selected clip must stay inside the source window.', { reason: 'invalid_timestamps', field: 'segment', index }, 'source_window_conflict');
    // One later peak line may open the clip as its hook; the rest then plays in order and ends before the hook starts.
    if (index === 1 && end <= openingStart) [hookStart, hookWord, previousEnd, previousWord] = [openingStart, openingWord, -1, -1];
    if (start < previousEnd || end > hookStart) throw invalid('The clip ranges must be within the source and in their original order.', { reason: 'out_of_order', field: 'segment', index });
    const first = transcript.words.findIndex((word, wordIndex) => wordIndex > previousWord && word.start === start);
    if (first < 0) throw invalid('The clip must start at an original word boundary.', { reason: 'word_boundary', field: 'startSeconds', index, actual: start });
    // After a hook, a zero-length word at the join belongs to the hook, never to the rest.
    const last = transcript.words.findLastIndex((word, wordIndex) => wordIndex >= first && wordIndex < hookWord && word.end === end);
    if (last < first) throw invalid('The clip must end at an original word boundary.', { reason: 'word_boundary', field: 'endSeconds', index, actual: end });
    // Reject ambiguous cuts: expanding them can add an orphan opening or unfinished clause.
    // Even an exact word timestamp can intersect another word outside this slice.
    for (const [field, boundary] of [['startSeconds', start], ['endSeconds', end]] as const) {
      const crossing = transcript.words.filter(word => word.start < boundary && word.end > boundary);
      if (crossing.length) throw invalid('The clip must not cut through an overlapping word.', { reason: 'word_crosses_boundary', field, index, actual: boundary }, window && crossing.some(word => word.start < window.startSeconds || word.end > window.endSeconds) ? 'source_window_conflict' : 'invalid_generated_output');
    }
    const selected = transcript.words.slice(first, last + 1);
    // Speech timings can overlap; every word must still fit inside the selected range.
    if (selected.some((word, wordIndex) => !Number.isFinite(word.start) || !Number.isFinite(word.end) || word.start < start || word.end > end || word.end < word.start || (wordIndex > 0 && word.start < selected[wordIndex - 1]!.start))) throw invalid('The selected transcript timing is invalid.', { reason: 'invalid_timestamps', field: 'wordTiming', index });
    previousEnd = end;
    previousWord = last;
    if (index === 0) [openingStart, openingWord] = [start, first];
    return { startSeconds: start, endSeconds: end };
  });
  const content = { status: 'ok' as const, segments: selectedSegments, ...(Object.hasOwn(plan, 'edit') ? { edit: validateShortVideoEdit(plan.edit, transcript, selectedSegments, shortVideoSettings(controls)) } : {}) };
  const duration = shortVideoDuration(content);
  if (duration < shortVideoLimits.minSeconds - 1e-9 || duration > shortVideoLimits.maxSeconds + 1e-9) throw invalid('The combined clip exceeds its timing limits.', { reason: 'duration_limit', field: 'segments', actual: duration, limit: duration < shortVideoLimits.minSeconds ? shortVideoLimits.minSeconds : shortVideoLimits.maxSeconds });
  return { content, text: `Original video clip: ${selectedSegments.map(({ startSeconds, endSeconds }) => `${startSeconds}–${endSeconds}`).join(', ')} seconds` };
}

// Use the same inclusive source slices as selection validation, including global indices.
export function shortVideoWordRanges(transcript: Transcript, segments: ShortVideoSegment[]): Array<[number, number]> {
  let previousWord = -1, hookWord = Infinity, openingWord = -1;
  return segments.map((segment, position): [number, number] => {
    // A hook-first clip: the pieces after the opening line restart from earlier in the source.
    if (position === 1 && segment.endSeconds <= segments[0]!.startSeconds) [previousWord, hookWord] = [-1, openingWord];
    const first = transcript.words.findIndex((word, index) => index > previousWord && word.start === segment.startSeconds);
    const last = transcript.words.findLastIndex((word, index) => index >= first && index < hookWord && word.end === segment.endSeconds);
    previousWord = last;
    if (position === 0) openingWord = first;
    return [first, last];
  });
}

function keptWordRuns(ranges: Array<[number, number]>, isCut: (index: number) => boolean): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  for (const [first, last] of ranges) {
    let start: number | undefined;
    for (let index = first; index <= last; index++) {
      if (!isCut(index)) start ??= index;
      if (start !== undefined && (index === last || isCut(index + 1))) {
        runs.push([start, index]);
        start = undefined;
      }
    }
  }
  return runs;
}

// Render-only: the saved selection and edit remain untouched.
export function tightenShortVideoPlan(plan: ShortVideoContent, transcript: Transcript, controls?: ControlsSnapshot, trace: WorkerFields = {}): ShortVideoContent {
  // When the cuts are not applied, drop the cuts and caption phrases (their pages skip cut words that are then still spoken).
  // Punch-ins hold only kept words and the caption style does not depend on cuts, so both stay.
  const untouched = (): ShortVideoContent => {
    if (!plan.edit?.cuts.length) return plan;
    workerEvent('video.cuts_skipped', trace, 'warn');
    return { ...plan, edit: { ...plan.edit, cuts: [], phrases: [] } };
  };
  // Validation already rejects cuts on a continuous clip.
  if (shortVideoSettings(controls).editing === 'continuous') return plan;
  const { words } = transcript;
  const ranges = shortVideoWordRanges(transcript, plan.segments);
  const isCut = (index: number) => plan.edit?.cuts.some(({ from, to }) => index >= from && index <= to) ?? false;
  const runs = keptWordRuns(ranges, isCut);
  const segment = (first: number, last: number): ShortVideoSegment => ({ startSeconds: words[first]!.start, endSeconds: Math.max(...words.slice(first, last + 1).map(word => word.end)) });
  // The renderer floors each segment to whole frames and expands a sub-frame one to a full frame,
  // which would replay adjacent cut audio. Measure in rendered frames and drop sub-frame runs.
  const frame = 1 / shortVideoLimits.framesPerSecond;
  const rendered = (segments: ShortVideoSegment[]) => segments.reduce((seconds, { startSeconds, endSeconds }) => seconds + Math.floor((endSeconds - startSeconds) / frame + 1e-9) * frame, 0);
  const safeBoundary = (time: number) => !words.some(word => word.start < time && word.end > time);
  const cutsOnly = runs.map(([first, last]) => segment(first, last)).filter(({ startSeconds, endSeconds }) => !plan.edit || endSeconds - startSeconds >= frame - 1e-9);
  // Runs after validateShortVideo, which already rejects bad ranges and too many kept runs.
  if (cutsOnly.some(({ startSeconds, endSeconds }) => endSeconds <= startSeconds || !safeBoundary(startSeconds) || !safeBoundary(endSeconds))) return untouched();
  if (!cutsOnly.length || rendered(cutsOnly) < shortVideoLimits.minSeconds - 1e-9) return untouched();

  const gaps: Array<{ index: number; seconds: number }> = [];
  for (const [first, last] of runs) {
    let runningEnd = -Infinity;
    for (let index = first; index < last; index++) {
      runningEnd = Math.max(runningEnd, words[index]!.end);
      const seconds = words[index + 1]!.start - runningEnd;
      if (seconds >= shortVideoLimits.tightenGapSeconds - 1e-9 && safeBoundary(runningEnd)
        && runningEnd > words[first]!.start && words[index + 1]!.start < words[last]!.end
        // A punch-in must sit inside one rendered segment, so its range is never split.
        && !plan.edit?.punchIns.some(({ from, to }) => index >= from && index < to)) gaps.push({ index, seconds });
    }
  }
  const splits = new Set(gaps.sort((a, b) => b.seconds - a.seconds)
    .slice(0, shortVideoLimits.maxRenderSegments - runs.length).map(gap => gap.index));
  const segments: ShortVideoSegment[] = [];
  for (const [first, last] of runs) {
    let start = first;
    for (let index = first; index <= last; index++) {
      if (index === last || splits.has(index)) {
        segments.push(segment(start, index));
        start = index + 1;
      }
    }
  }
  const kept = segments.filter(({ startSeconds, endSeconds }) => !plan.edit || endSeconds - startSeconds >= frame - 1e-9);
  return { ...plan, segments: kept.some(segment => segment.endSeconds <= segment.startSeconds)
    || rendered(kept) < shortVideoLimits.minSeconds - 1e-9 ? cutsOnly : kept };
}

export function validateShortVideoEdit(value: unknown, transcript: Transcript, segments: ShortVideoSegment[], settings: ReturnType<typeof shortVideoSettings>): ShortVideoEdit {
  const fail = (message: string) => invalid(message, { reason: 'invalid_shape', field: 'words' });
  if (!isRecord(value) || Object.keys(value).some(key => !['cuts', 'phrases', 'captionStyle', 'punchIns', 'layouts'].includes(key))) throw fail('The clip edit is invalid.');
  // A list the settings turn off may be absent or empty (saved edits carry it empty); one they ask for must be an array.
  const list = (key: string, wanted: boolean) => {
    const items = wanted ? value[key] : value[key] ?? [];
    if (!Array.isArray(items)) throw fail('The clip edit is invalid.');
    if (!wanted && items.length) throw fail(key === 'cuts' ? 'A continuous clip has no cuts.' : 'Captions are off.');
    // Sorted by index here, so a list given in playback order (a hook's items first) still validates.
    const from = (item: unknown) => isRecord(item) && typeof item.from === 'number' ? item.from : 0;
    return (items as unknown[]).toSorted((a, b) => from(a) - from(b));
  };
  const captionStyle = value.captionStyle as ShortVideoEdit['captionStyle'];
  if (settings.captions ? !captionStyleNames.includes(captionStyle!) : captionStyle != null) throw fail(settings.captions ? 'Unknown caption style.' : 'Captions are off.');
  const ranges = shortVideoWordRanges(transcript, segments);
  const selected = new Set(ranges.flatMap(([first, last]) => Array.from({ length: last - first + 1 }, (_, index) => first + index)));
  const cutWords = new Set<number>();
  const covered = new Set<number>();
  const placed = (from: number, to: number, previous: number) => from <= to && from > previous && ranges.some(([first, last]) => first >= 0 && from >= first && to <= last);
  const range = (item: Record<string, unknown>, previous: number) => {
    const { from, to } = item;
    if (typeof from !== 'number' || typeof to !== 'number' || !Number.isInteger(from) || !Number.isInteger(to) || !placed(from, to, previous)) throw fail('Edit ranges must be sorted, non-overlapping and inside one selected segment.');
    return { from, to };
  };
  let previous = -1;
  const parsedCuts = list('cuts', settings.editing !== 'continuous').map(item => {
    if (!isRecord(item) || Object.keys(item).length !== 3 || !cutReasons.includes(item.reason as ShortVideoEdit['cuts'][number]['reason'])) throw fail('The clip cut is invalid.');
    const { from, to } = range(item, previous);
    previous = to;
    for (let index = from; index <= to; index++) cutWords.add(index);
    return { from, to, reason: item.reason as ShortVideoEdit['cuts'][number]['reason'] };
  });
  // A cut word that overlaps kept speech (crosstalk) cannot be removed without clipping it, so it is kept.
  for (let changed = true; changed;) {
    changed = false;
    const spans = keptWordRuns(ranges, index => cutWords.has(index)).map(([first, last]) => [transcript.words[first]!.start, Math.max(...transcript.words.slice(first, last + 1).map(word => word.end))]);
    for (const index of cutWords) {
      const { start, end } = transcript.words[index]!;
      if (spans.some(([from, to]) => (start < to! && end > from!) || (start >= from! && end <= to!))) {
        cutWords.delete(index);
        changed = true;
      }
    }
  }
  const cuts = parsedCuts.flatMap(({ from, to, reason }) => keptWordRuns([[from, to]], index => !cutWords.has(index)).map(([from, to]) => ({ from, to, reason })));
  if (cutWords.size > selected.size / 2) throw fail('Cuts must remove at most half the selected words.');
  // Each kept run renders as one ffmpeg input; more runs than the cap could not be rendered with these cuts.
  const runs = keptWordRuns(ranges, index => cutWords.has(index));
  if (runs.length > shortVideoLimits.maxRenderSegments) throw fail('Cuts split the clip into too many pieces.');
  previous = -1;
  const keywordText = (index: number) => transcript.words[index]!.text.toLowerCase().replace(/\p{P}/gu, '');
  const visible = (text: string) => /[^\p{C}\p{Z}\p{M}\p{Default_Ignorable_Code_Point}]/u.test(text);
  const longestVisibleWord = (start: number, end: number) => {
    let best: number | undefined, size = 0;
    for (let index = start; index <= end; index++) {
      const text = keywordText(index);
      if (text.length > size && visible(text)) { best = index; size = text.length; }
    }
    return best;
  };
  const phrases = list('phrases', settings.captions).flatMap(item => {
    if (!isRecord(item) || Object.keys(item).some(key => !['from', 'to', 'keyword'].includes(key)) || typeof item.keyword !== 'number' || !Number.isInteger(item.keyword)) throw fail('The caption phrase is invalid.');
    const { keyword: chosen } = item;
    const { from, to } = range(item, previous);
    previous = to;
    // Cut words are dropped from a phrase; the kept words on either side of a cut become separate phrases.
    const parts = keptWordRuns([[from, to]], index => cutWords.has(index));
    for (const [a, b] of parts) for (let index = a; index <= b; index++) covered.add(index);
    return parts.flatMap(([from, to]) => {
      const length = to - from + 1;
      const count = Math.ceil(length / 8);
      return Array.from({ length: count }, (_, chunk) => {
        const start = from + Math.floor(chunk * length / count);
        const end = from + Math.floor((chunk + 1) * length / count) - 1;
        const own = chosen >= start && chosen <= end;
        const keyword = own && visible(keywordText(chosen)) ? chosen : longestVisibleWord(start, end);
        if (keyword === undefined) throw fail('A keyword must be a visible word, not punctuation.');
        return { from: start, to: end, keyword };
      });
    });
  });
  // A kept word no phrase covers joins a neighbouring phrase with room, else its own.
  for (const index of [...selected].filter(index => !cutWords.has(index)).sort((a, b) => a - b)) {
    if (!settings.captions || covered.has(index)) continue;
    const fits = (from: number, to: number) => to - from < 8 && ranges.some(([first, last]) => from >= first && to <= last);
    const before = phrases.find(phrase => phrase.to === index - 1), after = phrases.find(phrase => phrase.from === index + 1);
    if (before && fits(before.from, index)) before.to = index;
    else if (after && fits(index, after.to)) after.from = index;
    else {
      if (!visible(keywordText(index))) throw fail('A keyword must be a visible word, not punctuation.');
      const next = phrases.findIndex(phrase => phrase.from > index);
      phrases.splice(next < 0 ? phrases.length : next, 0, { from: index, to: index, keyword: index });
    }
    covered.add(index);
  }
  previous = -1;
  // Optional: asked only of wide sources; render splits two-person ranges by default, wide is opt-in on one speaker.
  const layoutItems = value.layouts ?? [];
  if (!Array.isArray(layoutItems)) throw fail('The clip edit is invalid.');
  const visual = layoutItems.length ? buildVisualRanges(transcript, ranges.filter(([first]) => first >= 0), true) : [];
  const allowed = { single: visual.filter(([, , state]) => state === 'two_people'), wide: wideRanges(transcript, visual) };
  const layouts = layoutItems.flatMap(item => {
    if (!isRecord(item) || Object.keys(item).length !== 3 || (item.layout !== 'single' && item.layout !== 'wide') || !Number.isInteger(item.from) || !Number.isInteger(item.to)) throw fail('The layout is invalid.');
    const from = item.from as number, to = item.to as number, layout = item.layout as 'single' | 'wide';
    // A misplaced layout is dropped; a single lies inside one two-person range, a wide inside one small-face speaker range. Like a phrase, it may span cut words.
    if (!placed(from, to, previous) || !allowed[layout].some(([first, last]) => from >= first && to <= last)) return [];
    previous = to;
    return [{ from, to, layout }];
  });
  previous = -1;
  type Move = ShortVideoEdit['punchIns'][number];
  const punchIns = list('punchIns', true).flatMap(item => {
    if (!isRecord(item)) throw fail('The punch-in is invalid.');
    // Plans saved before the move menu hold only the range: a 1.2x punch.
    const old = Object.keys(item).length === 2, { move, scale, curve } = old ? { move: 'punch', scale: 1.2, curve: 'ease-out' } : item;
    if ((!old && Object.keys(item).length !== 5) || !Number.isInteger(item.from) || !Number.isInteger(item.to)
      || !cameraMoves.includes(move as Move['move']) || !moveCurves.includes(curve as Move['curve']) || typeof scale !== 'number' || !Number.isFinite(scale)) throw fail('The punch-in is invalid.');
    const from = item.from as number, to = item.to as number, [low, high] = move === 'punch' ? shortVideoLimits.punchScale : shortVideoLimits.zoomScale;
    // A misplaced punch-in is dropped so the cuts and captions it rode on survive.
    if (!placed(from, to, previous) || [...cutWords].some(index => index >= from && index <= to)) return [];
    previous = to;
    return [{ from, to, move: move as Move['move'], scale: Math.min(high, Math.max(low, scale)), curve: curve as Move['curve'] }];
  });
  const duration = runs.reduce((total, [first, last]) => total + (transcript.words[last]!.end - transcript.words[first]!.start), 0);
  if (duration < shortVideoLimits.minSeconds - 1e-9) throw invalid('The kept clip is too short.', { reason: 'duration_limit', field: 'words', actual: duration, limit: shortVideoLimits.minSeconds });
  return { cuts, phrases, punchIns, ...(settings.captions ? { captionStyle } : {}), ...(layouts.length ? { layouts } : {}) };
}

// Typographic dashes, ellipses and curly quotes read as machine-written. Generated text keeps only what a
// person types on a keyboard, applied before limits are measured so the counts match what is delivered.
export function generatedText(raw: string) {
  return raw.trim().normalize('NFC')
    .replace(/(\d)\s*[\u2013\u2014]\s*(?=\d)/gu, '$1-')
    .replace(/ ?[\u2014\u2015] ?/gu, ' - ').replace(/^ - /gmu, '- ')
    .replace(/ \u2013 /gu, ' - ').replace(/\u2013/gu, '-')
    .replace(/\u2026/gu, '...')
    .replace(/[\u201C\u201D\u201E]/gu, '"').replace(/[\u2018\u2019\u201A]/gu, "'");
}

export function validateShortPost(value: unknown, feature: 'x_posts' | 'linkedin_posts') {
  if (!isRecord(value)) throw invalid('The generated post did not match the required format.', { reason: 'invalid_shape', field: 'post' });
  if (Object.keys(value).length !== 2 || !['ok', 'insufficient_source'].includes(value.status as string) || typeof value.text !== 'string') throw invalid('The generated post did not match the required format.', { reason: 'invalid_shape', field: 'post' });
  if (value.status === 'insufficient_source') {
    if (value.text !== '') throw invalid('An insufficient source response must not invent content.', { reason: 'insufficient_source_has_content', field: 'text' });
    throw new GenerationError(422, 'insufficient_source', 'The source does not contain enough material for this post.');
  }
  return checkPost(value.text, feature, undefined, true);
}

export function validatePost(value: unknown, feature: 'x_posts' | 'linkedin_posts') {
  if (!isRecord(value) || Object.keys(value).length !== 1 || typeof value.text !== 'string') throw invalid('The generated post did not match the required format.', { reason: 'invalid_shape', field: 'post' });
  return checkPost(value.text, feature);
}

function checkPost(raw: unknown, feature: 'x_posts' | 'linkedin_posts', lengths?: GenerationError[], checkStyle = false) {
  if (typeof raw !== 'string') throw invalid('The generated post did not match the required format.', { reason: 'invalid_shape', field: 'post' });
  const text = generatedText(raw);
  if (!text) throw invalid('The generated post does not meet the platform limits.', { reason: 'empty_text', field: 'text' });
  if (text.includes('\u0000') || !text.isWellFormed() || (feature === 'x_posts' && twitterText.hasInvalidCharacters(text))) throw invalid('The generated post does not meet the platform limits.', { reason: 'invalid_characters', field: 'text' });
  if (forbiddenPostMarkup.test(text)) throw invalid('The generated post does not meet the platform limits.', { reason: 'unsupported_markup', field: 'text' });
  if (checkStyle && forbiddenPostStyle.test(text)) throw invalid('The generated post contains disallowed markdown or hashtag formatting.', { reason: 'style_formatting', field: 'text' });
  const limit = shortPostLimits[feature];
  const measured = feature === 'x_posts' ? twitterText.parseTweet(text) : { weightedLength: text.length, valid: text.length <= limit };
  if (measured.weightedLength > limit) {
    const error = invalid('The generated post does not meet the platform limits.', { reason: 'character_limit', field: 'text', actual: measured.weightedLength, limit });
    if (lengths) lengths.push(error); else throwLengthErrors([error]);
  }
  if (measured.weightedLength <= limit && !measured.valid) throw invalid('The generated post does not meet the platform limits.', { reason: 'invalid_characters', field: 'text' });
  return text;
}

export function validateXThread(value: unknown, settings: Pick<ThreadControls, 'maxPosts' | 'numbering'>) {
  if (!Number.isInteger(settings.maxPosts) || settings.maxPosts < threadLimits.minPosts || settings.maxPosts > threadLimits.maxPosts || !['include', 'exclude'].includes(settings.numbering)) throw new GenerationError(502, 'invalid_generation_controls', 'The accepted thread settings are invalid.');
  if (!isRecord(value)) throw invalid('The thread did not match the required format.', { reason: 'invalid_shape', field: 'post' });
  const input = value;
  const normalized = Object.hasOwn(input, 'kind') || Object.hasOwn(input, 'numbering');
  const keys = normalized ? ['status', 'kind', 'posts', 'numbering'] : ['status', 'posts'];
  if (Object.keys(input).length !== keys.length || keys.some(key => !Object.hasOwn(input, key)) || !Array.isArray(input.posts) || (normalized && (input.kind !== 'thread' || input.numbering !== settings.numbering))) throw invalid('The thread did not match the required format.', { reason: 'invalid_shape', field: 'post' });
  if (input.status === 'insufficient_source') {
    if (input.posts.length) throw invalid('An unsupported source must not contain thread posts.', { reason: 'insufficient_source_has_content', field: 'post' });
    throw new GenerationError(422, 'insufficient_source', 'The source does not support a coherent thread.');
  }
  if (input.status !== 'ok') throw invalid('The thread status is invalid.', { reason: 'invalid_status', field: 'status' });
  if (input.posts.length < 1 || input.posts.length > settings.maxPosts) throw invalid('The thread exceeds its requested maximum.', { reason: 'item_count', field: 'post', actual: input.posts.length, limit: settings.maxPosts });
  // A length failure must not hide another field that makes correction ineligible.
  const lengths: GenerationError[] = [];
  const posts = input.posts.map((post, index) => {
    const text = checkPost(post, 'x_posts', [], true);
    if (/^\d+\/\d+\s/u.test(text)) throw invalid('Thread numbering is added automatically; return unnumbered posts.', { reason: 'thread_numbering', field: 'text', index });
    return text;
  });
  const rendered = posts.map((post, index) => {
    const before = lengths.length;
    const text = checkPost(settings.numbering === 'include' ? `${index + 1}/${posts.length} ${post}` : post, 'x_posts', lengths);
    if (lengths.length > before) lengths[before]!.validation!.index = index;
    return text;
  });
  throwLengthErrors(lengths, settings.numbering, posts.length);
  const content: XThreadContent = { status: 'ok', kind: 'thread', posts, numbering: settings.numbering };
  return { content, text: rendered.join('\n\n') };
}

export function validateTranscript(value: unknown, durationSeconds: number): Transcript {
  const transcript = value as Transcript | null;
  if (!transcript || typeof transcript.text !== 'string' || !Array.isArray(transcript.words)) throw invalid('The source could not be transcribed into usable text.', { reason: 'invalid_shape', field: 'transcript' }, 'invalid_transcript');
  if (!transcript.text.trim()) throw invalid('The source could not be transcribed into usable text.', { reason: 'empty_text', field: 'text' }, 'invalid_transcript');
  if (transcript.text.length > transcriptLimits.maxCharacters) throw invalid('The source could not be transcribed into usable text.', { reason: 'character_limit', field: 'text', actual: transcript.text.length, limit: transcriptLimits.maxCharacters }, 'invalid_transcript');
  if (transcript.words.length === 0 || transcript.words.length > transcriptLimits.maxWords) throw invalid('The source could not be transcribed into usable text.', { reason: 'item_count', field: 'words', actual: transcript.words.length, limit: transcriptLimits.maxWords }, 'invalid_transcript');
  let previousStart = -1;
  for (const [index, word] of transcript.words.entries()) {
    if (!word || typeof word.text !== 'string') throw invalid('The transcript timing is invalid.', { reason: 'invalid_shape', field: 'wordText', index }, 'invalid_transcript');
    if (!word.text) throw invalid('The transcript timing is invalid.', { reason: 'empty_text', field: 'wordText', index }, 'invalid_transcript');
    if (word.text.length > transcriptLimits.maxWordCharacters) throw invalid('The transcript timing is invalid.', { reason: 'character_limit', field: 'wordText', index, actual: word.text.length, limit: transcriptLimits.maxWordCharacters }, 'invalid_transcript');
    if (!Number.isFinite(word.start) || !Number.isFinite(word.end) || word.start < previousStart || word.end < word.start || word.start < 0 || word.end > durationSeconds + 1) throw invalid('The transcript timing is invalid.', { reason: 'invalid_timestamps', field: 'wordTiming', index }, 'invalid_transcript');
    previousStart = word.start;
  }
  const result: Transcript = { text: transcript.text.trim(), words: transcript.words.map(({ text, start, end }) => ({ text, start, end })) };
  if (transcript.shots !== undefined) {
    let previousEnd = 0;
    if (!Array.isArray(transcript.shots) || !transcript.shots.length || transcript.shots.length > maxShots) throw invalid('Invalid shot map.', { reason: 'item_count', field: 'shots' }, 'invalid_transcript');
    const badFace = (face: Shot['face2']) => !face || ['cx', 'cy', 'width', 'height'].some(key => { const n = face[key as keyof typeof face]; return !Number.isFinite(n) || n < 0 || n > 1; }) || face.width <= 0 || face.height <= 0;
    result.shots = transcript.shots.map(shot => {
      if (!shot || !Number.isFinite(shot.start) || !Number.isFinite(shot.end) || shot.start < previousEnd || shot.start < 0 || shot.end <= shot.start || shot.end > durationSeconds || (shot.face !== null && badFace(shot.face)) || (shot.face2 !== undefined && (shot.face === null || badFace(shot.face2)))) throw invalid('Invalid shot map.', { reason: 'invalid_timestamps', field: 'shots' }, 'invalid_transcript');
      previousEnd = shot.end;
      const copy = (face: NonNullable<Shot['face']>) => ({ cx: face.cx, cy: face.cy, width: face.width, height: face.height });
      return { start: shot.start, end: shot.end, face: shot.face === null ? null : copy(shot.face), ...(shot.face2 ? { face2: copy(shot.face2) } : {}) };
    });
  }
  const bytes = Buffer.byteLength(JSON.stringify(result));
  if (bytes > transcriptLimits.maxJsonBytes) throw invalid('The transcript exceeds the supported size.', { reason: 'byte_limit', field: 'transcript', actual: bytes, limit: transcriptLimits.maxJsonBytes }, 'invalid_transcript');
  return result;
}

export function validateLongForm(value: unknown, feature: 'blogs' | 'newsletters') {
  const fields = longFormFields[feature];
  const keys: readonly string[] = ['status', ...fields];
  if (!isRecord(value)) throw invalid('The generated content did not match the required format.', { reason: 'invalid_shape', field: 'bodyMarkdown' });
  if (Object.keys(value).length !== keys.length || keys.some((key) => typeof value[key] !== 'string') || Object.keys(value).some((key) => !keys.includes(key)) || !['ok', 'insufficient_source'].includes(value.status as string)) throw invalid('The generated content did not match the required format.', { reason: 'invalid_shape', field: 'bodyMarkdown' });
  if (value.status === 'insufficient_source') {
    if (fields.some((key) => value[key] !== '')) throw invalid('An insufficient source response must not invent content.', { reason: 'insufficient_source_has_content', field: 'bodyMarkdown' });
    throw new GenerationError(422, 'insufficient_source', 'The source does not contain enough material for this format.');
  }
  const normalized = Object.fromEntries(keys.map((key) => [key, generatedText(value[key] as string)])) as Record<string, string>;
  const body = normalized.bodyMarkdown!;
  const limits = longFormLimits[feature];
  const wordCount = body.split(/\s+/u).filter(Boolean).length;
  for (const field of fields) {
    const text = normalized[field]!;
    if (!text.isWellFormed()) throw invalid('The generated content contains invalid characters.', { reason: 'invalid_characters', field });
    if (!text) throw invalid('The generated content exceeds the format limits or contains unsupported markup.', { reason: 'empty_text', field });
    if (forbiddenMarkup.test(text)) throw invalid('The generated content exceeds the format limits or contains unsupported markup.', { reason: 'unsupported_markup', field });
  }
  if (forbiddenLongFormStyle.test(body)) throw invalid('The generated body contains disallowed bold or H1 formatting.', { reason: 'style_formatting', field: 'bodyMarkdown' });
  const lengths: GenerationError[] = [];
  if (body.length > limits.maxCharacters) lengths.push(invalid('The generated content exceeds the format limits or contains unsupported markup.', { reason: 'character_limit', field: 'bodyMarkdown', actual: body.length, limit: limits.maxCharacters }));
  if (wordCount > limits.maxWords) lengths.push(invalid('The generated content exceeds the format limits or contains unsupported markup.', { reason: 'word_limit', field: 'bodyMarkdown', actual: wordCount, limit: limits.maxWords }));
  if (feature === 'blogs') {
    if (normalized.title!.length > longFormLimits.blogs.titleCharacters) lengths.push(invalid('The generated title is too long.', { reason: 'character_limit', field: 'title', actual: normalized.title!.length, limit: longFormLimits.blogs.titleCharacters }));
    throwLengthErrors(lengths);
    return { text: `${normalized.title}\n\n${body}`, content: normalized as LongFormContent };
  }
  for (const [field, limit] of [['subject', longFormLimits.newsletters.subjectCharacters], ['previewText', longFormLimits.newsletters.previewCharacters]] as const) {
    if (normalized[field]!.length > limit) lengths.push(invalid('The generated newsletter heading is too long.', { reason: 'character_limit', field, actual: normalized[field]!.length, limit }));
  }
  throwLengthErrors(lengths);
  return { text: `Subject: ${normalized.subject}\nPreview: ${normalized.previewText}\n\n${body}`, content: normalized as LongFormContent };
}

export function validateCarousel(value: unknown, controls?: ControlsSnapshot) {
  const limits = carouselTextLimits(controls?.formats.carousels?.density);
  if (!isRecord(value) || Object.keys(value).length !== 2 || !['ok', 'insufficient_source'].includes(value.status as string) || !Array.isArray(value.slides)) throw invalid('The carousel plan did not match the required format.', { reason: 'invalid_shape', field: 'slides' });
  if (value.status === 'insufficient_source') {
    if (value.slides.length !== 0) throw invalid('An insufficient source response must not invent slides.', { reason: 'insufficient_source_has_content', field: 'slides', actual: value.slides.length, limit: 0 });
    throw new GenerationError(422, 'insufficient_source', 'The source cannot support enough useful slides.');
  }
  if (value.slides.length < carouselLimits.minSlides || value.slides.length > carouselLimits.maxSlides) throw invalid('The carousel must contain five to ten slides.', { reason: 'item_count', field: 'slides', actual: value.slides.length, limit: value.slides.length < carouselLimits.minSlides ? carouselLimits.minSlides : carouselLimits.maxSlides });
  // A length failure must not hide another field that makes correction ineligible.
  const lengths: GenerationError[] = [];
  let styleError: GenerationError | null = null;
  const slides = value.slides.map((slide, index) => {
    if (!isRecord(slide) || Object.keys(slide).length !== 2 || typeof slide.title !== 'string' || typeof slide.body !== 'string') throw invalid('The slide content is invalid.', { reason: 'invalid_shape', field: 'slides', index });
    const title = generatedText(slide.title);
    const body = generatedText(slide.body);
    for (const [field, text, characters, words] of [['slideTitle', title, limits.titleCharacters, limits.titleWords], ['slideBody', body, limits.bodyCharacters, limits.bodyWords]] as const) {
      if (!text.isWellFormed()) throw invalid('The slide text contains invalid characters.', { reason: 'invalid_characters', field, index });
      if (!text) throw invalid('The slide text exceeds the supported limits.', { reason: 'empty_text', field, index });
      if (forbiddenMarkup.test(text) || forbiddenSlideControl.test(text)) throw invalid('The slide text exceeds the supported limits.', { reason: 'unsupported_markup', field, index });
      if (!styleError && (forbiddenSlideStyle.test(text) || (field === 'slideTitle' && text.includes('\n')))) styleError = invalid('The slide text contains disallowed markdown or line-break formatting.', { reason: 'style_formatting', field, index });
      if (text.length > characters) lengths.push(invalid('The slide text exceeds the supported limits.', { reason: 'character_limit', field, index, actual: text.length, limit: characters }));
      const count = text.split(/\s+/u).length;
      if (count > words) lengths.push(invalid('The slide text exceeds the supported limits.', { reason: 'word_limit', field, index, actual: count, limit: words }));
    }
    return { title, body };
  });
  if (styleError) throw styleError;
  throwLengthErrors(lengths);
  return { content: { status: 'ok' as const, slides }, text: slides.map((slide, index) => `${index + 1}. ${slide.title}\n${slide.body}`).join('\n\n') };
}

const momentTextFields = [
  ['title', suggestedMomentLimits.titleCharacters],
  ['hook', suggestedMomentLimits.hookCharacters],
  ['payoff', suggestedMomentLimits.payoffCharacters],
  ['summary', suggestedMomentLimits.summaryCharacters],
] as const;

function cleanMomentText(value: unknown, maxCharacters: number): string | null {
  if (typeof value !== 'string') return null;
  const text = generatedText(value);
  if (!text || text.length > maxCharacters || !text.isWellFormed() || text.includes('\n') || forbiddenMarkup.test(text) || forbiddenSlideMarkup.test(text)) return null;
  return text;
}

export function validateSuggestedMoments(
  value: unknown,
  transcript: Transcript,
  actualDurationSeconds: number,
  boundaries?: ReturnType<typeof shortVideoBoundaries>,
): SuggestedMoment[] {
  const items = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.moments) ? value.moments : null;
  if (!items || !items.length || !Number.isFinite(actualDurationSeconds) || actualDurationSeconds < suggestedMomentLimits.minSeconds) return [];
  const allowed = boundaries ?? shortVideoBoundaries(transcript, actualDurationSeconds);
  const starts = new Set(allowed.startSeconds);
  const ends = new Set(allowed.endSeconds);
  const candidates: Array<Omit<SuggestedMoment, 'id'>> = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    const startSeconds = item.startSeconds;
    const endSeconds = item.endSeconds;
    if (typeof startSeconds !== 'number' || typeof endSeconds !== 'number' || !starts.has(startSeconds) || !ends.has(endSeconds)) continue;
    if (!isValidRange(startSeconds, endSeconds, actualDurationSeconds)) continue;
    const span = endSeconds - startSeconds;
    if (span < suggestedMomentLimits.minSeconds - 1e-9 || span > suggestedMomentLimits.maxSeconds + 1e-9) continue;
    const fields = Object.fromEntries(momentTextFields.map(([field, limit]) => [field, cleanMomentText(item[field], limit)]));
    if (Object.values(fields).some(text => text === null)) continue;
    candidates.push({
      title: fields.title!,
      hook: fields.hook!,
      payoff: fields.payoff!,
      summary: fields.summary!,
      startSeconds,
      endSeconds,
    });
  }
  candidates.sort((left, right) => left.startSeconds - right.startSeconds || left.endSeconds - right.endSeconds);
  const kept: SuggestedMoment[] = [];
  for (const candidate of candidates) {
    const previous = kept[kept.length - 1];
    if (previous && candidate.startSeconds < previous.endSeconds) continue;
    kept.push({ id: `moment-${kept.length + 1}`, ...candidate });
    if (kept.length >= suggestedMomentLimits.maxCount) break;
  }
  return kept;
}

export function readSavedMoments(value: unknown): SuggestedMoment[] | undefined {
  if (!Array.isArray(value) || !value.length) return undefined;
  const moments: SuggestedMoment[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(item.id)) continue;
    if (typeof item.startSeconds !== 'number' || typeof item.endSeconds !== 'number' || !Number.isFinite(item.startSeconds) || !Number.isFinite(item.endSeconds) || item.startSeconds < 0 || item.endSeconds <= item.startSeconds) continue;
    const fields = Object.fromEntries(momentTextFields.map(([field, limit]) => [field, cleanMomentText(item[field], limit)]));
    if (Object.values(fields).some(text => text === null)) continue;
    moments.push({
      id: item.id,
      title: fields.title!,
      hook: fields.hook!,
      payoff: fields.payoff!,
      summary: fields.summary!,
      startSeconds: item.startSeconds,
      endSeconds: item.endSeconds,
    });
    if (moments.length >= suggestedMomentLimits.maxCount) break;
  }
  return moments.length ? moments : undefined;
}
