import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { validateShortVideoEdit } from '../../src/generation/validation.js';
import type { ShortVideoContent } from '../../src/generation/service.js';
import { captionStyleNames } from '../../src/generation/config.js';

const words = Array.from({ length: 20 }, (_, i) => ({ text: `word${i}`, start: i * 4, end: i * 4 + 3.9 }));
const transcript = { text: '', words };
const plan: ShortVideoContent = { status: 'ok', segments: [{ startSeconds: 0, endSeconds: 79.9 }], edit: { cuts: [], phrases: words.map((_, i) => ({ from: i, to: i, keyword: i })), punchIns: [] } };

test('edit requires a known caption style when captions are on', () => {
  assert.throws(() => validateShortVideoEdit(plan.edit, transcript, plan.segments, { captions: true, editing: 'auto' }), /Unknown caption style/);
  for (const captionStyle of captionStyleNames) assert.equal(validateShortVideoEdit({ ...plan.edit, captionStyle }, transcript, plan.segments, { captions: true, editing: 'auto' }).captionStyle, captionStyle);
  assert.throws(() => validateShortVideoEdit({ ...plan.edit, captionStyle: 'unknown' }, transcript, plan.segments, { captions: true, editing: 'auto' }));
});

test('every caption style has exactly one section in effects/captions.md', async () => {
  const guide = await readFile(new URL('../../src/generation/skills/short-video/effects/captions.md', import.meta.url), 'utf8');
  assert.deepEqual(guide.match(/^## .+$/gm)!.map(heading => heading.slice(3)).sort(), [...captionStyleNames].sort());
});
