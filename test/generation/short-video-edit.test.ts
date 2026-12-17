import assert from 'node:assert/strict';
import test from 'node:test';
import { validateShortVideo, validateShortVideoEdit } from '../../src/generation/validation.js';
import type { ShortVideoEdit, Transcript } from '../../src/generation/service.js';

const transcript: Transcript = { text: 'Source.', words: Array.from({ length: 30 }, (_, index) => ({ text: `word${index}.`, start: index * 2, end: index * 2 + 1 })) };
const segments = [{ startSeconds: 4, endSeconds: 23 }, { startSeconds: 40, endSeconds: 59 }];
const edit = (): ShortVideoEdit => ({
  cuts: [{ from: 2, to: 3, reason: 'pre_roll' }, { from: 22, to: 22, reason: 'filler' }],
  phrases: [{ from: 4, to: 11, keyword: 6, punchIn: true }, { from: 20, to: 21, keyword: 20, punchIn: false }, { from: 23, to: 29, keyword: 25, punchIn: false }],
});

test('edit normalizes global ranges across segments with cuts and every kept word covered', () => {
  const input = edit();
  const normalized = validateShortVideoEdit(input, transcript, segments);
  assert.deepEqual(normalized, input);
  assert.notEqual(normalized, input);
});

test('a punctuation-only keyword takes the longest visible word, and a phrase without one is rejected', () => {
  const words = transcript.words.map((word, index) => index === 6 ? { ...word, text: '—' } : word);
  assert.deepEqual(validateShortVideoEdit(edit(), { ...transcript, words }, segments).phrases[0], { from: 4, to: 11, keyword: 10, punchIn: true });
  const silent = transcript.words.map((word, index) => index === 20 || index === 21 ? { ...word, text: '-' } : word);
  assert.throws(() => validateShortVideoEdit(edit(), { ...transcript, words: silent }, segments), /keyword must be a visible word/);
});

test('an over-long phrase splits into even chunks and a keyword outside its phrase is replaced', () => {
  const long = edit();
  long.cuts[0]!.to = 2;
  long.phrases[0]!.from = 3;
  assert.deepEqual(validateShortVideoEdit(long, transcript, segments).phrases.slice(0, 2), [{ from: 3, to: 6, keyword: 6, punchIn: true }, { from: 7, to: 11, keyword: 10, punchIn: false }]);
  const outside = edit();
  outside.phrases[0]!.keyword = 20;
  assert.deepEqual(validateShortVideoEdit(outside, transcript, segments).phrases[0], { from: 4, to: 11, keyword: 10, punchIn: false });
});

const failures: Array<[string, (value: any) => void]> = [
  ['extra root key', value => { value.extra = true; }],
  ['missing cuts', value => { delete value.cuts; }],
  ['missing phrases', value => { delete value.phrases; }],
  ['nonarray cuts', value => { value.cuts = {}; }],
  ['nonarray phrases', value => { value.phrases = {}; }],
  ['extra cut key', value => { value.cuts[0].extra = true; }],
  ['extra phrase key', value => { value.phrases[0].extra = true; }],
  ['invalid reason', value => { value.cuts[0].reason = 'pause'; }],
  ['fractional cut index', value => { value.cuts[0].from = 2.5; }],
  ['fractional phrase index', value => { value.phrases[0].to = 10.5; }],
  ['fractional keyword', value => { value.phrases[0].keyword = 5.5; }],
  ['nonboolean punchIn', value => { value.phrases[0].punchIn = 1; }],
  ['cut outside selection', value => { value.cuts[0].from = 0; }],
  ['phrase outside selection', value => { value.phrases[2].to = 30; }],
  ['reversed cut', value => { value.cuts[0].to = 1; }],
  ['reversed phrase', value => { value.phrases[0].to = 3; }],
  ['cut spanning segments', value => { value.cuts = [{ from: 11, to: 20, reason: 'retake' }]; }],
  ['phrase spanning segments', value => { value.phrases[0].to = 20; }],
  ['unsorted cuts', value => { value.cuts.reverse(); }],
  ['overlapping cuts', value => { value.cuts.splice(1, 0, { from: 3, to: 4, reason: 'false_start' }); }],
  ['unsorted phrases', value => { value.phrases.reverse(); }],
  ['overlapping phrases', value => { value.phrases.splice(1, 0, { from: 11, to: 11, keyword: 11, punchIn: false }); }],
  ['phrase containing cut word', value => { value.phrases[2].from = 22; }],
  ['missing kept word', value => { value.phrases[0].from = 5; }],
  ['cuts over half the words', value => { value.cuts = [{ from: 2, to: 11, reason: 'retake' }, { from: 20, to: 20, reason: 'unfinished' }]; value.phrases = [{ from: 21, to: 28, keyword: 21, punchIn: false }, { from: 29, to: 29, keyword: 29, punchIn: false }]; }],
];
for (const [rule, mutate] of failures) test(`edit rejects ${rule}`, () => {
  const input = edit();
  mutate(input);
  assert.throws(() => validateShortVideoEdit(input, transcript, segments), { code: 'invalid_generated_output' });
});

