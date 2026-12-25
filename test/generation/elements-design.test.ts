import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { APICallError } from 'ai';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { applyEdits, critiqueTimes, designElements, elementsPromptVersion, frameMidpoint, graphicsSkills } from '../../src/generation/elements/design.js';
import type { Composition, ElementsInput, ElementsRenderer } from '../../src/generation/elements/types.js';
import { GenerationError } from '../../src/generation/service.js';
import { parseVideoEvalArgs, runVideoEvaluation } from '../../evals/video/run.js';

const execute = promisify(execFile);

const html = '<div id="stage" data-composition-id="main"><b id="hero" style="opacity:0">FOCUS</b></div>';
const plan = (elements = 1) => ({ plan: { elements: Array.from({ length: elements }, () => ({ id: 'e1', fromSeconds: 1, toSeconds: 3, treatment: '4 kicker + hero', why: 'stressed word' })), skipped: 'rest' } });
type Call = { name: string; input: unknown };
const write = (page = html): Call => ({ name: 'write_page', input: { mode: 'overlay', html: page } });
const look = (times = [1.2, 2, 2.9, 99]): Call => ({ name: 'look', input: { times } });
const edit = (find: string, replace: string): Call => ({ name: 'edit_page', input: { edits: [{ find, replace }] } });
const usage = { inputTokens: { total: 1000, noCache: 100, cacheRead: 800, cacheWrite: 100 }, outputTokens: { total: 50, text: 50, reasoning: 0 } };
// A raw step: stream parts as given, then a finish with its raw stop reason and the container the step ran in.
type Raw = { parts: unknown[]; raw: string; unified: 'stop' | 'tool-calls' };
const raw = (parts: unknown[], rawReason = 'end_turn', unified: Raw['unified'] = 'stop'): Raw => ({ parts, raw: rawReason, unified });
const skillRead = (id: string, command = 'cat /skills/video-motion-design/SKILL.md') => [
  { type: 'tool-call', toolCallId: id, toolName: 'code_execution', input: JSON.stringify({ type: 'bash_code_execution', command }), providerExecuted: true },
  { type: 'tool-result', toolCallId: id, toolName: 'code_execution', result: { type: 'bash_code_execution_result', stdout: '# skill', stderr: '', return_code: 0, content: [] } },
];
const textPart = (text: string, id = 't') => [{ type: 'text-start', id }, { type: 'text-delta', id, delta: text }, { type: 'text-end', id }];
const container = { anthropic: { container: { id: 'container-1', expiresAt: '2026-12-23T00:00:00Z', skills: null } } };
const reply = (value: unknown, id: number) => ({ stream: convertArrayToReadableStream([
  { type: 'response-metadata' as const, id: `r${id}`, modelId: 'claude-opus-5-5', timestamp: new Date(0) },
  ...(value && typeof value === 'object' && 'parts' in value
    ? [...(value as Raw).parts as never[], { type: 'finish' as const, finishReason: { unified: (value as Raw).unified, raw: (value as Raw).raw }, usage, providerMetadata: container }]
    : Array.isArray(value)
    ? (value as Call[]).map((call, index) => ({ type: 'tool-call' as const, toolCallId: `c${id}-${index}`, toolName: call.name, input: JSON.stringify(call.input) }))
    : [{ type: 'text-start' as const, id: 't' }, { type: 'text-delta' as const, id: 't', delta: JSON.stringify(value) }, { type: 'text-end' as const, id: 't' }]),
  ...(value && typeof value === 'object' && 'parts' in value ? [] : [{ type: 'finish' as const, finishReason: Array.isArray(value) ? { unified: 'tool-calls' as const, raw: 'tool_use' } : { unified: 'stop' as const, raw: 'end_turn' }, usage }]),
]) });
const uploaded = Object.fromEntries(graphicsSkills.map((name, index) => [name, { id: `skill_${index}`, version: `10${index}` }]));
const httpError = (statusCode?: number) => new APICallError({ message: 'failed', url: 'https://api', requestBodyValues: {}, statusCode, isRetryable: false });

