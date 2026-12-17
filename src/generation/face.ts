import type { Shot } from './service.js';
import { workerEvent, safeWorkerCode } from '../worker-health.js';
import { readFile, open } from 'node:fs/promises';
import { join } from 'node:path';
import { allowedSourceFormats, runMediaTool } from '../shared/media-tool.js';
import { detect, unpackCascade, type Detection } from './face/pico.js';
import type { RenderSegment } from './captions.js';
export type Face = { found: boolean; cx: number; cy: number; width: number; height: number };
// One median face anchor per clip: no tracking, so the base crop never moves.
export const fallbackFace: Face = { found: false, cx: 0.5, cy: 0.42, width: 0.3, height: 0.2 };
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
export function faceCrop(width: number, height: number, face: Face) {
  const cropW = width / height > 9 / 16 + 0.02 ? Math.floor(height * 9 / 16 / 2) * 2 : width;
  return { width: cropW, height, x: Math.floor(clamp(face.cx * width - cropW / 2, 0, width - cropW) / 2) * 2, y: 0 };
}
export const bestFace = (detections: Detection[]) => detections.filter(d => d[3] >= 5).sort((a, b) => b[3] * b[2] - a[3] * a[2])[0];
function medianFace(faces: NonNullable<Shot['face']>[]) {
  const median = (key: keyof NonNullable<Shot['face']>) => { const values = faces.map(f => f[key]).sort((a, b) => a - b); const m = Math.floor(values.length / 2); return values.length % 2 ? values[m]! : (values[m - 1]! + values[m]!) / 2; };
  return { cx: median('cx'), cy: median('cy'), width: median('width'), height: median('height') };
}
let cascade: Promise<ReturnType<typeof unpackCascade>> | undefined;
export async function sampleFace(source: string, segments: RenderSegment[], directory: string, ffmpeg: string, ffprobe: string, maxPixels: number, signal: AbortSignal, dimensionsOnly = false) {
  let width = 1080, height = 1920, colorTransfer: unknown;
  try {
    const { stdout } = await runMediaTool(ffprobe, ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-select_streams', 'V:0', '-show_entries', 'stream=width,height,color_transfer:stream_tags=rotate:stream_side_data=rotation', '-of', 'json', source], { signal, timeout: 15_000 });
    const stream = JSON.parse(stdout).streams?.[0];
    if (!stream || !(stream.width > 0 && stream.height > 0) || stream.width * stream.height > maxPixels) throw Error('invalid source dimensions');
    width = stream.width; height = stream.height; colorTransfer = stream.color_transfer;
    const rotation = Number(stream.side_data_list?.find((s: { rotation?: number }) => s.rotation !== undefined)?.rotation ?? stream.tags?.rotate ?? 0);
    if (Math.abs(rotation) % 180 === 90) [width, height] = [height, width];
    if (dimensionsOnly) return { width, height, colorTransfer, face: fallbackFace };
    const classify = await (cascade ??= readFile(new URL('./face/facefinder', import.meta.url)).then(unpackCascade));
    const h = 360, w = Math.max(2, Math.round(width / height * h));
    const duration = segments.reduce((n, s) => n + s.endSeconds - s.startSeconds, 0), faces: Face[] = [];
    for (let i = 0; i < 7; i++) {
      signal.throwIfAborted();
      let t = duration * (i + 0.5) / 7, time = 0;
      for (const s of segments) { const d = s.endSeconds - s.startSeconds; if (t <= d) { time = s.startSeconds + t; break; } t -= d; }
      const path = join(directory, 'face.gray');
      await runMediaTool(ffmpeg, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', allowedSourceFormats, '-max_pixels', String(maxPixels), '-ss', time.toFixed(6), '-i', source, '-frames:v', '1', '-vf', `scale=${w}:${h}`, '-pix_fmt', 'gray', '-f', 'rawvideo', '-y', path], { signal, timeout: 15_000 });
      const pixels = await readFile(path);
      if (pixels.length !== w * h) continue;
      const best = bestFace(detect(pixels, w, h, classify));
      if (best) faces.push({ found: true, cx: best[1] / w, cy: best[0] / h, width: best[2] / w, height: best[2] / h });
    }
    if (faces.length) {
      return { width, height, colorTransfer, face: { found: true, ...medianFace(faces) } };
    }
  } catch (error) { if (signal.aborted) throw error; }
  return { width, height, colorTransfer, face: fallbackFace };
}

export const maxShots = 512;
type Faced = { time: number; face: Shot['face']; thumb: number[]; score?: number };
// Decodes gray frames at 320px and returns pico's best face per frame (null = no face).
async function facesIn(args: string[], path: string, ffmpeg: string, maxFrames: number, signal: AbortSignal, sceneScores = false): Promise<Faced[]> {
  const { stderr } = await runMediaTool(ffmpeg, ['-nostdin', '-v', 'info', ...args, '-map', '0:V:0', '-an', '-frames:v', String(maxFrames + 1), '-pix_fmt', 'gray', '-f', 'rawvideo', '-y', path], { signal, timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });
  const size = /\bs:(\d+)x(\d+)/.exec(stderr);
  if (!size) throw Error('missing frame size');
  const width = Number(size[1]), height = Number(size[2]), frameBytes = width * height;
  const times = [...stderr.matchAll(/\bn:\s*\d+.*?pts_time:([\d.e+\-]+)/g)].map(m => Number(m[1]));
  const scores = [...stderr.matchAll(/lavfi\.scene_score=([\d.e+\-]+)/g)].map(m => Number(m[1]));
  if (sceneScores && (scores.length !== times.length || scores.some(s => !Number.isFinite(s)))) throw Error('missing scene scores');
  if (!times.length || times.length > maxFrames) throw Error('frame limit');
  const classify = await (cascade ??= readFile(new URL('./face/facefinder', import.meta.url)).then(unpackCascade));
  const file = await open(path, 'r'), out: Faced[] = [];
  try {
    if ((await file.stat()).size !== times.length * frameBytes) throw Error('incomplete frames');
    const pixels = Buffer.alloc(frameBytes);
    for (const [index, time] of times.entries()) {
      signal.throwIfAborted();
      if (!Number.isFinite(time) || time < 0 || (index > 0 && time <= times[index - 1]!)) throw Error('invalid frame time');
      await file.read(pixels, 0, frameBytes, index * frameBytes);
      const best = bestFace(detect(pixels, width, height, classify));
      const thumb = Array.from({ length: 16 * 9 }, (_, k) => pixels[Math.floor(((k / 16 | 0) + 0.5) / 9 * height) * width + Math.floor((k % 16 + 0.5) / 16 * width)]!);
      out.push({ time, thumb, ...(sceneScores ? { score: scores[index]! } : {}), face: best ? { cx: best[1] / width, cy: best[0] / height, width: best[2] / width, height: best[2] / height } : null });
    }
  } finally { await file.close(); }
  return out;
}
export function merge(frames: Faced[], duration: number): Shot[] {
  const shots: Shot[] = [];
  for (const [index, { time, face }] of frames.entries()) {
    const previous = shots.at(-1);
    const same = previous && (face === null ? previous.face === null : previous.face && Math.abs(face.cx - previous.face.cx) <= 0.08 && Math.abs(face.width / previous.face.width - 1) <= 0.25);
    if (same) continue;
    if (previous) previous.end = time;
    shots.push({ start: index === 0 ? 0 : time, end: duration, face });
    if (shots.length > maxShots) throw Error('shot limit');
  }
  for (const shot of shots) {
    const faces = frames.filter(f => f.time >= shot.start && f.time < shot.end && f.face).map(f => f.face!);
    if (faces.length) shot.face = medianFace(faces);
  }
  return shots;
}
// ponytail: keyframes approximate cuts; frame-by-frame tracking is out of scope. pico misses some
// talking-head frames, so a no-face frame that looks like the speaker shots (same set: 16x9 grey
// thumbnail within ~8% mean difference) counts as the speaker, with the nearest detected face.
export async function detectShots(source: string, directory: string, ffmpeg: string, duration: number, maxPixels: number, signal: AbortSignal): Promise<Shot[] | undefined> {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  try {
    if (!(duration > 0)) throw Error('invalid duration');
    const input = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', allowedSourceFormats, '-max_pixels', String(maxPixels)];
    const scale = 'scale=320:320:force_original_aspect_ratio=decrease';
    const path = join(directory, 'shots.gray');
    // Drop non-key packets before decode (the VP9 decoder ignores -skip_frame), then thin to at most 2048 evenly spread keyframes.
    // Out-of-order frames pass the thinning so facesIn rejects them (open-GOP H.264 decodes keyframes backwards).
    const keys = (await facesIn([...input, '-bsf:v', 'noise=drop=not(key)', '-i', source, '-t', String(duration), '-vf', `select='isnan(prev_selected_t)+lte(t,prev_selected_t)+gte(t-prev_selected_t,${duration / 2046})',${scale},showinfo`, '-fps_mode', 'passthrough'], path, ffmpeg, 2048, bounded)).filter(f => f.time < duration);
    const faced = keys.filter(f => f.face);
    const reference = faced.length ? faced[0]!.thumb.map((_, k) => faced.reduce((n, f) => n + f.thumb[k]!, 0) / faced.length) : undefined;
    const fill = (frame: Faced) => {
      if (frame.face || !reference || frame.thumb.reduce((n, v, k) => n + Math.abs(v - reference[k]!), 0) / frame.thumb.length > 20) return frame;
      return { ...frame, face: faced.reduce((a, b) => Math.abs(b.time - frame.time) < Math.abs(a.time - frame.time) ? b : a).face };
    };
    // Encoders do not always put a keyframe where the speaker returns: re-check no-speaker stretches at 2 fps (bounded to 60 s of source in total).
    const frames: Faced[] = [];
    let budget = 60;
    for (const [i, key] of keys.map(fill).entries()) {
      frames.push(key);
      const span = (keys[i + 1]?.time ?? duration) - key.time;
      if (key.face || span < 0.75 || budget < span) continue;
      budget -= span;
      frames.push(...(await facesIn([...input, '-ss', key.time.toFixed(3), '-t', span.toFixed(3), '-i', source, '-vf', `fps=2,${scale},showinfo`], path, ffmpeg, Math.ceil(span * 2) + 2, bounded))
        .map(f => fill({ ...f, time: key.time + f.time })).filter(f => f.time > key.time + 0.25 && f.time < key.time + span));
    }
    return merge(frames, duration);
  } catch (error) {
    workerEvent('audio.shots_skipped', { code: safeWorkerCode(error) }, 'warn');
    return undefined;
  }
}

// ponytail: calibration-knobs: 0.3 scene score for cuts, 0.5s samples for median faces;
// tune against missed cuts/false cuts, without decoding the rest of a long upload.
export async function renderShots(source: string, segments: RenderSegment[], directory: string, ffmpeg: string, maxPixels: number, signal: AbortSignal): Promise<Shot[] | undefined> {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  try {
    const shots: Shot[] = [];
    for (const segment of segments) {
      const duration = segment.endSeconds - segment.startSeconds;
      if (!(duration > 0)) throw Error('invalid duration');
      const frames = await facesIn(['-protocol_whitelist', 'file,pipe', '-format_whitelist', allowedSourceFormats, '-max_pixels', String(maxPixels),
        '-ss', segment.startSeconds.toFixed(6), '-t', duration.toFixed(6), '-i', source,
        '-vf', "scale=320:320:force_original_aspect_ratio=decrease,select='isnan(prev_selected_t)+gt(scene,0.3)+gte(t-prev_selected_t,0.5)',metadata=print:key=lavfi.scene_score,showinfo",
        '-fps_mode', 'passthrough'], join(directory, 'render-shots.gray'), ffmpeg, 2048, bounded, true);
      let samples: NonNullable<Shot['face']>[] = [];
      let shot: Shot | undefined;
      for (const frame of frames) {
        if (frame.time >= duration) continue;
        if (!shot || frame.score! >= 0.3) {
          if (shot) { shot.end = segment.startSeconds + frame.time; shot.face = samples.length ? medianFace(samples) : null; }
          shot = { start: shot ? segment.startSeconds + frame.time : segment.startSeconds, end: segment.endSeconds, face: null };
          shots.push(shot); samples = [];
          if (shots.length > maxShots) throw Error('shot limit');
        }
        if (frame.face) samples.push(frame.face);
      }
      if (!shot) throw Error('missing shots');
      shot.face = samples.length ? medianFace(samples) : null;
    }
    return shots;
  } catch (error) {
    if (signal.aborted) throw error;
    workerEvent('video.shots_skipped', { code: safeWorkerCode(error) }, 'warn');
    return undefined;
  }
}
