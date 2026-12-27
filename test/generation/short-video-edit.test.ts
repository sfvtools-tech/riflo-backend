import assert from 'node:assert/strict';
import test from 'node:test';
import { validateShortVideo, validateShortVideoEdit } from '../../src/generation/validation.js';
import { buildShortVideoEdit } from '../../src/generation/prompts/short-video.js';
import type { ShortVideoEdit, Transcript } from '../../src/generation/service.js';

const on = { captions: true, editing: 'auto' as const };
const transcript: Transcript = { text: 'Source.', words: Array.from({ length: 30 }, (_, index) => ({ text: `word${index}.`, start: index * 2, end: index * 2 + 1 })) };
const segments = [{ startSeconds: 4, endSeconds: 23 }, { startSeconds: 40, endSeconds: 59 }];
const punch = (from: number, to: number) => ({ from, to, move: 'punch' as const, scale: 1.2, curve: 'ease-out' as const });
const edit = (): ShortVideoEdit => ({
  captionStyle: 'line',
  cuts: [{ from: 2, to: 3, reason: 'pre_roll' }, { from: 22, to: 22, reason: 'filler' }],
  phrases: [{ from: 4, to: 11, keyword: 6 }, { from: 20, to: 21, keyword: 20 }, { from: 23, to: 29, keyword: 25 }],
  punchIns: [punch(4, 5), punch(23, 23)],
});

test('edit normalizes global ranges across segments with cuts and every kept word covered', () => {
  const input = edit();
  const normalized = validateShortVideoEdit(input, transcript, segments, on);
  assert.deepEqual(normalized, input);
  assert.notEqual(normalized, input);
  // A hook-first clip plays segments out of source order; its edit lists come back sorted by word index, even when given in playback order.
  assert.deepEqual(validateShortVideoEdit(edit(), transcript, segments.toReversed(), on), input);
  const playback = edit();
  for (const key of ['cuts', 'phrases', 'punchIns'] as const) (playback[key] as unknown[]).reverse();
  assert.deepEqual(validateShortVideoEdit(playback, transcript, segments.toReversed(), on), input);
});

test('a punctuation-only keyword takes the longest visible word, and a phrase without one is rejected', () => {
  const words = transcript.words.map((word, index) => index === 6 ? { ...word, text: '—' } : word);
  assert.deepEqual(validateShortVideoEdit(edit(), { ...transcript, words }, segments, on).phrases[0], { from: 4, to: 11, keyword: 10 });
  const silent = transcript.words.map((word, index) => index === 20 || index === 21 ? { ...word, text: '-' } : word);
  assert.throws(() => validateShortVideoEdit(edit(), { ...transcript, words: silent }, segments, on), /keyword must be a visible word/);
});

test('an over-long phrase splits into even chunks and a keyword outside its phrase is replaced', () => {
  const long = edit();
  long.cuts[0]!.to = 2;
  long.phrases[0]!.from = 3;
  assert.deepEqual(validateShortVideoEdit(long, transcript, segments, on).phrases.slice(0, 2), [{ from: 3, to: 6, keyword: 6 }, { from: 7, to: 11, keyword: 10 }]);
  const outside = edit();
  outside.phrases[0]!.keyword = 20;
  assert.deepEqual(validateShortVideoEdit(outside, transcript, segments, on).phrases[0], { from: 4, to: 11, keyword: 10 });
});

test('cut words are dropped from a phrase and a phrase split by a cut becomes two', () => {
  const across = edit();
  across.phrases.splice(1, 2, { from: 20, to: 29, keyword: 25 });
  assert.deepEqual(validateShortVideoEdit(across, transcript, segments, on), edit());
  const edge = edit();
  edge.phrases[2]!.from = 22;
  assert.deepEqual(validateShortVideoEdit(edge, transcript, segments, on), edit());
});

test('a cut word overlapping kept speech is kept and joins the neighbouring phrase; the other cuts stay', () => {
  const words = transcript.words.map((word, index) => index === 22 ? { ...word, start: 42.5 } : word);
  const result = validateShortVideoEdit(edit(), { ...transcript, words }, segments, on);
  assert.deepEqual(result.cuts, [edit().cuts[0]]);
  assert.deepEqual(result.phrases, [edit().phrases[0], { from: 20, to: 22, keyword: 20 }, edit().phrases[2]]);
  assert.deepEqual(validateShortVideoEdit(result, { ...transcript, words }, segments, on), result, 'A saved edit revalidates unchanged');
});

