import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { generationBatchLimits } from '../../src/access/policy.js';
import { createSourcePreparer, decodedMediaLimitsFromEnvironment } from '../../src/projects/adapters.js';
import type { Project } from '../../src/projects/service.js';
import { runMediaTool } from '../../src/shared/media-tool.js';
import { createAudioExtractor } from '../../src/generation/audio.js';
import { readGenerationConfig } from '../../src/generation/config.js';
import { parseGenerationControls, resolveGenerationControls } from '../../src/generation/controls.js';
import { estimateCost } from '../../src/generation/firestore.js';
import { shortVideoPromptVersion } from '../../src/generation/prompts/short-video.js';
import { createGenerationProviders } from '../../src/generation/providers.js';
import { GenerationError, unknownUsage, type AttemptResult, type GenerationClaim, type ProviderRequest, type Selection, type ShortVideoContent, type Slot, type Transcript } from '../../src/generation/service.js';
import { createVideoRenderer, editFrames, type VideoTimeline } from '../../src/generation/video.js';
import { createVideoElements, elementsPromptVersion } from '../../src/generation/elements/design.js';
import { addTextCalls } from '../../src/generation/worker.js';

type CachedTranscript = AttemptResult<Transcript> & { elapsedMilliseconds: number };
type Usage = {
  transcript: { cached: boolean; model: string; seconds: number | null; usd: number | null; elapsedMilliseconds: number } | null;
  generate: { model: string | null; promptVersion: string | null; usage: AttemptResult<unknown>['usage']; usd: number | null; elapsedMilliseconds: number } | null;
  render: { elapsedMilliseconds: number } | null;
  totalMilliseconds: number;
  error?: string;
};

const usd = (micros: number | null) => micros === null ? null : micros / 1_000_000;
const json = async <T>(path: string): Promise<T | undefined> => JSON.parse(await readFile(path, 'utf8').catch(() => 'null')) ?? undefined;

export function parseVideoEvalArgs(args: string[]) {
  const { values } = parseArgs({ args, strict: true, options: {
    'run-paid': { type: 'boolean', default: false }, input: { type: 'string' }, output: { type: 'string' },
    videos: { type: 'string' }, settings: { type: 'string' },
  } });
  if (!values.input || !values.output) throw new Error('Pass --input <dir of .mp4> and --output <dir>.');
  // captions=off,editing=continuous,duration=30 -> the app's short_videos format controls.
  const formats = Object.fromEntries((values.settings ?? '').split(',').filter(Boolean).map(pair => {
    const [key, raw] = pair.split('=');
    const value = raw === 'on' ? true : raw === 'off' ? false : /^\d+$/.test(raw ?? '') ? Number(raw) : raw;
    return [key, value];
  }));
  return { paid: values['run-paid'], input: resolve(values.input), output: resolve(values.output), videos: values.videos?.split(',').filter(Boolean), settings: values.settings ?? '', formats };
}

