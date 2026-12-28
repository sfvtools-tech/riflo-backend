// Uploads src/generation/skills/<name>/ folders to Anthropic as custom skills.
// New skills are created; existing ones (listed in ids.ts) get a new version. ids.ts pins each skill to the version uploaded here,
// so production changes only when a commit that updates ids.ts is deployed (Anthropic's production guidance).
// The beta header stays: the AI SDK sends skills-2025-10-02 on Messages calls, so versions here must use the same beta format.
// Usage: npm run skills:upload [-- <name> ...]   (no names = every skill folder)
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { uploadedSkills } from '../generation/skills/ids.js';

const skillsRoot = fileURLToPath(new URL('../generation/skills/', import.meta.url));
const idsFile = join(skillsRoot, 'ids.ts');

async function filesIn(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
}

const headers = (apiKey: string) => ({ 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'skills-2025-10-02' });

// Reads a pinned version: its HTTP status and, when readable, its skill name.
async function readPinned(pinned: { id: string; version: string }, apiKey: string, fetchImpl: typeof fetch = fetch) {
  const response = await fetchImpl(`https://api.anthropic.com/v1/skills/${encodeURIComponent(pinned.id)}/versions/${encodeURIComponent(pinned.version)}`, { headers: headers(apiKey), signal: AbortSignal.timeout(10_000) });
  return { status: response.status, name: response.ok ? ((await response.json()) as { name?: string }).name : undefined };
}
// 403/404: the pinned version was deleted or belongs to another workspace, so the folder is uploaded as a new skill.
const missingStatuses = new Set([401, 403, 404]);

async function upload(name: string, existingId: string | undefined, apiKey: string) {
  const dir = join(skillsRoot, name);
  const form = new FormData();
  if (!existingId) form.append('display_title', name);
  for (const file of await filesIn(dir)) {
    // The API wants every file under one top-level folder named after the skill (its SKILL.md name, which equals the repo folder).
    form.append('files[]', new Blob([await readFile(file)]), `${name}/${relative(dir, file)}`);
  }
  const url = existingId ? `https://api.anthropic.com/v1/skills/${encodeURIComponent(existingId)}/versions` : 'https://api.anthropic.com/v1/skills';
  const response = await fetch(url, {
    method: 'POST',
    headers: headers(apiKey),
    body: form,
  });
  const body = await response.json().catch(() => null) as { id?: string; skill_id?: string; version?: string; latest_version?: string; error?: { message?: string } } | null;
  if (!response.ok) throw new Error(`${name}: upload failed (${response.status}) ${body?.error?.message ?? ''}`.trim());
  const id = existingId ?? body?.id;
  const version = body?.version ?? body?.latest_version;
  if (!id || !version) throw new Error(`${name}: upload returned no skill id or version.`);
  return { id, version };
}

export async function uploadSkills(names: string[], apiKey: string) {
  const folders = (await readdir(skillsRoot, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  const selected = names.length ? names : folders;
  const unknown = selected.filter(name => !folders.includes(name));
  if (unknown.length) throw new Error(`Unknown skill folder: ${unknown.join(', ')}`);
  const skills: Record<string, { id: string; version: string }> = { ...uploadedSkills };
  for (const name of selected) {
    const pinned = skills[name];
    const read = pinned && await readPinned(pinned, apiKey);
    if (read && read.status >= 400 && read.status !== 403 && read.status !== 404) throw new Error(`Could not read pinned skill ${pinned.id} version ${pinned.version} (HTTP ${read.status}).`);
    // A renamed skill (e.g. the old riflo-x-post) is uploaded as a new skill instead of a version of the old one.
    const sameSkill = read && read.name === name;
    if (pinned && !sameSkill) console.log(`${name}: pinned skill ${pinned.id} has a different name; creating a new skill.`);
    skills[name] = await upload(name, sameSkill ? pinned.id : undefined, apiKey);
    console.log(`${name}: ${skills[name].id} version ${skills[name].version}`);
    // Write after each upload so a later failure never loses a created skill's id.
    await writeFile(idsFile, `// Written by \`npm run skills:upload\`. Skill folder name -> Anthropic skill id and the version every call is pinned to.\nexport const uploadedSkills: Readonly<Record<string, { id: string; version: string }>> = ${JSON.stringify(Object.fromEntries(Object.entries(skills).sort()), null, 2)};\n`);
  }
}

// Worker startup check: every pinned version must exist, be readable with this key and carry the folder's name
// (Claude mounts it at /skills/<name>). Definite failures stop startup; an unreachable API (429, 5xx, timeout) only warns,
// because a broken pin still shows up on the first Messages call.
export async function verifyPinnedSkills(apiKey: string, skills = uploadedSkills, fetchImpl: typeof fetch = fetch, warn: (message: string) => void = console.warn) {
  // Checked at the same time: one at a time added about 5 s to every worker start.
  await Promise.all(Object.entries(skills).map(async ([name, pinned]) => {
    const label = `Pinned skill "${name}" (${pinned.id} version ${pinned.version})`;
    let read;
    try { read = await readPinned(pinned, apiKey, fetchImpl); } catch (error) { warn(`${label} could not be checked: ${error instanceof Error ? error.message : error}`); return; }
    if (missingStatuses.has(read.status)) throw new Error(`${label} is not readable with ANTHROPIC_API_KEY (HTTP ${read.status}). Re-run npm run skills:upload or fix the key's workspace.`);
    if (read.status >= 400) { warn(`${label} could not be checked (HTTP ${read.status}).`); return; }
    if (read.name !== name) throw new Error(`${label} is named "${read.name}", not "${name}". Run npm run skills:upload.`);
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) { console.error('ANTHROPIC_API_KEY is required.'); process.exit(1); }
  uploadSkills(process.argv.slice(2), apiKey).catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
