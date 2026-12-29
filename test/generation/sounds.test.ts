import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createElementsRenderer, soundMix } from '../../src/generation/elements/render.js';
import { soundFile, soundNames } from '../../src/generation/elements/sounds.js';
import type { Composition, ElementsInput } from '../../src/generation/elements/types.js';

const ffmpegPath = process.env.FFMPEG_PATH ?? 'ffmpeg';

test('every listed sound has its file', () => {
  for (const name of soundNames) assert.ok(existsSync(soundFile(name)), name);
});

test('check flags unknown sounds and sounds outside the short', () => {
  const renderer = createElementsRenderer({ ffmpegPath, ffprobePath: 'ffprobe', headlessShellPath: '' });
  const plan = (sounds: unknown): Composition['plan'] => ({ elements: [], skipped: '', sounds: sounds as Composition['plan']['sounds'] });
  const problems = (sounds: unknown) => renderer.check({ mode: 'overlay', html: '', plan: plan(sounds) }, { durationSeconds: 2 } as ElementsInput).filter(p => p.startsWith('plan sound'));
  assert.deepEqual(problems([{ sound: 'ding', atSeconds: 1 }]), []);
  assert.equal(problems([{ sound: 'boing', atSeconds: 1 }]).length, 1);
  assert.equal(problems([{ sound: 'ding', atSeconds: 3 }]).length, 1);
  assert.equal(problems([{ sound: 'toString', atSeconds: 1 }]).length, 1);
});

test('the mix lands each sound on its time under the voice and keeps the length', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sounds-'));
  try {
    const short = join(directory, 'short.mp4'), out = join(directory, 'out.m4a');
    execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=3', '-c:a', 'aac', short]);
    // rise_tone peaks 1.047 s in, so at 0.5 s its lead-in is cut; ding lands at 2 s.
    const mix = soundMix({ elements: [], skipped: '', sounds: [{ sound: 'rise_tone', atSeconds: 0.5 }, { sound: 'ding', atSeconds: 2 }] }, 0, 1);
    execFileSync(ffmpegPath, ['-v', 'error', '-y', '-i', short, ...mix.inputs, '-filter_complex', mix.filter!, ...mix.args, out]);
    const pcm = execFileSync(ffmpegPath, ['-v', 'error', '-i', out, '-ac', '1', '-ar', '1000', '-f', 's16le', '-'], { maxBuffer: 1 << 20 });
    const level = (from: number, to: number) => Math.max(...Array.from({ length: (to - from) * 1000 }, (_, i) => Math.abs(pcm.readInt16LE((from * 1000 + i) * 2))));
    assert.ok(Math.abs(pcm.length / 2 / 1000 - 3) < 0.1, `length ${pcm.length / 2000}`);
    assert.ok(level(0.3, 0.55) > 300, 'rise heard before 0.55 s');
    assert.ok(level(0.8, 1.95) < 50, 'silent between the sounds');
    assert.ok(level(1.95, 2.2) > 300, 'ding heard at 2 s');
    assert.deepEqual(soundMix({ elements: [], skipped: '' }, 1, 2).args, ['-map', '1:a:0', '-c:a', 'copy']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