export async function runVideoEvaluation(options: ReturnType<typeof parseVideoEvalArgs>, env = process.env) {
  const files = (await readdir(options.input)).filter(file => file.endsWith('.mp4')).sort();
  const names = files.map(file => file.slice(0, -4)).filter(name => !options.videos || options.videos.some(wanted => name === wanted || name.startsWith(`${wanted}-`)));
  if (!names.length) throw new Error('No input videos match --videos.');
  // A normal batch requests this many short_videos slots; each slot is one short.
  const count = generationBatchLimits.short_videos;
  const selection: Selection = { x_posts: 0, linkedin_posts: 0, short_videos: count };
  // The app always resolves controls against its built-in defaults (captions on, editing auto).
  const controls = resolveGenerationControls(parseGenerationControls(Object.keys(options.formats).length ? { formats: { short_videos: options.formats } } : undefined, selection), selection, { status: 'resolved', defaults: {} });
  const runDir = join(options.output, 'runs', shortVideoPromptVersion + (options.settings ? `+${options.settings}` : '') + (env.GENERATION_SHORT_VIDEO_ELEMENTS?.trim() === '1' ? `+${elementsPromptVersion}` : ''));
  const ffprobePath = env.FFPROBE_PATH?.trim() || 'ffprobe';
  const prepare = createSourcePreparer(ffprobePath);
  const plan = [];
  for (const name of names) {
    const source = join(options.input, `${name}.mp4`);
    const { durationSeconds } = await prepare(source, AbortSignal.timeout(120_000));
    plan.push({ name, source, durationSeconds, minutes: Math.round(durationSeconds / 6) / 10,
      transcriptCached: Boolean(await stat(join(options.output, 'transcripts', `${name}.json`)).catch(() => null)),
      alreadyRun: Boolean(await json<Usage>(join(runDir, name, 'usage.json')).then(usage => usage && !usage.error)) });
  }
  if (!options.paid) return { dryRun: true, runDir, shortsPerVideo: count, controls: controls.formats.short_videos, videos: plan.map(({ source: _, ...entry }) => entry) };

  const config = readGenerationConfig(env);
  if (!config || !env.FFPROBE_PATH) throw new Error('Paid runs need ANTHROPIC_API_KEY, DEEPGRAM_API_KEY, FFMPEG_PATH and FFPROBE_PATH (node --env-file=.env).');
  // The worker's own adapters, with the local file standing in for the Storage download.
  const providers = createGenerationProviders({ config, audio: createAudioExtractor({ ffmpegPath: config.ffmpegPath, readSource: () => { throw new Error('Eval reads the local source only.'); } }) });
  const elements = createVideoElements(config, env.FFPROBE_PATH);
  await mkdir(join(options.output, 'transcripts'), { recursive: true });
  const results = [];
  for (const entry of plan) {
    const dir = join(runDir, entry.name);
    if (entry.alreadyRun) { results.push({ name: entry.name, skipped: 'already run' }); continue; }
    await mkdir(dir, { recursive: true });
    const started = performance.now();
    const bytes = (await stat(entry.source)).size;
    // Only the fields the transcribe/generate/render path reads; storagePath just has to be present.
    const project = { id: entry.name, uid: 'eval', storagePath: 'eval/local-source', source: { name: `${entry.name}.mp4`, mimeType: 'video/mp4', bytes, durationSeconds: entry.durationSeconds, requiresProbe: false, fileId: entry.name } } as Project;
    const usage: Usage = { transcript: null, generate: null, render: null, totalMilliseconds: 0 };
    let metadata: ProviderRequest | undefined;
    try {
      const transcriptPath = join(options.output, 'transcripts', `${entry.name}.json`);
      let cached = await json<CachedTranscript>(transcriptPath);
      const reused = Boolean(cached);
      if (!cached) {
        const at = performance.now();
        // ponytail: skips the worker's extractMoments call; short_videos generation never reads moments.
        const result = await providers.transcribe(project, AbortSignal.timeout(config.stageTimeoutMilliseconds), async () => {}, entry.source);
        cached = { ...result, elapsedMilliseconds: Math.round(performance.now() - at) };
        await writeFile(transcriptPath, JSON.stringify(cached));
      }
      usage.transcript = { cached: reused, model: cached.model, seconds: cached.usage.seconds, usd: usd(estimateCost(cached.usage, cached.rates, 'transcribe').amountMicros), elapsedMilliseconds: cached.elapsedMilliseconds };
      const transcript = cached.value;
      const shorts = [];
      for (let ordinal = 1; ordinal <= count; ordinal++) {
        const slot: Slot = { id: `short_videos-${ordinal}`, feature: 'short_videos', ordinal, status: 'pending', attempts: 1, errorCode: null };
        let at = performance.now();
        // ponytail: previousOutputs stays empty; add earlier slots' outputs if the batch limit grows past 1.
        const generated = await providers.generate(transcript, slot, selection, AbortSignal.timeout(config.stageTimeoutMilliseconds), async value => { metadata = value; },
          { controls, actualDurationSeconds: entry.durationSeconds, previousOutputs: [], deadline: Date.now() + config.stageTimeoutMilliseconds,
            frames: (segments, signal) => editFrames(entry.source, segments, dir, config.ffmpegPath, env.FFPROBE_PATH!, decodedMediaLimitsFromEnvironment().maxPixels, signal) });
        usage.generate = { model: generated.model, promptVersion: generated.promptVersion, usage: generated.usage, usd: usd(estimateCost(generated.usage, generated.rates, 'generate').amountMicros), elapsedMilliseconds: Math.round(performance.now() - at) };
        await writeFile(join(dir, 'plan.json'), JSON.stringify({ settings: controls.formats.short_videos, sourceSeconds: entry.durationSeconds, model: generated.model, promptVersion: generated.promptVersion, shorts: [{ ordinal, value: generated.value }] }, null, 2));
        at = performance.now();
        const file = join(dir, `short-${ordinal}.mp4`);
        let timeline: VideoTimeline | undefined;
        const render = createVideoRenderer({ storage: { uploadFile: async (_path, local) => copyFile(local, file), remove: async () => {} }, readSource: () => createReadStream(entry.source), ffmpegPath: config.ffmpegPath, ffprobePath: env.FFPROBE_PATH, onTimeline: value => { timeline = value; }, elements });
        const claim = { project, batch: { controls }, slot, attempt: 1 } as GenerationClaim;
        const renderTimeout = config.videoRenderTimeoutMilliseconds ?? 600_000;
        // Graphics calls bill on the short's generate usage, as in the worker.
        const onUsage = (calls: NonNullable<AttemptResult<unknown>['usage']['textCalls']>) => {
          const total = addTextCalls(usage.generate!.usage, calls);
          usage.generate = { ...usage.generate!, usage: total, usd: usd(estimateCost(total, generated.rates, 'generate').amountMicros) };
        };
        const [asset] = await render(generated.value as ShortVideoContent, claim, transcript, AbortSignal.timeout(renderTimeout), { deadline: Date.now() + renderTimeout, onUsage });
        usage.render = { elapsedMilliseconds: Math.round(performance.now() - at) };
        const tiles = 18;
        await runMediaTool(config.ffmpegPath, ['-nostdin', '-v', 'error', '-y', '-i', file, '-vf', `fps=${tiles / asset!.durationSeconds!},scale=180:-1,tile=6x3`, '-frames:v', '1', join(dir, `short-${ordinal}-sheet.jpg`)], { timeout: 120_000 });
        shorts.push({ ordinal, file: `short-${ordinal}.mp4`, durationSeconds: asset!.durationSeconds, bytes: asset!.bytes, value: generated.value, timeline });
      }
      await writeFile(join(dir, 'plan.json'), JSON.stringify({ settings: controls.formats.short_videos, sourceSeconds: entry.durationSeconds, model: usage.generate?.model, promptVersion: usage.generate?.promptVersion, shorts }, null, 2));
    } catch (error) {
      usage.error = error instanceof GenerationError ? error.code : error instanceof Error ? error.message : 'eval_failed';
      if (!usage.generate && error instanceof GenerationError && metadata) usage.generate = { model: error.model ?? metadata.model, promptVersion: error.promptVersion ?? metadata.promptVersion ?? null, usage: error.usage ?? unknownUsage(), usd: usd(estimateCost(error.usage ?? unknownUsage(), metadata.rates, 'generate').amountMicros), elapsedMilliseconds: 0 };
    }
    usage.totalMilliseconds = Math.round(performance.now() - started);
    await writeFile(join(dir, 'usage.json'), JSON.stringify(usage, null, 2));
    results.push({ name: entry.name, error: usage.error ?? null, transcriptUsd: usage.transcript?.usd ?? null, transcriptCached: usage.transcript?.cached ?? null, generateUsd: usage.generate?.usd ?? null, seconds: Math.round(usage.totalMilliseconds / 1000) });
    console.error(JSON.stringify(results.at(-1)));
  }
  await writeReview(runDir, join(options.output, 'transcripts'));
  return { dryRun: false, runDir, results };
}