/** Each reply is a list of tool calls (one model step) or the final answer. */
const ship = { verdict: 'ship', fixes: [] };
/** Critic calls (recognised by their system prompt) answer from critiques, then ship; their stills (the only ones with a plan) are kept apart. */
async function setup(replies: unknown[], problems: (composition: Composition) => string[] = () => [], beforeStills?: (signal: AbortSignal) => Promise<void>, skills: typeof uploaded = uploaded, measure: ElementsRenderer['measure'] = async () => [], critiques: unknown[] = []) {
  const directory = await mkdtemp(join(tmpdir(), 'elements-design-'));
  const ffmpeg = join(directory, 'ffmpeg');
  await writeFile(ffmpeg, `#!/bin/sh\necho run >> '${directory}/ffmpeg.log'\nfor a; do case "$a" in *.jpg|*/critique-strips/*) printf x > "$a";; esac; done\n`);
  await chmod(ffmpeg, 0o755);
  const stills: number[][] = [];
  const critiqueStills: number[][] = [];
  const renderer: ElementsRenderer = {
    check: problems,
    stills: async (composition, _input, times) => {
      (composition.plan.elements.length ? critiqueStills : stills).push(times);
      await beforeStills?.(input.signal);
      return Promise.all(times.map(async (time, index) => { const path = join(directory, `still-${stills.length}-${index}.png`); await writeFile(path, `png ${time}`); return path; }));
    },
    render: async () => { throw new Error('not used'); },
    measure,
  };
  const controller = new AbortController();
  let next = 0;
  const model = new MockLanguageModelV4({ modelId: 'claude-opus-5-5', doStream: async () => {
    const value = replies[next++];
    if (value === undefined || value instanceof Error) throw value ?? new Error('no reply');
    return reply(value, next);
  } });
  let critiqued = 0;
  const critic = new MockLanguageModelV4({ modelId: 'claude-opus-5-5', doStream: async () => {
    const value = critiques[critiqued++] ?? ship;
    if (value instanceof Error) throw value;
    return reply(value, 100 + critiqued);
  } });
  const criticPrompt = await readFile(new URL('../../src/generation/elements/critic.md', import.meta.url), 'utf8');
  const routed = new MockLanguageModelV4({ modelId: 'claude-opus-5-5', doStream: async options => (options.prompt[0].content === criticPrompt ? critic : model).doStream(options) });
  const input: ElementsInput = {
    shortPath: join(directory, 'short.mp4'), durationSeconds: 30, words: [{ text: 'focus', start: 2.01234, end: 2.4 }],
    shots: [{ from: 0, to: 371 / 30, zoom: 1, face: { x: 300, y: 400, width: 400, height: 500 } }, { from: 371 / 30, to: 30, zoom: 1.2, face: null }],
    captionBox: { x: 90, y: 1300, width: 900, height: 200 }, captionPages: [{ from: 2, to: 3, text: 'focus on one thing' }], brandVariables: { '--brand-ink': '#fff' },
    fonts: { 'Noto Sans': { path: '/fonts/NotoSans-Bold.ttf', weight: 700, style: 'normal', metrics: { capHeight: 0.714, xHeight: 0.536, ascender: 1.069, descender: 0.293, averageWidth: 0.55 } } },
    directory, signal: controller.signal,
  };
  const run = () => designElements(input, { renderer, anthropic: () => routed, model: 'claude-opus-5-5', ffmpegPath: ffmpeg, now: () => 0, skills });
  return { run, model, critic, stills, critiqueStills, directory, controller, cleanup: () => rm(directory, { recursive: true, force: true }) };
}

type Prompt = Array<{ role: string; content: unknown; providerOptions?: { anthropic?: { cacheControl?: unknown } } }>;
const promptText = (call: { prompt: unknown }) => JSON.stringify(call.prompt);
const toolResults = (call: { prompt: unknown }) => (call.prompt as Prompt).filter(message => message.role === 'tool').flatMap(message => message.content as Array<{ toolName: string; output: { type: string; value: unknown } }>);
const breakpoints = (call: { prompt: unknown }) => (promptText(call).match(/"cacheControl"/g) ?? []).length;