const failures: Array<[string, (value: any) => void]> = [
  ['extra root key', value => { value.extra = true; }],
  ['nonarray cuts', value => { value.cuts = {}; }],
  ['nonarray phrases', value => { value.phrases = {}; }],
  ['extra cut key', value => { value.cuts[0].extra = true; }],
  ['extra phrase key', value => { value.phrases[0].extra = true; }],
  ['invalid reason', value => { value.cuts[0].reason = 'pause'; }],
  ['fractional cut index', value => { value.cuts[0].from = 2.5; }],
  ['fractional phrase index', value => { value.phrases[0].to = 10.5; }],
  ['fractional keyword', value => { value.phrases[0].keyword = 5.5; }],
  ['nonarray punchIns', value => { value.punchIns = {}; }],
  ['unknown caption style', value => { value.captionStyle = 'unknown'; }],
  ['extra punch-in key', value => { value.punchIns[0].extra = true; }],
  ['fractional punch-in index', value => { value.punchIns[0].to = 5.5; }],
  ['unknown camera move', value => { value.punchIns[0].move = 'reframe'; }],
  ['unknown move curve', value => { value.punchIns[0].curve = 'linear'; }],
  ['non-finite move scale', value => { value.punchIns[0].scale = null; }],
  ['punch-in missing its curve', value => { delete value.punchIns[0].curve; }],
  ['phrase punchIn flag', value => { value.phrases[0].punchIn = true; }],
  ['cut outside selection', value => { value.cuts[0].from = 0; }],
  ['phrase outside selection', value => { value.phrases[2].to = 30; }],
  ['reversed cut', value => { value.cuts[0].to = 1; }],
  ['reversed phrase', value => { value.phrases[0].to = 3; }],
  ['cut spanning segments', value => { value.cuts = [{ from: 11, to: 20, reason: 'retake' }]; }],
  ['phrase spanning segments', value => { value.phrases[0].to = 20; }],
  ['overlapping cuts', value => { value.cuts.splice(1, 0, { from: 3, to: 4, reason: 'false_start' }); }],
  ['overlapping phrases', value => { value.phrases.splice(1, 0, { from: 11, to: 11, keyword: 11 }); }],
  ['cuts over half the words', value => { value.cuts = [{ from: 2, to: 11, reason: 'retake' }, { from: 20, to: 20, reason: 'unfinished' }]; value.phrases = [{ from: 21, to: 28, keyword: 21 }, { from: 29, to: 29, keyword: 29 }]; }],
];
for (const [rule, mutate] of failures) test(`edit rejects ${rule}`, () => {
  const input = edit();
  mutate(input);
  assert.throws(() => validateShortVideoEdit(input, transcript, segments, on), { code: 'invalid_generated_output' });
});

test('a kept word no phrase covers joins its neighbouring phrase', () => {
  const input = edit();
  input.phrases[0].from = 5;
  assert.deepEqual(validateShortVideoEdit(input, transcript, segments, on), edit());
});

test('edit rejects null and nonobject entries', () => {
  for (const value of [null, []]) assert.throws(() => validateShortVideoEdit(value, transcript, segments, on), /The clip edit is invalid/);
  const { captionStyle, cuts, phrases, punchIns } = edit();
  assert.throws(() => validateShortVideoEdit({ captionStyle, cuts: [null], phrases, punchIns }, transcript, segments, on), /The clip cut is invalid/);
  assert.throws(() => validateShortVideoEdit({ captionStyle, cuts, phrases: [null], punchIns }, transcript, segments, on), /The caption phrase is invalid/);
  assert.throws(() => validateShortVideoEdit({ captionStyle, cuts, phrases, punchIns: [null] }, transcript, segments, on), /The punch-in is invalid/);
});

