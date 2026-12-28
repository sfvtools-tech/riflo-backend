import assert from 'node:assert/strict';
import test from 'node:test';
import { faceCrop, fallbackFace } from '../../src/generation/face.js';
import { punchSchedule, zoomFilter, type Punch } from '../../src/generation/effects.js';
import type { ShortVideoContent } from '../../src/generation/service.js';
const words = Array.from({ length: 20 }, (_, i) => ({ text: `word${i}.`, start: i * 4, end: i * 4 + 3.9 }));
const face = { cx: 0.5, cy: 0.4, width: 0.3, height: 0.2 };
const transcript = { text: '', words, shots: [{ start: 0, end: 80, face }] };
const plan: ShortVideoContent = { status: 'ok', segments: [{ startSeconds: 0, endSeconds: 79.9 }], edit: { cuts: [], phrases: [], punchIns: words.map((_, i) => ({ from: i, to: i, move: 'punch' as const, scale: 1.2, curve: 'ease-out' as const })) } };
test('face crop always fills portrait, clamps both edges, leaves vertical sources unchanged', () => {
  assert.deepEqual(faceCrop(1920, 1080, fallbackFace), { width: 606, height: 1080, x: 656, y: 0 });
  assert.equal(faceCrop(1920, 1080, { ...fallbackFace, found: true, cx: 0 }).x, 0);
  const right = faceCrop(1920, 1080, { ...fallbackFace, found: true, cx: 1 });
  assert.equal(right.x + right.width, 1920);
  assert.deepEqual(faceCrop(1080, 1920, { ...fallbackFace, found: true }), { width: 1080, height: 1920, x: 0, y: 0 });
});
test('punches are static, not counted or spaced, and land on any source resolution', () => {
  const punches = punchSchedule(plan, transcript, plan.segments, [0, 0], { width: 1440, height: 2560 })[0]!;
  assert.equal(punches.length, 20, 'every requested punch lands, the first one at frame 0');
  assert.deepEqual(punches.slice(0, 2), [{ startFrame: 0, endFrame: 117, level: 1.20, move: 'punch', curve: 'ease-out' }, { startFrame: 120, endFrame: 237, level: 1.20, move: 'punch', curve: 'ease-out' }]);
  const wide = { ...transcript, shots: [{ start: 0, end: 80, face: { ...face, width: 0.1 } }] };
  for (const [source, shots] of [[{ width: 1920, height: 1080 }, wide], [{ width: 1280, height: 720 }, wide], [{ width: 720, height: 1280 }, transcript]] as const)
    assert.equal(punchSchedule(plan, shots, plan.segments, [0, 0], source)[0]![0]!.level, 1.2, `${source.width}x${source.height} keeps the requested scale on top of its base crop`);
});
test('close punches all land; one holding past the next is cut short there, or dropped under 1 s', () => {
  let words = Array.from({ length: 8 }, (_, i) => ({ text: i === 3 ? 'end.' : 'word', start: i, end: i + 1 }));
  const at = (punchIns: Array<{ from: number; to: number }>) => punchSchedule({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 8 }], edit: { cuts: [], phrases: [], punchIns: punchIns.map(p => ({ ...p, move: 'punch' as const, scale: 1.2, curve: 'ease-out' as const })) } },
    { text: '', words, shots: [{ start: 0, end: 8, face }] }, [{ startSeconds: 0, endSeconds: 8 }], [0, 0], { width: 1440, height: 2560 })[0]!.map(p => [p.startFrame, p.endFrame]);
  assert.deepEqual(at([{ from: 0, to: 0 }, { from: 1, to: 1 }, { from: 2, to: 2 }]), [[0, 30], [30, 60], [60, 120]]);
  assert.deepEqual(at([{ from: 0, to: 0 }]), [[0, 120]]);
  words = words.map(w => ({ ...w, start: w.start / 2, end: w.end / 2 }));
  assert.deepEqual(at([{ from: 0, to: 0 }, { from: 1, to: 1 }, { from: 3, to: 3 }]), [[15, 45], [45, 60]], 'a half-second move is dropped, not flashed');
});
test('a push or quick zoom right after a move starts from its zoom; after a pull, or as a punch or pull, it does not', () => {
  const words = Array.from({ length: 8 }, (_, i) => ({ text: 'word', start: i, end: i + 1 }));
  const at = (moves: Array<[Punch['move'], number]>) => punchSchedule({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 8 }], edit: { cuts: [], phrases: [], punchIns: moves.map(([move, from], i) => ({ from, to: from, move, scale: [1.1, 1.2, 1.3, 1.4][i]!, curve: 'ease-in-out' as const })) } },
    { text: '', words, shots: [{ start: 0, end: 8, face }] }, [{ startSeconds: 0, endSeconds: 8 }], [0, 0], { width: 1080, height: 1920 })[0]!.map(p => p.from);
  assert.deepEqual(at([['punch', 0], ['push', 2], ['quick', 4], ['pull', 6]]), [undefined, 1.1, 1.2, undefined]);
  assert.deepEqual(at([['pull', 0], ['push', 2], ['punch', 4]]), [undefined, undefined, undefined]);
  const shots = [{ start: 0, end: 2, face }, { start: 2, end: 8, face }];
  assert.deepEqual(punchSchedule({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 8 }], edit: { cuts: [], phrases: [], punchIns: [{ from: 0, to: 0, move: 'punch', scale: 1.2, curve: 'ease-out' }, { from: 2, to: 2, move: 'push', scale: 1.2, curve: 'ease-out' }] } },
    { text: '', words, shots }, [{ startSeconds: 0, endSeconds: 8 }], [0, 0], { width: 1080, height: 1920 })[0]!.map(p => p.from), [undefined, undefined], 'a camera change resets the zoom');
  const push: Punch = { startFrame: 0, endFrame: 60, level: 1.2, move: 'push', curve: 'ease-in-out', from: 1.25 };
  assert.match(zoomFilter(push, 0, 1080, 1920, 540, 0.44, 700), /\(1\.250000\+-0\.050000\*\(/, 'it eases from 1.25 to 1.2');
});
test('an eased move keeps a level a punch would drop: its minimum is 1.05x', () => {
  const shots = [{ start: 0, end: 80, face: { cx: 0.5, cy: 0.4, width: 0.1, height: 0.38 } }];
  const run = (move: Punch['move'], scale: number) => punchSchedule({ ...plan, edit: { ...plan.edit!, punchIns: [{ from: 1, to: 1, move, scale, curve: 'ease-in-out' }] } }, { ...transcript, shots }, plan.segments, [0, 0], { width: 3840, height: 2160 })[0]!;
  assert.deepEqual(run('punch', 1.25), [], 'the 40% face cap leaves 1.053x, under a punch\'s 1.1x');
  assert.ok(Math.abs(run('push', 1.3)[0]!.level - 0.4 / 0.38) < 1e-9);
  assert.deepEqual(run('pull', 1.3)[0]!.move, 'pull');
});
test('an eased zoom is a per-frame perspective that reaches the punch framing, and a pull ends on the full frame', () => {
  const corners = (filter: string, frame: number) => [...filter.matchAll(/[xy]\d='([^']+)'/g)].map(([, e]) => new Function('n', 'clip', 'pow', 'iff', 'lt', `return ${e!.replace(/\bin\b/g, 'n').replace(/\bif\(/g, 'iff(')}`)(frame,
    (v: number, a: number, b: number) => Math.min(b, Math.max(a, v)), Math.pow, (c: number, a: number, b: number) => c ? a : b, (a: number, b: number) => +(a < b)) as number);
  const move = (kind: Punch['move']): Punch => ({ startFrame: 30, endFrame: 90, level: 1.25, move: kind, curve: 'ease-in-out' });
  const push = zoomFilter(move('push'), 20, 1080, 1920, 500, 0.44, 700);
  assert.match(push, /^perspective=x0='.*:interpolation=linear:eval=frame$/);
  // The static punch at 1.25x: 864x1536 at x = 500 - 864 * 0.44, y = 700 - 0.4 * 1536.
  const tight = [119.84, 85.6, 983.84, 85.6, 119.84, 1621.6, 983.84, 1621.6];
  const near = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]!) < 1e-6);
  assert.ok(near(corners(push, 39), tight), 'the last move frame is the punch framing');
  assert.ok(corners(push, 0)[2]! - corners(push, 0)[0]! > 1000, 'it starts near the full frame');
  assert.ok(near(corners(zoomFilter(move('quick'), 0, 1080, 1920, 500, 0.44, 700), 9), tight), 'a quick zoom lands in 10 frames');
  assert.ok(near(corners(zoomFilter(move('pull'), 0, 1080, 1920, 500, 0.44, 700), 59), [0, 0, 1080, 0, 0, 1920, 1080, 1920]));
});
test('a split wins over a punch-in; a punch left under 1 s by a split is dropped', () => {
  const portrait = { width: 1440, height: 2560 }, run = (splits: Array<{ startFrame: number; endFrame: number }>) => punchSchedule(plan, transcript, plan.segments, [0, 0], portrait, splits)[0]!;
  assert.deepEqual(run([{ startFrame: 0, endFrame: 300 }]).map(p => p.startFrame).slice(0, 2), [360, 480], 'punches in the split are skipped, the rest still land after it');
  assert.deepEqual(run([{ startFrame: 200, endFrame: 260 }])[1], { startFrame: 120, endFrame: 200, level: 1.20, move: 'punch', curve: 'ease-out' }, 'a punch running into a split ends where it starts');
  assert.equal(run([{ startFrame: 140, endFrame: 200 }])[1]!.startFrame, 240, 'a punch left with 20 frames is dropped');
});
test('sentence timing and shot visibility override requested punches', () => {
  const words = Array.from({ length: 12 }, (_, i) => ({ text: i % 3 === 2 ? 'end.' : 'word', start: i, end: i + 1 }));
  const selection: ShortVideoContent = { status: 'ok', segments: [{ startSeconds: 0, endSeconds: 12 }], edit: { cuts: [], phrases: [], punchIns: [{ from: 4, to: 4, move: 'punch' as const, scale: 1.2, curve: 'ease-out' as const }] } };
  const run = (shots?: import('../../src/generation/service.js').Shot[]) => punchSchedule(selection, { text: '', words, ...(shots ? { shots } : {}) }, selection.segments, [0, 0], { width: 1440, height: 2560 })[0];
  assert.deepEqual(run([{ start: 0, end: 12, face }]), [{ startFrame: 120, endFrame: 180, level: 1.20, move: 'punch', curve: 'ease-out' }], 'Starts on the chosen phrase, holds to the sentence end');
  assert.deepEqual(run([{ start: 0, end: 12, face: null }]), []);
  assert.deepEqual(run(), [], 'Missing shots refuse punches');
  assert.deepEqual(run([]), []);
  assert.deepEqual(punchSchedule(selection, { text: '', words }, selection.segments, [0, 0], { width: 3840, height: 2160 }), [[]]);
  assert.deepEqual(run([{ start: 0, end: 5.5, face }, { start: 5.5, end: 12, face }]), [{ startFrame: 120, endFrame: 165, level: 1.20, move: 'punch', curve: 'ease-out' }], 'A punch never holds into the next shot');
  words[2]!.text = 'end.'; words[5]!.text = 'word'; words[8]!.text = 'word'; words[11]!.end = 14;
  assert.deepEqual(run([{ start: 0, end: 14, face }]), [{ startFrame: 120, endFrame: 360, level: 1.20, move: 'punch', curve: 'ease-out' }], 'A long sentence holds to the clip end');
});
test('pinned YuNet model finds the fixture face and nothing on a blank frame', async () => {
  const { readFile } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const { default: sharp } = await import('sharp');
  const { detect } = await import('../../src/generation/face/yunet.js');
  const { bestFace } = await import('../../src/generation/face.js');
  const bytes = await readFile(new URL('../../src/generation/face/yunet.onnx', import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), 'ebafce4e3c118d6554634be5c27ab333b4c047a9a8c3faf1d7cf93101c22f0f0');
  const rgb = await sharp(new URL('./fixtures/speaker.png', import.meta.url).pathname).removeAlpha().raw().toBuffer();
  for (let p = 0; p < rgb.length; p += 3) [rgb[p], rgb[p + 2]] = [rgb[p + 2]!, rgb[p]!];
  const faces = await detect(rgb, 180, 320);
  assert.equal(faces.length, 1);
  const face = bestFace(faces, 180, 320)!;
  assert.ok(Math.abs(face.cx - 0.51) < 0.03 && Math.abs(face.cy - 0.44) < 0.03 && face.width > 0.25 && face.width < 0.36, JSON.stringify(face));
  assert.deepEqual(await detect(new Uint8Array(160 * 160 * 3), 160, 160), []);
});
test('visual payload covers only selected words and follows midpoint visibility', async () => {
  const { buildVisualRanges, buildShortVideoEdit } = await import('../../src/generation/prompts/short-video.js');
  const face = { cx: 0.5, cy: 0.4, width: 0.3, height: 0.2 };
  const source = { ...transcript, shots: [{ start: 0, end: 10, face }, { start: 10, end: 80, face: null }] };
  assert.deepEqual(buildVisualRanges(source, [[1, 3], [8, 9]]), [[1, 2, 'speaker'], [3, 3, 'no_speaker'], [8, 9, 'no_speaker']]);
  assert.match(buildShortVideoEdit({ captions: true, editing: 'auto', captionBrand: false }, true).message, /Punch-ins outside a "speaker" range are dropped/);
  assert.match(buildShortVideoEdit({ captions: true, editing: 'auto', captionBrand: false }, true, { layouts: ['single'] }).message, /Punch-ins outside a "speaker" or "two_people" range are dropped/);
  const two = { ...source, shots: [{ start: 0, end: 10, face, face2: { ...face, cx: 0.8 } }, source.shots[1]!] };
  assert.deepEqual(buildVisualRanges(two, [[1, 3]]), [[1, 2, 'speaker'], [3, 3, 'no_speaker']], 'two_people only when layouts are offered');
  assert.deepEqual(buildVisualRanges(two, [[1, 3]], true), [[1, 2, 'two_people'], [3, 3, 'no_speaker']]);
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
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('face ranking keeps confident faces by size, clamps to the frame, and merges one person per shot', async () => {
  const { bestFace, merge, medianFace } = await import('../../src/generation/face.js');
  const det = (x: number, y: number, width: number, height: number, score: number) => ({ x, y, width, height, score });
  assert.deepEqual(bestFace([det(80, 0, 12, 12, 0.95), det(50, 10, 40, 40, 0.85), det(0, 0, 100, 100, 0.7)], 100, 200), { cx: 0.7, cy: 0.15, width: 0.4, height: 0.2 });
  assert.equal(bestFace([det(0, 0, 100, 100, 0.7)], 100, 100), null);
  assert.deepEqual(bestFace([det(-80, 100, 120, 220, 0.9)], 100, 200), { cx: 0, cy: 1, width: 1, height: 1 }, 'Edge faces stay inside [0, 1]');
  const side = (cx: number) => ({ cx, cy: 0.4, width: 0.1, height: 0.1 });
  assert.equal(medianFace([0.2, 0.6, 0.21, 0.61, 0.62, 0.22, 0.63, 0.64].map(side)).cx, 0.62, 'Two people: one person, not the gap between them');
  const frames = [0.45, 0.50, 0.51, 0.49].map((cx, time) => ({ time, thumb: [], face: { cx, cy: 0.4, width: 0.3, height: 0.2 } }));
  assert.deepEqual(merge(frames, 4), [{ start: 0, end: 4, face: { cx: 0.495, cy: 0.4, width: 0.3, height: 0.2 } }]);
  const flips = [0.6, 0.2, 0.6, 0.6, 0.2].map((cx, time) => ({ time, thumb: [], pair: true, face: side(cx) }));
  assert.deepEqual(merge(flips, 5), [{ start: 0, end: 5, face: side(0.6) }], 'Two people trading largest face stay one shot');
  assert.equal(merge(flips.map(({ pair, ...f }) => f), 5).length, 4, 'One person moving still starts new shots');
});
test('a second face counts only when it is beside the first, at least half its size, and in most of a shot\'s face frames', async () => {
  const { topFaces, merge } = await import('../../src/generation/face.js');
  const det = (x: number, y: number, width: number, height: number, score = 0.9) => ({ x, y, width, height, score }), best = det(20, 20, 40, 40);
  assert.deepEqual(topFaces([best, det(120, 20, 30, 30)], 200, 100).face2, { cx: 0.675, cy: 0.35, width: 0.15, height: 0.3 });
  assert.equal(topFaces([best, det(120, 20, 15, 15)], 200, 100).face2, undefined, 'a small background face is ignored');
  assert.equal(topFaces([best, det(50, 20, 40, 40)], 200, 100).face2, undefined, 'an overlapping detection is not a second person');
  assert.equal(topFaces([best, det(120, 20, 40, 40, 0.7)], 200, 100).face2, undefined, 'an unconfident detection is not a second person');
  assert.equal(topFaces([best, det(120, 62, 30, 30)], 200, 100).face2, undefined, 'a face below the first (a collage) is not beside it');
  const face = { cx: 0.3, cy: 0.4, width: 0.1, height: 0.18 }, face2 = { cx: 0.7, cy: 0.4, width: 0.1, height: 0.18 };
  const frames = (withSecond: number) => [0, 1, 2, 3].map(time => ({ time, thumb: [], face, ...(time < withSecond ? { face2 } : {}) }));
  assert.deepEqual(merge(frames(3), 4), [{ start: 0, end: 4, face, face2 }]);
  assert.deepEqual(merge(frames(2), 4), [{ start: 0, end: 4, face }]);
  const flips = [0, 1, 2, 3].map(time => ({ time, thumb: [], pair: true, ...(time === 1 ? { face: face2, face2: face } : { face, face2 }) }));
  assert.deepEqual(merge(flips, 4), [{ start: 0, end: 4, face, face2 }], 'the largest face flipping between people still finds both');
  const walk = [0.2, 0.3, 0.4, 0.55, 0.7, 0.8, 0.85].map((cx, time) => ({ time, thumb: [], pair: true, face: { ...face, cx } }));
  assert.equal(merge(walk, 7)[0]!.face2, undefined, 'one person moving across the frame is not a second person');
  const { validateTranscript } = await import('../../src/generation/validation.js');
  const source = { text: 'hello', words: [{ text: 'hello', start: 0, end: 1 }], shots: [{ start: 0, end: 2, face, face2 }] };
  assert.deepEqual(validateTranscript(source, 2), source);
  assert.throws(() => validateTranscript({ ...source, shots: [{ start: 0, end: 2, face: null, face2 }] }, 2), { code: 'invalid_transcript' });
});
test('split framing keeps the face at or under 40% of the panel, inside the source and at most 2x upscaled', async () => {
  const { splitCrop } = await import('../../src/generation/face.js');
  for (const [width, height] of [[1920, 1080], [3840, 2160], [1280, 720]]) {
    for (const faceHeight of [0.05, 0.1, 0.15, 0.22, 0.3, 0.4, 0.6]) for (const cx of [0.1, 0.5, 0.9]) {
      const crop = splitCrop(width, height, { cx, cy: 0.4, height: faceHeight });
      if (!crop) continue;
      assert.ok(faceHeight * height / crop.height <= 0.4 + 1e-9, `face fills ${faceHeight * height / crop.height}`);
      assert.ok(crop.x >= 0 && crop.y >= 0 && crop.x + crop.width <= width && crop.y + crop.height <= height);
      assert.ok(crop.height >= 480 && Math.abs(crop.width / crop.height - 1080 / 960) < 0.01);
    }
  }
  const typical = splitCrop(1920, 1080, { cx: 0.3, cy: 0.4, height: 0.2 })!;
  assert.ok(Math.abs(0.2 * 1080 / typical.height - 0.3) < 0.01, 'a typical face sits at about 30% of the panel');
  assert.equal(splitCrop(1920, 1080, { cx: 0.3, cy: 0.4, height: 0.6 }), null, 'a face too large to frame is not split');
  assert.equal(splitCrop(640, 360, { cx: 0.3, cy: 0.4, height: 0.2 }), null, 'a tiny source would need more than 2x upscale');
  assert.deepEqual(splitCrop(1920, 1080, { cx: 0.5, cy: 0.4, height: 0.44 }, { width: 984, height: 876 }, false), { width: 1213, height: 1080, x: 353, y: 0 }, 'a wide close-up takes the full height past 40%');
  assert.equal(splitCrop(1920, 1080, { cx: 0.5, cy: 0.3, height: 0.34 }, { width: 984, height: 876 }, false)!.height, 918, 'a wide close-up frames the face at 40% of the card');
});
test('a punch-in never makes the face taller than 40% of the frame', () => {
  const run = (height: number) => punchSchedule(plan, { ...transcript, shots: [{ start: 0, end: 80, face: { cx: 0.5, cy: 0.4, width: 0.1, height } }] }, plan.segments, [0, 0], { width: 3840, height: 2160 })[0]!;
  assert.ok(run(0.2).every(punch => punch.level * 0.2 <= 0.4 + 1e-9));
  assert.ok(run(0.34).every(punch => punch.level * 0.34 <= 0.4 + 1e-9) && run(0.34).length > 0, 'the level is lowered');
  assert.deepEqual(run(0.38), [], 'a punch under 1.1x is skipped');
  const portrait = punchSchedule(plan, { ...transcript, shots: [{ start: 0, end: 80, face: { cx: 0.5, cy: 0.4, width: 0.3, height: 0.38 } }] }, plan.segments, [0, 0], { width: 1080, height: 1920 })[0]!;
  assert.ok(portrait.length && portrait.every(punch => punch.level * 0.38 > 0.4), 'the cap is for wide sources only');
});
test('split pairs need both crops to frame and neither panel to hold part of the other face', async () => {
  const { splitPair } = await import('../../src/generation/face.js');
  const at = (cx: number, height = 0.18) => ({ cx, cy: 0.4, width: height * 0.55, height });
  assert.deepEqual(splitPair(1920, 1080, { face: at(0.7), face2: at(0.3) })?.faces.map(f => f.cx), [0.3, 0.7], 'left person first');
  assert.equal(splitPair(1920, 1080, { face: at(0.4), face2: at(0.6) }), undefined, 'too close: each panel would show a slice of the other face');
  assert.equal(splitPair(1920, 1080, { face: at(0.35, 0.25), face2: at(0.65, 0.25) }), undefined);
  assert.ok(splitPair(1920, 1080, { face: at(0.35, 0.12), face2: at(0.65, 0.12) }));
  assert.equal(splitPair(1920, 1080, { face: at(0.3), face2: undefined }), undefined);
});
test('face tightness uses face width relative to the portrait crop, not the source', () => {
  const run = (width: number) => punchSchedule(plan, { ...transcript, shots: [{ start: 0, end: 80, face: { cx: 0.5, cy: 0.4, width, height: 0.2 } }] }, plan.segments, [0, 0], { width: 3840, height: 2160 })[0]!;
  assert.equal(run(0.14).length, 20);
  assert.deepEqual(run(0.15), []);
});
test('visual ranges retain adjacent speaker shot boundaries', async () => {
  const { buildVisualRanges } = await import('../../src/generation/prompts/short-video.js');
  const face = { cx: 0.5, cy: 0.4, width: 0.3, height: 0.2 };
  assert.deepEqual(buildVisualRanges({ ...transcript, shots: [{ start: 0, end: 8, face }, { start: 8, end: 80, face }] }, [[0, 3]]), [[0, 1, 'speaker'], [2, 3, 'speaker']]);
});

test('punch releases follow picture ends, rounded shot boundaries, and CJK sentences', () => {
  const segment = { startSeconds: 0, endSeconds: 6 };
  const selection: ShortVideoContent = { status: 'ok', segments: [segment], edit: { cuts: [], phrases: [], punchIns: [{ from: 0, to: 0, move: 'punch' as const, scale: 1.2, curve: 'ease-out' as const }] } };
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