test('no page and an empty plan returns no composition', async () => {
  const { run, model, stills, cleanup } = await setup([plan(0)]);
  try {
    const result = await run();
    assert.equal(result.composition, null);
    assert.equal(stills.length, 0);
    assert.equal(model.doStreamCalls.length, 1);
    assert.deepEqual(result.usage.map(call => call.purpose), ['create']);
  } finally { await cleanup(); }
});

const fix = { verdict: 'fix', fixes: [{ atSeconds: 1.6, problem: 'flat box parked on the chest', instead: 'draw it larger, centred above the captions' }] };
test('a passing page with elements gets one critic call, and the designer revises in its own conversation', async () => {
  const { run, model, critic, critiqueStills, stills, cleanup } = await setup([[write()], [look([1])], plan(), [edit('FOCUS', 'GO')], [look([1])], [look([2])], [look([3])], plan()], undefined, undefined, uploaded, undefined, [fix]);
  try {
    const result = await run();
    assert.ok(result.composition?.html.includes('GO'), 'the revised page ships');
    assert.equal(critic.doStreamCalls.length, 1);
    const asked = critic.doStreamCalls[0];
    assert.equal(asked.tools, undefined, 'the critic has no tools');
    assert.equal(asked.prompt.length, 2, 'it sees only its prompt and one message, not the design conversation');
    for (const expected of ['2.012,2.4]', 'Element 1 (1-3 s, 4 kicker + hero): entrance frames at 0.917, 1.117, 1.25, 1.45, 1.817 s, left to right', 'Short at 2.017 s']) assert.ok(promptText(asked).includes(expected), expected);
    assert.equal((asked.prompt[1].content as Array<{ type: string }>).filter(part => part.type === 'file').length, 2, 'one entrance strip and one mid-hold still');
    assert.deepEqual(critiqueStills, [[0.917, 1.117, 1.25, 1.45, 1.817, 2.017]], 'the strip frames and the mid-hold render in one stills call');
    const revise = model.doStreamCalls[3];
    assert.ok(toolResults(revise).some(part => part.toolName === 'write_page'), 'the revise turn continues the design conversation');
    assert.ok(JSON.stringify((revise.prompt as Prompt).at(-1)!.content).includes('flat box parked on the chest'));
    assert.deepEqual(stills, [[1.017], [1.017], [2.017]], 'the revise turn gets 2 more looks');
    assert.ok(JSON.stringify(toolResults(model.doStreamCalls.at(-1)!).at(-1)!.output).includes('Refused'));
    assert.deepEqual(result.usage.map(call => [call.purpose, call.promptVersion]), [
      ...Array(3).fill(['create', 'elements-v2']), ['critique', 'elements-v2+critic'], ...Array(5).fill(['edit', 'elements-v2+revise'])]);
  } finally { await cleanup(); }
  const broken = await setup([[write()], [look([1])], plan(), [edit('FOCUS', 'BAD')], plan()], composition => composition.html.includes('BAD') ? ['remote URL'] : [], undefined, uploaded, undefined, [fix]);
  try { assert.equal((await broken.run()).composition?.html, html, 'a revision that fails the check ships the page from before the critique'); } finally { await broken.cleanup(); }
  const down = await setup([[write()], [look([1])], plan()], undefined, undefined, uploaded, undefined, [new Error('down')]);
  try {
    const result = await down.run();
    assert.equal(result.composition?.html, html, 'a failed critic call ships the page');
    assert.equal(down.model.doStreamCalls.length, 3);
    assert.equal(result.usage.at(-1)!.purpose, 'critique');
  } finally { await down.cleanup(); }
  // A revision that leaves the page as it was ships it without a second measure render.
  let measures = 0;
  const kept = await setup([[write()], [look([1])], plan(), plan()], undefined, undefined, uploaded, async () => { measures++; return []; }, [fix]);
  try {
    assert.equal((await kept.run()).composition?.html, html);
    assert.equal(measures, 1, 'only the page before the critique is measured');
  } finally { await kept.cleanup(); }
  const empty = await setup([plan(0)]);
  try {
    await empty.run();
    assert.equal(empty.critic.doStreamCalls.length, 0, 'no elements, no critique');
  } finally { await empty.cleanup(); }
});

