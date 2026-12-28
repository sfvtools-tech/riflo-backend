import assert from 'node:assert/strict';
import test from 'node:test';
import { tightenShortVideoPlan, validateShortVideo } from '../../src/generation/validation.js';
import { resolveCutSegments } from '../../src/generation/video.js';
import type { ShortVideoContent, Transcript } from '../../src/generation/service.js';

const segment = (startSeconds: number, endSeconds: number) => ({ startSeconds, endSeconds });
const source = (...times: Array<[number, number]>): Transcript => ({
  text: 'Source.', words: times.map(([start, end], index) => ({ text: `word${index}`, start, end })),
});
const plan = (end: number, cuts: number[] = []): ShortVideoContent => ({
  status: 'ok', segments: [segment(0, end)],
  edit: { captionStyle: 'box', cuts: cuts.map(index => ({ from: index, to: index, reason: 'filler' })), phrases: [{ from: 0, to: 0, keyword: 0 }], punchIns: [{ from: 0, to: 0, move: 'punch' as const, scale: 1.2, curve: 'ease-out' as const }] },
});
// Unapplied cuts drop the cuts and the caption phrases that skip them; punch-ins and the caption style stay.
const untouched = (input: ShortVideoContent) => ({ status: input.status, segments: input.segments, edit: { ...input.edit!, cuts: [], phrases: [] } });

test('cuts split kept runs, preserve global indices across original segments, and do not mutate the saved plan', async () => {
  const transcript = source([0, 1], [1, 6], [6, 7], [7, 12], [20, 25], [25, 26], [26, 31]);
  const input = { ...plan(12, [0, 2, 5]), segments: [segment(0, 12), segment(20, 31)] };
  const saved = structuredClone(input);
  const tightened = tightenShortVideoPlan(input, transcript);
  assert.deepEqual(tightened.segments, [segment(1, 6), segment(7, 12), segment(20, 25), segment(26, 31)]);
  assert.deepEqual(input, saved);
  assert.equal(tightened.edit, input.edit);
  const padded = await resolveCutSegments(tightened, transcript, 31, async () => null);
  for (const cut of input.edit!.cuts) {
    const word = transcript.words[cut.from]!;
    assert.ok(padded.every(range => range.endSeconds <= word.start || range.startSeconds >= word.end));
  }
});

test('gaps at or above 0.5 split; smaller gaps remain, including plans without edit', () => {
  const input: ShortVideoContent = { status: 'ok', segments: [segment(0, 23)] };
  const transcript = source([0, 5], [5.499, 10], [10.5, 15], [18, 23]);
  assert.deepEqual(tightenShortVideoPlan(input, transcript), {
    status: 'ok', segments: [segment(0, 10), segment(10.5, 15), segment(18, 23)],
  });
});

test('continuous keeps the plan despite long gaps', () => {
  const continuous = { version: 1 as const, status: 'resolved' as const, origins: {}, formats: { short_videos: { editing: 'continuous' as const } } };
  const uncut = plan(20);
  assert.equal(tightenShortVideoPlan(uncut, source([0, 5], [7, 8], [15, 20]), continuous), uncut);
});

test('a pause inside a punch-in is never split, so the punch stays in one segment', () => {
  const input = plan(15);
  input.edit!.punchIns = [{ from: 0, to: 1, move: 'punch' as const, scale: 1.2, curve: 'ease-out' as const }];
  assert.deepEqual(tightenShortVideoPlan(input, source([0, 5], [5.8, 10], [10.8, 15])).segments, [segment(0, 10), segment(10.8, 15)]);
});

test('a fallback without cuts keeps the caption phrases', () => {
  const short = plan(4);
  assert.equal(tightenShortVideoPlan(short, source([0, 4])), short);
});

test('under ten seconds with gap removal falls back to cuts only', () => {
  const input = plan(20, [0]);
  assert.deepEqual(tightenShortVideoPlan(input, source([0, 1], [2, 5], [15, 20])).segments, [segment(2, 20)]);
});

test('under ten seconds with cuts alone returns the original plan', () => {
  const input = plan(20, [1]);
  assert.deepEqual(tightenShortVideoPlan(input, source([0, 4], [5, 15], [16, 20])), untouched(input));
});

test('exactly ten seconds of kept speech is accepted', () => {
  assert.deepEqual(tightenShortVideoPlan(plan(11), source([0, 5], [6, 11])).segments, [segment(0, 5), segment(6, 11)]);
});

test('cap retains largest gaps while mandatory cuts and original segment boundaries stay split', () => {
  const times: Array<[number, number]> = [];
  let start = 0;
  for (let index = 0; index < 28; index++) {
    times.push([start, start + 1]);
    start += 1 + 0.5 + index / 100;
  }
  const transcript = source(...times);
  const input = { ...plan(times[27]![1], [10]), segments: [segment(0, times[13]![1]), segment(times[14]![0], times[27]![1])] };
  const result = tightenShortVideoPlan(input, transcript);
  assert.equal(result.segments.length, 24);
  // Three mandatory runs leave room for the 21 largest of 24 optional gaps.
  assert.deepEqual(result.segments[0], segment(0, times[3]![1]));
  assert.deepEqual(result.segments.slice(1), times.slice(4).filter((_, index) => index + 4 !== 10).map(([start, end]) => segment(start, end)));
});

// Tighten runs only on validated plans; validation handles these before it.
test('validation rejects too many mandatory runs before tighten sees them', () => {
  const transcript = source(...Array.from({ length: 49 }, (_, index): [number, number] => [index, index + 1]));
  assert.throws(() => validateShortVideo(plan(49, Array.from({ length: 24 }, (_, index) => index * 2 + 1)), transcript, 49), /too many pieces/);
});

test('validation keeps overlapping cut words and rejects missing boundaries before tighten sees them', () => {
  const input = plan(20, [1]);
  assert.deepEqual(validateShortVideo(input, source([0, 6], [5, 7], [7, 20]), 20).content.edit?.cuts, []);
  assert.throws(() => validateShortVideo(input, source([1, 20]), 20), /original word boundary/);
});

test('a gap inside overlapping speech does not truncate the earlier word', () => {
  assert.deepEqual(tightenShortVideoPlan(plan(20), source([0, 10], [1, 2], [3, 5], [10, 20])).segments, [segment(0, 20)]);
});

test('a kept run shorter than one frame next to a cut is dropped so the cut word is not replayed', () => {
  const transcript = source([0, 6], [6, 6.5], [6.5, 6.51], [6.51, 7], [7, 13]);
  assert.deepEqual(tightenShortVideoPlan(plan(13, [1, 3]), transcript).segments, [segment(0, 6), segment(7, 13)]);
});

test('the minimum length is measured in rendered whole frames', () => {
  // Kept runs of 5.02 s and 4.99 s sum to 10.01 s but render as 150 + 149 frames (9.97 s): keep the original.
  const transcript = source([0, 5.02], [5.02, 6], [6, 10.99]);
  assert.equal(tightenShortVideoPlan(plan(10.99, [1]), transcript).segments.length, 1);
});
