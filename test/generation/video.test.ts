import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createReadStream, watchFile, unwatchFile } from 'node:fs';
import { Readable } from 'node:stream';
import { mkdtemp, readFile, writeFile, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { createSourcePreparer } from '../../src/projects/adapters.js';
import { allowedSourceFormats } from '../../src/shared/media-tool.js';
import { createVideoRenderer, editFrames, findQuietestOffset, splitStretches, wideCards, wideMorph, wideStretches, wideTransitions, punchClear, morphEase, morphFrames, parseLoudnormStats, resolveCutSegments, jlCutOffsets } from '../../src/generation/video.js';
import type { GenerationClaim, ShortVideoContent } from '../../src/generation/service.js';
import type { ElementsInput } from '../../src/generation/elements/types.js';
import { shortVideoLimits } from '../../src/generation/config.js';
import { segmentFrameCount } from '../../src/generation/captions.js';
import { resolveGenerationControls } from '../../src/generation/controls.js';

const execute = promisify(execFile);
const transcript = { text: 'A useful source idea.', words: [{ text: 'A', start: 1, end: 2 }, { text: 'useful', start: 2, end: 3 }, { text: 'idea', start: 10, end: 11 }] };
const plan = { status: 'ok' as const, segments: [{ startSeconds: 1, endSeconds: 11 }] };

test('J/L offsets alternate in whole frames, conserve frames, and skip short or source-limited joins', () => {
  const shots = [{ start: 0, end: 8, face: null }];
  const segments = [0, 2, 4, 6].map(startSeconds => ({ startSeconds, endSeconds: startSeconds + 1 }));
  assert.deepEqual(jlCutOffsets(segments, 0, 8, shots), [5, -5, 5]);
  const boundaries = [0, ...jlCutOffsets(segments, 0, 8, shots), 0];
  const frames = segments.map(segmentFrameCount);
  const adjusted = frames.map((count, index) => count + boundaries[index + 1]! - boundaries[index]!);
  assert.deepEqual(adjusted, [35, 20, 40, 25]);
  assert.equal(adjusted.reduce((a, b) => a + b, 0), frames.reduce((a, b) => a + b, 0));
  assert.deepEqual(jlCutOffsets([segments[0]!], 0, 8, shots), []);
  assert.deepEqual(jlCutOffsets([{ startSeconds: 0, endSeconds: 0.49 }, ...segments.slice(1)], 0, 8, shots), [0, 5, -5]);
  assert.deepEqual(jlCutOffsets(segments.slice(0, 2), 0, 1.1, shots), [0]);
  assert.deepEqual(jlCutOffsets(segments, 3.9, 8, shots), [5, 0, -5]);
  assert.deepEqual(jlCutOffsets([{ startSeconds: 0, endSeconds: 0.5 }, segments[1]!], 0, 8, shots), [5]);
});

test('visible speaker joins and missing shot maps keep picture and audio aligned', () => {
  const segments = [{ startSeconds: 0, endSeconds: 1 }, { startSeconds: 2, endSeconds: 3 }];
  const face = { cx: 0.5, cy: 0.4, width: 0.3, height: 0.2 };
  assert.deepEqual(jlCutOffsets(segments, 0, 4), [0]);
  assert.deepEqual(jlCutOffsets(segments, 0, 4, [{ start: 0, end: 2, face }, { start: 2, end: 4, face }]), [0]);
  assert.deepEqual(jlCutOffsets(segments, 0, 4, [{ start: 0, end: 2, face }, { start: 2, end: 4, face: null }]), [5]);
});

test('cancelled rendering waits for an encoder that ignores SIGTERM to exit before removing scratch', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'riflo-video-abort-'));
  const marker = join(directory, 'ready.json');
  const encoder = join(directory, 'encoder');
  const controller = new AbortController();
  let pid: number | undefined;
  let rendering: Promise<unknown> | undefined;
  try {
    await writeFile(encoder, `#!${process.execPath}\nconst fs = require('node:fs');\nprocess.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000);\nfs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, output: process.argv.at(-1) }));\n`, { mode: 0o700 });
    const ready = new Promise<{ pid: number; output: string }>((resolve, reject) => {
      const watcher = watchFile(marker, { interval: 20 }, () => {
        void readFile(marker, 'utf8').then(text => {
          try { resolve(JSON.parse(text)); } catch { /* The write may still be in progress. */ }
        }).catch(() => undefined);
      });
      watcher.on('error', reject);
    });
    const render = createVideoRenderer({
      ffmpegPath: encoder, ffprobePath: encoder, readSource: () => Readable.from(['source']),
      storage: { uploadFile: async () => assert.fail('Cancelled encoder cannot upload'), remove: async () => assert.fail('No upload started') },
    });
    rendering = render(plan, { project: { sourceLimits: { maxSourceSeconds: 60, maxSourceBytes: 20_000_000 }, uid: 'alice', id: 'abort', storagePath: 'source', source: { durationSeconds: 12 } }, slot: { id: 'clip' }, attempt: 1 } as GenerationClaim, transcript, controller.signal);
    const rejected = assert.rejects(rendering, { code: 'generation_interrupted', retryable: true });
    const started = await ready;
    pid = started.pid;
    controller.abort();
    await rejected;
    assert.throws(() => process.kill(pid!, 0), { code: 'ESRCH' });
    await assert.rejects(access(dirname(started.output)), { code: 'ENOENT' });
  } finally {
    unwatchFile(marker);
    controller.abort();
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* Already exited. */ } }
    await rendering?.catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