test('critique frames: an entrance strip per element, then mid-holds and the longest gaps, at most 10 images', () => {
  const element = (fromSeconds: number, toSeconds: number) => ({ id: 'e', fromSeconds, toSeconds, treatment: '', why: '' });
  const { strips, stills } = critiqueTimes({ elements: [element(10, 14), element(2, 4), element(20, 20.3)], skipped: '' }, 30);
  assert.deepEqual(strips.map(strip => [strip.element.index, strip.times]), [
    [2, [1.917, 2.117, 2.25, 2.45, 2.817]], [1, [9.917, 10.117, 10.25, 10.45, 10.817]], [3, [19.917, 20.117, 20.25, 20.283]]], 'sorted by time, labelled by plan order, clamped to the span');
  assert.deepEqual(stills, [3.017, 7.017, 12.017, 17.017], 'a mid-hold inside the strip is dropped');
  assert.deepEqual(critiqueTimes({ elements: [element(0, 2)], skipped: '' }, 1).strips[0].times, [0.017, 0.117, 0.25, 0.45, 0.817], 'clamped inside the short');
  const many = critiqueTimes({ elements: Array.from({ length: 12 }, (_, index) => element(index * 2.5, index * 2.5 + 2)), skipped: '' }, 30);
  assert.equal(many.strips.length + many.stills.length, 10);
  assert.equal(many.strips.length, 10, 'strips come first');
  assert.equal(many.strips.at(-1)!.element.index, 12, 'the last element is still shown to the critic');
  const few = critiqueTimes({ elements: Array.from({ length: 8 }, (_, index) => element(index * 3, index * 3 + 2)), skipped: '' }, 30);
  assert.deepEqual([few.strips.length, few.stills.length], [8, 2]);
  assert.ok(few.stills.at(-1)! > 21, 'stills over the cap keep the last');
});

