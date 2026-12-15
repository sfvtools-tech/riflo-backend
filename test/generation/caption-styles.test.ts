import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { validateShortVideoEdit } from '../../src/generation/validation.js';
import type { ShortVideoContent } from '../../src/generation/service.js';
import { captionStyleNames } from '../../src/generation/config.js';

const words = Array.from({ length: 20 }, (_, i) => ({ text: `word${i}`, start: i * 4, end: i * 4 + 3.9 }));
const transcript = { text: '', words };
const plan: ShortVideoContent = { status: 'ok', segments: [{ startSeconds: 0, endSeconds: 79.9 }], edit: { cuts: [], phrases: words.map((_, i) => ({ from: i, to: i, keyword: i, punchIn: true })) } };

test('edit validates optional caption style, rejecting obsolete fields and repeat keywords', () => {
  const p = structuredClone(plan);
  assert.deepEqual(validateShortVideoEdit(p.edit, transcript, p.segments), p.edit);
  for (const captionStyle of captionStyleNames) assert.equal(validateShortVideoEdit({ ...p.edit, captionStyle }, transcript, p.segments).captionStyle, captionStyle);
  assert.throws(() => validateShortVideoEdit({ ...p.edit, captionStyle: 'unknown' }, transcript, p.segments));

  assert.throws(() => validateShortVideoEdit({ ...p.edit, phrases: p.edit!.phrases.map((v, i) => i === 2 ? { ...v, bigWord: true } : v) }, transcript, p.segments));
  assert.throws(() => validateShortVideoEdit(p.edit, { ...transcript, words: words.map((w, i) => i === 3 ? { ...w, text: words[2]!.text } : w) }, p.segments));
});

test('every caption style has exactly one section in effects/captions.md', async () => {
  const guide = await readFile(new URL('../../src/generation/skills/short-video/effects/captions.md', import.meta.url), 'utf8');
  assert.deepEqual(guide.match(/^## .+$/gm)!.map(heading => heading.slice(3)).sort(), [...captionStyleNames].sort());
});

test('edit rejects the removed hook as an unknown field', () => {
  assert.throws(() => validateShortVideoEdit({ ...plan.edit, hook: 'Comfort keeps you stuck' }, transcript, plan.segments),
    { message: 'The clip edit is invalid.' });
});
