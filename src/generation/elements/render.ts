import { copyFile, link, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { basename, join } from 'node:path';
import { collectFontFamilyCustomProperties, GENERIC_FAMILIES, iterateFontFamilyDeclarations, normalizeSystemFontPrimaryFamilies, resolveFontFamilyDeclarationFamilies } from '@hyperframes/core/fonts/embed';
import type { RenderConfigInput } from '@hyperframes/producer';
import sharp from 'sharp';
import { runMediaTool } from '../../shared/media-tool.js';
import { shortVideoLimits } from '../config.js';
import { facesIn } from '../face.js';
import { soundFile, sounds } from './sounds.js';
import type { Box, Composition, ElementsInput, ElementsRenderer } from './types.js';

const fps = shortVideoLimits.framesPerSecond;
const gsapPath = createRequire(import.meta.url).resolve('gsap/dist/gsap.min.js');
const encode = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-maxrate', '8M', '-bufsize', '16M', '-movflags', '+faststart', '-map_metadata', '-1', '-map_chapters', '-1'];

// Upstream proxy for the compiler's downloads and the browser's requests that refuses everything, so pages reach only their own files.
let denyAllProxy: Promise<string> | undefined;
const startDenyAllProxy = () => denyAllProxy ??= new Promise(resolve => {
  const server = createServer((_request, response) => response.writeHead(403, { connection: 'close' }).end());
  server.on('connect', (_request, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
  server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)).unref();
});

// Layout measurement: frames sampled per second. Near-solid pixels (alpha >= solidAlpha) count as cover.
// Darkening of half or more (alpha >= dimAlpha) turns the captions grey. On the face, a translucent layer from dimFaceAlpha up to solid is a dim; it must hold dimSpanSeconds, so fades pass.
const measureFps = 4, minSpanSeconds = 0.5, dimSpanSeconds = 1, solidAlpha = 217, dimAlpha = 128, dimFaceAlpha = 64;
const maxFaceCover = 0.25, maxEyeCover = 0.1, maxCaptionCover = 0.1, maxDim = 0.25, minTakeover = 0.5;
const wholeFrame = { x: 0, y: 0, width: 1080, height: 1920 };
// The sound files peak at -20 dBFS RMS and the voice is normalized to -14 LUFS, so this puts effects about 10 dB under the voice.
const soundGain = -8;

/** ffmpeg inputs and the audio map for the short's audio (input audioInput) with the plan's sounds mixed under it; the sounds' inputs follow firstSoundInput. Without sounds the audio is copied. */
export function soundMix(plan: Composition['plan'], audioInput: number, firstSoundInput: number) {
  const cues = plan.sounds ?? [];
  if (!cues.length) return { inputs: [], args: ['-map', `${audioInput}:a:0`, '-c:a', 'copy'] };
  const stereo = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo';
  const chains = cues.map((cue, index) => {
    // The loudest point lands on atSeconds; a sound whose lead-in would start before 0 is cut to fit.
    const start = cue.atSeconds - sounds[cue.sound].peak;
    const place = start >= 0 ? `adelay=${Math.round(start * 1000)}:all=1` : `atrim=start=${(-start).toFixed(3)},asetpts=PTS-STARTPTS`;
    return `[${firstSoundInput + index}:a]${stereo},volume=${soundGain}dB,${place}[s${index}]`;
  });
  // normalize=0 leaves the voice untouched; the limiter keeps a sound on a loud word from clipping.
  const filter = [`[${audioInput}:a:0]${stereo}[voice]`, ...chains, `[voice]${cues.map((_, index) => `[s${index}]`).join('')}amix=inputs=${cues.length + 1}:duration=first:normalize=0,alimiter=limit=0.891:level=false[a]`].join(';');
  return { inputs: cues.flatMap(cue => ['-i', soundFile(cue.sound)]), filter, args: ['-map', '[a]', '-c:a', 'aac', '-b:a', '192k', '-ac', '2'] };
}

/** Share of a box whose overlay pixels are near-solid; overlay is raw 1080-wide RGBA. */
function cover(overlay: Buffer, box: Box, minAlpha = solidAlpha) {
  const x0 = Math.max(0, Math.round(box.x)), y0 = Math.max(0, Math.round(box.y));
  const x1 = Math.min(1080, Math.round(box.x + box.width)), y1 = Math.min(1920, Math.round(box.y + box.height));
  let covered = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (overlay[(y * 1080 + x) * 4 + 3]! >= minAlpha) covered++;
  return x1 > x0 && y1 > y0 ? covered / ((x1 - x0) * (y1 - y0)) : 0;
}

/** Runs of flagged frames at least minSpanSeconds long, as "from-to s: message". */
function spans(flags: Array<number | false>, duration: number, message: (worst: number) => string, minSeconds = minSpanSeconds) {
  const found: string[] = [];
  for (let start = 0; start < flags.length; start++) {
    if (flags[start] === false) continue;
    let end = start, worst = 0;
    while (end < flags.length && flags[end] !== false) worst = Math.max(worst, flags[end++] as number);
    if ((end - start) / measureFps >= minSeconds) found.push(`${(start / measureFps).toFixed(1)}-${Math.min(end / measureFps, duration).toFixed(1)}s: ${message(worst)}`);
    start = end;
  }
  return found;
}

const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:">`;

/** Two fromTo tweens on one target and property: the later one renders its from state at load, before the first tween starts. */
function repeatedFromTo(html: string) {
  const seen = new Set<string>(), repeated = new Set<string>();
  // Only quoted selectors: a variable target may name a different element each time.
  for (const [, , target, from] of html.matchAll(/\.fromTo\(\s*(["'])([^"']+)\1\s*,\s*\{([^}]*)\}/g))
    for (const [, property] of from!.matchAll(/([\w$]+)\s*:/g)) {
      const key = `${target} ${property}`;
      if (seen.has(key)) repeated.add(key); else seen.add(key);
    }
  return [...repeated].map(key => `second fromTo on ${key}; later changes to a property use gsap.to`);
}

const forbidden: Array<[RegExp, string]> = [
  [/immediateRender\s*:\s*false/, 'immediateRender:false is not needed: later changes to a property use gsap.to'],
  [/Math\.random/, 'Math.random is not deterministic; hardcode values'],
  // GSAP calls Math.random itself for these.
  [/["']random\(|from\s*:\s*["']random["']|utils\.(random|shuffle)\b/, 'random values, random stagger and shuffle are not deterministic; hardcode values and order'],
  [/\bDate\.now|new Date\b/, 'Date is not seek-safe; drive everything from the timeline'],
  [/\b(setTimeout|setInterval|requestAnimationFrame)\s*\(/, 'timers and requestAnimationFrame are not seek-safe; use the timeline'],
  [/\bonUpdate\b/, 'onUpdate callbacks are not seek-safe; every visual must be a pure function of time'],
  [/\.play\s*\(|\bcurrentTime\b/, 'media play()/currentTime is controlled by the renderer; remove it'],
  [/(?:\/|\\\/|\\0*2f\s?|\\u002f|\\x2f|&#0*47;?|&#x0*2f;?|&sol;){2}[\w[%\\&-]/i, 'remote URL found; only local files are allowed'],
  [/<script\b[^>]*\bsrc\s*=\s*(?!["']?gsap\.min\.js["'\s>])/i, 'only <script src="gsap.min.js"> may be loaded'],
  [/[\u2013\u2014\u2018\u2019\u201C\u201D\u2026\u2190-\u21FF]/, 'typographic character (em/en dash, curly quote, ellipsis or arrow); use plain ASCII'],
];

const cssWideKeywords = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer']);
const familyKey = (family: string) => family.trim().replace(/^['"]|['"]$/g, '').trim().toLowerCase();

/** Port of the compiler's unexported extractExistingFontFaces (@hyperframes/core fonts/deterministicFonts): after each match it skips to the next "}". */
function declaredFontFaces(html: string) {
  const families = new Set<string>();
  const opening = /@font-face\s*\{/gi, family = /font-family\s*:/gi;
  while (opening.exec(html)) {
    family.lastIndex = opening.lastIndex;
    let declaration = family.exec(html);
    while (declaration && html[family.lastIndex] === ';') declaration = family.exec(html);
    if (!declaration) break;
    const semicolon = html.indexOf(';', family.lastIndex);
    if (semicolon < 0) break;
    const end = html.indexOf('}', semicolon + 1);
    if (end < 0) break;
    const name = familyKey(html.slice(family.lastIndex, semicolon));
    if (name) families.add(name);
    opening.lastIndex = end + 1;
  }
  return families;
}

/** Families the compiler's font step would download: named in a style but not declared by an @font-face in the page. Mirrors its own reading, generic-first lists included (it puts Inter in front of those). */
function undeclaredFonts(html: string) {
  const declared = declaredFontFaces(html);
  const normalized = normalizeSystemFontPrimaryFamilies(html);
  const properties = collectFontFamilyCustomProperties(normalized);
  const undeclared = new Set<string>();
  for (const { declaration } of iterateFontFamilyDeclarations(normalized))
    for (const family of resolveFontFamilyDeclarationFamilies(declaration, properties)) {
      const key = family.toLowerCase();
      if (key && !key.startsWith('var(') && !GENERIC_FAMILIES.has(key) && !cssWideKeywords.has(key) && !declared.has(key)) undeclared.add(family);
    }
  return [...undeclared].map(family => `font family "${family}" has no @font-face in the page, so it would be downloaded; use only the declared families and start every font-family list with one (a list starting with a generic family gets "Inter" put first)`);
}

export function createElementsRenderer({ ffmpegPath, ffprobePath, headlessShellPath }: { ffmpegPath: string; ffprobePath: string; headlessShellPath: string }): ElementsRenderer {
  // ponytail: process-wide env, so concurrent jobs share the last directory's caches; fine while one render runs per worker.
  const producer = async (input: ElementsInput) => {
    Object.assign(process.env, {
      PRODUCER_HEADLESS_SHELL_PATH: headlessShellPath, PRODUCER_RESTRICT_PAGE_NETWORK: 'true', HYPERFRAMES_CAPTURE_PROXY: await startDenyAllProxy(), HYPERFRAMES_CHROME_SANDBOX: '1',
      HYPERFRAMES_FFMPEG_PATH: ffmpegPath, HYPERFRAMES_FFPROBE_PATH: ffprobePath,
      HYPERFRAMES_CACHE_DIR: join(input.directory, 'hf-cache'), HYPERFRAMES_EXTRACT_CACHE_DIR: join(input.directory, 'hf-extract'), HYPERFRAMES_FONT_CACHE_DIR: join(input.directory, 'hf-fonts'),
    });
    return import('@hyperframes/producer');
  };

  const run = async (input: ElementsInput, dir: string, output: string, format: 'webm' | 'mp4' | 'png-sequence', config: Partial<RenderConfigInput> = {}) => {
    const { createRenderJob, executeRenderJob } = await producer(input);
    // Static-frame dedup verification costs ~2.5 s per launch and saves nothing on a one-frame still.
    process.env.HF_STATIC_DEDUP = config.range ? 'false' : 'true';
    const job = createRenderJob({ fps: { num: fps, den: 1 }, quality: 'high', format, entryFile: 'composition.html', strictness: 'strict', ...config });
    await executeRenderJob(job, dir, output, undefined, input.signal);
    if (job.status !== 'complete') throw new Error(`Graphics render ${job.status}: ${JSON.stringify(job.error ?? null)}`);
  };

  const prepare = async (composition: Composition, input: ElementsInput) => {
    const dir = await mkdtemp(join(input.directory, 'composition-'));
    await copyFile(gsapPath, join(dir, 'gsap.min.js'));
    for (const font of Object.values(input.fonts)) await copyFile(font.path, join(dir, basename(font.path)));
    if (composition.mode === 'full-frame') await link(input.shortPath, join(dir, 'short.mp4')).catch(() => copyFile(input.shortPath, join(dir, 'short.mp4')));
    const html = composition.mode === 'full-frame' ? composition.html.replaceAll('SHORT_VIDEO_SRC', 'short.mp4') : composition.html;
    await writeFile(join(dir, 'composition.html'), html.replace(/<head\b[^>]*>/i, head => head + csp));
    return dir;
  };

  const ffmpeg = (input: ElementsInput, args: string[]) => runMediaTool(ffmpegPath, ['-nostdin', '-v', 'error', '-y', ...args], { signal: input.signal, timeout: 180_000 });

  const check: ElementsRenderer['check'] = (composition, input) => {
    const { html } = composition;
    const problems = forbidden.filter(([pattern]) => pattern.test(html.replace(/xmlns(?::\w+)?\s*=\s*["'][^"']*["']/g, ''))).map(([, problem]) => problem);
    const id = /data-composition-id\s*=\s*["']([^"']+)["']/.exec(html)?.[1];
    if (!/<head\b/i.test(html)) problems.push('page needs a <head> element');
    if (!/data-width\s*=\s*["']1080["']/.test(html) || !/data-height\s*=\s*["']1920["']/.test(html)) problems.push('root element must declare data-width="1080" data-height="1920"');
    problems.push(...repeatedFromTo(html), ...undeclaredFonts(html));
    if (!id) problems.push('root element needs data-composition-id');
    else if (!new RegExp(`__timelines\\s*(?:\\.${id}\\b|\\[\\s*["']${id.replace(/[^\w-]/g, '\\$&')}["']\\s*\\])\\s*=`).test(html)) problems.push(`register the timeline as window.__timelines["${id}"]`);
    const root = /<[^>]*\sdata-composition-id\s*=[^>]*>/i.exec(html)?.[0] ?? '';
    const authored = /\sdata-duration\s*=\s*["']([^"']*)["']/i.exec(root) ?? /\sdata-composition-duration\s*=\s*["']([^"']*)["']/i.exec(root);
    const duration = Number(authored?.[1] || NaN);
    if (!(duration >= input.durationSeconds - 1 / fps && duration <= input.durationSeconds + 1 / fps)) problems.push(`root element must declare data-duration="${input.durationSeconds}", the short's full length`);
    if (composition.mode === 'full-frame' && !html.includes('SHORT_VIDEO_SRC')) problems.push('full-frame composition must show the short via SHORT_VIDEO_SRC');
    for (const cue of composition.plan.sounds ?? []) {
      if (!Object.hasOwn(sounds, cue?.sound)) problems.push(`plan sound ${cue?.sound} is not one of the listed sounds`);
      else if (!(cue.atSeconds >= 0 && cue.atSeconds <= input.durationSeconds)) problems.push(`plan sound ${cue.sound} at ${cue.atSeconds}s is outside 0-${input.durationSeconds}s`);
    }
    for (const element of composition.plan.elements)
      if (!(element.fromSeconds >= 0 && element.fromSeconds < element.toSeconds && element.toSeconds <= input.durationSeconds + 0.05)) problems.push(`plan element ${element.id} runs ${element.fromSeconds}-${element.toSeconds}s, outside 0-${input.durationSeconds}s`);
    return problems;
  };

  // Never execute a page that fails its checks: the compiler fetches remote assets before the browser's policy applies.
  const prepareChecked = (composition: Composition, input: ElementsInput) => {
    const problems = check(composition, input);
    if (problems.length) throw new Error(`Graphics page fails its checks: ${problems.join('; ')}`);
    return prepare(composition, input);
  };

  return {
    check,

    async measure(composition, input) {
      const overlayMode = composition.mode === 'overlay';
      const sample = async (shortPath: string) => {
        const dir = await prepareChecked(composition, { ...input, shortPath });
        const frames = join(dir, 'measure');
        await run(input, dir, frames, 'png-sequence', { fps: { num: measureFps, den: 1 } });
        return (await readdir(frames)).filter(name => name.endsWith('.png')).sort().map(name => join(frames, name));
      };
      // A full-frame page is opaque, so it is rendered with the short swapped for plain black, then plain white: where the short shows through, the pixel changes, and the change is its visibility.
      // A third clip lights only each caption page's box, so the burned-in captions are found wherever the page moves or scales the picture.
      const clip = async (name: string, color: string, boxes = '') => {
        const path = join(input.directory, `measure-${name}.mp4`);
        await ffmpeg(input, ['-f', 'lavfi', '-i', `color=${color}:s=1080x1920:r=${measureFps}:d=${input.durationSeconds}`, ...(boxes ? ['-vf', boxes] : []), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path]);
        return sample(path);
      };
      const lit = (input.captionPages ?? []).map(page => {
        const box = page.box ?? input.captionBox!;
        return `drawbox=x=${Math.round(box.x)}:y=${Math.round(box.y)}:w=${Math.round(box.width)}:h=${Math.round(box.height)}:color=white:t=fill:enable='between(t,${page.from},${page.to})'`;
      }).join(',');
      // A shot's box is its median face and the speaker can move within the shot, so the face seen in each sampled frame counts too.
      const [files, light, marked, seen] = await Promise.all([
        overlayMode ? sample(input.shortPath) : clip('black', 'black'),
        overlayMode ? [] : clip('white', 'white'),
        overlayMode || !input.captionBox || !lit ? [] : clip('captions', 'black', lit),
        facesIn(['-i', input.shortPath, '-vf', `fps=${measureFps},scale=320:320:force_original_aspect_ratio=decrease,showinfo`], join(input.directory, 'measure-faces.bgr'), ffmpegPath, Math.ceil(input.durationSeconds * measureFps) + 2, input.signal)
          .catch(() => { input.signal.throwIfAborted(); return []; }),
      ]);
      const face: Array<number | false> = [], dim: Array<number | false> = [], captions: Array<number | false> = [];
      for (const index of files.keys()) {
        const time = index / measureFps;
        let overlay: Buffer, shown = 0;
        if (overlayMode) overlay = await sharp(files[index]!).ensureAlpha().raw().toBuffer();
        else {
          const [dark, white, captioned] = await Promise.all([files[index], light[index], marked[index]].map(file => file ? sharp(file).removeAlpha().raw().toBuffer() : undefined));
          overlay = Buffer.alloc(1080 * 1920 * 4);
          for (let pixel = 0; pixel < 1080 * 1920; pixel++) {
            overlay[pixel * 4 + 3] = 255 - Math.max(0, white![pixel * 3]! - dark![pixel * 3]!);
            if (captioned && captioned[pixel * 3]! - dark![pixel * 3]! >= dimAlpha) shown++;
          }
        }
        const shot = input.shots.find(shot => time >= shot.from && time < shot.to);
        const frame = seen.find(frame => Math.abs(frame.time - time) < 0.5 / measureFps);
        const boxes = [shot?.face, shot?.face2, ...[frame?.face, frame?.face2].map(f => f && { x: (f.cx - f.width / 2) * 1080, y: (f.cy - f.height / 2) * 1920, width: f.width * 1080, height: f.height * 1920 })].filter(box => !!box);
        // The detector's box runs from the forehead to the chin; the eyes sit in this band, where even a small graphic hides the speaker.
        const eyes = boxes.map(box => ({ ...box, y: box.y + box.height * 0.25, height: box.height * 0.3 }));
        const onFace = Math.max(0, ...boxes.map(box => cover(overlay, box)));
        const onEyes = Math.max(0, ...eyes.map(box => cover(overlay, box)));
        // ponytail: full-frame pages may replace the picture with a solid panel, so only dims count there; face boxes are where the short has them, not where a moved picture puts them.
        // A takeover (graphics solid over most of the frame) may hide the face and the captions; the words are still heard.
        const takeover = cover(overlay, wholeFrame) > minTakeover;
        face.push(overlayMode && !takeover && (onFace > maxFaceCover || onEyes > maxEyeCover) && Math.max(onFace, onEyes));
        const translucent = (box: Box) => cover(overlay, box, dimFaceAlpha) - cover(overlay, box);
        const dimFace = Math.max(0, ...boxes.map(translucent)), dimEyes = Math.max(0, ...eyes.map(translucent));
        dim.push((dimFace > maxDim || dimEyes > maxDim) && Math.max(dimFace, dimEyes));
        const page = input.captionBox && input.captionPages?.find(page => time >= page.from && time < page.to);
        const box = page && (page.box ?? input.captionBox!);
        captions.push(!!box && !takeover && (overlayMode ? cover(overlay, box, dimAlpha) : 1 - shown / (box.width * box.height)) > maxCaptionCover && 1);
      }
      return [
        ...spans(face, input.durationSeconds, worst => `graphics cover up to ${Math.round(worst * 100)}% of the speaker's face or eye line; move or shrink them off the face`),
        ...spans(dim, input.durationSeconds, worst => `a translucent layer (shade, vignette, gradient or tint) darkens or washes up to ${Math.round(worst * 100)}% of the speaker's face or eye line; keep it off the face, or cover the picture fully with a solid panel`, dimSpanSeconds),
        ...spans(captions, input.durationSeconds, () => 'graphics or a heavy darkening layer cover the captions, or push them out of frame, outside a takeover of the whole frame; lighten it, keep the captions clear and in frame, or take over the frame'),
      ];
    },

    async stills(composition, input, times) {
      const dir = await prepareChecked(composition, input);
      // The short's video stream can end a frame or two before its audio; never seek past its last frame.
      const { stdout } = await runMediaTool(ffprobePath, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=duration', '-of', 'csv=p=0', input.shortPath], { signal: input.signal, timeout: 60_000 });
      const videoSeconds = Math.min(input.durationSeconds, Number(stdout.trim()) || input.durationSeconds);
      const last = Math.max(0, Math.ceil(videoSeconds * fps) - 1);
      const stills: string[] = [];
      for (const [index, time] of times.entries()) {
        const frame = Math.min(last, Math.max(0, Math.floor(time * fps)));
        const frames = join(dir, `frames-${index}`), still = join(dir, `still-${index}.png`);
        await run(input, dir, frames, 'png-sequence', { range: { startSeconds: frame / fps, endSeconds: (frame + 1) / fps }, workers: 1 });
        const png = join(frames, (await readdir(frames)).filter(name => name.endsWith('.png')).sort()[0] ?? 'missing.png');
        await ffmpeg(input, composition.mode === 'overlay'
          ? ['-ss', (frame / fps).toFixed(6), '-i', input.shortPath, '-i', png, '-filter_complex', '[0:v][1:v]overlay=0:0:format=auto,scale=540:-2', '-frames:v', '1', still]
          : ['-i', png, '-vf', 'scale=540:-2', '-frames:v', '1', still]);
        stills.push(still);
      }
      return stills;
    },

    async render(composition, input, outputPath) {
      const dir = await prepareChecked(composition, input);
      if (composition.mode === 'overlay') {
        // VP9 with alpha is far smaller than ProRes 4444; ffmpeg's native vp9 decoder drops alpha, so libvpx decodes it.
        const overlay = join(dir, 'overlay.webm');
        await run(input, dir, overlay, 'webm');
        const mix = soundMix(composition.plan, 0, 2);
        const video = '[0:v][1:v]overlay=0:0:format=auto:eof_action=pass:repeatlast=0[v]';
        await ffmpeg(input, ['-i', input.shortPath, '-c:v', 'libvpx-vp9', '-i', overlay, ...mix.inputs, '-filter_complex', mix.filter ? `${video};${mix.filter}` : video, '-map', '[v]', ...mix.args, ...encode, outputPath]);
      } else {
        // The producer encodes to the short's contract (the 'standard' preset is libx264 faster; veryfast is not offered), so only the audio is muxed in.
        const raw = join(dir, 'raw.mp4');
        await run(input, dir, raw, 'mp4', { quality: 'standard', crf: 23, maxBitrate: '8M', bufferSize: '16M', hdrMode: 'force-sdr' });
        const mix = soundMix(composition.plan, 1, 2);
        await ffmpeg(input, ['-i', raw, '-i', input.shortPath, ...mix.inputs, ...(mix.filter ? ['-filter_complex', mix.filter] : []), '-map', '0:v:0', '-c:v', 'copy', ...mix.args, '-shortest', '-movflags', '+faststart', '-map_metadata', '-1', '-map_chapters', '-1', outputPath]);
      }
    },
  };
}