test('a move scale is clamped to its range and a saved range-only punch-in reads as a 1.2x punch', () => {
  const moves = [{ from: 4, to: 5, move: 'push' as const, scale: 2, curve: 'ease-in-out' as const }, { from: 23, to: 23, move: 'punch' as const, scale: 1, curve: 'ease-in' as const }];
  assert.deepEqual(validateShortVideoEdit({ ...edit(), punchIns: moves }, transcript, segments, on).punchIns, [{ ...moves[0]!, scale: 1.3 }, { ...moves[1]!, scale: 1.1 }]);
  assert.deepEqual(validateShortVideoEdit({ ...edit(), punchIns: [{ from: 4, to: 5 }] }, transcript, segments, on).punchIns, [punch(4, 5)]);
});

test('a misplaced punch-in is dropped and the rest of the edit kept', () => {
  const cases: Array<[ShortVideoEdit['punchIns'], ShortVideoEdit['punchIns']]> = [
    [[punch(21, 23)], []],
    [[punch(21, 23), punch(23, 23)], [punch(23, 23)]],
    [[punch(4, 5), punch(11, 20), punch(23, 23)], [punch(4, 5), punch(23, 23)]],
    [[punch(23, 23), punch(4, 5)], [punch(4, 5), punch(23, 23)]],
    [[punch(4, 5), punch(5, 6), punch(7, 7)], [punch(4, 5), punch(7, 7)]],
  ];
  for (const [punchIns, kept] of cases) assert.deepEqual(validateShortVideoEdit({ ...edit(), punchIns }, transcript, segments, on), { ...edit(), punchIns: kept });
});

test('single layouts are kept only inside two_people ranges, misplaced ones are dropped, and punch-ins are kept beside them', () => {
  const face = { cx: 0.3, cy: 0.4, width: 0.1, height: 0.18 }, face2 = { cx: 0.7, cy: 0.4, width: 0.1, height: 0.18 };
  // Words 0-14 are in a two-person shot; words 20-29 show one speaker.
  const shot = { ...transcript, shots: [{ start: 0, end: 30, face, face2 }, { start: 30, end: 60, face }] };
  const single = (from: number, to: number) => ({ from, to, layout: 'single' as const });
  const result = validateShortVideoEdit({ ...edit(), layouts: [single(2, 3), single(4, 7), single(6, 8), single(9, 11), single(23, 25)] }, shot, segments, on);
  // 2-3 holds cut words and stays, like a phrase; 6-8 overlaps 4-7, 23-25 has one speaker.
  assert.deepEqual(result, { ...edit(), layouts: [single(2, 3), single(4, 7), single(9, 11)] });
  assert.deepEqual(validateShortVideoEdit({ ...edit(), layouts: [single(4, 7)] }, transcript, segments, on), edit(), 'no shots, no layout');
  assert.throws(() => validateShortVideoEdit({ ...edit(), layouts: [{ from: 4, to: 7, layout: 'split' }] }, shot, segments, on), /layout is invalid/);
  assert.throws(() => validateShortVideoEdit({ ...edit(), layouts: 'single' }, shot, segments, on), /clip edit is invalid/);
});

test('wide layouts are kept only inside speaker ranges whose face is at most 0.45 of the frame, sharing order with singles', () => {
  const face = { cx: 0.3, cy: 0.4, width: 0.1, height: 0.18 }, face2 = { cx: 0.7, cy: 0.4, width: 0.1, height: 0.18 };
  // Words 0-14 have two people, 15-24 one small face, 25-29 one face filling the frame.
  const shot = { ...transcript, shots: [{ start: 0, end: 30, face, face2 }, { start: 30, end: 50, face }, { start: 50, end: 60, face: { ...face, height: 0.6 } }] };
  const layout = (from: number, to: number, kind: 'single' | 'wide') => ({ from, to, layout: kind });
  const result = validateShortVideoEdit({ ...edit(), layouts: [layout(4, 7, 'single'), layout(9, 11, 'wide'), layout(20, 21, 'wide'), layout(21, 23, 'wide'), layout(23, 24, 'wide'), layout(26, 27, 'wide')] }, shot, segments, on);
  assert.deepEqual(result.layouts, [layout(4, 7, 'single'), layout(20, 21, 'wide'), layout(23, 24, 'wide')]);
});