test('writes, looks, edits, then returns the plan with the current page, one usage record per step', async () => {
  const { run, model, stills, directory, cleanup } = await setup([[write()], [look()], [edit('opacity:0', 'opacity:0;top:200px')], [look([1])], plan()]);
  try {
    const result = await run();
    assert.equal(result.composition?.html, html.replace('opacity:0', 'opacity:0;top:200px'));
    assert.equal(result.composition?.mode, 'overlay');
    assert.equal(result.composition?.plan.elements.length, 1);
    assert.deepEqual(stills, [[1.217, 2.017, 2.917], [1.017]], 'times outside the short are dropped; each renders at its frame midpoint');
    assert.equal(model.doStreamCalls.length, 5);
    const [first, , third, last] = model.doStreamCalls;
    assert.equal(first.prompt[0].role, 'system');
    assert.equal(first.prompt[0].content, await readFile(new URL('../../src/generation/elements/guide.md', import.meta.url), 'utf8'));
    assert.ok((first.prompt[0] as { providerOptions?: { anthropic?: { cacheControl?: unknown } } }).providerOptions?.anthropic?.cacheControl, 'the guide is the shared cached prefix');
    const parts = first.prompt[1].content as Array<{ type: string; text?: string; providerOptions?: { anthropic?: { cacheControl?: unknown } } }>;
    assert.equal(parts.filter(part => part.type === 'file').length, 8, '8 stills of a 30 s short');
    assert.ok(parts.at(-1)!.providerOptions?.anthropic?.cacheControl, 'the short message is cached');
    const data = parts[0].text!;
    for (const expected of ['NotoSans-Bold.ttf', '"capHeight":0.714', '"shots"', '"zoom":1.2', 'focus on one thing', '["focus",2.012,2.4]']) assert.ok(data.includes(expected), expected);
    const cut = JSON.parse(data.slice(data.indexOf('{'), data.lastIndexOf('}') + 1)).shots[1].from;
    assert.equal(cut, 12.367, 'shot times keep 3 decimals');
    assert.equal(Math.round(cut * 30), 371, 'so the cut frame is recoverable exactly');
    assert.ok(!data.includes('"cuts"'));
    assert.deepEqual(last.prompt.slice(0, 2).map(message => message.role), ['system', 'user'], 'every step continues one conversation');
    assert.deepEqual(model.doStreamCalls.map(call => call.tools?.map(tool => tool.name).sort()), Array(5).fill(['code_execution', 'edit_page', 'look', 'write_page']), 'same tools every step');
    const lookResult = toolResults(third).find(part => part.toolName === 'look')!;
    assert.equal(lookResult.output.type, 'content');
    const images = (lookResult.output.value as Array<{ type: string; mediaType?: string }>).filter(part => part.type === 'file');
    assert.deepEqual(images.map(image => image.mediaType), ['image/png', 'image/png', 'image/png']);
    assert.ok(promptText(third).includes('Page at 2.917 s'));
    const messages = last.prompt as Prompt;
    assert.ok(messages.at(-1)!.providerOptions?.anthropic?.cacheControl, 'the latest message is a cache breakpoint');
    assert.ok(breakpoints(last) <= 4, 'at most 4 cache breakpoints per request');
    assert.deepEqual(result.usage.map(call => [call.purpose, call.usage.inputTokens, call.usage.cacheReadTokens]), [...Array(5).fill(['create', 1000, 800]), ['critique', 1000, 800]], 'the critic call is recorded under its own purpose');
    assert.equal((first.providerOptions?.anthropic as { effort?: string }).effort, 'low');
    assert.equal(first.maxOutputTokens, 32_000);
    assert.equal((await readFile(join(directory, 'ffmpeg.log'), 'utf8')).trim().split('\n').length, 2, 'short stills come from one ffmpeg pass, critic strips from one more');
  } finally { await cleanup(); }
});

test('look times render at the midpoint of the frame they fall in', () => {
  assert.equal(frameMidpoint(370 / 30), 12.35, "a frame's own start time stays on that frame");
  assert.equal(frameMidpoint(12.35), 12.35);
  assert.equal(frameMidpoint(12.366), 12.35, 'just before the next frame');
  assert.equal(frameMidpoint(12.33), 12.317, 'a time inside frame 369 stays there');
  assert.equal(frameMidpoint(0), 0.017);
  for (let frame = 0; frame < 900; frame++) assert.equal(Math.floor(frameMidpoint(frame / 30) * 30), frame, `frame ${frame}`);
});

test('a 5th look is refused and a failing page gets its problems instead of stills', async () => {
  const { run, model, stills, cleanup } = await setup([[write('bad')], [look([1])], [write()], [look([1])], [look([2])], [look([3])], [look([4])], [look([5])], plan()], composition => composition.html === 'bad' ? ['remote URL'] : []);
  try {
    const result = await run();
    assert.equal(result.composition?.html, html);
    assert.deepEqual(stills, [[1.017], [2.017], [3.017], [4.017]], 'the failing page is never rendered and does not use a look');
    const results = toolResults(model.doStreamCalls.at(-1)!).filter(part => part.toolName === 'look');
    assert.ok(JSON.stringify(results[0].output).includes('remote URL'));
    assert.ok(JSON.stringify(results.at(-1)!.output).includes('Refused'));
  } finally { await cleanup(); }
});

