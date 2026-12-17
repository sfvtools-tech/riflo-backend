import assert from 'node:assert/strict';
import test from 'node:test';
import { faceCrop, fallbackFace } from '../../src/generation/face.js';
import { punchSchedule } from '../../src/generation/effects.js';
import type { ShortVideoContent } from '../../src/generation/service.js';
const words = Array.from({ length: 20 }, (_, i) => ({ text: `word${i}.`, start: i * 4, end: i * 4 + 3.9 }));
const face = { cx: 0.5, cy: 0.4, width: 0.3, height: 0.2 };
const transcript = { text: '', words, shots: [{ start: 0, end: 80, face }] };
const plan: ShortVideoContent = { status: 'ok', segments: [{ startSeconds: 0, endSeconds: 79.9 }], edit: { cuts: [], phrases: words.map((_, i) => ({ from: i, to: i, keyword: i, punchIn: true })) } };
test('face crop always fills portrait, clamps both edges, leaves vertical sources unchanged', () => {
  assert.deepEqual(faceCrop(1920, 1080, fallbackFace), { width: 606, height: 1080, x: 656, y: 0 });
  assert.equal(faceCrop(1920, 1080, { ...fallbackFace, found: true, cx: 0 }).x, 0);
  const right = faceCrop(1920, 1080, { ...fallbackFace, found: true, cx: 1 });
  assert.equal(right.x + right.width, 1920);
  assert.deepEqual(faceCrop(1080, 1920, { ...fallbackFace, found: true }), { width: 1080, height: 1920, x: 0, y: 0 });
});
test('punches are static, at most two, spaced six seconds and resolution capped', () => {
  const punches = punchSchedule(plan, transcript, plan.segments, [0, 0], { width: 1440, height: 2560 })[0]!;
  assert.equal(punches.length, 2);
  assert.equal(punchSchedule(plan, transcript, plan.segments, [0, 0], { width: 1080, height: 1920 })[0]!.length, 2);
  assert.deepEqual(punches[0], { startFrame: 120, endFrame: 237, level: 1.20 });
  assert.ok(punches[1]!.startFrame - punches[0]!.endFrame >= 180);
  const wide = { ...transcript, shots: [{ start: 0, end: 80, face: { ...face, width: 0.1 } }] };
  const landscape = punchSchedule(plan, wide, plan.segments, [0, 0], { width: 1920, height: 1080 })[0]!;
  assert.equal(landscape.length, 2, '1080p landscape punches on top of its upscaled portrait crop');
  assert.ok(landscape[0]!.level > 1.1 && landscape[0]!.level < 1.15);
  assert.equal(punchSchedule(plan, transcript, plan.segments, [0, 0], { width: 720, height: 1280 })[0]![0]!.level, 1.20);
  assert.deepEqual(punchSchedule(plan, wide, plan.segments, [0, 0], { width: 1280, height: 720 }), [[]]);
});
test('sentence timing and shot visibility override requested punches', () => {
  const words = Array.from({ length: 12 }, (_, i) => ({ text: i % 3 === 2 ? 'end.' : 'word', start: i, end: i + 1 }));
  const selection: ShortVideoContent = { status: 'ok', segments: [{ startSeconds: 0, endSeconds: 12 }], edit: { cuts: [], phrases: [{ from: 4, to: 4, keyword: 4, punchIn: true }] } };
  const run = (shots?: import('../../src/generation/service.js').Shot[]) => punchSchedule(selection, { text: '', words, ...(shots ? { shots } : {}) }, selection.segments, [0, 0], { width: 1440, height: 2560 })[0];
  assert.deepEqual(run([{ start: 0, end: 12, face }]), [{ startFrame: 120, endFrame: 180, level: 1.20 }], 'Starts on the chosen phrase, holds to the sentence end');
  assert.deepEqual(run([{ start: 0, end: 12, face: null }]), []);
  assert.deepEqual(run(), [], 'Missing shots refuse punches');
  assert.deepEqual(run([]), []);
  assert.deepEqual(punchSchedule(selection, { text: '', words }, selection.segments, [0, 0], { width: 3840, height: 2160 }), [[]]);
  assert.deepEqual(run([{ start: 0, end: 5.5, face }, { start: 5.5, end: 12, face }]), [{ startFrame: 120, endFrame: 165, level: 1.20 }], 'A punch never holds into the next shot');
  words[2]!.text = 'end.'; words[5]!.text = 'word'; words[8]!.text = 'word'; words[11]!.end = 14;
  assert.deepEqual(run([{ start: 0, end: 14, face }]), [], 'Sentences longer than nine seconds never end a punch mid-sentence');
});
test('pinned picojs-compatible cascade loads unchanged and rejects a blank frame', async () => {
  const { readFile } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const { unpackCascade, detect } = await import('../../src/generation/face/pico.js');
  const bytes = await readFile(new URL('../../src/generation/face/facefinder', import.meta.url));
  assert.equal(bytes.length, 239632);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), 'd8014993e7298c7b1865d1f8b855d6dbf4ec5c808bf879e2091ab6837abf90cd');
  assert.deepEqual(detect(new Uint8Array(160 * 160), 160, 160, unpackCascade(bytes)), []);
});
test('visual payload covers only selected words and follows midpoint visibility', async () => {
  const { buildVisualRanges, buildShortVideoEditMessage } = await import('../../src/generation/prompts/short-video.js');
  const face = { cx: 0.5, cy: 0.4, width: 0.3, height: 0.2 };
  const source = { ...transcript, shots: [{ start: 0, end: 10, face }, { start: 10, end: 80, face: null }] };
  assert.deepEqual(buildVisualRanges(source, [[1, 3], [8, 9]]), [[1, 2, 'speaker'], [3, 3, 'no_speaker'], [8, 9, 'no_speaker']]);
  assert.match(buildShortVideoEditMessage(false, true), /phrase fully inside a "speaker" range/);
});
test('transcript shot maps are preserved, bounded and validated', async () => {
  const { validateTranscript } = await import('../../src/generation/validation.js');
  const source = { text: 'hello', words: [{ text: 'hello', start: 0, end: 1 }], shots: [{ start: 0, end: 2, face: null }] };
  assert.deepEqual(validateTranscript(source, 2), source);
  for (const shots of [[], Array(513).fill(source.shots[0]), [{ start: 1, end: 0, face: null }], [{ start: 0, end: 3, face: null }], [{ start: 0, end: 2, face: { cx: NaN, cy: 0.4, width: 0.3, height: 0.2 } }], [{ start: 0, end: 2, face: null }, { start: 1, end: 2, face: null }]]) {
    assert.throws(() => validateTranscript({ ...source, shots }, 2), { code: 'invalid_transcript' });
  }
});
test('keyframes merge speaker shots and reject a non-face card; failures are optional', { skip: !process.env.FFMPEG_PATH }, async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { runMediaTool } = await import('../../src/shared/media-tool.js');
  const { detectShots, renderShots } = await import('../../src/generation/face.js');
  const directory = await mkdtemp(join(tmpdir(), 'riflo-shots-'));
  const source = join(directory, 'source.mp4');
  try {
    await runMediaTool(process.env.FFMPEG_PATH!, ['-v', 'error', '-loop', '1', '-i', fileURLToPath(new URL('./fixtures/speaker.png', import.meta.url)), '-f', 'lavfi', '-i', 'color=black:s=180x320:r=25:d=2', '-filter_complex', '[0:v]trim=duration=2,setpts=PTS-STARTPTS[a];[a][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]', '-t', '4', '-c:v', 'libx264', '-g', '25', '-keyint_min', '25', '-sc_threshold', '0', source]);
    const shots = await detectShots(source, directory, process.env.FFMPEG_PATH!, 4, 4000000, new AbortController().signal);
    assert.equal(shots?.length, 2);
    assert.ok(shots![0]!.face);
    assert.equal(shots![0]!.start, 0);
    assert.equal(shots![0]!.end, 2);
    assert.deepEqual(shots![1], { start: 2, end: 4, face: null });
    const exact = await renderShots(source, [{ startSeconds: 0, endSeconds: 4 }], directory, process.env.FFMPEG_PATH!, 4000000, new AbortController().signal);
    assert.ok(exact?.[0]?.face);
    assert.deepEqual(exact?.[1], { start: 2, end: 4, face: null });
    assert.equal(await detectShots('missing', directory, process.env.FFMPEG_PATH!, 4, 4000000, new AbortController().signal), undefined);
    const aborted = AbortSignal.abort();
    assert.equal(await detectShots(source, directory, process.env.FFMPEG_PATH!, 4, 4000000, aborted), undefined);
    const intra = join(directory, 'intra.mp4');
    await runMediaTool(process.env.FFMPEG_PATH!, ['-v', 'error', '-f', 'lavfi', '-i', 'color=gray:s=64x36:r=25:d=90', '-c:v', 'libx264', '-g', '1', intra]);
    assert.deepEqual(await detectShots(intra, directory, process.env.FFMPEG_PATH!, 90, 4000000, new AbortController().signal), [{ start: 0, end: 90, face: null }]);
    const openGop = join(directory, 'open-gop.mp4');
    await runMediaTool(process.env.FFMPEG_PATH!, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=30:d=20', '-c:v', 'libx264', '-x264-params', 'open-gop=1', '-bf', '2', '-g', '60', openGop]);
    assert.equal(await detectShots(openGop, directory, process.env.FFMPEG_PATH!, 20, 4000000, new AbortController().signal), undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('face ranking rejects weak detections, favors score times size, and merges median anchors', async () => {
  const { bestFace, merge } = await import('../../src/generation/face.js');
  assert.deepEqual(bestFace([[0, 80, 12, 20], [0, 50, 40, 8], [0, 0, 100, 4]]), [0, 50, 40, 8]);
  const frames = [0.45, 0.50, 0.51, 0.49].map((cx, time) => ({ time, thumb: [], face: { cx, cy: 0.4, width: 0.3, height: 0.2 } }));
  assert.deepEqual(merge(frames, 4), [{ start: 0, end: 4, face: { cx: 0.495, cy: 0.4, width: 0.3, height: 0.2 } }]);
});
test('face tightness uses face width relative to the portrait crop, not the source', () => {
  const run = (width: number) => punchSchedule(plan, { ...transcript, shots: [{ start: 0, end: 80, face: { cx: 0.5, cy: 0.4, width, height: 0.2 } }] }, plan.segments, [0, 0], { width: 3840, height: 2160 })[0]!;
  assert.equal(run(0.18).length, 2);
  assert.deepEqual(run(0.20), []);
});
test('visual ranges retain adjacent speaker shot boundaries', async () => {
  const { buildVisualRanges } = await import('../../src/generation/prompts/short-video.js');
  const face = { cx: 0.5, cy: 0.4, width: 0.3, height: 0.2 };
  assert.deepEqual(buildVisualRanges({ ...transcript, shots: [{ start: 0, end: 8, face }, { start: 8, end: 80, face }] }, [[0, 3]]), [[0, 1, 'speaker'], [2, 3, 'speaker']]);
});

test('punch releases follow picture ends, rounded shot boundaries, and CJK sentences', () => {
  const segment = { startSeconds: 0, endSeconds: 6 };
  const selection: ShortVideoContent = { status: 'ok', segments: [segment], edit: { cuts: [], phrases: [{ from: 0, to: 0, keyword: 0, punchIn: true }] } };
  const run = (end: number, offsets = [0, 0], shotEnd = 12, punctuation = '.') => punchSchedule(selection,
    { text: '', words: [{ text: 'Payoff', start: 2, end: 3 }, { text: `end${punctuation}`, start: 3, end }, { text: 'Next.', start: 7, end: 8 }], shots: [{ start: 0, end: shotEnd, face }, { start: shotEnd, end: 20, face }] },
    [segment], offsets, { width: 1440, height: 2560 })[0]!;
  assert.equal(run(6, [0, 5])[0]!.endFrame, 185, 'Positive J holds to picture end');
  assert.equal(run(6, [5, 0])[0]!.endFrame, 175, 'Shifted picture start');
  for (let tail = 1; tail <= 8; tail++) assert.equal(run(6 - tail / 30)[0]!.endFrame, 180);
  assert.equal(run(6 - 9 / 30)[0]!.endFrame, 171, 'Nine frames retain normal release');
  assert.equal(run(5.51, [0, 0], 5.51)[0]!.endFrame, 165, 'No punched frame on the new camera');
  assert.equal(run(6, [0, 5], 6.07)[0]!.endFrame, 182, 'Camera boundary beats endpoint hold');
  for (const punctuation of ['。', '！', '？']) assert.equal(run(4, [0, 0], 12, punctuation)[0]!.endFrame, 120);
});
