import { segmentFrameCount, type RenderSegment } from './captions.js';
import { shortVideoLimits } from './config.js';
import { faceCrop, isWide, type Face } from './face.js';
import type { ShortVideoContent, Transcript } from './service.js';
const fps = shortVideoLimits.framesPerSecond;
type Move = NonNullable<ShortVideoContent['edit']>['punchIns'][number];
// from: the zoom a push or quick zoom starts at when it follows a move with no gap (1, the normal frame, otherwise).
export type Punch = { startFrame: number; endFrame: number; level: number; move: Move['move']; curve: Move['curve']; from?: number };
type SourceFraming = { width: number; height: number; face?: Face };
function punchLevel(source: SourceFraming, face: NonNullable<Transcript['shots']>[number]['face'] | undefined, scale: number, min: number) {
  const framing = faceCrop(source.width, source.height, { ...(face ?? source.face ?? { cx: 0.5, cy: 0.4, width: 0, height: 0 }), found: true });
  // ponytail: calibration-knob: 0.45 face/crop width avoids cheek clipping (was 0.6 on pico boxes, which are 1.33x wider than YuNet's); tune with portrait samples.
  if (face && face.width * source.width / framing.width > 0.45) return 0;
  // A move is framing, not quality: its scale goes on top of the base crop on any source.
  // On a wide source a punched face never fills more than 40% of the frame height; under the move's minimum (1.1x for a punch, 1.05x for an eased move) it is not visible.
  const level = Math.min(scale, face && isWide(source.width, source.height) ? 0.4 / face.height : Infinity);
  return level >= min ? level : 0;
}
export function punchSchedule(plan: ShortVideoContent, transcript: Transcript, segments: RenderSegment[], offsets: number[], crop: SourceFraming, splits: Array<{ startFrame: number; endFrame: number }> = []): Punch[][] {
  let base = 0;
  return segments.map((segment, index) => {
    const frames = segmentFrameCount(segment) + offsets[index + 1]! - offsets[index]!, punches: Punch[] = [];
    for (const punch of plan.edit?.punchIns ?? []) {
      const word = transcript.words[punch.from]!, end = transcript.words[punch.to]!;
      if (word.start < segment.startSeconds || end.end > segment.endSeconds) continue;
      const shot = transcript.shots?.find(s => s.face && word.start >= s.start && end.end <= s.end);
      if (!shot) continue;
      const level = punchLevel(crop, shot.face, punch.scale, (punch.move === 'punch' ? shortVideoLimits.punchScale : shortVideoLimits.zoomScale)[0]);
      if (!level) continue;
      // Cut in on the range Claude chose; hold to the end of its sentence.
      let last = punch.to;
      while (last < transcript.words.length - 1 && !/[.?!。！？]["'”’」』]*$/.test(transcript.words[last]!.text)) last++;
      const start = Math.max(segment.startSeconds, word.start);
      const sentenceEnd = transcript.words[last]!.end;
      const shotEnd = Math.round((shot.end - segment.startSeconds) * fps) - offsets[index]!;
      const startFrame = Math.max(0, Math.ceil((start - segment.startSeconds) * fps - 1e-9) - offsets[index]!);
      let endFrame = Math.min(frames, shotEnd, Math.ceil((sentenceEnd - segment.startSeconds) * fps - 1e-9) - offsets[index]!);
      // ponytail: calibration-knob: hold through <=8 trailing picture frames to avoid a wide flash at a cut/loop.
      if (sentenceEnd >= segment.endSeconds || (shotEnd >= frames && frames - endFrame <= 8)) endFrame = Math.min(frames, shotEnd);
      const global = base + startFrame;
      // A split wins: a punch starting in one is dropped, one running into one ends there unless under 1 s is left.
      const next = splits.find(s => s.endFrame > global);
      if (next && next.startFrame <= global) continue;
      if (next && next.startFrame - base < endFrame) { if (next.startFrame - global < fps) continue; endFrame = next.startFrame - base; }
      if (endFrame <= startFrame) continue;
      // A move holds to its sentence end, so the next one cuts it short; one left under 1 s is dropped.
      const previous = punches.at(-1);
      if (previous && previous.endFrame > startFrame) { previous.endFrame = startFrame; if (previous.endFrame - previous.startFrame < fps) punches.pop(); }
      // A push or quick zoom right after a move in the same shot starts from that move's zoom instead of snapping back to the normal frame.
      const shotStart = Math.round((shot.start - segment.startSeconds) * fps) - offsets[index]!;
      const before = punches.at(-1), from = before?.endFrame === startFrame && before.startFrame >= shotStart && before.move !== 'pull' && (punch.move === 'push' || punch.move === 'quick') ? before.level : undefined;
      punches.push({ startFrame, endFrame, level, move: punch.move, curve: punch.curve, ...(from ? { from } : {}) });
    }
    base += frames; return punches;
  });
}

const ease = { 'ease-in': (p: string) => `pow(${p},3)`, 'ease-out': (p: string) => `1-pow(1-${p},3)`, 'ease-in-out': (p: string) => `if(lt(${p},0.5),4*pow(${p},3),1-pow(2-2*${p},3)/2)` };
/**
 * One piece of an eased move as a per-frame perspective zoom on the width x height base crop; offset is the piece's first frame in the move.
 * Push and quick ease from `from` to the level (quick over quickZoomFrames, then hold), pull starts at it and eases out to 1. The eyes stay level as in a punch.
 */
export function zoomFilter({ move, curve, level, startFrame, endFrame, from = 1 }: Punch, offset: number, width: number, height: number, faceX: number, side: number, eyeY: number) {
  const e = ease[curve](`clip((${offset}+in+1)/${move === 'quick' ? shortVideoLimits.quickZoomFrames : endFrame - startFrame},0,1)`);
  const [a, b] = move === 'pull' ? [level, 1] : [from, level];
  const z = `(${a.toFixed(6)}+${(b - a).toFixed(6)}*(${e}))`, w = `${width}/${z}`, h = `${height}/${z}`;
  const x = `clip(${faceX.toFixed(3)}-${w}*${side},0,${width}-${w})`, y = `clip(${eyeY.toFixed(3)}-0.4*${h},0,${height}-${h})`;
  const corners = [x, y, `${x}+${w}`, y, x, `${y}+${h}`, `${x}+${w}`, `${y}+${h}`];
  return `perspective=${corners.map((c, i) => `${i % 2 ? 'y' : 'x'}${i >> 1}='${c}'`).join(':')}:interpolation=linear:eval=frame`;
}