test('a final page that fails the check gets one repair turn', async () => {
  const { run, model, cleanup } = await setup([[write()], plan(), [edit('FOCUS', 'GO')], plan()], composition => composition.html.includes('FOCUS') ? ['remote URL'] : []);
  try {
    const result = await run();
    assert.ok(result.composition?.html.includes('GO'));
    const repair = model.doStreamCalls[2].prompt as Prompt;
    assert.equal(repair.at(-1)!.role, 'user');
    assert.ok(toolResults(model.doStreamCalls[2]).some(part => part.toolName === 'write_page'), 'the repair turn keeps the whole design conversation');
    assert.ok(JSON.stringify(repair.at(-1)!.content).includes('remote URL'));
    assert.ok(breakpoints(model.doStreamCalls[3]) <= 4);
    assert.deepEqual(result.usage.map(call => [call.purpose, call.promptVersion]), [['create', 'elements-v2'], ['create', 'elements-v2'], ['edit', 'elements-v2+repair'], ['edit', 'elements-v2+repair'], ['critique', 'elements-v2+critic']]);
  } finally { await cleanup(); }
  const stuck = await setup([[write()], plan(), plan()], () => ['remote URL']);
  try {
    await assert.rejects(stuck.run(), (error: unknown) => error instanceof GenerationError && error.code === 'elements_check_failed' && error.usage.textCalls?.length === 3);
    assert.equal(stuck.stills.length, 0, 'a page that fails the check is never rendered');
  } finally { await stuck.cleanup(); }
});

test('a page change never looked at gets one repair turn, unless every look is used', async () => {
  const { run, model, stills, cleanup } = await setup([[write()], plan(), [look([1])], plan()]);
  try {
    const result = await run();
    assert.equal(result.composition?.html, html);
    assert.ok(JSON.stringify(toolResults(model.doStreamCalls[1])[0].output).includes('Not looked at since this change; 4 looks left.'));
    assert.ok(JSON.stringify((model.doStreamCalls[2].prompt as Prompt).at(-1)!.content).includes('the last changes to the page were never looked at'));
    assert.deepEqual(stills, [[1.017]]);
    assert.deepEqual(result.usage.map(call => call.purpose), ['create', 'create', 'edit', 'edit', 'critique']);
  } finally { await cleanup(); }
  const spent = await setup([[write()], [look([1])], [look([2])], [look([3])], [look([4])], [edit('FOCUS', 'GO')], plan()]);
  try {
    const result = await spent.run();
    assert.ok(result.composition?.html.includes('GO'));
    assert.equal(spent.model.doStreamCalls.length, 7, 'no repair turn once every look is used');
    assert.ok(!JSON.stringify(toolResults(spent.model.doStreamCalls[6]).at(-1)!.output).includes('looks left'));
  } finally { await spent.cleanup(); }
});

test('layout advice gets one repair turn and never costs a page that already passes', async () => {
  const advice = async () => ['1.0-2.0s: graphics cover 40% of the speaker\'s face; move or shrink them off the face'];
  const fixed = await setup([[write()], [look([1])], plan(), plan()], undefined, undefined, uploaded, advice);
  try {
    assert.equal((await fixed.run()).composition?.html, html);
    const last = JSON.stringify((fixed.model.doStreamCalls[3].prompt as Prompt).at(-1)!.content);
    assert.ok(last.includes('cover 40%') && last.includes('Fix what is real'));
  } finally { await fixed.cleanup(); }
  const failed = await setup([[write()], [look([1])], plan(), new Error('down')], undefined, undefined, uploaded, advice);
  try { assert.equal((await failed.run()).composition?.html, html, 'a failed advice repair ships the page as it was'); } finally { await failed.cleanup(); }
  const broken = await setup([[write()], [look([1])], plan()], undefined, undefined, uploaded, async () => { throw new Error('render failed'); });
  try {
    assert.equal((await broken.run()).composition?.html, html, 'a measure error is no advice');
    assert.equal(broken.model.doStreamCalls.length, 3);
  } finally { await broken.cleanup(); }
});

test('edit_page needs a page and edits that apply', async () => {
  const { run, model, cleanup } = await setup([[edit('a', 'b')], [write()], [edit('missing', 'x')], [look([1])], plan()]);
  try {
    const result = await run();
    assert.equal(result.composition?.html, html);
    const results = JSON.stringify(toolResults(model.doStreamCalls.at(-1)!));
    assert.ok(results.includes('call write_page first'));
    assert.ok(results.includes('No edits were applied'));
  } finally { await cleanup(); }
});