const escape = (text: string) => text.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(1).padStart(4, '0')}`;

export async function writeReview(runDir: string, transcriptDir: string) {
  const sections = [];
  for (const name of (await readdir(runDir, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()) {
    const usage = await json<Usage>(join(runDir, name, 'usage.json'));
    const plan = await json<{ settings: unknown; shorts: Array<{ ordinal: number; file?: string; durationSeconds?: number; value: ShortVideoContent; timeline?: VideoTimeline }> }>(join(runDir, name, 'plan.json'));
    const words = (await json<CachedTranscript>(join(transcriptDir, `${name}.json`)))?.value.words ?? [];
    const say = (from: number, to: number) => escape(words.slice(from, to + 1).map(word => word.text).join(' '));
    const cost = [usage?.transcript?.usd, usage?.generate?.usd].reduce<number>((sum, value) => sum + (value ?? 0), 0);
    const shorts = (plan?.shorts ?? []).map(short => {
      const edit = short.value.edit;
      return `<div class="short"><h3>Short ${short.ordinal}${short.durationSeconds ? ` (${short.durationSeconds.toFixed(1)}s)` : ''}</h3>
${short.file ? `<video controls preload="metadata" src="${name}/${short.file}"></video><img src="${name}/short-${short.ordinal}-sheet.jpg" alt="contact sheet">` : '<p>Not rendered.</p>'}
<p>Source: ${short.value.segments.map(segment => `${clock(segment.startSeconds)} - ${clock(segment.endSeconds)}`).join(', ')}</p>
<p>Caption style: ${edit?.captionStyle ?? 'none'}. Cuts: ${edit?.cuts.length ?? 0}. Punch-ins: ${edit?.punchIns.length ?? 0}. Keyword phrases: ${edit?.phrases.length ?? 0}.</p>
<ul>${(edit?.cuts ?? []).map(cut => `<li>cut (${cut.reason}): ${say(cut.from, cut.to)}</li>`).join('')}${(edit?.punchIns ?? []).map(punch => `<li>punch-in: ${say(punch.from, punch.to)}</li>`).join('')}</ul></div>`;
    }).join('\n');
    const key = `${runDir}/${name}`;
    sections.push(`<section><h2>${escape(name)}</h2>
