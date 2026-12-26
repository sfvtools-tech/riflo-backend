import type { Shot } from './service.js';
import { workerEvent, safeWorkerCode } from '../worker-health.js';
import { readFile, open } from 'node:fs/promises';
import { join } from 'node:path';
import { allowedSourceFormats, runMediaTool } from '../shared/media-tool.js';
import { detect, type Detection } from './face/yunet.js';
import type { RenderSegment } from './captions.js';
export type Face = { found: boolean; cx: number; cy: number; width: number; height: number };
// One median face anchor per clip: no tracking, so the base crop never moves.
export const fallbackFace: Face = { found: false, cx: 0.5, cy: 0.42, width: 0.3, height: 0.2 };
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
/** Wider than the 9:16 portrait crop: such sources get the face crop, stills for the edit and split screens. */
export const isWide = (width: number, height: number) => width / height > 9 / 16 + 0.02;
export function faceCrop(width: number, height: number, face: Face) {
  const cropW = isWide(width, height) ? Math.floor(height * 9 / 16 / 2) * 2 : width;
  return { width: cropW, height, x: Math.floor(clamp(face.cx * width - cropW / 2, 0, width - cropW) / 2) * 2, y: 0 };
}
// ponytail: calibration-knob 0.8: real faces scored 0.86+ on the eval set, posters and props 0.5-0.79.
const confident = (detections: Detection[]) => detections.filter(d => d.score >= 0.8);
// Edge faces can extend past the frame; validation rejects any value outside [0, 1].
const box = (d: Detection, width: number, height: number) => ({ cx: clamp((d.x + d.width / 2) / width, 0, 1), cy: clamp((d.y + d.height / 2) / height, 0, 1), width: Math.min(1, d.width / width), height: Math.min(1, d.height / height) });
// ponytail: calibration-knob SECOND: a second person is a confident face beside the best one (level with it, not overlapping)
// and at least this share of its height; collage end cards put faces above one another and are not two people talking.
const SECOND = 0.5;
export function topFaces(detections: Detection[], width: number, height: number) {
  const [best, ...rest] = confident(detections).sort((a, b) => b.width * b.height - a.width * a.height);
  const second = best && rest.find(d => d.height >= best.height * SECOND && (d.x >= best.x + best.width || d.x + d.width <= best.x) && d.y < best.y + best.height && d.y + d.height > best.y);
  return { face: best ? box(best, width, height) : null, ...(second ? { face2: box(second, width, height) } : {}), ...(rest.length ? { pair: true } : {}) };
}
export const bestFace = (detections: Detection[], width: number, height: number): Shot['face'] => topFaces(detections, width, height).face;
// Panel framing: the face at 30% of a split panel (never over 40%) or 40% of a wide close-up card, eyes a third down, at most 2x upscale; null when the source cannot.
export function splitCrop(width: number, height: number, face: Pick<Face, 'cx' | 'cy' | 'height'>, panel = { width: 1080, height: 960 }, split = true) {
  const aspect = panel.width / panel.height, faceHeight = face.height * height;
  const cropHeight = Math.min(height, width / aspect, Math.max(faceHeight / (split ? 0.3 : 0.4), panel.height / 2));
  if ((split && faceHeight / cropHeight > 0.4) || cropHeight < panel.height / 2) return null;
  const cropWidth = cropHeight * aspect, eyeY = (face.cy - face.height * 0.15) * height;
  return { width: Math.floor(cropWidth), height: Math.floor(cropHeight), x: Math.floor(clamp(face.cx * width - cropWidth / 2, 0, width - cropWidth)), y: Math.floor(clamp(eyeY - cropHeight / 3, 0, height - cropHeight)) };
}
/** A shot's two people, left first, and their split crops; none when either cannot frame or a panel would show part of the other face (people too close). */
export function splitPair(width: number, height: number, shot: Pick<Shot, 'face' | 'face2'>) {
  if (!shot.face || !shot.face2) return undefined;
  const faces = [shot.face, shot.face2].sort((a, b) => a.cx - b.cx) as [NonNullable<Shot['face']>, NonNullable<Shot['face']>];
  const [left, right] = faces.map(face => splitCrop(width, height, face));
  const apart = left && right && left.x + left.width <= (faces[1].cx - faces[1].width / 2) * width && right.x >= (faces[0].cx + faces[0].width / 2) * width;
  return apart ? { faces, crops: [left, right] as const } : undefined;
}
/** Source time at a fraction of the kept duration across segments. */
export function keptTime(segments: RenderSegment[], fraction: number) {
  let t = segments.reduce((n, s) => n + s.endSeconds - s.startSeconds, 0) * fraction;
  for (const s of segments) { const d = s.endSeconds - s.startSeconds; if (t <= d) return s.startSeconds + t; t -= d; }
  return segments.at(-1)?.endSeconds ?? 0;
}
export function medianFace(faces: NonNullable<Shot['face']>[]) {
  // Two similar-sized people can trade "largest" between frames: keep the most common position, never the gap between them.
  const near = (a: { cx: number }, b: { cx: number }) => Math.abs(a.cx - b.cx) <= 0.1, count = (a: { cx: number }) => faces.filter(b => near(a, b)).length;
  const anchor = faces.reduce((a, b) => count(b) > count(a) ? b : a);
  faces = faces.filter(f => near(f, anchor));
  const median = (key: keyof NonNullable<Shot['face']>) => { const values = faces.map(f => f[key]).sort((a, b) => a - b); const m = Math.floor(values.length / 2); return values.length % 2 ? values[m]! : (values[m - 1]! + values[m]!) / 2; };
  return { cx: median('cx'), cy: median('cy'), width: median('width'), height: median('height') };
}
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
    const fit = Math.min(640 / width, 360 / height), w = Math.max(2, Math.round(width * fit)), h = Math.max(2, Math.round(height * fit));
    const faces: Face[] = [];
    for (let i = 0; i < 7; i++) {
      signal.throwIfAborted();
      const time = keptTime(segments, (i + 0.5) / 7);
      const path = join(directory, 'face.bgr');
      await runMediaTool(ffmpeg, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', allowedSourceFormats, '-max_pixels', String(maxPixels), '-ss', time.toFixed(6), '-i', source, '-frames:v', '1', '-vf', `scale=${w}:${h}`, '-pix_fmt', 'bgr24', '-f', 'rawvideo', '-y', path], { signal, timeout: 15_000 });
      const pixels = await readFile(path);
      if (pixels.length !== w * h * 3) continue;
      const best = bestFace(await detect(pixels, w, h), w, h);
      if (best) faces.push({ found: true, ...best });
    }
    if (faces.length) {
      return { width, height, colorTransfer, face: { found: true, ...medianFace(faces) } };
    }
  } catch (error) { if (signal.aborted) throw error; }
  return { width, height, colorTransfer, face: fallbackFace };
}

