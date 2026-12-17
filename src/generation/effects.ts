import { segmentFrameCount, type RenderSegment } from './captions.js';
import { shortVideoLimits } from './config.js';
import { faceCrop, type Face } from './face.js';
import type { ShortVideoContent, Transcript } from './service.js';
const fps = shortVideoLimits.framesPerSecond;
export type Punch = { startFrame: number; endFrame: number; level: number };
type SourceFraming = { width: number; height: number; face?: Face };
function punchLevel(source: SourceFraming, face?: NonNullable<Transcript['shots']>[number]['face']) {
  const framing = faceCrop(source.width, source.height, { ...(face ?? source.face ?? { cx: 0.5, cy: 0.4, width: 0, height: 0 }), found: true });
  // ponytail: calibration-knob: 0.6 face/crop width avoids cheek clipping; tune with portrait samples.
  if (face && face.width * source.width / framing.width > 0.6) return 0;
  // ponytail: calibration-knob: at most 2x total upscale, so 1080p landscape (1.78x base crop) punches about 1.12x;
  // under 1.1x extra the punch is not visible, so 720p landscape gets none.
  const level = Math.min(shortVideoLimits.punchInScale, 2 / Math.max(1080 / framing.width, 1920 / framing.height));
  return level >= 1.1 ? level : 0;
}
export function punchSchedule(plan: ShortVideoContent, transcript: Transcript, segments: RenderSegment[], offsets: number[], crop: SourceFraming): Punch[][] {
  let base = 0, lastEnd = -Infinity, count = 0;
  return segments.map((segment, index) => {
    const frames = segmentFrameCount(segment) + offsets[index + 1]! - offsets[index]!, punches: Punch[] = [];
    for (const phrase of plan.edit?.phrases ?? []) {
      const word = transcript.words[phrase.from]!, end = transcript.words[phrase.to]!;
      if (!phrase.punchIn || count >= 2 || word.start < segment.startSeconds || end.end > segment.endSeconds) continue;
      const shot = transcript.shots?.find(s => s.face && word.start >= s.start && end.end <= s.end);
      if (!shot) continue;
      const level = punchLevel(crop, shot?.face ?? (crop.face?.found ? crop.face : undefined));
      if (!level) continue;
      // Cut in on the phrase Claude chose; hold to the end of its sentence.
      let last = phrase.to;
      while (last < transcript.words.length - 1 && !/[.?!。！？]["'”’」』]*$/.test(transcript.words[last]!.text)) last++;
      const start = Math.max(segment.startSeconds, word.start);
      const sentenceEnd = transcript.words[last]!.end;
      // ponytail: calibration-knob: 9s max hold, unsourced; pro holds measured 2–6.5s.
      if (sentenceEnd - word.start > 9) continue;
      const shotEnd = Math.round((shot.end - segment.startSeconds) * fps) - offsets[index]!;
      const startFrame = Math.max(0, Math.ceil((start - segment.startSeconds) * fps - 1e-9) - offsets[index]!);
      let endFrame = Math.min(frames, shotEnd, Math.ceil((sentenceEnd - segment.startSeconds) * fps - 1e-9) - offsets[index]!);
      // ponytail: calibration-knob: hold through <=8 trailing picture frames to avoid a wide flash at a cut/loop.
      if (sentenceEnd >= segment.endSeconds || (shotEnd >= frames && frames - endFrame <= 8)) endFrame = Math.min(frames, shotEnd);
      const global = base + startFrame;
      // ponytail: calibration-knob: no punch in the first 0.6s, 6s apart; unsourced restraint, not research.
      if (global < 0.6 * fps || endFrame <= startFrame || global - lastEnd < 6 * fps) continue;
      punches.push({ startFrame, endFrame, level }); count++; lastEnd = base + endFrame;
    }
    base += frames; return punches;
  });
}
