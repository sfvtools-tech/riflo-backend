// ci: serial. Headless Chrome renders load every core; in the parallel batch they push other media tests past their timeout.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { access, copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { readGenerationConfig } from '../../src/generation/config.js';
import { parseFontMetrics } from '../../src/generation/elements/font-metrics.js';
import { createElementsRenderer } from '../../src/generation/elements/render.js';
import type { ElementsInput, ElementsResult } from '../../src/generation/elements/types.js';
import { GenerationError, unknownUsage, type GenerationClaim, type GenerationProviders, type GenerationStore, type GenerationUsage } from '../../src/generation/service.js';
import { createVideoRenderer, measuredFonts, outputFace, shortClockWords, type VideoElements } from '../../src/generation/video.js';
import { createGenerationWorker } from '../../src/generation/worker.js';

const execute = promisify(execFile);
type Call = NonNullable<GenerationUsage['textCalls']>[number];
const tokens = (input: number): GenerationUsage => ({ inputTokens: input, outputTokens: 1, nonCachedInputTokens: input, cacheReadTokens: 0, cacheWriteTokens: 0, seconds: null });
const graphicsCall: Call = { purpose: 'create', model: 'fixture', promptVersion: 'elements-v1', elapsedMilliseconds: 5, usage: tokens(10) };

test('source words map onto the short clock and words inside cuts are dropped', () => {
  const words = [
    { text: 'kept', start: 2.1, end: 2.5 },
    { text: 'cut', start: 5.2, end: 5.6 },
    { text: 'later', start: 6.5, end: 7 },
    { text: 'spills', start: 7.9, end: 8.4 },
  ];
  // Segment 1 is source 2..5 (90 frames); segment 2 is source 6..8 (60 frames).
  const segments = [{ startFrame: 0, endFrame: 90, sourceStartSeconds: 2 }, { startFrame: 90, endFrame: 150, sourceStartSeconds: 6 }];
  const mapped = shortClockWords(words, segments, 30);
  assert.deepEqual(mapped.map(word => word.text), ['kept', 'later', 'spills']);
  assert.ok(Math.abs(mapped[0]!.start - 0.1) < 1e-9 && Math.abs(mapped[0]!.end - 0.5) < 1e-9);
  assert.ok(Math.abs(mapped[1]!.start - 3.5) < 1e-9 && Math.abs(mapped[1]!.end - 4) < 1e-9);
  // A word running past its segment ends where the segment ends.
  assert.ok(Math.abs(mapped[2]!.start - 4.9) < 1e-9 && Math.abs(mapped[2]!.end - 5) < 1e-9);
});

test('font metrics come from the font file tables', async () => {
  const metrics = parseFontMetrics(await readFile(new URL('../../src/generation/elements/fonts/BarlowCondensed-Bold.ttf', import.meta.url)));
  assert.deepEqual(metrics, { capHeight: 0.7, xHeight: 0.514, ascender: 1, descender: 0.2, averageWidth: 0.412 });
});

test('a font whose metrics do not parse is dropped, and no font left is an error', async () => {
  const good = { path: new URL('../../src/generation/elements/fonts/BarlowCondensed-Bold.ttf', import.meta.url).pathname, weight: 700, style: 'normal' as const };
  const bad = { ...good, path: new URL(import.meta.url).pathname };
  const dropped: unknown[] = [];
  const fonts = await measuredFonts({ Barlow: good, Brand: bad }, error => dropped.push(error));
  assert.deepEqual(Object.keys(fonts), ['Barlow']);
  assert.equal(dropped.length, 1);
  await assert.rejects(measuredFonts({ Brand: bad }, () => {}), /No graphics font/);
});

test('a face maps through the crop, punch-in and scale into output pixels', () => {
  // 1920x1080 source, 9:16 crop at x=656 (608 wide), punch 1.5x at (100, 200): piece 405.33x720 scales by 2.664.
  const face = outputFace({ cx: 0.5, cy: 0.4, width: 0.1, height: 0.2 }, { width: 1920, height: 1080 }, 656, 100, 200, 608 / 1.5, 1080 / 1.5);
  assert.deepEqual(face, { x: 288, y: 331, width: 512, height: 576 });
  assert.equal(outputFace({ cx: 0.05, cy: 0.4, width: 0.05, height: 0.1 }, { width: 1920, height: 1080 }, 656, 0, 0, 608, 1080), null);
});

test('the graphics stage needs an executable headless shell when switched on', () => {
  const env = { ANTHROPIC_API_KEY: 'fixture', DEEPGRAM_API_KEY: 'fixture', FFMPEG_PATH: '/unused' };
  assert.equal(readGenerationConfig(env)!.elements, undefined);
  assert.equal(readGenerationConfig(env)!.videoRenderTimeoutMilliseconds, 900_000);
  assert.throws(() => readGenerationConfig({ ...env, GENERATION_SHORT_VIDEO_ELEMENTS: '1' }), /PRODUCER_HEADLESS_SHELL_PATH/);
  assert.throws(() => readGenerationConfig({ ...env, GENERATION_SHORT_VIDEO_ELEMENTS: '1', PRODUCER_HEADLESS_SHELL_PATH: '/missing/chrome' }), /not an executable/);
  assert.deepEqual(readGenerationConfig({ ...env, GENERATION_SHORT_VIDEO_ELEMENTS: '1', PRODUCER_HEADLESS_SHELL_PATH: process.execPath })!.elements, { headlessShellPath: process.execPath });
});

