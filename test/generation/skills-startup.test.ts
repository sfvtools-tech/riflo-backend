import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyPinnedSkills } from '../../src/admin/skills.js';
import { readdir, readFile } from 'node:fs/promises';
import { uploadedSkills } from '../../src/generation/skills/ids.js';
import { skillNames } from '../../src/generation/providers.js';
import { graphicsSkills } from '../../src/generation/elements/design.js';

const skills = { blog: { id: 'skill_a', version: '1' }, 'x-post': { id: 'skill_b', version: '2' } };

test('pinned skills pass when every version is readable', async () => {
  const urls: string[] = [];
  await verifyPinnedSkills('key', skills, async url => { urls.push(String(url)); return Response.json({ name: String(url).includes('skill_a') ? 'blog' : 'x-post' }); });
  assert.deepEqual(urls, ['https://api.anthropic.com/v1/skills/skill_a/versions/1', 'https://api.anthropic.com/v1/skills/skill_b/versions/2']);
});

test('pinned skills are checked at the same time, not one after another', async () => {
  let open = 0, most = 0;
  await verifyPinnedSkills('key', skills, async url => { most = Math.max(most, ++open); await new Promise(resolve => setTimeout(resolve, 20)); open--; return Response.json({ name: String(url).includes('skill_a') ? 'blog' : 'x-post' }); });
  assert.equal(most, 2);
});

test('a missing pinned version fails startup naming the skill', async () => {
  await assert.rejects(
    verifyPinnedSkills('key', skills, async url => String(url).includes('skill_b') ? new Response('{}', { status: 404 }) : Response.json({ name: 'blog' })),
    /Pinned skill "x-post".*HTTP 404/,
  );
});

test('a pinned version with another skill name fails startup; an unreachable API only warns', async () => {
  await assert.rejects(verifyPinnedSkills('key', { blog: skills.blog }, async () => Response.json({ name: 'riflo-blog' })), /named "riflo-blog", not "blog"/);
  const warnings: string[] = [];
  await verifyPinnedSkills('key', skills, async url => { if (String(url).includes('skill_a')) throw new TypeError('fetch failed'); return new Response('{}', { status: 529 }); }, message => warnings.push(message));
  assert.equal(warnings.length, 2);
});

test('every SKILL.md header meets Anthropic limits, matches its folder and is pinned', async () => {
  const root = new URL('../../src/generation/skills/', import.meta.url);
  const folders = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  assert.deepEqual(folders, [...skillNames, ...graphicsSkills].sort());
  assert.deepEqual(Object.keys(uploadedSkills).sort(), folders);
  for (const folder of folders) {
    const header = /^---\nname: (.+)\ndescription: "?(.+?)"?\n---\n/.exec(await readFile(new URL(`${folder}/SKILL.md`, root), 'utf8'));
    assert.ok(header, `${folder}: missing name/description frontmatter`);
    const [, name, description] = header;
    // The uploaded folder is named after the repo folder, and Anthropic requires it to equal the skill name.
    assert.equal(name, folder);
    assert.match(name!, /^[a-z0-9-]{1,64}$/);
    assert.ok(description!.length > 0 && description!.length <= 1024, `${folder}: description length`);
    assert.doesNotMatch(description!, /<[^>]+>/, `${folder}: description has XML tags`);
  }
});
