import { mkdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { anthropic as anthropicTools, createAnthropic } from '@ai-sdk/anthropic';
import { jsonSchema, stepCountIs, streamText, tool, type LanguageModel, type ModelMessage, type UserContent } from 'ai';
import { runMediaTool } from '../../shared/media-tool.js';
import { knownAnthropicModels, shortVideoLimits, type GenerationConfig } from '../config.js';
import { containerId, ephemeralCache, lastTextObject, mayBeBilled, measuredCalls, skillContainer, sumUsage, tagged, unparsed } from '../providers.js';
import { GenerationError } from '../service.js';
import { uploadedSkills } from '../skills/ids.js';
import type { VideoElements } from '../video.js';
import { createElementsRenderer } from './render.js';
import { soundList, soundNames } from './sounds.js';
import type { Composition, ElementsInput, ElementsRenderer, ElementsResult } from './types.js';

export const elementsPromptVersion = 'elements-v6';
// Same on every call so the cache holds; raise after the eval if quality needs it.
const graphicsEffort = 'low';
// Thinking counts against this; at 16000 the design call hit the cap on 2 of 5 spike shorts.
const graphicsMaxOutputTokens = 32_000;
// Attached to every graphics call at their pinned versions; Claude opens the ones it needs through code execution.
export const graphicsSkills = ['choosing-video-graphics', 'video-motion-design', 'video-visual-design', 'hyperframes-pages'] as const;
// Server-run tool: the container where Claude opens the attached skills.
const codeExecution = anthropicTools.tools.codeExecution_20250825();

/** The graphics stage as the worker and the eval build it; undefined when config leaves it off. */
export function createVideoElements(config: GenerationConfig, ffprobePath: string): VideoElements | undefined {
  if (!config.elements) return undefined;
  const renderer = createElementsRenderer({ ffmpegPath: config.ffmpegPath, ffprobePath, headlessShellPath: config.elements.headlessShellPath });
  const anthropic = createAnthropic({ apiKey: config.anthropicKey });
  return { renderer, design: input => designElements(input, { renderer, anthropic, model: config.videoModel, ffmpegPath: config.ffmpegPath }) };
}

type Part = Exclude<UserContent, string>[number];
type Edit = { find: string; replace: string };
type Page = Pick<Composition, 'mode' | 'html'>;
type LookOutput = { text: string; stills?: Array<{ time: number; data: string }> };

// The loop's step cap; the one repair turn gets its own smaller cap.
const maxSteps = 16;
const repairSteps = 6;
const maxLooks = 4;
const maxLookTimes = 6;
// pause_turn: the server tool loop stopped early; the turn is sent back to continue, at most this many times per run.
const maxResumes = 3;
// The critic's images (entrance strips and stills), and the designer's budget to act on its critique.
const maxCritiqueImages = 10;
const reviseSteps = 6;
const reviseLooks = 2;

const text = { type: 'string' } as const;
const seconds = { type: 'number' } as const;
const object = (properties: Record<string, unknown>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const schema = jsonSchema<Record<string, unknown>>(object({
  plan: object({ elements: { type: 'array', items: object({ id: text, fromSeconds: seconds, toSeconds: seconds, treatment: text, why: text }) }, skipped: text,
    sounds: { type: 'array', items: object({ sound: { type: 'string', enum: soundNames }, atSeconds: seconds }) } }),
}));
const criticSchema = jsonSchema<Record<string, unknown>>(object({
  verdict: { type: 'string', enum: ['ship', 'fix'] },
  fixes: { type: 'array', items: object({ atSeconds: seconds, problem: text, instead: text }) },
}));
type Critique = { verdict: 'ship' | 'fix'; fixes: Array<{ atSeconds: number; problem: string; instead: string }> };

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
let guide: Promise<string> | undefined;
const loadGuide = () => guide ??= readFile(here('guide.md'), 'utf8').then(text => text.replace('{{sounds}}', soundList)).catch(error => { guide = undefined; throw error; });
let critic: Promise<string> | undefined;
const loadCritic = () => critic ??= readFile(here('critic.md'), 'utf8').catch(error => { critic = undefined; throw error; });

const round2 = (value: number) => Math.round(value * 100) / 100;
/** Times the model schedules against: 3 decimals keep Math.round(t * 30) on the exact frame (2 decimals can put a cut's n/30 a frame off). */
const round3 = (value: number) => Math.round(value * 1000) / 1000;
const fps = shortVideoLimits.framesPerSecond;
/** The midpoint of the frame a time falls in, so the renderer's floor lands on that frame even when the time is the frame's own start (370 / 30 is 12.333..., never frame 369). */
export const frameMidpoint = (time: number) => Math.round((Math.floor(time * fps + 1e-6) + 0.5) / fps * 1000) / 1000;
const evenTimes = (duration: number, count: number) => Array.from({ length: count }, (_, index) => round2((index + 0.5) * duration / count));
const stripOffsets = [-0.1, 0.1, 0.25, 0.45, 0.8];
/** Picks count items spread across the list, always keeping the last. */
const spread = <T>(items: T[], count: number) => items.length <= count ? items : count < 2 ? items.slice(items.length - count) : Array.from({ length: count }, (_, i) => items[Math.round(i * (items.length - 1) / (count - 1))]);
/** A strip of frames across each element's entrance, then mid-holds past the strip and the middle of the two longest gaps; at most maxCritiqueImages images, strips first. */
export function critiqueTimes(plan: Composition['plan'], duration: number) {
  const inShort = (times: number[]) => [...new Set(times.filter(time => time >= 0 && time < duration).map(frameMidpoint))].sort((a, b) => a - b);
  const elements = plan.elements.map((element, index) => ({ ...element, index: index + 1 })).sort((a, b) => a.fromSeconds - b.fromSeconds);
  const strips = spread(elements.map(element => ({ element, times: inShort(stripOffsets.map(offset => Math.max(0, Math.min(element.fromSeconds + offset, element.toSeconds - 0.001)))) }))
    .filter(strip => strip.times.length), maxCritiqueImages);
  const holds = elements.map(element => (element.fromSeconds + element.toSeconds) / 2).filter((middle, index) => middle > elements[index].fromSeconds + stripOffsets.at(-1)!);
  const gaps = elements.slice(1).map((element, index) => ({ at: (elements[index].toSeconds + element.fromSeconds) / 2, size: element.fromSeconds - elements[index].toSeconds }))
    .filter(gap => gap.size > 1).sort((a, b) => b.size - a.size).slice(0, 2).map(gap => gap.at);
  return { strips, stills: spread(inShort([...holds, ...gaps]), maxCritiqueImages - strips.length) };
}

/** Applies each edit in order; every find must occur exactly once in the html it is applied to. */
export function applyEdits(html: string, edits: Edit[]): { html: string } | { error: string } {
  for (const [index, edit] of edits.entries()) {
    const count = edit.find ? html.split(edit.find).length - 1 : 0;
    if (count !== 1) return { error: `Edit ${index + 1}: find text occurs ${count} times, it must occur exactly once.` };
    html = html.replace(edit.find, () => edit.replace);
  }
  return { html };
}

async function shortStills(input: ElementsInput, ffmpegPath: string) {
  const directory = join(input.directory, 'design-stills');
  await mkdir(directory, { recursive: true });
  const times = evenTimes(input.durationSeconds, Math.min(12, Math.max(8, Math.round(input.durationSeconds / 5))));
  const paths = times.map((_, index) => join(directory, `${index}.jpg`));
  // One process: a failed frame cannot leave sibling extractions running.
  await runMediaTool(ffmpegPath, [
    '-nostdin', '-v', 'error', '-y',
    ...times.flatMap(time => ['-ss', String(time), '-i', input.shortPath]),
    ...paths.flatMap((path, index) => ['-map', `${index}:v:0`, '-frames:v', '1', '-vf', 'scale=540:-2', '-q:v', '4', path]),
  ], { signal: input.signal, timeout: 60_000 });
  return Promise.all(times.map(async (time, index) => ({ time, image: await readFile(paths[index]) })));
}

/** Sets or clears the message-level cache breakpoint, keeping any other provider options. */
function cached(message: ModelMessage, on: boolean): ModelMessage {
  const { cacheControl: _, ...anthropic } = (message.providerOptions?.anthropic ?? {}) as Record<string, unknown>;
  return { ...message, providerOptions: { ...message.providerOptions, anthropic: on ? { ...anthropic, ...ephemeralCache.anthropic } : anthropic } } as ModelMessage;
}

export async function designElements(input: ElementsInput, deps: {
  renderer: ElementsRenderer; anthropic: (modelId: string) => LanguageModel; model: string; ffmpegPath: string; now?: () => number; skills?: typeof uploadedSkills;
}): Promise<ElementsResult> {
  const now = deps.now ?? Date.now;
  const calls: ElementsResult['usage'] = [];
  const knownModel = Object.hasOwn(knownAnthropicModels, deps.model) ? knownAnthropicModels[deps.model] : undefined;
  let page: Page | undefined;
  let looks = 0;
  let lookLimit = maxLooks;
  let container: string | undefined;
  const uploaded = deps.skills ?? uploadedSkills;
  // Breakpoints: the guide, the short's data, the previous step's last message and this step's last message.
  let previous = -1;
  const words = input.words.map(word => [word.text, round3(word.start), round3(word.end)]);
  const anthropicOptions = { structuredOutputMode: 'outputFormat', fallbacks: 'default', ...(knownModel ? { thinking: knownModel.thinking, effort: graphicsEffort } : {}) } as const;
  const pageProblems = (current: Page) => deps.renderer.check({ ...current, plan: { elements: [], skipped: '' } }, input);
  const report = (problems: string[]) => {
    const status = problems.length ? tagged('renderer_problems', problems) : 'no problems';
    return `${status}\n${lookLimit - looks} looks left.`;
  };

  const tools = {
    write_page: tool({
      description: 'Sets the whole page: mode "overlay" or "full-frame", and the complete html. Runs the renderer check and returns every problem with its fix, or "no problems". Use edit_page for changes smaller than the page.',
      inputSchema: jsonSchema<Page>(object({ mode: { type: 'string', enum: ['overlay', 'full-frame'] }, html: text })),
      execute: async (next: Page) => {
        // The schema is advisory: an unknown mode would skip the full-frame check and then render as full-frame.
        if (next?.mode !== 'overlay' && next?.mode !== 'full-frame') return 'Refused: mode must be exactly "overlay" or "full-frame". The page is unchanged.';
        if (typeof next.html !== 'string' || !next.html.trim()) return 'Refused: html must be a non-empty string. The page is unchanged.';
        page = { mode: next.mode, html: next.html };
        return report(pageProblems(page));
      },
    }),
    edit_page: tool({
      description: 'Find/replace edits on the current page, applied in order; each find must occur exactly once in the page as edited so far and is replaced by its replace. Returns the check problems, or which edit failed and why, with no edit applied.',
      inputSchema: jsonSchema<{ edits: Edit[] }>(object({ edits: { type: 'array', items: object({ find: text, replace: text }) } })),
      execute: async ({ edits }: { edits: Edit[] }) => {
        if (!page) return 'There is no page yet; call write_page first.';
        const edited = applyEdits(page.html, edits);
        if ('error' in edited) return `${edited.error} No edits were applied.`;
        page = { ...page, html: edited.html };
        return report(pageProblems(page));
      },
    }),
    look: tool({
      description: `PNG stills at half scale (540 px wide, so 40 px text shows as 20 px) of the current page over the short at the given times in seconds, each showing the frame its time falls in (labelled with that frame's midpoint), up to ${maxLookTimes} times per call, within the look budget. A page that fails the check returns its problems instead.`,
      inputSchema: jsonSchema<{ times: number[] }>(object({ times: { type: 'array', items: seconds } })),
      execute: async ({ times }: { times: number[] }): Promise<LookOutput> => {
        if (!page) return { text: 'There is no page yet; call write_page first.' };
        if (looks >= lookLimit) return { text: `Refused: all ${lookLimit} looks are used. Finish with edits you are sure of, then return the plan.` };
        const shown = page;
        const problems = pageProblems(shown);
        // A page that fails the check never runs, so this costs no look.
        if (problems.length) return { text: `No stills: the page fails the check.\n${report(problems)}` };
        const valid = [...new Set(times.filter(time => time >= 0 && time < input.durationSeconds).map(frameMidpoint))].slice(0, maxLookTimes);
        if (!valid.length) return { text: `No valid times; use times from 0 to ${input.durationSeconds} s.` };
        looks++;
        const paths = await deps.renderer.stills({ ...shown, plan: { elements: [], skipped: '' } }, input, valid);
        return { text: `Look ${looks} of ${lookLimit}.`, stills: await Promise.all(paths.map(async (path, index) => ({ time: valid[index], data: (await readFile(path)).toString('base64') }))) };
      },
      toModelOutput: ({ output }: { output: LookOutput }) => output.stills
        ? { type: 'content' as const, value: [{ type: 'text' as const, text: output.text }, ...output.stills.flatMap(still => [
          { type: 'text' as const, text: `Page at ${still.time} s` },
          { type: 'file' as const, data: { type: 'data' as const, data: still.data }, mediaType: 'image/png' },
        ])] }
        : { type: 'text' as const, value: output.text },
    }),
    code_execution: codeExecution,
  };

  const run = async (system: string, messages: ModelMessage[], steps: number, purpose: 'create' | 'edit', promptVersion: string) => {
    let startedAt = now();
    let inFlight = false;
    let streamError: unknown;
    const record = (measured: unknown, model: string, elapsed = now() - startedAt) => {
      calls.push(...measuredCalls({ purpose, model, promptVersion, elapsedMilliseconds: Math.max(0, elapsed) }, measured));
      inFlight = false;
    };
    const replies: ModelMessage[] = [];
    let used = 0;
    try {
      for (let resumes = 0; ; resumes++) {
        // Streamed so a long page is not cut off by the HTTP client's wait for response headers.
        const result = streamText({
          model: deps.anthropic(deps.model), system: { role: 'system', content: system, providerOptions: ephemeralCache }, messages: [...messages, ...replies], tools,
          output: lastTextObject(schema),
          providerOptions: { anthropic: { ...anthropicOptions, ...skillContainer(graphicsSkills, container, uploaded) } },
          maxOutputTokens: graphicsMaxOutputTokens, maxRetries: 0, abortSignal: input.signal, stopWhen: stepCountIs(steps - used),
          prepareStep: ({ messages: current }) => {
            startedAt = now();
            inFlight = true;
            const latest = current.length - 1;
            const keep = [previous, latest];
            previous = latest;
            // Index 0 is the short's data, cached on its own last part. Later steps reuse the container the skills were opened in.
            return {
              messages: current.map((message, index) => index === 0 ? message : cached(message, keep.includes(index))),
              ...(container ? { providerOptions: { anthropic: { container: { id: container } } } } : {}),
            };
          },
          // Fires before the step's tools run, so a stage abort during look still bills the call.
          onLanguageModelCallEnd: call => record(call.usage, call.modelId || deps.model, call.performance.responseTimeMs),
          onStepFinish: step => { container = containerId(step) ?? container; },
          onError: ({ error }) => { streamError ??= error; },
        });
        const done = await result.steps;
        // The result promises only report that nothing was generated; the cause arrives through onError.
        if (streamError) throw streamError;
        const step = done.at(-1)!;
        used += done.length;
        // responseMessages holds every step's messages; response.messages holds only the last step's.
        replies.push(...await result.responseMessages);
        // pause_turn maps to stop but carries no answer: send the turn back to continue while steps remain.
        if (step.rawFinishReason === 'pause_turn') {
          if (resumes < maxResumes && used < steps) continue;
          return { plan: undefined, messages: replies };
        }
        // Out of steps while still calling tools: no plan, but the page may be fine, so the caller can repair.
        if (step.finishReason === 'tool-calls') return { plan: undefined, messages: replies };
        if (step.finishReason !== 'stop') throw new GenerationError(502, 'incomplete_generated_output', 'The graphics response did not finish normally.');
        const output = await result.output;
        if (output === unparsed) throw new GenerationError(502, 'elements_invalid_output', 'The graphics plan could not be read.');
        return { plan: (output as { plan: Composition['plan'] }).plan, messages: replies };
      }
    } catch (caught) {
      const error = streamError ?? caught;
      if (inFlight && ((error as { usage?: unknown } | null)?.usage || mayBeBilled(error))) record((error as { usage?: unknown } | null)?.usage, deps.model);
      throw error;
    }
  };

  // One fresh-eyed call on the finished page: frames, words and plan only, no tools and no design conversation.
  const critique = async (composition: Composition): Promise<Critique | undefined> => {
    const { strips, stills } = critiqueTimes(composition.plan, input.durationSeconds);
    const times = [...new Set([...strips.flatMap(strip => strip.times), ...stills])];
    const [system, paths] = await Promise.all([loadCritic(), deps.renderer.stills(composition, input, times)]);
    const pathAt = (time: number) => paths[times.indexOf(time)];
    // One ffmpeg pass tiles each strip's 540-wide frames at 216 wide, so a strip costs about one still.
    const directory = join(input.directory, 'critique-strips');
    await mkdir(directory, { recursive: true });
    const stripPaths = strips.map((_, index) => join(directory, `${index}.png`));
    let next = 0;
    const tiles = strips.map((strip, index) => {
      const frames = strip.times.map(() => next++);
      return `${frames.map(frame => `[${frame}:v]scale=216:-2[f${frame}]`).join(';')};${frames.map(frame => `[f${frame}]`).join('')}${frames.length > 1 ? `hstack=inputs=${frames.length}` : 'null'}[s${index}]`;
    });
    if (strips.length) await runMediaTool(deps.ffmpegPath, [
      '-nostdin', '-v', 'error', '-y', ...strips.flatMap(strip => strip.times.flatMap(time => ['-i', pathAt(time)])),
      '-filter_complex', tiles.join(';'), ...stripPaths.flatMap((path, index) => ['-map', `[s${index}]`, '-frames:v', '1', path]),
    ], { signal: input.signal, timeout: 60_000 });
    const images = [
      ...strips.map(({ element, times: frames }, index) => ({ at: frames[0], path: stripPaths[index], label: `Element ${element.index} (${round2(element.fromSeconds)}-${round2(element.toSeconds)} s, ${element.treatment}): entrance frames at ${frames.join(', ')} s, left to right` })),
      ...stills.map(time => ({ at: time, path: pathAt(time), label: `Short at ${time} s` })),
    ].sort((a, b) => a.at - b.at);
    const content: UserContent = [
      { type: 'text', text: `${tagged('words', words)}\nwords are [text, start, end] in seconds; the short is ${round2(input.durationSeconds)} s.\n${tagged('plan', composition.plan)}\nFrames of the finished short follow: entrance strips and stills, in time order.` },
      ...(await Promise.all(images.map(image => readFile(image.path)))).flatMap((data, index): Part[] => [{ type: 'text', text: images[index].label }, { type: 'file', data, mediaType: 'image/png' }]),
      { type: 'text', text: 'Critique it.' },
    ];
    const startedAt = now();
    let streamError: unknown;
    let recorded = false;
    const record = (measured: unknown, model: string, elapsed = now() - startedAt) => {
      calls.push(...measuredCalls({ purpose: 'critique', model, promptVersion: `${elementsPromptVersion}+critic`, elapsedMilliseconds: Math.max(0, elapsed) }, measured));
      recorded = true;
    };
    try {
      const result = streamText({
        model: deps.anthropic(deps.model), system, messages: [{ role: 'user', content }], output: lastTextObject(criticSchema),
        providerOptions: { anthropic: anthropicOptions },
        maxOutputTokens: graphicsMaxOutputTokens, maxRetries: 0, abortSignal: input.signal,
        onLanguageModelCallEnd: call => record(call.usage, call.modelId || deps.model, call.performance.responseTimeMs),
        onError: ({ error }) => { streamError ??= error; },
      });
      await result.steps;
      if (streamError) throw streamError;
      const output = await result.output;
      return output === unparsed ? undefined : output as Critique;
    } catch (caught) {
      const error = streamError ?? caught;
      if (!recorded && ((error as { usage?: unknown } | null)?.usage || mayBeBilled(error))) record((error as { usage?: unknown } | null)?.usage, deps.model);
      throw error;
    }
  };

  try {
    // Without the skills the page would be designed blind; the plain short ships instead.
    const missing = graphicsSkills.filter(name => !Object.hasOwn(uploaded, name));
    if (missing.length) throw new GenerationError(502, 'elements_skills_missing', `Graphics skills are not uploaded: ${missing.join(', ')}. Run npm run skills:upload.`);
    const [system, stills] = await Promise.all([loadGuide(), shortStills(input, deps.ffmpegPath)]);
    const short = {
      durationSeconds: input.durationSeconds,
      words,
      shots: input.shots.map(shot => ({ from: round3(shot.from), to: round3(shot.to), zoom: round2(shot.zoom), face: shot.face, ...(shot.face2 ? { face2: shot.face2 } : {}) })),
      captionBox: input.captionBox ?? null,
      captionPages: input.captionPages?.map(page => ({ from: round3(page.from), to: round3(page.to), text: page.text, ...(page.box ? { box: page.box } : {}) })) ?? null,
      brandVariables: input.brandVariables,
      fonts: Object.entries(input.fonts).map(([family, font]) => ({ family, file: basename(font.path), weight: font.weight, style: font.style, metrics: font.metrics })),
    };
    // The guide is identical for every short, so it is the cached prefix; the short's own data is cached for every later step.
    const first: ModelMessage = { role: 'user', content: [
      { type: 'text', text: `${tagged('short', short)}\nwords are [text, start, end] in seconds on the short's clock. shots are on the same clock; face is the speaker's face box in output pixels, null when no face was detected in that shot (never a guess); face2, when present, is the second person's face in a split-screen shot, or in a wide-layout shot the same speaker in the whole-frame card above the close-up (face). captionPages are the burned-in caption pages, null when captions are off; a page's box, when present, replaces captionBox while it shows. Font metrics are fractions of the font size; descender is a positive fraction below the baseline. Stills of the short follow.` },
      ...stills.flatMap(({ time, image }): Part[] => [{ type: 'text', text: `Short at ${time} s` }, { type: 'file', data: image, mediaType: 'image/jpeg' }]),
      { type: 'text', text: `Design the graphics for this short with the tools, then return the plan. The page that ships is the current page. Budget: ${maxSteps} steps, ${maxLooks} look calls of up to ${maxLookTimes} times each.`, providerOptions: ephemeralCache },
    ] };

    const designed = await run(system, [first], maxSteps, 'create', elementsPromptVersion);
    // The designer's conversation up to the page that ships, so the critique continues it.
    let history = [first, ...designed.messages];
    let plan = designed.plan;
    if (plan && !plan.elements.length) return { composition: null, usage: calls };
    const problems = !plan ? ['no plan returned: all steps were used'] : !page ? ['no page written: the plan has elements but write_page was never called'] : deps.renderer.check({ ...page, plan }, input);
    // A page that already passes its checks only gets advice; if the repair for advice fails, that page ships.
    const shippable = problems.length ? null : { page: page!, plan: plan! };
    if (shippable) {
      problems.push(...await deps.renderer.measure({ ...shippable.page, plan: shippable.plan }, input).catch(() => { input.signal.throwIfAborted(); return []; }));
    }
    if (problems.length) {
      const repair: ModelMessage = { role: 'user', content: `${tagged('renderer_problems', problems)}\n${shippable ? 'Fix what is real' : 'The current page and plan cannot ship. Fix them'} with the tools, then return the plan again. Budget: ${repairSteps} steps.` };
      try {
        const repaired = await run(system, [...history, repair], repairSteps, 'edit', `${elementsPromptVersion}+repair`);
        plan = repaired.plan;
        if (!plan) throw new GenerationError(502, 'elements_invalid_output', `The graphics repair used all ${repairSteps} steps without a final answer.`);
        if (!plan.elements.length) return { composition: null, usage: calls };
        if (shippable && (!page || deps.renderer.check({ ...page, plan }, input).length)) throw new Error('repair broke the page');
        history = [...history, repair, ...repaired.messages];
      } catch (error) {
        if (!shippable || input.signal.aborted) throw error;
        ({ page, plan } = shippable);
      }
    }
    if (!page || !plan) throw new GenerationError(502, 'elements_invalid_output', 'The graphics plan has elements but no page.');
    const composition: Composition = { ...page, plan };
    const remaining = deps.renderer.check(composition, input);
    if (remaining.length) throw new GenerationError(502, 'elements_check_failed', `The graphics page still has renderer problems: ${remaining.join('; ')}`);
    // The critique only ever improves on this page: if it or the revision fails, this page ships.
    const critiqued = await critique(composition).catch(() => { input.signal.throwIfAborted(); return undefined; });
    if (critiqued?.verdict !== 'fix' || !critiqued.fixes.length) return { composition, usage: calls };
    lookLimit = looks + reviseLooks;
    const revise: ModelMessage = { role: 'user', content: `${tagged('critique', critiqued.fixes)}\nA senior motion designer reviewed frames of your finished page and ranked these fixes, most important first. Make the ones that hold up against the short with the tools, look at what you changed, then return the plan again. The current page passes the check and ships if you change nothing. Budget: ${reviseSteps} steps and ${reviseLooks} looks.` };
    try {
      const revised = (await run(system, [...history, revise], reviseSteps, 'edit', `${elementsPromptVersion}+revise`)).plan;
      const candidate = revised?.elements.length && page ? { ...page, plan: revised } : undefined;
      // The revision ships only if it also clears the face and caption measure; an unchanged page keeps the one already measured.
      if (candidate && (candidate.html !== composition.html || candidate.mode !== composition.mode) && !deps.renderer.check(candidate, input).length && !(await deps.renderer.measure(candidate, input)).length) return { composition: candidate, usage: calls };
    } catch (error) {
      if (input.signal.aborted) throw error;
    }
    return { composition, usage: calls };
  } catch (error) {
    const aborted = input.signal.aborted;
    const failure = error instanceof GenerationError ? error : new GenerationError(502, aborted
      ? (input.signal.reason as { name?: string } | undefined)?.name === 'TimeoutError' ? 'elements_timeout' : 'elements_aborted'
      : 'elements_failed', 'The graphics could not be designed.', false);
    failure.usage = sumUsage(calls);
    failure.model ??= deps.model;
    failure.promptVersion ??= elementsPromptVersion;
    throw failure;
  }
}