test('the real renderer makes a private portrait H264/AAC clip that fills the frame and removes temporary files', {
  skip: !process.env.FFMPEG_PATH || !process.env.FFPROBE_PATH,
  timeout: 120_000,
}, async () => {
  const originalFlag = process.env.RIFLO_WORKER_TRACE;
  const originalInfo = console.info;
  const messages: string[] = [];
  process.env.RIFLO_WORKER_TRACE = '1';
  console.info = (...values: unknown[]) => { messages.push(values.join(' ')); };
  const directory = await mkdtemp(join(tmpdir(), 'riflo-video-test-'));
  const source = join(directory, 'source.mp4');
  const uploaded = new Map<string, Buffer>();
  const temporaryPaths: string[] = [];
  let failUpload = false;
  const controls = resolveGenerationControls({ formats: { short_videos: { editing: 'continuous', duration: 15 } }, sourceWindow: { startSeconds: 1, endSeconds: 11 } }, { x_posts: 0, linkedin_posts: 0, short_videos: 1 }, { status: 'resolved', defaults: {} });
  const claim = { batch: { controls }, project: { sourceLimits: { maxSourceSeconds: 60, maxSourceBytes: 20_000_000 }, uid: 'alice', id: 'project-id', storagePath: 'private-source.mp4', source: { durationSeconds: 12 } }, slot: { id: 'short_videos-1' }, attempt: 1 } as GenerationClaim;
  const render = createVideoRenderer({
    ffmpegPath: process.env.FFMPEG_PATH!, ffprobePath: process.env.FFPROBE_PATH!,
    readSource: async (path) => { assert.equal(path, 'private-source.mp4'); return createReadStream(source); },
    storage: {
      uploadFile: async (path, localPath) => {
        temporaryPaths.push(localPath);
        if (uploaded.has(path)) throw Object.assign(Error('Already exists.'), { code: 412 });
        uploaded.set(path, await readFile(localPath));
        if (failUpload) throw Error('Upload interrupted.');
      },
      remove: async (path) => { uploaded.delete(path); },
    },
  });
  try {
    await execute(process.env.FFMPEG_PATH!, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:r=10:d=12', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', source], { timeout: 60_000 });
    // A cover image has meaningless 90000fps metadata; it must not replace the red footage.
    const cover = join(directory, 'cover.jpg');
    const covered = join(directory, 'covered.mp4');
    await sharp({ create: { width: 32, height: 32, channels: 3, background: 'blue' } }).jpeg().toFile(cover);
    await execute(process.env.FFMPEG_PATH!, ['-nostdin', '-v', 'error', '-i', source, '-i', cover, '-map', '1:v', '-map', '0:v', '-map', '0:a', '-c', 'copy', '-disposition:v:0', 'attached_pic', covered], { timeout: 10000 });
    await writeFile(source, await readFile(covered));
    await createSourcePreparer(process.env.FFPROBE_PATH!)(source, new AbortController().signal);
    const assets = await render(plan, claim, transcript, new AbortController().signal);
    assert.equal(assets.length, 1);
    assert.equal(assets[0]!.contentType, 'video/mp4');
    const metrics = messages.map(message => JSON.parse(message.slice(message.indexOf('{'))) as Record<string, unknown>);
    const sourceBytes = (await readFile(source)).length;
    assert.ok(metrics.some(value => value.event === 'video.source-bytes' && value.bytes === sourceBytes));
    assert.ok(metrics.some(value => value.event === 'video.output-measured' && value.bytes === assets[0]!.bytes && value.cuts === 1));
    assert.ok(metrics.some(value => value.event === 'video.encode:end' && typeof value.elapsedMilliseconds === 'number'));
    assert.ok(!messages.join('\n').includes('private-source.mp4'));
    const clip = join(directory, 'rendered.mp4');
    await writeFile(clip, uploaded.get(assets[0]!.storagePath)!);
    const { stdout } = await execute(process.env.FFPROBE_PATH!, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height', '-of', 'json', clip]);
    const metadata = JSON.parse(stdout);
    assert.ok(Math.abs(Number(metadata.format.duration) - 10) < 0.2);
    const { stderr: loudnessStderr } = await execute(process.env.FFMPEG_PATH!, ['-nostdin', '-v', 'info', '-i', clip, '-af', 'loudnorm=I=-14:TP=-1.0:LRA=11:print_format=json', '-f', 'null', join(directory, 'check.null')]);
    const measuredLoudness = parseLoudnormStats(loudnessStderr);
    assert.ok(measuredLoudness && Math.abs(measuredLoudness.inputI - (-14)) < 1.5, `Expected loudness near -14 LUFS, got ${measuredLoudness?.inputI}`);
    const video = metadata.streams.find((stream: any) => stream.codec_type === 'video');
    assert.equal(video.codec_name, 'h264');
    assert.equal(video.width, 1080);
    assert.equal(video.height, 1920);
    assert.equal(metadata.streams.find((stream: any) => stream.codec_type === 'audio').codec_name, 'aac');
    const frame = join(directory, 'frame.png');
    await execute(process.env.FFMPEG_PATH!, ['-nostdin', '-v', 'error', '-ss', '1', '-i', clip, '-frames:v', '1', frame]);
    const top = await sharp(frame).extract({ left: 360, top: 50, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    const center = await sharp(frame).extract({ left: 360, top: 640, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    assert.ok(top[0]! > 200 && top[1]! < 30, 'landscape source fills the portrait frame: no letterbox');
    assert.ok(center[0]! > 200 && center[1]! < 30 && center[2]! < 30);
    await assert.rejects(access(dirname(temporaryPaths[0]!)));
    const original = uploaded.get(assets[0]!.storagePath)!;
    await assert.rejects(render(plan, claim, transcript, new AbortController().signal), { code: 'video_render_failed' });
    assert.deepEqual(uploaded.get(assets[0]!.storagePath), original);
    failUpload = true;
    await assert.rejects(render(plan, { ...claim, attempt: 2 }, transcript, new AbortController().signal));
    assert.equal(uploaded.size, 1);
    for (const path of temporaryPaths) await assert.rejects(access(dirname(path)));
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(render(plan, { ...claim, attempt: 3 }, transcript, aborted.signal));
    assert.equal(uploaded.size, 1);
    const previousPixels = process.env.RIFLO_MEDIA_MAX_PIXELS;
    try {
      process.env.RIFLO_MEDIA_MAX_PIXELS = '100';
      const boundedRender = createVideoRenderer({
        ffmpegPath: process.env.FFMPEG_PATH!, ffprobePath: process.env.FFPROBE_PATH!, readSource: () => createReadStream(source),
        storage: { uploadFile: async () => assert.fail('Over-limit decoder must not upload.'), remove: async () => {} },
      });
      await assert.rejects(boundedRender(plan, claim, transcript, new AbortController().signal), { code: 'video_render_failed' });
    } finally {
      if (previousPixels === undefined) delete process.env.RIFLO_MEDIA_MAX_PIXELS;
      else process.env.RIFLO_MEDIA_MAX_PIXELS = previousPixels;
    }
  } finally {
    console.info = originalInfo;
    if (originalFlag === undefined) delete process.env.RIFLO_WORKER_TRACE;
    else process.env.RIFLO_WORKER_TRACE = originalFlag;
    await rm(directory, { recursive: true, force: true });
  }
});

test('HLG sources are tonemapped to SDR bt709 instead of rendering washed out', {
  skip: !process.env.FFMPEG_PATH || !process.env.FFPROBE_PATH,
  timeout: 120_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'riflo-video-hlg-'));
  const source = join(directory, 'source.mp4');
  const clip = join(directory, 'clip.mp4');
  try {
    // 75% HLG grey is reference white: SDR shows it near white, an untonemapped render shows grey.
    await execute(process.env.FFMPEG_PATH!, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=0xBFBFBF:s=320x240:r=10:d=12', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
      '-vf', 'format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc', '-c:v', 'libx264', '-pix_fmt', 'yuv420p10le',
      '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', '-c:a', 'aac', '-shortest', source], { timeout: 60_000 });
    const render = createVideoRenderer({
      ffmpegPath: process.env.FFMPEG_PATH!, ffprobePath: process.env.FFPROBE_PATH!, readSource: () => createReadStream(source),
      storage: { uploadFile: async (_path, localPath) => { await writeFile(clip, await readFile(localPath)); }, remove: async () => {} },
    });
    const claim = { project: { sourceLimits: { maxSourceSeconds: 60, maxSourceBytes: 20_000_000 }, uid: 'alice', id: 'hlg', storagePath: 'source', source: { durationSeconds: 12 } }, slot: { id: 'clip' }, attempt: 1 } as GenerationClaim;
    await render(plan, claim, transcript, new AbortController().signal);
    const { stdout } = await execute(process.env.FFPROBE_PATH!, ['-v', 'error', '-select_streams', 'V:0', '-show_entries', 'stream=color_transfer', '-of', 'csv=p=0', clip]);
    assert.equal(stdout.trim(), 'bt709');
    const frame = join(directory, 'frame.png');
    await execute(process.env.FFMPEG_PATH!, ['-nostdin', '-v', 'error', '-ss', '1', '-i', clip, '-frames:v', '1', frame]);
    const [grey] = await sharp(frame).extract({ left: 540, top: 960, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    assert.ok(grey! > 230, `Expected near-white SDR, got ${grey}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('stitched clips preserve selected picture and audio order while excluding the gaps', {
  skip: !process.env.FFMPEG_PATH || !process.env.FFPROBE_PATH,
  timeout: 120_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'riflo-stitch-test-'));
  const source = join(directory, 'source.mp4');
  const output = join(directory, 'stitched.mp4');
  const selected = {
    status: 'ok' as const,
    segments: [{ startSeconds: 0.125, endSeconds: 3.835 }, { startSeconds: 6.125, endSeconds: 9.835 }, { startSeconds: 12.125, endSeconds: 15.835 }],
  };
  const words = selected.segments.flatMap((segment) => [
    { text: 'Start', start: segment.startSeconds, end: segment.startSeconds + 1 },
    { text: 'end.', start: segment.endSeconds - 1, end: segment.endSeconds },
  ]);
  const claim = { project: { sourceLimits: { maxSourceSeconds: 60, maxSourceBytes: 20_000_000 }, uid: 'alice', id: 'stitched', storagePath: 'source', source: { durationSeconds: 16 } }, slot: { id: 'clip' }, attempt: 1 } as GenerationClaim;
  const render = createVideoRenderer({
    ffmpegPath: process.env.FFMPEG_PATH!, ffprobePath: process.env.FFPROBE_PATH!,
    readSource: () => createReadStream(source),
    storage: { uploadFile: async (_path, localPath) => { await writeFile(output, await readFile(localPath)); }, remove: async () => {} },
  });
  try {
    // Yellow/110 Hz gaps must disappear between the red/440, green/660 and blue/880 excerpts.
    await execute(process.env.FFMPEG_PATH!, [
      '-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
      "color=c=yellow:s=320x240:r=10:d=16,drawbox=color=red:t=fill:enable='lt(t,4)',drawbox=color=green:t=fill:enable='gte(t,6)*lt(t,10)',drawbox=color=blue:t=fill:enable='gte(t,12)'",
      '-f', 'lavfi', '-i', "aevalsrc=sin(2*PI*if(lt(t\\,4)\\,440\\,if(between(t\\,6\\,10)\\,660\\,if(gte(t\\,12)\\,880\\,110)))*t):s=48000:d=16",
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', source,
    ], { timeout: 60_000 });
    // A hook-first plan plays the later blue line first, then red and green.
    const hookFirst = { ...selected, segments: [selected.segments[2]!, selected.segments[0]!, selected.segments[1]!] };
    for (const [plan, order] of [[selected, [[1, 0, 440], [5, 1, 660], [9, 2, 880]]], [hookFirst, [[1, 2, 880], [5, 0, 440], [9, 1, 660]]]] as Array<[typeof selected, Array<[number, 0 | 1 | 2, number]>]>) {
      const assets = await render(plan, claim, { text: 'Three complete source thoughts.', words }, new AbortController().signal);
      assert.ok(assets[0]!.durationSeconds! >= 11.13 - 0.1 && assets[0]!.durationSeconds! <= 11.13 + 0.9);
      for (const [time, channel, frequency] of order) {
        const frame = join(directory, `frame-${plan.segments[0]!.startSeconds}-${time}.png`);
        await execute(process.env.FFMPEG_PATH!, ['-nostdin', '-v', 'error', '-ss', String(time), '-i', output, '-frames:v', '1', frame]);
        const pixel = await sharp(frame).extract({ left: 360, top: 640, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
        assert.ok(pixel[channel]! > 100 && pixel.every((value, index) => index === channel || value < 30), `Wrong excerpt picture at ${time}s: ${pixel}`);
        const audio = await execute(process.env.FFMPEG_PATH!, ['-nostdin', '-v', 'error', '-ss', String(time), '-i', output, '-t', '0.5', '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'], { encoding: 'buffer', maxBuffer: 64 * 1024 });
        let crossings = 0;
        let amplitude = 0;
        for (let offset = 2; offset < audio.stdout.length; offset += 2) {
          const current = audio.stdout.readInt16LE(offset);
          const previous = audio.stdout.readInt16LE(offset - 2);
          if (previous <= 0 && current > 0) crossings++;
          amplitude += Math.abs(current);
        }
        assert.ok(Math.abs(crossings * 2 - frequency) < 10, `Wrong excerpt audio at ${time}s: ${crossings * 2}Hz`);
        assert.ok(amplitude / (audio.stdout.length / 2) > 500, 'Excerpt audio must not be silent.');
      }
      const probe = await execute(process.env.FFPROBE_PATH!, ['-v', 'error', '-show_entries', 'stream=codec_type,duration', '-of', 'json', output]);
      const streams = JSON.parse(probe.stdout).streams;
      assert.ok(Math.abs(Number(streams[0].duration) - Number(streams[1].duration)) <= 0.1, 'Audio and video stay synced across crossfaded joins');
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('punch-ins and eased zooms preserve every video frame and stay within one frame of audio through real ffmpeg', {
  skip: !process.env.FFMPEG_PATH || !process.env.FFPROBE_PATH,
  timeout: 180_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'riflo-punch-test-'));
  const source = join(directory, 'source.mp4');
  const output = join(directory, 'output.mp4');
  try {
    // Full-resolution source so the quality cap allows the punch-in.
    await execute(process.env.FFMPEG_PATH!, ['-v', 'error', '-loop', '1', '-framerate', '30', '-i', new URL('./fixtures/speaker.png', import.meta.url).pathname,
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12', '-vf', 'scale=1440:2560', '-t', '12', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', source]);
    let events: { type: string }[] = [];
    const render = createVideoRenderer({
      ffmpegPath: process.env.FFMPEG_PATH!, ffprobePath: process.env.FFPROBE_PATH!, readSource: () => createReadStream(source),
      onTimeline: (timeline) => { events = timeline.visualEvents; },
      storage: { uploadFile: async (_path, local) => { await writeFile(output, await readFile(local)); }, remove: async () => {} },
    });
    // Back-to-back words keep one segment; three moves are requested and all three land, the eased ones as per-frame zooms.
    const words = Array.from({ length: 6 }, (_, i) => ({ text: `Word${i}.`, start: i * 2, end: i * 2 + 2 }));
    await render({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 12 }],
      edit: { cuts: [], phrases: [], punchIns: (['punch', 'push', 'pull'] as const).map((move, i) => ({ from: 2 * i + 1, to: 2 * i + 1, move, scale: 1.2, curve: 'ease-in-out' as const })) } },
      { project: { sourceLimits: { maxSourceSeconds: 60, maxSourceBytes: 50_000_000 }, uid: 'alice', id: 'punch', storagePath: 'source', source: { durationSeconds: 12 } }, slot: { id: 'clip' }, attempt: 1, batch: { controls: { formats: { short_videos: { captions: false } } } } } as GenerationClaim,
      { text: words.map(word => word.text).join(' '), words, shots: [{ start: 0, end: 6, face: { cx: 0.45, cy: 0.4, width: 0.3, height: 0.2 } }, { start: 6, end: 8, face: null }, { start: 8, end: 12, face: { cx: 0.55, cy: 0.4, width: 0.3, height: 0.2 } }] }, new AbortController().signal);
    assert.deepEqual(events.map(event => event.type), ['zoom_in', 'zoom_out', 'zoom_out', 'zoom_in'], 'All three moves render; only visible jumps are events (a push starts gradually, a pull ends wide).');
    const { stdout } = await execute(process.env.FFPROBE_PATH!, ['-v', 'error', '-show_entries', 'stream=codec_type,duration,nb_frames', '-of', 'json', output]);
    const { streams } = JSON.parse(stdout) as { streams: Array<{ codec_type: string; duration: string; nb_frames: string }> };
    const video = streams.find(stream => stream.codec_type === 'video')!;
    const audio = streams.find(stream => stream.codec_type === 'audio')!;
    assert.ok(Math.abs(Number(video.duration) - Number(audio.duration)) <= 1 / shortVideoLimits.framesPerSecond,
      `Video ${video.duration}s and audio ${audio.duration}s must stay within one frame.`);
    assert.equal(Number(video.nb_frames), 12 * shortVideoLimits.framesPerSecond, 'Punch pieces must preserve every source frame.');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('split stretches live on the short\'s frame clock: joined across cuts, short gaps bridged, singles cut out, nothing under 2 s', () => {
  const every = Array.from({ length: 421 }, (_, i) => i);
  const run = (runs: Array<[number, number]>, singles: Array<[number, number]> = [], allowed = every) => splitStretches(runs.map(([startFrame, endFrame]) => ({ startFrame, endFrame })), allowed, singles, 420, 60).map(p => [p.startFrame, p.endFrame]);
  assert.deepEqual(run([[0, 297], [297, 339], [339, 420]]), [[0, 420]], 'a 1.4 s piece between cuts stays split');
  assert.deepEqual(run([[0, 150], [174, 420]]), [[0, 420]], 'a 0.8 s loss of the second face is bridged');
  assert.deepEqual(run([[0, 150], [240, 420]]), [[0, 150], [240, 420]], 'a 3 s single stays');
  assert.deepEqual(run([[30, 400]]), [[0, 420]], 'under 2 s at either end is bridged too');
  assert.deepEqual(run([[0, 150], [174, 420]], [[100, 200]]), [[0, 100], [200, 420]], 'a single mark in the gap keeps it single');
  assert.deepEqual(run([[0, 420]], [[100, 145]]), [[0, 420]], 'a single under 2 s is ignored');
  assert.deepEqual(run([[0, 420]], [[100, 190]]), [[0, 100], [190, 420]], 'a single across a tightened pause counts its whole length');
  assert.deepEqual(run([[0, 420]], [[30, 200]]), [[200, 420]], 'a split left under 2 s goes');
  assert.deepEqual(run([[0, 420]], [[100, 200]], [90, 210, 300]), [[0, 90], [210, 420]], 'with captions, a single widens to page edges');
  assert.deepEqual(run([[50, 420]], [], [100, 300]), [[100, 420]], 'a split narrows to page edges');
});

test('wide stretches keep only close-up frames outside splits, snapped inward to allowed edges, nothing under 2 s', () => {
  const run = (marks: Array<[number, number]>, runs: Array<[number, number]>, splits: Array<[number, number]> = [], allowed = Array.from({ length: 421 }, (_, i) => i)) =>
    wideStretches(marks, runs.map(([startFrame, endFrame]) => ({ startFrame, endFrame })), splits.map(([startFrame, endFrame]) => ({ startFrame, endFrame })), allowed, 420, 60).map(p => [p.startFrame, p.endFrame]);
  assert.deepEqual(run([[30, 300]], [[0, 150], [150, 420]]), [[29, 300]], 'joined across a camera change');
  assert.deepEqual(run([[30, 300]], [[0, 100], [200, 420]]), [[29, 100], [200, 300]], 'a shot without a small face stays full crop');
  assert.deepEqual(run([[30, 300]], [[0, 420]], [[100, 250]]), [[29, 100]], 'a split wins; the leftover under 2 s goes');
  assert.deepEqual(run([[30, 300]], [[0, 420]], [], [0, 50, 120, 290, 420]), [[50, 290]], 'narrows to page edges');
  assert.deepEqual(run([[30, 80]], [[0, 420]]), [], 'under 2 s goes');
  assert.deepEqual(run([[31, 195]], [[0, 420]], [], [30, 75, 120, 195]), [[30, 195]], 'a mark starting a frame after its page edge keeps that page');
  assert.deepEqual(run([[31, 195]], [[31, 420]], [], [30, 75, 120, 195]), [[75, 195]], 'but never before its close-up run');
  assert.deepEqual(wideCards(1920, 1080), { top: { x: 48, y: 150, width: 984, height: 554 }, close: { x: 48, y: 894, width: 984, height: 876 }, captionY: 711 });
  assert.deepEqual(run([[30, 150], [150, 300]], [[0, 420]]), [[29, 300]], 'touching pieces join, so there is no out-then-in');
  assert.deepEqual(run([[30, 150], [160, 300]], [[0, 420]]), [[29, 300]], 'a gap too short for an out and an in joins');
  assert.deepEqual(run([[30, 150], [160, 300]], [[0, 150], [160, 420]]), [[29, 150], [160, 300]], 'but not where no close-up frames the gap');
  assert.deepEqual(run([[30, 150], [160, 300]], [[0, 420]], [[152, 158]]), [[29, 150], [159, 300]], 'nor across a split');
  assert.deepEqual(run([[5, 200], [260, 415]], [[0, 420]]), [[0, 200], [259, 420]], 'a few frames short of either clip edge reach it');
});

test('the expand morph starts at the normal crop, ends at the cards, and the top card never crosses the close-up', async () => {
  const { faceCrop, splitCrop } = await import('../../src/generation/face.js');
  const source = { width: 1920, height: 1080 }, face = { cx: 0.6, cy: 0.35, width: 0.12, height: 0.25 }, cards = wideCards(1920, 1080);
  const close = splitCrop(1920, 1080, face, cards.close, false)!, normal = faceCrop(1920, 1080, { ...face, found: true });
  const start = wideMorph(source, face, close, cards, 0), end = wideMorph(source, face, close, cards, 1);
  assert.deepEqual(start.rect, { x: 0, y: 0, width: 1080, height: 1920 });
  assert.ok(start.radius === 0 && start.crop.height === 1080 && start.crop.y === 0 && Math.abs(start.crop.x - normal.x) <= 2 && Math.abs(start.crop.width - normal.width) <= 2, JSON.stringify([start.crop, normal]));
  assert.deepEqual([end.rect, end.radius, end.topY], [cards.close, 32, cards.top.y]);
  assert.ok(['x', 'y', 'width', 'height'].every(key => Math.abs(end.crop[key as 'x'] - close[key as 'x']) <= 1), JSON.stringify([end.crop, close]));
  for (let k = 0; k < morphFrames; k++) {
    const { rect, topY } = wideMorph(source, face, close, cards, morphEase((k + 1) / (morphFrames + 1)));
    assert.ok(topY + cards.top.height < rect.y, `frame ${k}`);
  }
});

test('the expand plays only after a normal frame and before one: never at the clip ends or beside a split', async () => {
  const pieces = (list: Array<[number, number]>) => list.map(([startFrame, endFrame]) => ({ startFrame, endFrame }));
  assert.deepEqual(wideTransitions(pieces([[0, 100], [200, 300], [400, 420]]), pieces([[300, 350]]), 420), [{ startFrame: 90, into: false }, { startFrame: 200, into: true }, { startFrame: 400, into: true }]);
  assert.deepEqual(wideTransitions(pieces([[100, 200]]), pieces([[50, 100], [200, 250]]), 420), []);
  // Punches keep clear of the morph: a stretch widens by a transition's length only on a side where one plays.
  const wides = pieces([[100, 200], [300, 420]]);
  assert.deepEqual(punchClear(wides, wideTransitions(wides, [], 420)), pieces([[90, 210], [290, 420]]));
  const { punchSchedule } = await import('../../src/generation/effects.js');
  const words = Array.from({ length: 14 }, (_, i) => ({ text: `Word${i}.`, start: i, end: i + 1 }));
  const transcript = { text: '', words, shots: [{ start: 0, end: 14, face: { cx: 0.5, cy: 0.4, width: 0.08, height: 0.15 } }] };
  const punched = (guards: Array<{ startFrame: number; endFrame: number }>) => punchSchedule({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 14 }], edit: { cuts: [], phrases: [], punchIns: [{ from: 2, to: 3, move: 'punch' as const, scale: 1.2, curve: 'ease-out' as const }] } }, transcript, [{ startSeconds: 0, endSeconds: 14 }], [0, 0], { width: 3840, height: 2160 }, guards)[0]!.map(p => p.endFrame);
  assert.deepEqual([punched(pieces([[120, 300]])), punched(punchClear(pieces([[120, 300]]), wideTransitions(pieces([[120, 300]]), [], 420)))], [[120], [110]], 'a punch ends a transition before the morph');
});

test('a wide mark on one speaker shows the whole frame above a close-up with captions in the gap', {
  skip: !process.env.FFMPEG_PATH || !process.env.FFPROBE_PATH,
  timeout: 300_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'riflo-wide-test-'));
  const speaker = new URL('./fixtures/speaker.png', import.meta.url).pathname;
  const source = join(directory, 'one.mp4'), output = join(directory, 'out.mp4');
  await execute(process.env.FFMPEG_PATH!, ['-v', 'error', '-loop', '1', '-framerate', '30', '-i', speaker, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
    '-filter_complex', '[0:v]scale=-2:1080,pad=1920:1080:(ow-iw)/2:(oh-ih)/2[v]', '-map', '[v]', '-map', '1:a', '-t', '12', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', source]);
  const words = Array.from({ length: 12 }, (_, i) => ({ text: `Word${i}.`, start: i, end: i + 1 }));
  const transcript = { text: words.map(word => word.text).join(' '), words, shots: [{ start: 0, end: 12, face: { cx: 0.5, cy: 0.42, width: 0.12, height: 0.22 } }] };
  const edit = { cuts: [], punchIns: [{ from: 5, to: 6, move: 'punch' as const, scale: 1.2, curve: 'ease-out' as const }], layouts: [{ from: 4, to: 8, layout: 'wide' as const }], captionStyle: 'line' as const, phrases: [{ from: 0, to: 3, keyword: 1 }, { from: 4, to: 8, keyword: 5 }, { from: 9, to: 11, keyword: 10 }] };
  let seen: ElementsInput | undefined;
  try {
    await createVideoRenderer({
      ffmpegPath: process.env.FFMPEG_PATH!, ffprobePath: process.env.FFPROBE_PATH!, readSource: () => assert.fail('the staged source is reused'),
      storage: { uploadFile: async (_path, local) => { await writeFile(output, await readFile(local)); }, remove: async () => {} },
      elements: { renderer: { stills: async () => [], check: () => [], measure: async () => [], render: async () => {} }, design: async input => { seen = input; return { composition: null, usage: [] }; } },
    })({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 12 }], edit },
      { project: { sourceLimits: { maxSourceSeconds: 60, maxSourceBytes: 50_000_000 }, uid: 'alice', id: 'wide', storagePath: 'source', source: { durationSeconds: 12 } }, slot: { id: 'clip' }, attempt: 1, batch: { controls: { formats: { short_videos: { captions: true } } } } } as GenerationClaim,
      transcript, new AbortController().signal, { localSource: source });
    const { stdout } = await execute(process.env.FFPROBE_PATH!, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', output]);
    assert.equal(stdout.trim(), '1080,1920');
    // 10 one-frame transition pieces expand in after 4 s and 10 collapse out before 9 s; the top card never overlaps the close-up.
    const morph = seen!.shots.filter(shot => Math.abs(shot.to - shot.from - 1 / 30) < 1e-6);
    assert.ok(morph.length === 20 && morph.filter(shot => shot.from < 6).every(shot => shot.from >= 4 - 0.1 && shot.to <= 4 + 11 / 30) && morph.filter(shot => shot.from > 6).every(shot => shot.from >= 9 - 11 / 30 && shot.to <= 9 + 0.1), JSON.stringify(morph));
    for (const shot of seen!.shots.filter(shot => shot.face2)) assert.ok(shot.face2!.y + shot.face2!.height <= shot.face!.y);
    const wide = seen!.shots.filter(shot => shot.face2 && !morph.includes(shot));
    assert.ok(wide.length && Math.abs(wide[0]!.from - 4 - 1 / 3) < 0.1 && Math.abs(wide.at(-1)!.to - 9 + 1 / 3) < 0.1, JSON.stringify(seen!.shots));
    for (const shot of wide) assert.ok(shot.face!.y >= 894 && shot.face2!.y >= 150 && shot.face2!.y + shot.face2!.height <= 704, 'close-up face in the lower card, whole-frame face in the top card');
    assert.ok(seen!.captionPages!.filter(page => page.box).every(page => page.box!.y === 711 && page.from >= 4 - 0.1) && seen!.captionPages!.some(page => page.box));
    assert.ok(seen!.shots.every(shot => shot.zoom === 1), 'no punch-in inside a wide stretch');
    // The darkened background shows at the corner, outside both cards.
    const frame = join(directory, 'frame.png');
    await execute(process.env.FFMPEG_PATH!, ['-nostdin', '-v', 'error', '-ss', '6', '-i', output, '-frames:v', '1', frame]);
    const grey = await sharp(frame).greyscale().raw().toBuffer();
    assert.ok(grey[10 * 1080 + 10]! < grey[400 * 1080 + 540]!, 'background darker than the top card');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('two people in frame split by default (across a camera change too) with captions on the seam; single layouts, one face, a lost second face and portrait keep the full crop', {
  skip: !process.env.FFMPEG_PATH || !process.env.FFPROBE_PATH,
  timeout: 600_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'riflo-split-test-'));
  const speaker = new URL('./fixtures/speaker.png', import.meta.url).pathname;
  const make = async (path: string, people: string, size = '1920:1080', height = 1080) => execute(process.env.FFMPEG_PATH!, ['-v', 'error', '-loop', '1', '-framerate', '30', '-i', speaker, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
    '-filter_complex', `[0:v]scale=-2:${height},${people},pad=${size}:(ow-iw)/2:(oh-ih)/2[v]`, '-map', '[v]', '-map', '1:a', '-t', '12', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path]);
  const two = join(directory, 'two.mp4'), one = join(directory, 'one.mp4');
  const words = Array.from({ length: 12 }, (_, i) => ({ text: `Word${i}.`, start: i, end: i + 1 }));
  const face = { cx: 0.34, cy: 0.42, width: 0.12, height: 0.22 };
  // The saved shot map says two people; render trusts only its own render-time detection.
  const transcript = { text: words.map(word => word.text).join(' '), words, shots: [{ start: 0, end: 12, face, face2: { ...face, cx: 0.66 } }] };
  const single = (from: number, to: number) => ({ from, to, layout: 'single' as const });
  let count = 0;
  const render = async (source: string, captions: boolean, layouts: Array<ReturnType<typeof single>> = [], segments = [{ startSeconds: 0, endSeconds: 12 }]) => {
    const output = join(directory, `out-${count++}.mp4`);
    let seen: ElementsInput | undefined;
    const edit = { cuts: [], punchIns: [], layouts, ...(captions ? { captionStyle: 'line' as const, phrases: [{ from: 0, to: 3, keyword: 1 }, { from: 4, to: 8, keyword: 5 }, { from: 9, to: 11, keyword: 10 }] } : { phrases: [] }) };
    await createVideoRenderer({
      ffmpegPath: process.env.FFMPEG_PATH!, ffprobePath: process.env.FFPROBE_PATH!, readSource: () => assert.fail('the staged source is reused'),
      storage: { uploadFile: async (_path, local) => { await writeFile(output, await readFile(local)); }, remove: async () => {} },
      elements: { renderer: { stills: async () => [], check: () => [], measure: async () => [], render: async () => {} }, design: async input => { seen = input; return { composition: null, usage: [] }; } },
    })({ status: 'ok', segments, edit },
      { project: { sourceLimits: { maxSourceSeconds: 60, maxSourceBytes: 50_000_000 }, uid: 'alice', id: 'split', storagePath: 'source', source: { durationSeconds: 12 } }, slot: { id: 'clip' }, attempt: 1, batch: { controls: { formats: { short_videos: { captions } } } } } as GenerationClaim,
      transcript, new AbortController().signal, { localSource: source });
    return { output, seen: seen! };
  };
  const grey = async (video: string, time: number) => {
    const frame = join(directory, `frame-${count++}.png`);
    await execute(process.env.FFMPEG_PATH!, ['-nostdin', '-v', 'error', '-ss', String(time), '-i', video, '-frames:v', '1', frame]);
    return sharp(frame).greyscale().raw().toBuffer();
  };
  const rows = (a: Buffer, b: Buffer, top: number, bottom: number) => { let sum = 0; for (let i = top * 1080; i < bottom * 1080; i++) sum += Math.abs(a[i]! - b[i]!); return sum; };
  const seam = async (video: string, time: number) => { const frame = await grey(video, time); return [20, 1060].every(x => [958, 959, 960, 961].every(y => frame[y * 1080 + x]! < 40)); };
  const span = (seen: ElementsInput) => { const split = seen.shots.filter(shot => shot.face2); return split.length ? [split[0]!.from, split.at(-1)!.to] : []; };
  const near = (actual: number[], expected: number[]) => actual.length === expected.length && actual.every((value, i) => Math.abs(value - expected[i]!) < 0.1);
  try {
    await make(two, 'split[a][b];[a][b]hstack');
    await make(one, 'null');
    const stills = await editFrames(two, [{ startSeconds: 0, endSeconds: 4 }, { startSeconds: 8, endSeconds: 12 }], directory, process.env.FFMPEG_PATH!, process.env.FFPROBE_PATH!, 4_000_000, new AbortController().signal);
    assert.deepEqual([stills.width, stills.height, stills.frames.map(frame => frame.seconds)], [1920, 1080, [1, 3, 9, 11]]);
    for (const frame of stills.frames) assert.equal((await sharp(frame.data).metadata()).width, 512);
    // No layouts from the edit: two detected people split the whole short.
    const whole = await render(two, true);
    const { stdout } = await execute(process.env.FFPROBE_PATH!, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', whole.output]);
    assert.equal(stdout.trim(), '1080,1920');
    assert.ok(whole.seen.shots.every(shot => shot.face2) && near(span(whole.seen), [0, 12]), JSON.stringify(whole.seen.shots));
    for (const shot of whole.seen.shots) assert.ok(shot.face && shot.face.y + shot.face.height <= 960 && shot.face2!.y >= 960, 'left face on top, right face below');
    assert.ok(whole.seen.captionPages!.every(page => page.box?.y === 872));
    assert.ok(await seam(whole.output, 1) && await seam(whole.output, 11));
    // A single layout shows one person; one under 2 s is ignored.
    const captioned = await render(two, true, [single(0, 3), single(9, 9)]);
    assert.ok(near(span(captioned.seen), [4, 12]), JSON.stringify(captioned.seen.shots));
    const seamPages = captioned.seen.captionPages!.filter(page => page.box);
    assert.ok(seamPages.length && seamPages.every(page => page.box!.y === 872 && page.from >= 4 - 0.1));
    const middle = await grey(captioned.output, 6);
    assert.ok(await seam(captioned.output, 6) && !await seam(captioned.output, 1));
    // Captions are the only difference from the same render without them: on the seam during the split, low otherwise.
    const plain = await render(two, false, [single(0, 3), single(9, 9)]);
    const [splitDiff, wideDiff] = [rows(middle, await grey(plain.output, 6), 872, 1048), rows(middle, await grey(plain.output, 6), 1264, 1440)];
    assert.ok(splitDiff > 3 * wideDiff, `captions on the seam during the split (${splitDiff} vs ${wideDiff})`);
    const early = await grey(captioned.output, 1), plainEarly = await grey(plain.output, 1);
    assert.ok(rows(early, plainEarly, 1264, 1440) > 3 * rows(early, plainEarly, 872, 1048), 'captions at their usual place outside the split');
    // A 1 s piece between two cuts stays inside the split.
    const cut = await render(two, false, [], [{ startSeconds: 0, endSeconds: 5 }, { startSeconds: 6, endSeconds: 7 }, { startSeconds: 8, endSeconds: 12 }]);
    assert.ok(cut.seen.shots.every(shot => shot.face2) && near(span(cut.seen), [0, 10]), JSON.stringify(cut.seen.shots));
    const solo = await render(one, false);
    assert.ok(!solo.seen.shots.some(shot => shot.face2), 'one detected face keeps the full crop');
    const leaves = join(directory, 'leaves.mp4');
    await make(leaves, "split[a][b];[a][b]hstack,drawbox=x=iw/2:y=0:w=iw/2:h=ih:color=black:t=fill:enable='gte(t,6)'");
    const partial = await render(leaves, false);
    assert.ok(near(span(partial.seen), [0, 6]), `the split ends where the second person leaves: ${JSON.stringify(partial.seen.shots)}`);
    // A camera change between two two-person shots stays one split, re-cropped per shot, and does not cut a caption page.
    const camera = join(directory, 'camera.mp4');
    await make(camera, "split[a][b];[a][b]hstack,eq=brightness=0.25:enable='gte(t,6)'");
    const changed = await render(camera, true);
    assert.ok(changed.seen.shots.length >= 2 && changed.seen.shots.every(shot => shot.face2) && near(span(changed.seen), [0, 12]), JSON.stringify(changed.seen.shots));
    assert.deepEqual(changed.seen.captionPages!.map(page => [page.from, page.to]), whole.seen.captionPages!.map(page => [page.from, page.to]));
    assert.ok(await seam(changed.output, 5.5) && await seam(changed.output, 6.5));
    const portrait = join(directory, 'portrait.mp4');
    await make(portrait, 'split[a][b];[a][b]hstack', '1080:1920', 900);
    const tall = await render(portrait, true, [single(0, 3)]);
    assert.ok(!tall.seen.shots.some(shot => shot.face2) && tall.seen.captionPages!.every(page => !page.box), 'a portrait source never splits');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('waveform cut snapping places cuts in silence valleys while respecting neighbor words and 90s cap', async () => {
  // Construct 0.133s (1067 samples @ 8kHz) where the quietest valley is around 0.10s.
  const samples = new Int16Array(1067).fill(12000);
  for (let i = 760; i < 860; i++) samples[i] = 20;
  const snapped = findQuietestOffset(samples, 8000, 2 / 30, 4 / 30, 'min');
  assert.ok(snapped >= 0.09 && snapped <= 0.11, `Expected snap near 0.10s valley, got ${snapped}`);

  const padded = await resolveCutSegments(
    { status: 'ok', segments: [{ startSeconds: 2, endSeconds: 12 }] },
    { text: 'Before. Inside. After.', words: [{ text: 'Before.', start: 0, end: 1.96 }, { text: 'Inside.', start: 2, end: 12 }, { text: 'After.', start: 12.5, end: 13 }] },
    15,
    async () => samples,
  );
  // Head is clamped at prevWordEnd (1.96), tail snaps into the quiet valley (~12.10).
  assert.ok(padded[0]!.startSeconds >= 1.96 && padded[0]!.startSeconds <= 2);
  assert.ok(padded[0]!.endSeconds >= 12.09 && padded[0]!.endSeconds <= 12.12);

  // Respect 90s max duration budget (zero extra padding when already 90s).
  const capped = await resolveCutSegments(
    { status: 'ok', segments: [{ startSeconds: 1, endSeconds: 91 }] },
    { text: 'Full ninety.', words: [{ text: 'Full', start: 1, end: 2 }, { text: 'ninety.', start: 90, end: 91 }] },
    100,
    async () => samples,
  );
  assert.equal(capped[0]!.startSeconds, 1);
  assert.equal(capped[0]!.endSeconds, 91);

  // A hook-first clip: the opening line and the earlier piece after it are not source neighbours, so both keep their pads.
  const hooked = await resolveCutSegments(
    { status: 'ok', segments: [{ startSeconds: 20, endSeconds: 30 }, { startSeconds: 2, endSeconds: 12 }] },
    { text: '', words: [{ text: 'Before.', start: 0, end: 1.8 }, { text: 'Inside.', start: 2, end: 12 }, { text: 'Gap.', start: 12.5, end: 13 }, { text: 'Hook.', start: 20, end: 30 }, { text: 'After.', start: 30.5, end: 31 }] },
    40,
    async () => samples,
  );
  assert.ok(hooked[0]!.endSeconds >= 30.09 && hooked[0]!.endSeconds <= 30.12);
  assert.ok(hooked[1]!.startSeconds >= 1.8 && hooked[1]!.startSeconds < 2);

  assert.equal(parseLoudnormStats('no json'), null);
  assert.equal(parseLoudnormStats('{"input_i":"-inf","input_tp":"-inf","input_lra":"0","input_thresh":"-70","target_offset":"0"}'), null);
  assert.deepEqual(parseLoudnormStats('prefix {"input_i":"-21.5","input_tp":"-10.2","input_lra":"4.1","input_thresh":"-31.5","target_offset":"0.1"}'), {
    inputI: -21.5, inputTp: -10.2, inputLra: 4.1, inputThresh: -31.5, targetOffset: 0.1,
  });
  const valid = { input_i: '-21.5', input_tp: '-10.2', input_lra: '4.1', input_thresh: '-31.5', target_offset: '0.1' };
  for (const outOfRange of [{ input_i: '0.5' }, { input_lra: '-1' }, { input_lra: '100' }, { input_tp: '-100' }, { input_tp: '100' }, { input_thresh: '-100' }, { input_thresh: '1' }, { target_offset: '-100' }, { target_offset: '100' }]) {
    assert.equal(parseLoudnormStats(JSON.stringify({ ...valid, ...outOfRange })), null, JSON.stringify(outOfRange));
  }
});

test('quietest offset ignores shortened tail windows', () => {
  // The truncated window at 160 looks quieter than any full 80-sample window only because it is short.
  const samples = new Int16Array(200).fill(12000).fill(0, 170);
  assert.equal(findQuietestOffset(samples, 8000, 0, 1), 120 / 8000);
});

test('tight gaps keep a frame of pad on silence instead of collapsing to 0ms', async () => {
  const [cut] = await resolveCutSegments(
    { status: 'ok', segments: [{ startSeconds: 2, endSeconds: 12 }] },
    { text: 'Before. Inside. After.', words: [{ text: 'Before.', start: 0, end: 1.95 }, { text: 'Inside.', start: 2, end: 12 }, { text: 'After.', start: 12.05, end: 13 }] },
    15,
    async (_start, duration) => new Int16Array(Math.round(duration * 8000)),
  );
  assert.ok(2 - cut!.startSeconds >= 1 / 30 - 1e-9 && cut!.startSeconds >= 1.95, `head ${cut!.startSeconds}`);
  assert.ok(cut!.endSeconds - 12 >= 1 / 30 - 1e-9 && cut!.endSeconds <= 12.05, `tail ${cut!.endSeconds}`);
});

test('the rendered frames keep the whole last word when the next cut word starts right after it', async () => {
  const silence = async (_start: number, duration: number) => new Int16Array(Math.round(duration * 8000));
  const shown = (cut: { startSeconds: number; endSeconds: number }) => cut.startSeconds + segmentFrameCount(cut) / 30;
  const [roomy] = await resolveCutSegments({ status: 'ok', segments: [{ startSeconds: 2, endSeconds: 12.01 }] },
    { text: 'Before. Inside. After.', words: [{ text: 'Before.', start: 0, end: 1.9 }, { text: 'Inside.', start: 2, end: 12.01 }, { text: 'After.', start: 12.01, end: 13 }] }, 15, silence);
  assert.ok(Math.abs(shown(roomy!) - 12.01) < 1e-6 && roomy!.startSeconds >= 1.9, `roomy ${roomy!.startSeconds}..${shown(roomy!)}`);
  const [tight] = await resolveCutSegments({ status: 'ok', segments: [{ startSeconds: 2, endSeconds: 12.01 }] },
    { text: 'Before. Inside. After.', words: [{ text: 'Before.', start: 0, end: 2 }, { text: 'Inside.', start: 2, end: 12.01 }, { text: 'After.', start: 12.01, end: 13 }] }, 15, silence);
  assert.equal(tight!.startSeconds, 2);
  assert.ok(shown(tight!) >= 12.01 - 1e-6 && shown(tight!) < 12.01 + 1 / 30, `tight end ${shown(tight!)}`);
  const [fileEnd] = await resolveCutSegments({ status: 'ok', segments: [{ startSeconds: 2, endSeconds: 12.01 }] },
    { text: 'Before. Inside.', words: [{ text: 'Before.', start: 0, end: 2 }, { text: 'Inside.', start: 2, end: 12.01 }] }, 12.01, silence);
  assert.ok(Math.abs(shown(fileEnd!) - 12.01) < 1e-6 && fileEnd!.startSeconds > 2 - 1 / 30, `file end ${fileEnd!.startSeconds}..${shown(fileEnd!)}`);
  const joined = await resolveCutSegments({ status: 'ok', segments: [{ startSeconds: 2, endSeconds: 7.01 }, { startSeconds: 7.02, endSeconds: 12 }] },
    { text: 'a b um c d', words: [{ text: 'a', start: 0, end: 2 }, { text: 'b', start: 2, end: 7.01 }, { text: 'um', start: 7.01, end: 7.02 }, { text: 'c', start: 7.02, end: 12 }, { text: 'd', start: 12, end: 13 }] }, 15, silence);
  assert.ok(shown(joined[0]!) >= 7.01 - 1e-6 && shown(joined[0]!) <= joined[1]!.startSeconds + 1e-9 && joined[1]!.startSeconds >= 7.02 - 1e-9, `join ${shown(joined[0]!)} ${joined[1]!.startSeconds}`);
});

test('a killed media process fails the render without retrying generation', async () => {
  const render = createVideoRenderer({
    ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe',
    readSource: () => { throw Object.assign(Error('Media process timed out.'), { killed: true }); },
    storage: { uploadFile: async () => assert.fail('Killed render cannot upload'), remove: async () => assert.fail('No upload started') },
  });
  const claim = { project: { sourceLimits: { maxSourceSeconds: 60, maxSourceBytes: 20_000_000 }, uid: 'alice', id: 'killed', storagePath: 'source', source: { durationSeconds: 12 } }, slot: { id: 'clip' }, attempt: 1 } as GenerationClaim;
  await assert.rejects(render(plan, claim, transcript, new AbortController().signal), { code: 'video_render_failed', retryable: false });
});

test('video renderer passes -format_whitelist and injected decodedMediaLimits on all untrusted source ffmpeg calls', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'riflo-video-whitelist-'));
  const fakeFfmpeg = join(directory, 'fake-ffmpeg');
  const fakeFfprobe = join(directory, 'fake-ffprobe');
  const callsFile = join(directory, 'ffmpeg-calls.jsonl');
  let timeline: import('../../src/generation/video.js').VideoTimeline | undefined;
  await writeFile(fakeFfmpeg, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + '\\n');
const out = args.at(-1);
if (out.endsWith('.pcm')) fs.writeFileSync(out, Buffer.alloc(1600));
else if (out.endsWith('.mp4')) fs.writeFileSync(out, Buffer.from('mp4-bytes'));
`, { mode: 0o755 });
  await writeFile(fakeFfprobe, `#!${process.execPath}
const duration = [...JSON.parse(require('node:fs').readFileSync(${JSON.stringify(callsFile)}, 'utf8').trim().split('\\n').at(-1)).join(';').matchAll(/trim=end_frame=(\\d+)/g)].reduce((sum, match) => sum + Number(match[1]), 0) / ${shortVideoLimits.framesPerSecond};
process.stdout.write(JSON.stringify({
  format: { duration: String(duration), format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
  streams: [
    { codec_type: 'video', codec_name: 'h264', width: process.argv.includes('-select_streams') ? 1440 : ${shortVideoLimits.width}, height: process.argv.includes('-select_streams') ? 2560 : ${shortVideoLimits.height} },
    { codec_type: 'audio', codec_name: 'aac' },
  ],
}));
`, { mode: 0o755 });
  try {
    const render = createVideoRenderer({
      onTimeline: value => { timeline = value; },
      ffmpegPath: fakeFfmpeg,
      ffprobePath: fakeFfprobe,
      readSource: () => Readable.from(Buffer.from('source-bytes')),
      storage: { uploadFile: async () => {}, remove: async () => {} },
      decodedMediaLimits: { maxPixels: 4000000 },
    });
    const claim = { project: { sourceLimits: { maxSourceSeconds: 60, maxSourceBytes: 20_000_000 }, uid: 'alice', id: 'whitelist', storagePath: 'source', source: { durationSeconds: 12 } }, slot: { id: 'clip' }, attempt: 1, batch: { controls: { formats: { short_videos: { captions: false } } } } } as GenerationClaim;
    await render({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 11 }] }, claim,
      { text: 'Two words.', words: [{ text: 'Two', start: 0, end: 5 }, { text: 'words.', start: 6, end: 11 }] }, new AbortController().signal);
    const invocations = (await readFile(callsFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
    // readPcm (head + tail), loudnorm-measure, and encode
    assert.ok(invocations.length >= 4, `Expected >= 4 ffmpeg calls, got ${invocations.length}`);
    for (const args of invocations) {
      const formatIndex = args.indexOf('-format_whitelist');
      const inputIndex = args.indexOf('-i');
      assert.ok(formatIndex >= 0 && formatIndex < inputIndex, `Missing -format_whitelist before -i: ${JSON.stringify(args)}`);
      assert.equal(args[formatIndex + 1], allowedSourceFormats);
    }
    const encodeArgs = invocations.at(-1)!;
    assert.equal(encodeArgs.filter(arg => arg === '-i').length, 2, 'Long pause splits the render into two inputs');
    assert.equal(invocations.filter(args => args.at(-1)!.endsWith('.mp4')).length, 1, 'One video encode');
    assert.equal(encodeArgs[encodeArgs.indexOf('-max_pixels') + 1], '4000000');
    const graph = encodeArgs[encodeArgs.indexOf('-filter_complex') + 1]!;
    const finishedPicture = '[video]scale=1080:1920:force_original_aspect_ratio=decrease:force_divisible_by=2,eq=contrast=1.05:saturation=1.08,vignette=angle=PI/10:dither=0,noise=alls=2:allf=t+u,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30';
    assert.ok(graph.includes(`${finishedPicture}[out]`), 'Finish follows concat/scale and precedes padding without captions');
    assert.ok(!graph.includes('overlay='), 'No text overlay without captions');
    assert.deepEqual(timeline!.visualEvents, []);
    assert.ok(!graph.includes('[zoom0]crop'));
    assert.ok(!graph.includes('scale2ref'), 'Bare joins do not punch in');
    const baseline = await resolveCutSegments({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 5 }, { startSeconds: 6, endSeconds: 11 }] },
      { text: 'Two words.', words: [{ text: 'Two', start: 0, end: 5 }, { text: 'words.', start: 6, end: 11 }] }, 12, async () => new Int16Array(800));
    const baselineFrames = baseline.map(segmentFrameCount);
    const actualFrames = [...graph.matchAll(/trim=end_frame=(\d+)/g)].map(match => Number(match[1]));
    assert.deepEqual(actualFrames, baselineFrames);
    assert.equal(actualFrames.reduce((a, b) => a + b, 0), baselineFrames.reduce((a, b) => a + b, 0));
    assert.ok(graph.includes('atrim=start=0.000000:duration='), 'Audio still begins at its original input offset');

    const words = [{ text: 'One', start: 0, end: 3 }, { text: 'two', start: 4, end: 7 }, { text: 'three', start: 8, end: 12 }];
    const controls = resolveGenerationControls({ formats: { short_videos: { captions: true } } }, { x_posts: 0, linkedin_posts: 0, short_videos: 1 }, { status: 'resolved', defaults: {} });
    await render({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 12 }],
      edit: { captionStyle: 'line', cuts: [], phrases: words.map((_, index) => ({ from: index, to: index, keyword: index })), punchIns: [] } }, { ...claim, batch: { controls } } as GenerationClaim,
      { text: 'Three words.', words }, new AbortController().signal);
    const threeArgs = JSON.parse((await readFile(callsFile, 'utf8')).trim().split('\n').at(-1)!) as string[];
    const threeGraph = threeArgs[threeArgs.indexOf('-filter_complex') + 1]!;
    assert.equal(threeArgs.filter(arg => arg === '-i').length, 4, 'Three source inputs plus captions only');
    assert.equal(threeGraph.split('overlay=').length - 1, 1, 'Captions are the only text overlay');
    assert.ok(threeGraph.includes(`${finishedPicture}[scaled]`));
    assert.ok(threeGraph.indexOf('[scaled][cap]overlay=') > threeGraph.indexOf(`${finishedPicture}[scaled]`), 'Captions overlay the finished, padded picture');
    for (const filter of ['eq=', 'vignette=', 'noise=']) assert.equal(threeGraph.split(filter).length - 1, 1, 'Finish runs once after concatenation');
    const resolved = await resolveCutSegments({ status: 'ok', segments: words.map(word => ({ startSeconds: word.start, endSeconds: word.end })) },
      { text: 'Three words.', words }, 12, async () => new Int16Array(800));
    const counts = resolved.map(segmentFrameCount);
    assert.deepEqual([...threeGraph.matchAll(/trim=end_frame=(\d+)/g)].map(match => Number(match[1])),
      counts);
    const seeks = threeArgs.flatMap((arg, index) => arg === '-ss' ? [Number(threeArgs[index + 1])] : []);
    const trims = [...threeGraph.matchAll(/atrim=start=([\d.]+):duration=([\d.]+)/g)];
    for (let index = 0; index < resolved.length; index++) {
      const lead = index > 0 ? shortVideoLimits.crossfadeSeconds / 2 : 0;
      const trail = index < 2 ? shortVideoLimits.crossfadeSeconds / 2 : 0;
      assert.ok(Math.abs(seeks[index]! + Number(trims[index]![1]) - (resolved[index]!.startSeconds - lead)) < 0.000002,
        'Earlier picture seeks preserve the original audio start');
      assert.ok(Math.abs(Number(trims[index]![2]) - (counts[index]! / shortVideoLimits.framesPerSecond + lead + trail)) < 0.000001,
        'Audio samples and crossfade durations retain their original ranges');
    }
    assert.equal(threeGraph.match(/acrossfade=/g)?.length, 2);
    assert.ok(timeline);
    assert.equal(timeline.firstFrame, 0);
    assert.equal(timeline.durationFrames, counts.reduce((a, b) => a + b, 0));
    assert.deepEqual(timeline.cuts.map(cut => [cut.frame, cut.change]),
      [[counts[0]!, 'cut'], [counts[0]! + counts[1]!, 'cut']]);
    assert.equal(timeline.audioSegments[1]!.startFrame, counts[0]);
    assert.equal(timeline.captionPages.length, 3);
    assert.deepEqual(timeline.captionPages.flatMap(page => page.keywords.map(keyword => keyword.wordIndex)), [0, 1, 2]);
    assert.ok(timeline.captionPages.every(page => page.keywords[0]!.startFrame === page.startFrame));
    assert.ok(timeline.captionPages.every(page => page.startFrame < timeline!.durationFrames));
    await render({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 12 }] }, { ...claim, batch: undefined } as unknown as GenerationClaim,
      { text: 'Three words.', words }, new AbortController().signal);
    const defaultArgs = JSON.parse((await readFile(callsFile, 'utf8')).trim().split('\n').at(-1)!) as string[];
    assert.ok(defaultArgs[defaultArgs.indexOf('-filter_complex') + 1]!.includes('overlay='), 'A claim without controls draws captions');

    const continuousWords = Array.from({ length: 6 }, (_, i) => ({ text: `Word${i}.`, start: i * 2, end: i * 2 + 2 }));
    const continuous: ShortVideoContent = { status: 'ok', segments: [{ startSeconds: 0, endSeconds: 12 }],
      edit: { captionStyle: 'line', cuts: [], phrases: continuousWords.map((_, i) => ({ from: i, to: i, keyword: i })), punchIns: [] } };
    const continuousTranscript = { text: 'Words', words: continuousWords };
    await render(continuous, { ...claim, batch: { controls } } as GenerationClaim, continuousTranscript, new AbortController().signal);
    const baselineTimeline = structuredClone(timeline!);
    const beforeArgs = JSON.parse((await readFile(callsFile, 'utf8')).trim().split('\n').at(-1)!) as string[];
    continuous.edit!.punchIns = [{ from: 1, to: 1, move: 'punch' as const, scale: 1.2, curve: 'ease-out' as const }];
    await render(continuous, { ...claim, batch: { controls } } as GenerationClaim, continuousTranscript, new AbortController().signal);
    const afterArgs = JSON.parse((await readFile(callsFile, 'utf8')).trim().split('\n').at(-1)!) as string[];
    const beforeGraph = beforeArgs[beforeArgs.indexOf('-filter_complex') + 1]!;
    const afterGraph = afterArgs[afterArgs.indexOf('-filter_complex') + 1]!;
    assert.equal(afterArgs.filter(arg => arg === '-ss').length, 1);
    assert.ok(!afterGraph.includes('crop=iw/1.20000000:ih/1.20000000'), 'Failed render shot pass disables punches');
    assert.deepEqual(afterGraph.match(/trim=end_frame=\d+/g), beforeGraph.match(/trim=end_frame=\d+/g));
    const audio = (graph: string) => graph.split(';').filter(filter => /\[0:a:0\]|\[a0\]/.test(filter));
    assert.deepEqual(audio(afterGraph), audio(beforeGraph));
    assert.deepEqual(timeline!.audioSegments, baselineTimeline.audioSegments);
    assert.deepEqual(timeline!.captionPages, baselineTimeline.captionPages);
    assert.equal(timeline!.durationFrames, baselineTimeline.durationFrames);
    assert.deepEqual(timeline!.cuts, []);
    assert.deepEqual(timeline!.visualEvents, []);
    await render(continuous, { ...claim, batch: { controls } } as GenerationClaim, { ...continuousTranscript, shots: [{ start: 0, end: 12, face: null }] }, new AbortController().signal);
    assert.deepEqual(timeline!.visualEvents, [], 'Renderer must reject requested punches on a card');
    assert.equal(timeline!.durationFrames, baselineTimeline.durationFrames);
    const unreadable = { ...continuousTranscript, words: continuousWords.map((word, i) => i === 2 ? { ...word, text: 'x'.repeat(201) } : word) };
    await render(continuous, { ...claim, batch: { controls } } as GenerationClaim, unreadable, new AbortController().signal);
    const uncaptioned = JSON.parse((await readFile(callsFile, 'utf8')).trim().split('\n').at(-1)!) as string[];
    assert.ok(!uncaptioned[uncaptioned.indexOf('-filter_complex') + 1]!.includes('overlay='), 'A caption failure renders the short without captions');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('render shots catch non-keyframe cuts and change crop on the first new camera frame at fractional fps', {
  skip: !process.env.FFMPEG_PATH || !process.env.FFPROBE_PATH, timeout: 180_000,
}, async () => {
  const { renderShots } = await import('../../src/generation/face.js');
  const directory = await mkdtemp(join(tmpdir(), 'riflo-exact-shots-'));
  try {
    const speaker = await sharp(new URL('./fixtures/speaker.png', import.meta.url).pathname).toBuffer();
    for (const [name, left, background, color] of [['a', 20, 'black', 'red'], ['b', 440, 'white', 'blue']] as const) {
      const marker = await sharp({ create: { width: 180, height: 40, channels: 3, background: color } }).png().toBuffer();
      await sharp({ create: { width: 640, height: 360, channels: 3, background } })
        .composite([{ input: speaker, left, top: 0 }, { input: marker, left, top: 320 }]).png().toFile(join(directory, `${name}.png`));
    }
    for (const rate of ['30000/1001', '24000/1001']) {
      const source = join(directory, 'source.mp4'), output = join(directory, 'output.mp4');
      const sourceFps = rate === '30000/1001' ? 30000 / 1001 : 24000 / 1001;
      const startSeconds = rate === '30000/1001' ? 0 : 0.2;
      const cut = 40 / sourceFps, boundary = Math.round((cut - startSeconds) * 30);
      await execute(process.env.FFMPEG_PATH!, ['-v', 'error', '-y', '-loop', '1', '-framerate', rate, '-i', join(directory, 'a.png'),
        '-loop', '1', '-framerate', rate, '-i', join(directory, 'b.png'), '-f', 'lavfi', '-i', 'sine=duration=12',
        '-filter_complex', '[0:v]trim=end_frame=40,setpts=PTS-STARTPTS[a];[1:v]trim=duration=12,setpts=PTS-STARTPTS[b];[a][b]concat=n=2:v=1:a=0[v]',
        '-map', '[v]', '-map', '2:a', '-t', '12', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '300', '-sc_threshold', '0', '-c:a', 'aac', source]);
      const probe = await execute(process.env.FFPROBE_PATH!, ['-v', 'error', '-select_streams', 'v', '-show_frames', '-show_entries', 'frame=key_frame,best_effort_timestamp_time', '-of', 'json', source]);
      const sourceFrames = JSON.parse(probe.stdout).frames;
      assert.equal(sourceFrames[40].key_frame, 0, 'The hard cut is not a keyframe');
      assert.ok(Math.abs(Number(sourceFrames[40].best_effort_timestamp_time) - cut) < 0.00001);
      const shots = await renderShots(source, [{ startSeconds: 0.2, endSeconds: 12 }], directory, process.env.FFMPEG_PATH!, 4000000, new AbortController().signal);
      assert.equal(shots?.length, 2);
      assert.ok(Math.abs(shots![1]!.start - cut) < 1 / sourceFps, 'Seek-relative times become source seconds');
      assert.ok(shots![0]!.face!.cx < 0.3 && shots![1]!.face!.cx > 0.7);
      const words = Array.from({ length: 6 }, (_, i) => ({ text: 'Words.', start: i === 0 ? startSeconds : i * 2, end: i * 2 + 2 }));
      const controls = resolveGenerationControls({ sourceWindow: { startSeconds, endSeconds: 12 } }, { x_posts: 0, linkedin_posts: 0, short_videos: 1 }, { status: 'resolved', defaults: {} });
      const render = createVideoRenderer({ ffmpegPath: process.env.FFMPEG_PATH!, ffprobePath: process.env.FFPROBE_PATH!,
        readSource: () => createReadStream(source), storage: { uploadFile: async (_, local) => { await writeFile(output, await readFile(local)); }, remove: async () => {} } });
      await render({ status: 'ok', segments: [{ startSeconds, endSeconds: 12 }] },
        { batch: { controls }, project: { sourceLimits: { maxSourceSeconds: 60, maxSourceBytes: 50000000 }, uid: 'alice', id: 'fractional', storagePath: 'source', source: { durationSeconds: 12 } }, slot: { id: 'clip' }, attempt: 1 } as GenerationClaim,
        { text: '', words, shots: [{ start: 0, end: 12, face: { cx: 0.1, cy: 0.4, width: 0.1, height: 0.2 } }] }, new AbortController().signal);
      const raw = await execute(process.env.FFMPEG_PATH!, ['-v', 'error', '-i', output, '-vf', `select='between(n,${boundary - 1},${boundary + 1})',crop=2:2:540:1800`, '-fps_mode', 'passthrough', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { encoding: 'buffer' });
      assert.equal(raw.stdout.length, 36);
      for (let i = 0; i < 3; i++) {
        const pixel = raw.stdout.subarray(i * 12, i * 12 + 3), channel = i === 0 ? 0 : 2;
        assert.ok(pixel[channel]! > 100 && pixel[(channel + 1) % 3]! < 50, `${rate} frame ${boundary - 1 + i}: ${pixel.toString('hex')}`);
      }
    }
    assert.equal(await renderShots('missing', [{ startSeconds: 0, endSeconds: 1 }], directory, process.env.FFMPEG_PATH!, 4000000, new AbortController().signal), undefined);
    await assert.rejects(renderShots('missing', [{ startSeconds: 0, endSeconds: 1 }], directory, process.env.FFMPEG_PATH!, 4000000, AbortSignal.abort()));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