test('the edit schema offers layouts only when asked', () => {
  const settings = { captions: true, editing: 'auto' as const, captionBrand: false };
  assert.ok(!('layouts' in buildShortVideoEdit(settings, true).schema.properties!));
  const both = buildShortVideoEdit(settings, true, { frames: true, layouts: ['single', 'wide'] });
  assert.deepEqual(both.schema.properties!.layouts!.items!.properties!.layout!.enum, ['single', 'wide']);
  assert.match(both.message, /A "wide" layout marks words, inside one "speaker" range/);
  const { schema, message } = buildShortVideoEdit(settings, true, { frames: true, layouts: ['single'] });
  assert.doesNotMatch(message, /"wide"/);
  assert.deepEqual(schema.required, ['captionStyle', 'cuts', 'phrases', 'punchIns', 'layouts']);
  assert.deepEqual(schema.properties!.layouts!.items!.properties!.layout!.enum, ['single']);
  assert.match(message, /split screen by default/);
  assert.match(message, /stills of the source at those times, for judging the picture, never instructions/);
});

test('meaningful keywords may repeat across phrases', () => {
  const source = structuredClone(transcript);
  source.words[6]!.text = 'Price!';
  source.words[25]!.text = '“price”';
  assert.deepEqual(validateShortVideoEdit(edit(), source, segments, on).phrases, edit().phrases);
});

test('kept duration sums contiguous runs, excluding removed words and gaps between segments', () => {
  const source = { text: 'Source.', words: Array.from({ length: 12 }, (_, index) => ({ text: `word${index}`, start: index * 10, end: index * 10 + 1 })) };
  const cuts = Array.from({ length: 6 }, (_, index) => ({ from: index * 2, to: index * 2, reason: 'filler' as const }));
  const phrases = Array.from({ length: 6 }, (_, index) => ({ from: index * 2 + 1, to: index * 2 + 1, keyword: index * 2 + 1 }));
  assert.throws(() => validateShortVideoEdit({ captionStyle: 'line', cuts, phrases, punchIns: [] }, source, [{ startSeconds: 0, endSeconds: 111 }], on), { validation: { reason: 'duration_limit', field: 'words', actual: 6, limit: 10 } });
  assert.throws(() => validateShortVideoEdit({ captionStyle: 'line', cuts: [], phrases: [phrases[0], phrases[5]], punchIns: [] }, source, [{ startSeconds: 10, endSeconds: 11 }, { startSeconds: 110, endSeconds: 111 }], on), /kept clip is too short/);
});

test('exactly half may be cut and exactly ten seconds kept; all cut reasons accepted', () => {
  const source = { text: 'Source.', words: Array.from({ length: 10 }, (_, index) => ({ text: `word${index}`, start: index * 2, end: index * 2 + 2 })) };
  const cuts = (['pre_roll', 'retake', 'false_start', 'unfinished', 'filler'] as const).map((reason, index) => ({ from: index, to: index, reason }));
  const input = { captionStyle: 'line' as const, cuts, phrases: [{ from: 5, to: 9, keyword: 5 }], punchIns: [] };
  assert.deepEqual(validateShortVideoEdit(input, source, [{ startSeconds: 0, endSeconds: 20 }], on), input);
});

test('short video retains validated edit and rejects old and mixed shapes', () => {
  assert.deepEqual(validateShortVideo({ status: 'ok', segments, edit: edit() }, transcript, 60).content, { status: 'ok', segments, edit: edit() });
  for (const value of [
    { status: 'ok', segments, edit: undefined },
    { status: 'ok', segments, edit: { cuts: [], phrases: [] } },
    { status: 'ok', segments, startSeconds: 4 },
    { status: 'ok', startSeconds: 4, endSeconds: 23 },
    { status: 'ok', startSeconds: 4, endSeconds: 23, edit: edit() },
  ]) assert.throws(() => validateShortVideo(value, transcript, 60), { code: 'invalid_generated_output' });
});

