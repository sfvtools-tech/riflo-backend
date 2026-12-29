// ci: serial. Headless Chrome renders load every core; in the parallel batch they push other media tests past their timeout.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { injectDeterministicFontFaces, normalizeSystemFontPrimaryFamilies } from '@hyperframes/core/fonts/embed';
import sharp from 'sharp';
import { createElementsRenderer } from '../../src/generation/elements/render.js';
import type { Composition, ElementsInput } from '../../src/generation/elements/types.js';

const shell = process.env.PRODUCER_HEADLESS_SHELL_PATH;
// The producer wants absolute tool paths.
const which = (name: string) => shell ? execFileSync('which', [name], { encoding: 'utf8' }).trim() : name;
const ffmpegPath = process.env.FFMPEG_PATH ?? which('ffmpeg'), ffprobePath = process.env.FFPROBE_PATH ?? which('ffprobe');

const page = (mode: Composition['mode'], extra = '') => `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
@font-face{font-family:"Noto Sans";src:url("NotoSans-Bold.ttf");font-weight:700;font-style:normal}
#stage{position:relative;width:1080px;height:1920px;overflow:hidden}
#base{position:absolute;inset:0;width:1080px;height:1920px}
#tag{position:absolute;left:100px;top:300px;font:700 120px "Noto Sans",sans-serif;color:#000;background:#fff;padding:20px;opacity:0}
</style></head><body>
<div id="stage" data-composition-id="t" data-width="1080" data-height="1920" data-duration="2">
${mode === 'full-frame' ? '<video id="base" src="SHORT_VIDEO_SRC" muted playsinline data-start="0" data-duration="2" data-track-index="0" data-media-start="0"></video>' : ''}
<div id="tag">Hello${extra}</div></div>
<script src="gsap.min.js"></script>
<script>const tl=gsap.timeline({paused:true});tl.fromTo("#tag",{opacity:0,y:40},{opacity:1,y:0,duration:.4},.5);tl.set({},{},2);
window.__timelines=window.__timelines||{};window.__timelines["t"]=tl;</script></body></html>`;

const composition = (mode: Composition['mode'], html = page(mode)): Composition => ({ mode, html, plan: { elements: [{ id: 'tag', fromSeconds: .5, toSeconds: 2, treatment: 'kicker', why: 'test' }], skipped: '' } });
const input = (directory = '/unused', shortPath = '/unused.mp4'): ElementsInput => ({ shortPath, durationSeconds: 2, words: [], shots: [], brandVariables: {}, fonts: { 'Noto Sans': { path: new URL('../../src/generation/elements/fonts/NotoSans-Bold.ttf', import.meta.url).pathname, weight: 700, style: 'normal', metrics: { capHeight: 0.714, xHeight: 0.536, ascender: 1.069, descender: 0.293, averageWidth: 0.55 } } }, directory, signal: new AbortController().signal });
const renderer = createElementsRenderer({ ffmpegPath, ffprobePath, headlessShellPath: shell ?? '' });

test('check passes a seek-safe composition', () => {
  assert.deepEqual(renderer.check(composition('overlay'), input()), []);
  assert.deepEqual(renderer.check(composition('full-frame'), input()), []);
  assert.deepEqual(renderer.check(composition('overlay', page('overlay', '<svg xmlns="http://www.w3.org/2000/svg"></svg>')), input()), []);
});