export const maxShots = 512;
type Faced = { time: number; face: Shot['face']; face2?: Shot['face2']; thumb: number[]; score?: number; pair?: boolean };
const f2 = (face2: Shot['face2']) => face2 ? { face2 } : {};
// A shot's second person: in each two-face frame, the face away from the shot's face (the largest can flip between people); kept when most face frames have one.
// A lone face away from the median is the same person moving, not a second one.
function secondFace(face: NonNullable<Shot['face']>, frames: Faced[]) {
  const others = frames.flatMap(f => !f.face2 ? [] : [f.face, f.face2].filter(o => o && Math.abs(o.cx - face.cx) > 0.1).slice(0, 1) as NonNullable<Shot['face']>[]);
  return f2(others.length > frames.length / 2 ? medianFace(others) : undefined);
}
// Decodes BGR frames at 320px and returns YuNet's best face per frame (null = no face).
export async function facesIn(args: string[], path: string, ffmpeg: string, maxFrames: number, signal: AbortSignal, sceneScores = false): Promise<Faced[]> {
  const { stderr } = await runMediaTool(ffmpeg, ['-nostdin', '-v', 'info', ...args, '-map', '0:V:0', '-an', '-frames:v', String(maxFrames + 1), '-pix_fmt', 'bgr24', '-f', 'rawvideo', '-y', path], { signal, timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });
  const size = /\bs:(\d+)x(\d+)/.exec(stderr);
  if (!size) throw Error('missing frame size');
  const width = Number(size[1]), height = Number(size[2]), frameBytes = width * height * 3;
  const times = [...stderr.matchAll(/\bn:\s*\d+.*?pts_time:([\d.e+\-]+)/g)].map(m => Number(m[1]));
  const scores = [...stderr.matchAll(/lavfi\.scene_score=([\d.e+\-]+)/g)].map(m => Number(m[1]));
  if (sceneScores && (scores.length !== times.length || scores.some(s => !Number.isFinite(s)))) throw Error('missing scene scores');
  if (!times.length || times.length > maxFrames) throw Error('frame limit');
  const file = await open(path, 'r'), out: Faced[] = [];
  try {
    if ((await file.stat()).size !== times.length * frameBytes) throw Error('incomplete frames');
    const pixels = Buffer.alloc(frameBytes);
    for (const [index, time] of times.entries()) {
      signal.throwIfAborted();
      if (!Number.isFinite(time) || time < 0 || (index > 0 && time <= times[index - 1]!)) throw Error('invalid frame time');
      await file.read(pixels, 0, frameBytes, index * frameBytes);
      const detections = await detect(pixels, width, height);
      const thumb = Array.from({ length: 16 * 9 }, (_, k) => { const p = (Math.floor(((k / 16 | 0) + 0.5) / 9 * height) * width + Math.floor((k % 16 + 0.5) / 16 * width)) * 3; return 0.114 * pixels[p]! + 0.587 * pixels[p + 1]! + 0.299 * pixels[p + 2]!; });
      out.push({ time, thumb, ...(sceneScores ? { score: scores[index]! } : {}), ...topFaces(detections, width, height) });
    }
  } finally { await file.close(); }
  return out;
}
export function merge(frames: Faced[], duration: number): Shot[] {
  const shots: Shot[] = [];
  for (const [index, { time, face, pair }] of frames.entries()) {
    const previous = shots.at(-1);
    // Two confident faces: the largest flipped to the other person, same shot (medianFace keeps one of them).
    const same = previous && (face === null ? previous.face === null : previous.face && (pair || Math.abs(face.cx - previous.face.cx) <= 0.08) && Math.abs(face.width / previous.face.width - 1) <= 0.25);
    if (same) continue;
    if (previous) previous.end = time;
    shots.push({ start: index === 0 ? 0 : time, end: duration, face });
    if (shots.length > maxShots) throw Error('shot limit');
  }
  for (const shot of shots) {
    const faced = frames.filter(f => f.time >= shot.start && f.time < shot.end && f.face);
    if (faced.length) { shot.face = medianFace(faced.map(f => f.face!)); Object.assign(shot, secondFace(shot.face, faced)); }
  }
  return shots;
}
// ponytail: keyframes approximate cuts; frame-by-frame tracking is out of scope. The detector can miss
// talking-head frames, so a no-face frame that looks like the speaker shots (same set: 16x9 luma
// thumbnail within ~8% mean difference) counts as the speaker, with the nearest detected face.
export async function detectShots(source: string, directory: string, ffmpeg: string, duration: number, maxPixels: number, signal: AbortSignal): Promise<Shot[] | undefined> {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  try {
    if (!(duration > 0)) throw Error('invalid duration');
    const input = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', allowedSourceFormats, '-max_pixels', String(maxPixels)];
    const scale = 'scale=320:320:force_original_aspect_ratio=decrease';
    const path = join(directory, 'shots.bgr');
    // Drop non-key packets before decode (the VP9 decoder ignores -skip_frame), then thin to at most 2048 evenly spread keyframes.
    // Out-of-order frames pass the thinning so facesIn rejects them (open-GOP H.264 decodes keyframes backwards).
    const keys = (await facesIn([...input, '-bsf:v', 'noise=drop=not(key)', '-i', source, '-t', String(duration), '-vf', `select='isnan(prev_selected_t)+lte(t,prev_selected_t)+gte(t-prev_selected_t,${duration / 2046})',${scale},showinfo`, '-fps_mode', 'passthrough'], path, ffmpeg, 2048, bounded)).filter(f => f.time < duration);
    const faced = keys.filter(f => f.face);
    const reference = faced.length ? faced[0]!.thumb.map((_, k) => faced.reduce((n, f) => n + f.thumb[k]!, 0) / faced.length) : undefined;
    const fill = (frame: Faced) => {
      if (frame.face || !reference || frame.thumb.reduce((n, v, k) => n + Math.abs(v - reference[k]!), 0) / frame.thumb.length > 20) return frame;
      const near = faced.reduce((a, b) => Math.abs(b.time - frame.time) < Math.abs(a.time - frame.time) ? b : a);
      return { ...frame, face: near.face, ...f2(near.face2) };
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
        '-fps_mode', 'passthrough'], join(directory, 'render-shots.bgr'), ffmpeg, 2048, bounded, true);
      let samples: Faced[] = [];
      let shot: Shot | undefined;
      const finish = (shot: Shot) => { if (samples.length) { shot.face = medianFace(samples.map(f => f.face!)); Object.assign(shot, secondFace(shot.face, samples)); } };
      for (const frame of frames) {
        if (frame.time >= duration) continue;
        if (!shot || frame.score! >= 0.3) {
          if (shot) { shot.end = segment.startSeconds + frame.time; finish(shot); }
          shot = { start: shot ? segment.startSeconds + frame.time : segment.startSeconds, end: segment.endSeconds, face: null };
          shots.push(shot); samples = [];
          if (shots.length > maxShots) throw Error('shot limit');
        }
        if (frame.face) samples.push(frame);
      }
      if (!shot) throw Error('missing shots');
      finish(shot);
    }
    return shots;
  } catch (error) {
    if (signal.aborted) throw error;
    workerEvent('video.shots_skipped', { code: safeWorkerCode(error) }, 'warn');
    return undefined;
  }
}