<p>Cost $${cost.toFixed(3)} (Deepgram ${usage?.transcript?.usd ?? 'unknown'}${usage?.transcript?.cached ? ', cached' : ''}, Claude ${usage?.generate?.usd ?? 'unknown'}). Time ${Math.round((usage?.totalMilliseconds ?? 0) / 1000)}s (generate ${Math.round((usage?.generate?.elapsedMilliseconds ?? 0) / 1000)}s, render ${Math.round((usage?.render?.elapsedMilliseconds ?? 0) / 1000)}s).${usage?.error ? ` <b>Failed: ${escape(usage.error)}</b>` : ''}</p>
${shorts}
<p class="score" data-key="${escape(key)}">Selection <select name="selection"><option></option>${[1, 2, 3, 4, 5].map(n => `<option>${n}</option>`).join('')}</select>
Edit <select name="edit"><option></option>${[1, 2, 3, 4, 5].map(n => `<option>${n}</option>`).join('')}</select>
<input name="notes" placeholder="notes" size="60"></p></section>`);
  }
  await writeFile(join(runDir, 'review.html'), `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Short video review</title>
<style>body{font-family:sans-serif;max-width:1100px;margin:auto;padding:1em}section{border-top:1px solid #ccc;padding:1em 0}video{height:480px;margin-right:1em;vertical-align:top}img{max-width:560px;vertical-align:top}</style></head><body>
<h1>${escape(runDir.split('/').at(-1)!)}</h1>
${sections.join('\n')}
<script>
for (const row of document.querySelectorAll('.score')) for (const field of row.querySelectorAll('select,input')) {
  const id = row.dataset.key + ':' + field.name;
  field.value = localStorage.getItem(id) ?? '';
  field.addEventListener('change', () => localStorage.setItem(id, field.value));
}
</script></body></html>\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseVideoEvalArgs(process.argv.slice(2));
    console.log(JSON.stringify(await runVideoEvaluation(options), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Video evaluation failed.');
    process.exitCode = 1;
  }
}