test('graphics usage is billed on the attempt whether the render succeeds or fails', async () => {
  for (const outcome of ['saved', 'failed'] as const) {
    let usage: GenerationUsage | undefined;
    const claim = {
      project: { uid: 'alice', id: 'project', sourceExpiresAt: 5_000_000, source: { durationSeconds: 60 } },
      batch: { deadline: 5_000_000, selection: { x_posts: 0, linkedin_posts: 0, short_videos: 1 } },
      stage: 'generate', slot: { id: 'video-1', feature: 'short_videos' }, transcriptExpiresAt: 5_000_000,
    } as GenerationClaim;
    const store = {
      claim: async () => claim,
      transcript: async () => ({ text: 'Source', words: [] }),
      outputs: async () => [],
      renew: async () => true,
      saveOutput: async (_claim: GenerationClaim, result: { usage: GenerationUsage }) => { usage = result.usage; return true; },
      fail: async (_claim: GenerationClaim, failure: { usage: GenerationUsage }) => { usage = failure.usage; return true; },
    } as unknown as GenerationStore;
    const providers = {
      transcribe: async () => { throw new Error('unused'); },
      generate: async () => ({
        value: { status: 'ok', segments: [{ startSeconds: 0, endSeconds: 15 }] },
        usage: { ...tokens(100), textCalls: [{ ...graphicsCall, promptVersion: 'video-v1', usage: tokens(100) }] },
        provider: 'anthropic', model: 'fixture', promptVersion: 'video-v1', rates: null,
      }),
    } as unknown as GenerationProviders;
    let deadline = 0;
    const worker = createGenerationWorker({
      store, providers, now: () => 1000,
      renderVideo: async (_plan, _claim, _transcript, _signal, options) => {
        deadline = options.deadline;
        options.onUsage([graphicsCall]);
        if (outcome === 'failed') throw new Error('upload failed');
        return [{ id: 'clip', storagePath: 'clip.mp4', contentType: 'video/mp4', bytes: 10, width: 1080, height: 1920, durationSeconds: 15 }];
      },
    });
    assert.equal(await worker.runOnce(), true);
    assert.ok(deadline > 1000);
    assert.equal(usage?.inputTokens, 110, outcome);
    assert.equal(usage?.outputTokens, 2);
    assert.deepEqual(usage?.textCalls?.map(call => call.promptVersion), ['video-v1', 'elements-v1']);
  }
});