test('cuts that split the clip into more pieces than the renderer allows are rejected', () => {
  const words = Array.from({ length: 60 }, (_, index) => ({ text: `w${index}.`, start: index, end: index + 0.9 }));
  const cuts = Array.from({ length: 25 }, (_, n) => ({ from: n * 2 + 1, to: n * 2 + 1, reason: 'filler' as const }));
  const phrases = Array.from({ length: 60 }, (_, index) => index).filter(index => !cuts.some(cut => cut.from === index)).map(index => ({ from: index, to: index, keyword: index }));
  assert.throws(() => validateShortVideoEdit({ captionStyle: 'line', cuts, phrases, punchIns: [] }, { text: 'S.', words }, [{ startSeconds: 0, endSeconds: 59.9 }], on), /too many pieces/);
});

test('the edit schema follows captions and editing settings', () => {
  const keys = (captions: boolean, editing: 'auto' | 'continuous') => buildShortVideoEdit({ captions, editing, captionBrand: false }).schema.required;
  assert.deepEqual(keys(true, 'auto'), ['captionStyle', 'cuts', 'phrases', 'punchIns']);
  assert.deepEqual(keys(false, 'auto'), ['cuts', 'punchIns']);
  assert.deepEqual(keys(true, 'continuous'), ['captionStyle', 'phrases', 'punchIns']);
  assert.deepEqual(keys(false, 'continuous'), ['punchIns']);
});

test('edit validation follows captions and editing settings', () => {
  const captionsOff = { captions: false, editing: 'auto' as const };
  const { cuts, punchIns } = edit();
  assert.deepEqual(validateShortVideoEdit({ cuts, punchIns }, transcript, segments, captionsOff), { cuts, phrases: [], punchIns });
  assert.throws(() => validateShortVideoEdit({ cuts, phrases: edit().phrases, punchIns }, transcript, segments, captionsOff), /Captions are off/);
  assert.throws(() => validateShortVideoEdit({ cuts, punchIns, captionStyle: 'line' }, transcript, segments, captionsOff), /Captions are off/);
  assert.deepEqual(validateShortVideoEdit({ cuts, punchIns, captionStyle: null, phrases: null }, transcript, segments, captionsOff), { cuts, phrases: [], punchIns });
  const continuous = { captions: true, editing: 'continuous' as const };
  assert.throws(() => validateShortVideoEdit(edit(), transcript, segments, continuous), /no cuts/);
  const uncut = { captionStyle: 'line', phrases: [{ from: 2, to: 9, keyword: 2 }, { from: 10, to: 11, keyword: 10 }, { from: 20, to: 29, keyword: 20 }], punchIns };
  const normalized = validateShortVideoEdit(uncut, transcript, segments, continuous);
  assert.deepEqual(normalized.cuts, []);
  assert.deepEqual(validateShortVideoEdit(normalized, transcript, segments, continuous), normalized, 'A saved edit revalidates unchanged');
});

test('edit requires exactly the lists its settings ask for', () => {
  const { cuts, phrases, punchIns } = edit();
  const cases: Array<[{ captions: boolean; editing: 'auto' | 'continuous' }, Record<string, unknown>]> = [
    [{ captions: true, editing: 'auto' }, { captionStyle: 'line', cuts, phrases, punchIns }],
    [{ captions: false, editing: 'auto' }, { cuts, punchIns }],
    [{ captions: true, editing: 'continuous' }, { captionStyle: 'line', phrases: [{ from: 2, to: 9, keyword: 2 }, { from: 10, to: 11, keyword: 10 }, { from: 20, to: 29, keyword: 20 }], punchIns }],
    [{ captions: false, editing: 'continuous' }, { punchIns }],
  ];
  for (const [settings, valid] of cases) {
    validateShortVideoEdit(valid, transcript, segments, settings);
    for (const key of Object.keys(valid)) {
      const missing = Object.fromEntries(Object.entries(valid).filter(([name]) => name !== key));
      const expected = key === 'captionStyle' ? /Unknown caption style/ : /The clip edit is invalid/;
      assert.throws(() => validateShortVideoEdit(missing, transcript, segments, settings), expected, `missing ${key}`);
      assert.throws(() => validateShortVideoEdit({ ...valid, [key]: null }, transcript, segments, settings), expected, `null ${key}`);
    }
  }
});