test('edit rejects null and nonobject entries', () => {
  for (const value of [null, [], { cuts: [null], phrases: [] }, { cuts: [], phrases: [null] }]) assert.throws(() => validateShortVideoEdit(value, transcript, segments), { code: 'invalid_generated_output' });
});

test('meaningful keywords may repeat across phrases', () => {
  const source = structuredClone(transcript);
  source.words[6]!.text = 'Price!';
  source.words[25]!.text = '“price”';
  assert.deepEqual(validateShortVideoEdit(edit(), source, segments).phrases, edit().phrases);
});

test('kept duration sums contiguous runs, excluding removed words and gaps between segments', () => {
  const source = { text: 'Source.', words: Array.from({ length: 12 }, (_, index) => ({ text: `word${index}`, start: index * 10, end: index * 10 + 1 })) };
  const cuts = Array.from({ length: 6 }, (_, index) => ({ from: index * 2, to: index * 2, reason: 'filler' as const }));
  const phrases = Array.from({ length: 6 }, (_, index) => ({ from: index * 2 + 1, to: index * 2 + 1, keyword: index * 2 + 1, punchIn: false }));
  assert.throws(() => validateShortVideoEdit({ cuts, phrases }, source, [{ startSeconds: 0, endSeconds: 111 }]), { validation: { reason: 'duration_limit', field: 'words', actual: 6, limit: 10 } });
  assert.throws(() => validateShortVideoEdit({ cuts: [], phrases: [phrases[0], phrases[5]] }, source, [{ startSeconds: 10, endSeconds: 11 }, { startSeconds: 110, endSeconds: 111 }]), /kept clip is too short/);
});

test('exactly half may be cut and exactly ten seconds kept; all cut reasons accepted', () => {
  const source = { text: 'Source.', words: Array.from({ length: 10 }, (_, index) => ({ text: `word${index}`, start: index * 2, end: index * 2 + 2 })) };
  const cuts = (['pre_roll', 'retake', 'false_start', 'unfinished', 'filler'] as const).map((reason, index) => ({ from: index, to: index, reason }));
  const input = { cuts, phrases: [{ from: 5, to: 9, keyword: 5, punchIn: false }] };
  assert.deepEqual(validateShortVideoEdit(input, source, [{ startSeconds: 0, endSeconds: 20 }]), input);
});

test('short video retains validated edit, accepts legacy shape, and rejects mixed shapes', () => {
  assert.deepEqual(validateShortVideo({ status: 'ok', segments, edit: edit() }, transcript, 60).content, { status: 'ok', segments, edit: edit() });
  assert.deepEqual(validateShortVideo({ status: 'ok', startSeconds: 4, endSeconds: 23 }, transcript, 60).content, { status: 'ok', segments: [segments[0]] });
  for (const value of [
    { status: 'ok', segments, edit: undefined },
    { status: 'ok', segments, edit: { cuts: [], phrases: [] } },
    { status: 'ok', segments, startSeconds: 4 },
    { status: 'ok', startSeconds: 4, endSeconds: 23, edit: edit() },
  ]) assert.throws(() => validateShortVideo(value, transcript, 60), { code: 'invalid_generated_output' });
});

test('cuts that split the clip into more pieces than the renderer allows are rejected', () => {
  const words = Array.from({ length: 60 }, (_, index) => ({ text: `w${index}.`, start: index, end: index + 0.9 }));
  const cuts = Array.from({ length: 25 }, (_, n) => ({ from: n * 2 + 1, to: n * 2 + 1, reason: 'filler' as const }));
  const phrases = Array.from({ length: 60 }, (_, index) => index).filter(index => !cuts.some(cut => cut.from === index)).map(index => ({ from: index, to: index, keyword: index, punchIn: false }));
  assert.throws(() => validateShortVideoEdit({ cuts, phrases }, { text: 'S.', words }, [{ startSeconds: 0, endSeconds: 59.9 }]), /too many pieces/);
});