test('graphics stage ships its render when it passes and the plain short on any failure', {
  skip: !process.env.FFMPEG_PATH || !process.env.FFPROBE_PATH, timeout: 240_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'riflo-elements-test-'));
  const source = join(directory, 'source.mp4');
  try {
    await execute(process.env.FFMPEG_PATH!, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:r=10:d=16', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=16', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', source], { timeout: 60_000 });
    const claim = { project: { sourceLimits: { maxSourceSeconds: 60, maxSourceBytes: 20_000_000 }, uid: 'alice', id: 'elements', storagePath: 'source', source: { durationSeconds: 16 } }, slot: { id: 'clip' }, attempt: 1 } as GenerationClaim;
    const words = [{ text: 'One', start: 0.2, end: 2 }, { text: 'two.', start: 2.5, end: 5.8 }, { text: 'gone', start: 6.2, end: 6.8 }, { text: 'Three', start: 7.2, end: 10 }, { text: 'four.', start: 10.5, end: 14 }];
    const plan = { status: 'ok' as const, segments: [{ startSeconds: 0.2, endSeconds: 5.8 }, { startSeconds: 7.2, endSeconds: 14 }] };
    const composition = { mode: 'overlay' as const, html: '<div></div>', plan: { elements: [], skipped: '' } };

    const usage: Call[] = [];
    const run = async (design: VideoElements['design'], render: VideoElements['renderer']['render'], deadline = Date.now() + 900_000, controller = new AbortController()) => {
      let uploaded = '';
      usage.length = 0;
      const renderer = { stills: async () => [], check: () => [], render, measure: async () => [] };
      const assets = await createVideoRenderer({
        ffmpegPath: process.env.FFMPEG_PATH!, ffprobePath: process.env.FFPROBE_PATH!, readSource: () => createReadStream(source),
        storage: { uploadFile: async (_path, local) => { uploaded = local; }, remove: async () => {} },
        elements: { renderer, design },
      })(plan, claim, { text: 'One two. gone Three four.', words }, controller.signal, { deadline, onUsage: calls => usage.push(...calls) });
      return { uploaded, usage: [...usage], assets };
    };
    const copyRender = async (_composition: unknown, input: ElementsInput, out: string) => copyFile(input.shortPath, out);

    let seen: ElementsInput | undefined;
    const applied = await run(async input => {
      seen = input;
      return { composition, usage: [graphicsCall] } satisfies ElementsResult;
    }, copyRender);
    assert.match(applied.uploaded, /graphics\.mp4$/);
    assert.deepEqual(applied.usage, [graphicsCall]);
    assert.deepEqual(seen!.words.map(word => word.text), ['One', 'two.', 'Three', 'four.']);
    assert.ok(Math.abs(seen!.words[0]!.start) < 0.2 && seen!.words[2]!.start > 5 && seen!.words[2]!.start < 6);
    // Shots tile the short's clock, split at the join; a flat red frame has no face.
    const shotList = seen!.shots;
    assert.equal(shotList[0]!.from, 0);
    assert.ok(Math.abs(shotList.at(-1)!.to - seen!.durationSeconds) < 0.1);
    assert.ok(shotList.every((shot, index) => shot.to > shot.from && shot.zoom >= 1 && shot.face === null && (index === 0 || shot.from === shotList[index - 1]!.to)));
    assert.ok(shotList.some(shot => shot.from > 5 && shot.from < 6));
    assert.ok(seen!.captionBox && seen!.captionBox.width > 0);
    const pages = seen!.captionPages!;
    assert.deepEqual(pages.map(page => page.text).join(' ').split(/\s+/), ['One', 'two.', 'Three', 'four.']);
    assert.ok(pages.every((page, index) => page.to > page.from && page.to <= seen!.durationSeconds + 0.05 && (index === 0 || page.from >= pages[index - 1]!.to)));
    assert.equal(seen!.brandVariables['--brand-plate'], undefined);
    assert.ok(Object.values(seen!.fonts).every(font => font.metrics.capHeight > 0.5 && font.metrics.capHeight < 0.9));
    assert.ok(Math.abs(seen!.durationSeconds - applied.assets[0]!.durationSeconds!) < 0.01);
    assert.equal(seen!.brandVariables['--brand-accent'], '#FFD400');
    assert.ok(seen!.directory.split('/').every(part => !part.startsWith('.')));
    for (const font of Object.values(seen!.fonts)) await access(font.path);

    const thrown = await run(async () => { throw new GenerationError(502, 'elements_failed', 'Design failed.', false, { ...unknownUsage(), textCalls: [graphicsCall] }); }, copyRender);
    assert.match(thrown.uploaded, /clip\.mp4$/);
    assert.deepEqual(thrown.usage, [graphicsCall]);

    const broken = await run(async () => ({ composition, usage: [graphicsCall] }), async (_composition, _input, out) => writeFile(out, 'not a video'));
    assert.match(broken.uploaded, /clip\.mp4$/);
    assert.deepEqual(broken.usage, [graphicsCall], 'Usage is recorded once even when the render fails');

    const controller = new AbortController();
    await assert.rejects(run(async () => {
      controller.abort();
      throw new GenerationError(502, 'elements_aborted', 'Aborted.', false, { ...unknownUsage(), textCalls: [graphicsCall] });
    }, copyRender, undefined, controller), (error: GenerationError) => error.code === 'generation_interrupted' && error.retryable);
    assert.deepEqual(usage, [graphicsCall], 'An outer abort during design still bills the graphics calls');

    let designed = false;
    const late = await run(async () => { designed = true; return { composition, usage: [] }; }, copyRender, Date.now() + 60_000);
    assert.match(late.uploaded, /clip\.mp4$/);
    assert.equal(designed, false, 'A short budget skips the stage before any paid call');

    // The real full-frame render (producer H.264 plus stream-copied audio) passes the shipping gate.
    const shell = process.env.PRODUCER_HEADLESS_SHELL_PATH;
    if (shell) {
      const real = createElementsRenderer({ ffmpegPath: process.env.FFMPEG_PATH!, ffprobePath: process.env.FFPROBE_PATH!, headlessShellPath: shell });
      const fullFrame = (duration: number) => ({ mode: 'full-frame' as const, plan: { elements: [], skipped: '' }, html: `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>
<div id="stage" data-composition-id="t" data-width="1080" data-height="1920" data-duration="${duration}" style="position:relative;width:1080px;height:1920px">
<video src="SHORT_VIDEO_SRC" muted playsinline data-start="0" data-duration="${duration}" data-track-index="0" data-media-start="0" style="position:absolute;inset:0;width:1080px;height:1920px"></video></div>
<script src="gsap.min.js"></script><script>const tl=gsap.timeline({paused:true});tl.set({},{},${duration});window.__timelines={};window.__timelines.t=tl;</script></body></html>` });
      const shipped = await run(async input => ({ composition: fullFrame(input.durationSeconds), usage: [] }), real.render);
      assert.match(shipped.uploaded, /graphics\.mp4$/);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