test('check flags unsafe code, remote assets, typographic tells and bad timing', () => {
  const html = page('overlay');
  const flagged = (bad: string, expected: RegExp) => assert.ok(renderer.check(composition('overlay', html.replace('tl.set', `${bad};tl.set`)), input()).some(p => expected.test(p)), bad);
  flagged('gsap.to("#tag",{x:1,immediateRender:false})', /immediateRender/);
  flagged('const r=Math.random()', /Math\.random/);
  flagged('tl.to(".a", {x: "random(-20, 20)"})', /random values/);
  flagged('tl.to(".a", {y: 10, stagger: {each: 0.1, from: "random"}})', /random values/);
  flagged('const v = gsap.utils.shuffle([1, 2])', /random values/);
  flagged('const d=Date.now()', /Date/);
  flagged('setTimeout(()=>{},1)', /timers/);
  flagged('tl.to("#tag",{x:1,onUpdate(){}})', /onUpdate/);
  flagged('document.querySelector("video").play()', /play/);
  flagged('fetch("https://example.com/x.png")', /remote URL/);
  for (const url of ['//cdn.example/x.png', 'https:\\/\\/example.com', 'url(\\2f\\2f example.com)', 'https&#x2F;&#47;example.com', 'http://localhost:8080/x'])
    flagged(`const u='${url}'`, /remote URL/);
  flagged('const s="a \u2014 b"', /typographic/);
  flagged('const s="\u201Cq\u201D"', /typographic/);
  flagged('const s="go \u2192"', /typographic/);
  flagged('tl.fromTo("#tag",{opacity:1},{opacity:0,duration:.2},1.5)', /second fromTo on #tag opacity/);
  const check = (c: Composition) => renderer.check(c, input());
  assert.deepEqual(check(composition('overlay', html.replace('tl.set', 'tl.to("#tag",{opacity:0,duration:.2},1.5);tl.fromTo(".other",{opacity:0},{opacity:1});tl.set'))), []);
  assert.match(check(composition('overlay', html.replace('data-width="1080"', 'data-width="540"'))).join(), /data-width="1080"/);
  assert.match(check(composition('overlay', html.replace('<head>', ''))).join(), /<head>/);
  assert.match(check(composition('overlay', html.replace('<script src="gsap.min.js">', '<script src="other.js">'))).join(), /only <script/);
  assert.match(check(composition('overlay', html.replace('window.__timelines["t"]=tl', ''))).join(), /__timelines\["t"\]/);
  assert.match(check(composition('overlay', html.replace('__timelines["t"]', '__timelines["x"]'))).join(), /__timelines\["t"\]/);
  assert.deepEqual(check(composition('overlay', html.replace('__timelines["t"]', '__timelines.t'))), []);
  assert.match(check(composition('full-frame', html)).join(), /SHORT_VIDEO_SRC/);
  const late = composition('overlay'); late.plan.elements[0]!.toSeconds = 3;
  assert.match(check(late).join(), /outside 0-2s/);
  // A late element on a page that stops early: the graphics would end before the short does.
  const short = composition('overlay', html.replace('data-duration="2"', 'data-duration="1"')); short.plan.elements[0]!.fromSeconds = 1.5;
  assert.match(check(short).join(), /data-duration="2"/);
  assert.match(check(composition('overlay', html.replace(' data-duration="2"', ''))).join(), /data-duration="2"/);
  assert.deepEqual(check(composition('overlay', html.replace('data-duration="2"', 'data-duration="1.97"'))), []);
  assert.deepEqual(check(composition('overlay', html.replace('data-duration="2"', 'data-duration="2.03"'))), []);
  assert.match(check(composition('overlay', html.replace('data-duration="2"', 'data-duration="2.1"'))).join(), /data-duration="2"/);
});

test('check flags every font family the compiler would download, matching its font step', async () => {
  const html = page('overlay');
  const fetched = async (doc: string) => {
    const urls: string[] = [];
    await injectDeterministicFontFaces(normalizeSystemFontPrimaryFamilies(doc), { allowSystemFontCapture: false, logger: { info() {}, warn() {}, error() {} } as never, fetchImpl: (async (url: string) => { urls.push(String(url)); throw new Error('offline'); }) as typeof fetch });
    return urls;
  };
  const pages = {
    declared: html,
    varBrand: html.replace('<style>', '<style>:root{--brand-font:"Noto Sans", serif}').replace('"Noto Sans",sans-serif;', 'var(--brand-font);'),
    inherit: html.replace('<div id="tag">', '<div id="tag" style="font-family:inherit">'),
    undeclared: html.replace('"Noto Sans",sans-serif;', '"Noto Sans";}#base{font-family:Roboto,sans-serif;'),
    genericFirst: html.replace('"Noto Sans",sans-serif;', '"Noto Sans";font-family:sans-serif;'),
    inline: html.replace('<div id="tag">', '<div id="tag" style="font:12px Lobster">'),
    // The compiler skips to the next "}" after a face, so a face nested in another declares nothing.
    nested: html.replace('font-style:normal}', 'font-style:normal;@font-face{font-family:Roboto;}}').replace('"Noto Sans",sans-serif;', 'Roboto;'),
  };
  for (const name of ['declared', 'varBrand', 'inherit'] as const) {
    assert.deepEqual(renderer.check(composition('overlay', pages[name]), input()), [], name);
    assert.deepEqual(await fetched(pages[name]), [], name);
  }
  for (const [name, family] of [['undeclared', 'Roboto'], ['genericFirst', 'Inter'], ['inline', 'Lobster'], ['nested', 'Roboto']] as const) {
    assert.match(renderer.check(composition('overlay', pages[name]), input()).join(), new RegExp(`font family "${family}" has no @font-face`), name);
    assert.ok((await fetched(pages[name])).length > 0, `${name} would reach the network`);
  }
});

test('stills and render refuse a page that fails its checks before anything runs', async () => {
  const remote = composition('overlay', page('overlay', '<img src="https://example.com/x.png">'));
  await assert.rejects(renderer.stills(remote, input(), [0.5]), /fails its checks: remote URL/);
  await assert.rejects(renderer.render(remote, input(), '/unused/out.mp4'), /fails its checks: remote URL/);
});

test('a still at the very end works when the video stream ends before the audio', { skip: !shell, timeout: 120_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'elements-render-'));
  try {
    const short = join(directory, 'short.mp4');
    // 1.9 s of video under 2 s of audio, as an encoded short can end up.
    execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=1080x1920:r=30:d=1.9', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', short]);
    const [still] = await renderer.stills(composition('overlay'), input(directory, short), [1.99]);
    const { width, height } = await sharp(still!).metadata();
    assert.deepEqual([width, height], [540, 960]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('stills and final render for both modes', { skip: !shell, timeout: 300_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'elements-render-'));
  try {
    const short = join(directory, 'short.mp4');
    execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', short]);
    for (const mode of ['overlay', 'full-frame'] as const) {
      const started = Date.now();
      const stills = await renderer.stills(composition(mode), input(directory, short), [0.2, 1.5]);
      console.log(mode, 'stills', Date.now() - started, 'ms');
      assert.equal(stills.length, 2);
      for (const still of stills) {
        const { width, height } = await sharp(still).metadata();
        assert.deepEqual([width, height], [540, 960]);
      }
      // The white tag is hidden at 0.2 s and visible at 1.5 s; the test pattern shows underneath in both.
      const pixel = async (image: string | Buffer) => [...(await sharp(image).extract({ left: 55, top: 170, width: 1, height: 1 }).raw().toBuffer())];
      const [before, after] = [await pixel(stills[0]!), await pixel(stills[1]!)];
      assert.ok(after.slice(0, 3).every(v => v > 230), `tag visible ${after}`);
      assert.ok(before.slice(0, 3).some(v => v < 100), `tag hidden ${before}`);
      const base = (await sharp(stills[0]!).stats()).channels.slice(0, 3).map(c => c.stdev);
      assert.ok(base.every(sd => sd > 20), `short frame shows under the graphics ${base}`);

      const out = join(directory, `${mode}.mp4`), renderStarted = Date.now();
      // A sound in the plan sends the audio through the mix, which re-encodes it.
      const sounded = composition(mode);
      await renderer.render({ ...sounded, plan: { ...sounded.plan, sounds: [{ sound: 'ding', atSeconds: 1 }] } }, input(directory, short), out);
      console.log(mode, 'render', Date.now() - renderStarted, 'ms');
      const probe = JSON.parse(execFileSync(ffprobePath, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,pix_fmt,r_frame_rate', '-of', 'json', out], { encoding: 'utf8' }));
      assert.ok(Math.abs(Number(probe.format.duration) - 2) < 0.1, probe.format.duration);
      assert.ok(probe.streams.some((s: Record<string, unknown>) => s.codec_type === 'video' && s.codec_name === 'h264' && s.width === 1080 && s.height === 1920 && s.pix_fmt === 'yuv420p' && s.r_frame_rate === '30/1'));
      assert.ok(probe.streams.some((s: Record<string, unknown>) => s.codec_type === 'audio' && s.codec_name === 'aac'));
      // The overlay keeps its alpha through the composite: tag over the pattern late, pattern alone early.
      const frame = (time: number) => { const png = join(directory, `${mode}-${time}.png`); execFileSync(ffmpegPath, ['-v', 'error', '-y', '-ss', String(time), '-i', out, '-frames:v', '1', png]); return png; };
      const [early, late] = [await sharp(frame(0.2)).resize(540, 960).png().toBuffer(), await sharp(frame(1.5)).resize(540, 960).png().toBuffer()];
      assert.ok((await pixel(late)).slice(0, 3).every(v => v > 230), `rendered tag visible ${mode}`);
      assert.ok((await pixel(early)).slice(0, 3).some(v => v < 100), `rendered tag hidden ${mode}`);
      assert.ok((await sharp(early).stats()).channels.slice(0, 3).every(c => c.stdev > 20), `short shows under the rendered graphics ${mode}`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('measure flags solid graphics on the face and the captions, and a dim on both, in both modes', { skip: !shell, timeout: 300_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'elements-measure-'));
  try {
    const short = join(directory, 'short.mp4');
    execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=1080x1920:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', short]);
    // The tag sits at 100,300 and is fully shown from 0.9 s.
    const tag = { x: 100, y: 300, width: 300, height: 150 }, clear = { x: 100, y: 1500, width: 300, height: 150 };
    const measure = (html: string, box: typeof tag) => renderer.measure(composition('overlay', html), { ...input(directory, short), shots: [{ from: 0, to: 2, zoom: 1, face: box }], captionBox: box, captionPages: [{ from: 0, to: 2, text: 'hi' }] });
    const placed = await measure(page('overlay'), tag);
    assert.equal(placed.length, 2, placed.join('\n'));
    assert.match(placed[0]!, /^\d\.\d-2\.0s: graphics cover up to 100% of the speaker's face/);
    // No shot box: the face is found in the short's own frames, and a small tag on the eyes (about a tenth of the face) is flagged.
    const speaker = join(directory, 'speaker.mp4');
    execFileSync(ffmpegPath, ['-v', 'error', '-loop', '1', '-framerate', '30', '-t', '2', '-i', new URL('./fixtures/speaker.png', import.meta.url).pathname, '-vf', 'scale=1080:1920', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', speaker]);
    const onEyes = page('overlay').replace('left:100px;top:300px;font:700 120px', 'left:460px;top:740px;font:700 40px');
    assert.match((await renderer.measure(composition('overlay', onEyes), input(directory, speaker))).join('\n'), /speaker's face or eye line/);
    assert.deepEqual(await renderer.measure(composition('overlay', onEyes.replace('top:740px', 'top:1300px')), input(directory, speaker)), []);
    assert.match(placed[1]!, /graphics or a heavy darkening layer cover the captions/);
    assert.deepEqual(await measure(page('overlay'), clear), []);
    const dimmed = await measure(page('overlay').replace('background:#fff', 'background:rgba(0,0,0,.62)').replace('color:#000', 'color:transparent'), tag);
    assert.equal(dimmed.length, 2, dimmed.join('\n'));
    assert.match(dimmed[0]!, /translucent layer .* darkens or washes up to 100% of the speaker's face/);
    assert.match(dimmed[1]!, /heavy darkening layer cover the captions/);
    // On an opaque full-frame page the same tag hides the captions over the base video; a solid cover of the face is allowed there.
    const full = (box: typeof tag) => renderer.measure(composition('full-frame'), { ...input(directory, short), shots: [{ from: 0, to: 2, zoom: 1, face: box }], captionBox: box, captionPages: [{ from: 0, to: 2, text: 'hi' }] });
    assert.match((await full(tag)).join('\n'), /^\d\.\d-2\.0s: graphics or a heavy darkening layer cover the captions[^\n]*$/);
    assert.deepEqual(await full(clear), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// A layer over the whole picture and a panel, both above the base video; `css` styles them and the video.
const layered = (mode: Composition['mode'], css: string) => composition(mode, page(mode).replace('</style>', `#layer,#panel{position:absolute;left:0;width:1080px}${css}</style>`).replace('<div id="tag">', '<div id="layer"></div><div id="panel"></div><div id="tag">'));

test('measure flags a translucent dim on the face in both modes, but not an opaque full-frame panel', { skip: !shell, timeout: 300_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'elements-dim-'));
  try {
    const short = join(directory, 'short.mp4');
    execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=1080x1920:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', short]);
    const measure = (c: Composition) => renderer.measure(c, { ...input(directory, short), shots: [{ from: 0, to: 2, zoom: 1, face: { x: 340, y: 600, width: 400, height: 560 } }] });
    // The e-08b shade: a radial gradient that darkens the face by about half.
    const shade = '#layer{top:0;height:1920px;background:radial-gradient(ellipse 70% 55% at 50% 36%,rgba(0,0,0,.45) 0%,rgba(0,0,0,.8) 100%)}';
    for (const mode of ['overlay', 'full-frame'] as const)
      assert.match((await measure(layered(mode, shade))).join('\n'), /^0\.0-2\.0s: a translucent layer .* darkens or washes up to 100% of the speaker's face or eye line/, mode);
    assert.deepEqual(await measure(layered('full-frame', '#layer{top:0;height:1920px;background:#111827}')), []);
    assert.deepEqual(await measure(layered('overlay', '#layer{top:1300px;height:300px;background:rgba(0,0,0,.6)}')), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('measure follows the burned-in captions when a full-frame page moves the picture', { skip: !shell, timeout: 300_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'elements-moved-'));
  try {
    const short = join(directory, 'short.mp4');
    execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=1080x1920:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', short]);
    const measure = (css: string) => renderer.measure(layered('full-frame', css), { ...input(directory, short), captionBox: { x: 100, y: 1500, width: 600, height: 150 }, captionPages: [{ from: 0, to: 2, text: 'hi' }] });
    // The e-07b reframe: the picture lifts 160 px and a solid panel covers where the captions were.
    const lifted = '#base{transform:translateY(-160px)}#panel{top:1490px;height:430px;background:#111827}';
    assert.deepEqual(await measure(lifted), []);
    assert.match((await measure(lifted.replace('top:1490px', 'top:1300px'))).join('\n'), /cover the captions, or push them out of frame/);
    assert.match((await measure('#base{transform:translateY(400px)}')).join('\n'), /cover the captions, or push them out of frame/);
    // A takeover of the whole frame may hide the face and the captions, in both modes.
    for (const mode of ['overlay', 'full-frame'] as const)
      assert.deepEqual(await renderer.measure(layered(mode, '#layer{top:0;height:1920px;background:#111827}'), { ...input(directory, short), shots: [{ from: 0, to: 2, zoom: 1, face: { x: 340, y: 600, width: 400, height: 560 } }], captionBox: { x: 100, y: 1500, width: 600, height: 150 }, captionPages: [{ from: 0, to: 2, text: 'hi' }] }), [], mode);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the producer runs behind the refusing proxy, so a remote asset never leaves the machine', { skip: !shell, timeout: 120_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'elements-network-'));
  const ports: number[] = [];
  const onSocket = (message: unknown) => ports.push((message as { socket: { localPort: number } }).socket.localPort);
  subscribe('net.server.socket', onSocket);
  try {
    const short = join(directory, 'short.mp4');
    execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=1080x1920:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', short]);
    await renderer.stills(composition('overlay'), input(directory, short), [0.5]);
    const proxy = Number(new URL(process.env.HYPERFRAMES_CAPTURE_PROXY!).port);
    assert.ok(!ports.includes(proxy), 'a clean page makes no outside request');
    // Skip the renderer's checks and hand the producer a remote image directly: its compiler download must go to the proxy.
    const project = join(directory, 'remote');
    mkdirSync(project);
    copyFileSync(createRequire(import.meta.url).resolve('gsap/dist/gsap.min.js'), join(project, 'gsap.min.js'));
    writeFileSync(join(project, 'composition.html'), page('overlay', '<img src="https://example.com/x.png">'));
    const { createRenderJob, executeRenderJob } = await import('@hyperframes/producer');
    const job = createRenderJob({ fps: { num: 30, den: 1 }, quality: 'high', format: 'png-sequence', entryFile: 'composition.html', range: { startSeconds: 0, endSeconds: 1 / 30 }, workers: 1 });
    await executeRenderJob(job, project, join(project, 'frames')).catch(() => {});
    assert.ok(ports.includes(proxy), 'the remote download reached the refusing proxy');
  } finally {
    unsubscribe('net.server.socket', onSocket);
    rmSync(directory, { recursive: true, force: true });
  }
});