test('failures reject with a GenerationError carrying the usage so far', async () => {
  const { run, cleanup } = await setup([[write()]]);
  try {
    await assert.rejects(run(), (error: unknown) => error instanceof GenerationError && error.code === 'elements_failed'
      // The failed step may have been processed, so it is recorded with unknown usage.
      && error.usage.textCalls?.length === 2 && error.usage.textCalls[1].usage.inputTokens === null);
  } finally { await cleanup(); }
  const pageless = await setup([plan(), plan()]);
  try {
    await assert.rejects(pageless.run(), (error: unknown) => error instanceof GenerationError && error.code === 'elements_invalid_output' && error.usage.textCalls?.length === 2);
    assert.ok(promptText(pageless.model.doStreamCalls[1]).includes('no page written'), 'elements without a page get the repair turn');
  } finally { await pageless.cleanup(); }
  const endless = await setup(Array(22).fill([look([1])]));
  try {
    await assert.rejects(endless.run(), (error: unknown) => error instanceof GenerationError && error.code === 'elements_invalid_output' && error.usage.textCalls?.length === 22);
  } finally { await endless.cleanup(); }
});

test('using every step with a passing page goes through the repair turn', async () => {
  const { run, model, cleanup } = await setup([...Array(16).fill([write()]), plan()]);
  try {
    const result = await run();
    assert.equal(result.composition?.html, html);
    assert.equal(model.doStreamCalls.length, 17);
    assert.ok(promptText(model.doStreamCalls[16]).includes('no plan returned'));
    assert.equal(result.usage.at(-2)!.purpose, 'edit');
  } finally { await cleanup(); }
});

test('write_page refuses a mode other than overlay or full-frame and an empty or missing html', async () => {
  const { run, model, cleanup } = await setup([[write()], [{ name: 'write_page', input: { mode: 'Overlay', html: 'x' } }], [{ name: 'write_page', input: { html: 'x' } }], [{ name: 'write_page', input: { mode: 'full-frame', html: ' ' } }], [{ name: 'write_page', input: { mode: 'full-frame' } }], [look([1])], plan()]);
  try {
    const result = await run();
    assert.equal(result.composition?.mode, 'overlay');
    assert.equal(result.composition?.html, html);
    const refused = toolResults(model.doStreamCalls.at(-1)!).slice(1, -1).map(part => JSON.stringify(part.output));
    assert.equal(refused.length, 4);
    assert.ok(refused.every(output => output.includes('Refused') && output.includes('unchanged')));
  } finally { await cleanup(); }
});

test('a stage abort while stills render still records the call that asked for them', async () => {
  const { run, controller, cleanup } = await setup([[write()], [look([1])], plan()], undefined, signal => {
    controller.abort();
    return Promise.reject(signal.reason);
  });
  try {
    await assert.rejects(run(), (error: unknown) => error instanceof GenerationError && error.code === 'elements_aborted'
      && error.usage.textCalls?.length === 2 && error.usage.textCalls.every(call => call.usage.inputTokens === 1000));
  } finally { await cleanup(); }
});

type Skills = { container?: { id?: string; skills?: Array<{ type: string; providerReference: { anthropic: string }; version: string }> } };
const skillsOf = (call: { providerOptions?: unknown }) => (call.providerOptions as { anthropic?: Skills } | undefined)?.anthropic?.container;

test('every graphics call attaches the four skills at their pinned versions and reuses the container', async () => {
  const { run, model, cleanup } = await setup([raw([...skillRead('s1'), { type: 'tool-call', toolCallId: 'w1', toolName: 'write_page', input: JSON.stringify(write().input) }], 'tool_use', 'tool-calls'), plan(), [edit('FOCUS', 'GO')], plan()], composition => composition.html.includes('FOCUS') ? ['remote URL'] : []);
  try {
    const result = await run();
    assert.ok(result.composition?.html.includes('GO'));
    const pinned = graphicsSkills.map((name, index) => ({ type: 'custom', providerReference: { anthropic: `skill_${index}` }, version: `10${index}` }));
    assert.equal(model.doStreamCalls.length, 4);
    for (const call of model.doStreamCalls) assert.deepEqual(skillsOf(call)?.skills, pinned);
    assert.equal(skillsOf(model.doStreamCalls[0])?.id, undefined, 'the first call starts a container');
    assert.deepEqual(model.doStreamCalls.slice(1).map(call => skillsOf(call)?.id), Array(3).fill('container-1'), 'later steps and the repair run reuse it');
    assert.equal(result.usage.length, 5, 'the step that ran code is recorded like any other, then the critic');
  } finally { await cleanup(); }
});

test('missing skill uploads fail fast before any model call or still', async () => {
  const { run, model, directory, cleanup } = await setup([plan()], undefined, undefined, Object.fromEntries(Object.entries(uploaded).slice(1)));
  try {
    await assert.rejects(run(), (error: unknown) => error instanceof GenerationError && error.code === 'elements_skills_missing' && error.message.includes(graphicsSkills[0]) && error.usage.textCalls?.length === 0);
    assert.equal(model.doStreamCalls.length, 0);
    assert.equal(await readFile(join(directory, 'ffmpeg.log'), 'utf8').catch(() => null), null);
  } finally { await cleanup(); }
});

test('client tools run alongside code execution, a paused turn resumes, and the plan is read from the last text', async () => {
  const final = raw([...textPart('Reading the timing skill first.', 'a'), ...skillRead('s2', 'cat /skills/hyperframes-pages/SKILL.md'), ...textPart(JSON.stringify(plan()), 'b')]);
  const { run, model, cleanup } = await setup([[write()], [look([1])], raw(skillRead('s1'), 'pause_turn'), final]);
  try {
    const result = await run();
    assert.equal(result.composition?.html, html);
    assert.equal(model.doStreamCalls.length, 4);
    const resumed = promptText(model.doStreamCalls[3]);
    assert.ok(resumed.includes('/skills/video-motion-design/SKILL.md'), 'the paused turn is sent back');
    assert.ok(toolResults(model.doStreamCalls[3]).some(part => part.toolName === 'write_page'), 'client tool results stay in the conversation');
    assert.deepEqual(result.usage.map(call => call.purpose), ['create', 'create', 'create', 'create', 'critique']);
  } finally { await cleanup(); }
});

test('applyEdits needs each find exactly once', () => {
  assert.deepEqual(applyEdits('a b a', [{ find: 'b', replace: '$&c' }]), { html: 'a $&c a' });
  assert.ok('error' in applyEdits('a b a', [{ find: 'a', replace: 'x' }]));
  assert.ok('error' in applyEdits('a', [{ find: '', replace: 'x' }]));
});

test('only explicit non-success HTTP responses go unrecorded', async () => {
  for (const [error, recorded] of [[httpError(429), 1], [httpError(), 2], [httpError(200), 2]] as const) {
    const { run, cleanup } = await setup([[write()], error]);
    try {
      await assert.rejects(run(), (failure: unknown) => failure instanceof GenerationError && failure.usage.textCalls?.length === recorded
        && (recorded === 1 || failure.usage.textCalls[1].usage.inputTokens === null));
    } finally { await cleanup(); }
  }
});

test('graphics eval runs are keyed by the graphics prompt version', { skip: !process.env.FFMPEG_PATH || !process.env.FFPROBE_PATH }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'elements-eval-'));
  try {
    await execute(process.env.FFMPEG_PATH!, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:r=10:d=2', '-f', 'lavfi', '-i', 'sine=duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', join(directory, 'a.mp4')]);
    const result = await runVideoEvaluation(parseVideoEvalArgs(['--input', directory, '--output', directory]), { FFPROBE_PATH: process.env.FFPROBE_PATH, GENERATION_SHORT_VIDEO_ELEMENTS: '1' });
    assert.ok(result.runDir.endsWith(`+${elementsPromptVersion}`));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
