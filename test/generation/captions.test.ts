import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { captionStyleNames } from '../../src/generation/config.js';
import { captionLayout, captionLimits, prepareCaptions, transition } from '../../src/generation/captions.js';
import type { BrandProfile } from '../../src/brand/service.js';
import type { ShortVideoContent, Transcript } from '../../src/generation/service.js';
import { shortVideoSentences, transcriptWordSeparators } from '../../src/generation/short-video-source.js';

const plan: ShortVideoContent = { status: 'ok', segments: [{ startSeconds: 0, endSeconds: 1.017 }, { startSeconds: 3, endSeconds: 12.017 }] };
const source: Transcript = { text: 'First. Excluded. Second. Final.', words: [{ text: 'First.', start: 0, end: 1.017 }, { text: 'Excluded.', start: 2, end: 2.5 }, { text: 'Second.', start: 3, end: 4 }, { text: 'Final.', start: 11.5, end: 12.017 }] };
async function withDirectory(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'riflo-captions-test-'));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

test('captions and sentence evidence preserve provider token spacing across scripts', async () => {
  for (const [text, tokens] of [
    ['你好世界。', ['你好', '世界', '。']],
    ['ภาษาไทยดี。', ['ภาษา', 'ไทย', 'ดี', '。']],
    ['今日は OpenAI です。', ['今日', 'は', 'OpenAI', 'です', '。']],
    ['한국어 문장입니다.', ['한국어', '문장입니다.']],
    ['Go, go again.', ['Go', ',', 'go', 'again', '.']],
    ['世界 世界。', ['世界', '世界', '。']],
  ] as const) {
    const transcript = { text, words: tokens.map((text, index) => ({ text, start: index * 0.1, end: (index + 1) * 0.1 })) };
    assert.equal(shortVideoSentences(transcript).map(sentence => sentence.text).join(''), text === '世界 世界。' ? '世界世界。' : text);
    await withDirectory(async directory => {
      const { cues } = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 2 }] }, transcript, directory, new AbortController().signal);
      const separators = transcriptWordSeparators(transcript);
      const displayed = tokens.map((token, i) => separators[i] + token).join('').trim();
      assert.deepEqual(cues.map(cue => cue.lines), tokens.map(() => [displayed]));
    });
  }
  for (const text of ['Hello, world.', 'Hello missing world.', 'Hello world. extra']) {
    const words = [{ text: 'Hello', start: 0, end: 0.1 }, { text: 'world.', start: 0.1, end: 0.2 }];
    assert.deepEqual(transcriptWordSeparators({ text, words }), [' ', ' ']);
    assert.equal(shortVideoSentences({ text, words })[0]!.text, 'Hello world.');
  }
  assert.deepEqual(transcriptWordSeparators({ text: '  Hello\n world. ', words: [{ text: ' Hello ', start: 0, end: 1 }, { text: 'world.', start: 1, end: 2 }] }), ['', ' ']);
});

test('wrapped captions retain paragraph direction for Arabic, Hebrew and Latin continuations', async () => {
  // Compare the final line to an independently directed Pango render, ignoring transparent padding.
  async function whiteMask(bytes: Buffer, lastRows?: number) {
    const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    let left = info.width, right = -1, top = info.height, bottom = -1;
    const white = (x: number, y: number) => { const offset = (y * info.width + x) * 4; return data[offset]! > 250 && data[offset + 3]! > 250; };
    for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) if (white(x, y)) bottom = y;
    for (let y = lastRows ? bottom - lastRows + 1 : 0; y <= bottom; y++) for (let x = 0; x < info.width; x++) if (white(x, y)) { left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); }
    assert.ok(right >= left && bottom >= top);
    const mask = [];
    for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) mask.push(Number(white(x, y)));
    return { width: right - left + 1, height: bottom - top + 1, mask };
  }
  for (const [text, direction] of [
    ['مرحبا بالعالم الكبيرالجميل OpenAI123456.', '\u200f'],
    ['العربية المعاصرة الجميلةالمتطورة OpenAI123456.', '\u200f'],
    ['שלום חברים בעולםהמדהים OpenAI123456.', '\u200f'],
    ['Extraordinary international engineering OpenAI123456.', '\u200e'],
  ] as const) {
    await withDirectory(async directory => {
      const words = text.split(' ').map((text, index) => ({ text, start: index * 0.1, end: (index + 1) * 0.1 }));
      const { cues } = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 2 }] }, { text, words }, directory, new AbortController().signal);
      assert.equal(cues.length, words.length);
      assert.equal(cues[0]!.lines.length, 2);
      const reference = await sharp({ text: { text: `<span foreground="#ffffff">${direction}${cues[0]!.lines[1]}</span>`, font: 'Noto Sans Bold 48', dpi: 72, rgba: true, wrap: 'none' } }).png().toBuffer();
      const expected = await whiteMask(reference);
      const actual = await whiteMask(await cueImage(directory, cues.length - 1), expected.height);
      assert.equal(actual.width, expected.width);
      assert.equal(actual.height, expected.height);
      assert.ok(actual.mask.filter((value, index) => value !== expected.mask[index]).length / actual.mask.length < 0.02);
    });
  }
});

test('captions rebase exact segment offsets, never span joins and show the final word on an existing frame', async () => {
  await withDirectory(async directory => {
    const result = await prepareCaptions(plan, source, directory, new AbortController().signal);
    assert.deepEqual(result.cues.map(cue => cue.lines.join(' ')), ['First.', 'Second.', 'Final.']);
    assert.equal(result.cues[0]!.endFrame, 30);
    assert.equal(result.cues[1]!.startFrame, 30);
    assert.equal(result.cues.at(-1)!.endFrame, 300);
    assert.ok(result.cues.at(-1)!.startFrame < 299);
    const manifest = await readFile(result.path, 'utf8');
    assert.doesNotMatch(manifest, /First|Second|Excluded|http|\/\//);
    for (const line of manifest.split('\n').filter(line => line.startsWith('file '))) assert.match(line, /^file caption-(?:blank|\d+(?:-out)?(?:-t\d+)?)\.png$/);
    assert.ok(Buffer.byteLength(manifest) <= captionLimits.manifestBytes);
  });
});

test('overlapping ASR words share frames deterministically without dropping their text', async () => {
  const transcript = { text: 'One. Two. Three.', words: [{ text: 'One.', start: 0, end: 3 }, { text: 'Two.', start: 1, end: 4 }, { text: 'Three.', start: 2, end: 5 }] };
  await withDirectory(async directory => {
    const { cues } = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 5 }] }, transcript, directory, new AbortController().signal);
    assert.deepEqual(cues.map(cue => [cue.startFrame, cue.endFrame, cue.lines.join(' ')]), [[0, 30, 'One.'], [30, 60, 'Two.'], [60, 150, 'Three.']]);
  });
});

test('captions normalize whitespace, escape markup and shrink whole oversized words', async () => {
  const text = 'Family 👨‍👩‍👧‍👦 & <source> “quote” हिंदी العربية 中文';
  const token = 'W'.repeat(100);
  const transcript = { text, words: [{ text: text.replaceAll(' ', '\n '), start: 0, end: 5 }, { text: token, start: 5, end: 10 }] };
  await withDirectory(async directory => {
    const { cues } = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 10 }] }, transcript, directory, new AbortController().signal);
    assert.ok(cues.every(cue => cue.lines.length <= 2 && cue.endFrame > cue.startFrame));
    assert.equal(cues.flatMap(cue => cue.lines).join('').replaceAll(' ', ''), (text.replace('👨‍👩‍👧‍👦', '') + token).replaceAll(' ', ''));
    for (const name of (await readdir(directory)).filter(name => name.endsWith('.png'))) {
      const bytes = await readFile(join(directory, name));
      const metadata = await sharp(bytes).metadata();
      assert.equal(metadata.width, captionLayout.width); assert.equal(metadata.height, captionLayout.height);
      assert.ok(bytes.length <= captionLimits.pngBytes);
    }
    // Verify transparent background (corners stay alpha=0 — no opaque black banner).
    const corner = await sharp(await cueImage(directory, 0)).ensureAlpha().extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer();
    assert.equal(corner[3], 0);
  });
});

test('captions chunk spoken speech into punchy 2-4 word beats inside 9:16 safe zones', async () => {
  assert.ok(captionLayout.y + captionLayout.height <= 1440, 'Captions stay above bottom 25% platform UI zone');
  assert.ok(captionLayout.x + captionLayout.width <= 972, 'Captions stay left of right 10% platform button rail');
  const sentence = 'One two three four five six seven eight.';
  const words = sentence.split(' ').map((text, index) => ({ text, start: index * 0.2, end: (index + 1) * 0.2 }));
  await withDirectory(async directory => {
    const { cues } = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 2 }] }, { text: sentence, words }, directory, new AbortController().signal);
    assert.deepEqual(cues.map(cue => cue.lines.join(' ')), [...Array(4).fill('One two three four'), ...Array(4).fill('five six seven eight.')]);
  });
});

test('caption bounds and cancellation fail before output instead of silently dropping speech', async () => {
  for (const text of ['a'.repeat(201)]) {
    await withDirectory(async directory => {
      await assert.rejects(prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 10 }] }, { text, words: [{ text, start: 0, end: 10 }] }, directory, new AbortController().signal), { code: 'caption_render_failed' });
      assert.deepEqual(await readdir(directory), []);
    });
  }
  await withDirectory(async directory => {
    const controller = new AbortController(); controller.abort();
    await assert.rejects(prepareCaptions(plan, source, directory, controller.signal), { name: 'AbortError' });
    assert.deepEqual(await readdir(directory), []);
  });
});

test('caption preparation rejects excess words or phrases and observes cancellation during layout', async () => {
  for (const [count, text] of [[captionLimits.words + 1, 'a'], [captionLimits.phrases + 1, 'Done.']] as const) {
    await withDirectory(async directory => {
      const words = Array.from({ length: count }, (_, index) => ({ text, start: index * 90 / count, end: (index + 1) * 90 / count }));
      await assert.rejects(prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 90 }] }, { text: '', words }, directory, new AbortController().signal), { code: 'caption_render_failed' });
      assert.deepEqual(await readdir(directory), []);
    });
  }
  await withDirectory(async directory => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5);
    try {
      const words = Array.from({ length: 800 }, (_, index) => ({ text: 'readable', start: index / 10, end: (index + 1) / 10 }));
      await assert.rejects(prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 90 }] }, { text: '', words }, directory, controller.signal), { name: 'AbortError' });
    } finally { clearTimeout(timer); }
  });
});

test('an instantaneous word at adjacent cuts belongs once to the first cut and does not delay the next word', async () => {
  const words = [
    { text: 'Start.', start: 0, end: 1 },
    { text: 'End.', start: 9, end: 10 },
    { text: 'Zero.', start: 10, end: 10 },
    { text: 'Next.', start: 10, end: 11 },
    { text: 'Last.', start: 19, end: 20 },
  ];
  await withDirectory(async directory => {
    const { cues } = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 10 }, { startSeconds: 10, endSeconds: 20 }] }, { text: '', words }, directory, new AbortController().signal);
    assert.deepEqual(cues.map(cue => cue.lines.join(' ')), ['Start.', 'End.', 'Zero.', 'Next.', 'Last.']);
    assert.ok(cues.find(cue => cue.lines[0] === 'Zero.')!.endFrame <= 300);
    assert.equal(cues.find(cue => cue.lines[0] === 'Next.')!.startFrame, 300);
  });
});

test('caption failures emit structured reason codes and flush after quoted sentence endings', async () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...values: unknown[]) => { warnings.push(values.join(' ')); };
  try {
    await withDirectory(async directory => {
      await assert.rejects(
        prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 5 }] }, { text: '', words: [] }, directory, new AbortController().signal),
        { code: 'caption_render_failed' },
      );
      assert.ok(warnings.some(line => line.includes('"event":"captions.failed"') && line.includes('"code":"no_cues"')));
    });
    await withDirectory(async directory => {
      const words = [{ text: '“Done.”', start: 0, end: 0.5 }, { text: 'Next', start: 0.5, end: 1 }];
      const { cues } = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 2 }] }, { text: '“Done.” Next', words }, directory, new AbortController().signal);
      assert.deepEqual(cues.map(cue => cue.lines.join(' ')), ['“Done.”', 'Next']);
    });
    await withDirectory(async directory => {
      let tick = 1000;
      const clock = () => { const current = tick; tick += captionLimits.preparationMilliseconds + 1; return current; };
      await assert.rejects(
        prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 2 }] }, { text: 'Hi', words: [{ text: 'Hi', start: 0, end: 1 }] }, directory, new AbortController().signal, undefined, undefined, clock),
        { code: 'caption_render_failed' },
      );
      assert.ok(warnings.some(line => line.includes('"event":"captions.failed"') && line.includes('"code":"preparation_timeout"')));
    });
  } finally { console.warn = originalWarn; }
});


test('edit pages cross tightened joins, ignore heuristic breaks and highlight only the global keyword', async () => {
  const words = ['Skip', 'One.', 'two', 'three', 'four', 'five', 'Six'].map((text, index) => ({ text, start: index * 2, end: index * 2 + 1 }));
  const edited: ShortVideoContent = { status: 'ok', segments: words.slice(1).map(word => ({ startSeconds: word.start, endSeconds: word.end })), edit: { cuts: [], phrases: [
    { from: 1, to: 5, keyword: 3, punchIn: false }, { from: 6, to: 6, keyword: 6, punchIn: false },
  ] } };
  await withDirectory(async directory => {
    const { cues } = await prepareCaptions(edited, { text: words.map(word => word.text).join(' '), words }, directory, new AbortController().signal);
    assert.equal(cues.length, 6);
    assert.deepEqual(cues.map(cue => cue.spokenWordIndex), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(cues.filter(cue => cue.keywordWordIndex !== undefined).map(cue => cue.keywordWordIndex), [3, 6]);
    assert.ok(await colourPixels(directory, 2, [255, 212, 0]) > await colourPixels(directory, 0, [255, 212, 0]));
    assert.deepEqual(cues.map(cue => cue.lines.join(' ')), [...Array(5).fill('One. two three four five'), 'Six']);
    assert.deepEqual(cues.map(cue => [cue.startFrame, cue.endFrame]), [[0, 30], [30, 60], [60, 90], [90, 120], [120, 150], [150, 180]]);
    assert.ok((await readdir(directory)).filter(name => /^caption-\d+\.png$/.test(name)).length <= cues.length);
    assert.notDeepEqual(await cueImage(directory, 0), await cueImage(directory, 1));
  });
});

test('edit pages use brand accent, escape markup and split oversized pages within two lines', async () => {
  const words = Array.from({ length: 8 }, (_, index) => ({ text: index === 1 ? 'A&B' : 'Extraordinary', start: index, end: index + 1 }));
  await withDirectory(async directory => {
    const { cues } = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 8 }], edit: { cuts: [], phrases: [{ from: 0, to: 7, keyword: 1, punchIn: false }] } }, { text: '', words }, directory, new AbortController().signal, undefined, { colours: ['#00FF00'] } as BrandProfile);
    assert.equal(cues.length, 8);
    assert.ok(cues[0]!.parts.some(part => part.text === 'A&B' && part.keyword));
    assert.ok(await colourPixels(directory, 1, [0, 255, 0]) > 100);
    assert.ok(new Set(cues.map(cue => cue.lines.join(' '))).size > 1);
    assert.ok(cues.every(cue => cue.lines.length <= 2));
  });
});

test('upcoming words are invisible until spoken but keep their position', async () => {
  await sampleCaption(['Most', 'creators', 'quit'], 'line', async (_, directory) => {
    const alphaColumns = async (index: number) => { const { data, info } = await sharp(await cueImage(directory, index)).raw().toBuffer({ resolveWithObject: true }); const cols = new Set<number>(); for (let i = 3; i < data.length; i += 4) if (data[i]! > 200) cols.add((i >> 2) % info.width); return cols; };
    const first = await alphaColumns(0), last = await alphaColumns(2);
    assert.ok(first.size > 0 && first.size < last.size / 2, 'only the first word is visible at first');
    assert.ok([...first].every(column => last.has(column)), 'the first word does not move when the rest appear');
  });
});

test('cue, character, PNG and manifest guards retain their failure reasons', async () => {
  for (const [limit, value, reason] of [
    ['phrases', 1, 'phrase_limit_exceeded'], ['characters', 1, 'text_limit_exceeded'],
    ['pngBytes', 1, 'png_size_exceeded'], ['totalBytes', 1, 'png_size_exceeded'], ['manifestBytes', 1, 'manifest_size_exceeded'],
  ] as const) {
    const previous = captionLimits[limit];
    const warnings: string[] = [];
    const warn = console.warn;
    try {
      captionLimits[limit] = value;
      console.warn = (...values: unknown[]) => { warnings.push(values.join(' ')); };
      await withDirectory(async directory => {
        await assert.rejects(prepareCaptions(plan, source, directory, new AbortController().signal), { code: 'caption_render_failed' });
      });
      assert.ok(warnings.some(line => line.includes(`"code":"${reason}"`)));
    } finally { captionLimits[limit] = previous; console.warn = warn; }
  }
});


test('karaoke lights coincident starts together, including zero-length words', async () => {
  for (const end of [1, 0]) {
    await withDirectory(async directory => {
      const words = ['One', 'two'].map(text => ({ text, start: 0, end }));
      const pending = prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 1 }] }, { text: 'One two', words }, directory, new AbortController().signal, undefined, { colours: ['#00FF00'] } as BrandProfile);
      const { cues } = await pending;
      assert.deepEqual(cues.map(cue => [cue.startFrame, cue.endFrame]), [[0, end ? 30 : 12]]);
      assert.deepEqual(cues.map(cue => cue.spokenWordIndex), [1]);
      assert.ok(cues.every(cue => cue.keywordWordIndex === undefined));
      assert.equal(await colourPixels(directory, 0, [0, 255, 0]), 0);
    });
  }
});

test('all caption styles preserve words and punctuation and default to line', async () => {
  const words = ["YOU'RE", 'feeling', 'urge,', 'then', 'stuck.'].map((text, i) => ({ text, start: i, end: i + 1 }));
  const transcript = { text: words.map(w => w.text).join(' '), words };
  const base: ShortVideoContent = { status: 'ok', segments: [{ startSeconds: 0, endSeconds: 5 }], edit: {
    cuts: [], phrases: [{ from: 0, to: 4, keyword: 2, punchIn: false }],
  } };
  let defaultPng: Buffer | undefined;
  for (const captionStyle of [undefined, ...captionStyleNames]) await withDirectory(async directory => {
    const result = await prepareCaptions({ ...base, edit: { ...base.edit!, captionStyle } }, transcript, directory, new AbortController().signal, undefined, { fonts: ['Noto Sans'] });
    assert.equal(result.cues.length, words.length);
    assert.ok(result.pages.flatMap(page => page.lines).join(' ').includes('urge,'));
    assert.ok(result.cues[0]!.lines.join(' ').includes("YOU'RE"));
    const png = await cueImage(directory, 2);
    if (!captionStyle) defaultPng = png;
    if (captionStyle === 'line') assert.deepEqual(png, defaultPng);
    if (captionStyle === 'accent') {
      assert.deepEqual(result.pages.map(page => page.lines.join(' ')), ["YOU'RE feeling urge,", 'then stuck.']);
      assert.deepEqual(result.cues[0]!.parts.filter(p => !p.keyword).map(p => p.text), ["YOU'RE", 'feeling']);
      assert.notDeepEqual(png, defaultPng);
    }
    if (captionStyle === 'box') {
      const pixels = await sharp(png).raw().toBuffer();
      const yellow = Array.from({ length: pixels.length / 4 }, (_, i) => i * 4).filter(i => pixels[i] === 255 && pixels[i + 1] === 212 && pixels[i + 2] === 0 && pixels[i + 3] === 255).length;
      assert.ok(yellow > 2000, 'Keyword has a solid accent box');
      const upcoming = await sharp(await cueImage(directory, 1)).raw().toBuffer();
      assert.ok(!upcoming.some((v, i) => i % 4 === 0 && v === 255 && upcoming[i + 1] === 212 && upcoming[i + 2] === 0), 'Box waits for keyword onset');
      // No layout shift: the words before the keyword sit on identical pixels with and without the box.
      const before = await sharp(await cueImage(directory, 1)).raw().toBuffer();
      // Every fully bright lead glyph stays in place when the keyword's box appears.
      let leadPixels = 0;
      for (let i = 0; i < before.length; i += 4) if (before[i] === 255 && before[i + 1] === 255 && before[i + 2] === 255 && before[i + 3] === 255) {
        assert.deepEqual(pixels.subarray(i, i + 4), before.subarray(i, i + 4)); leadPixels++;
      }
      assert.ok(leadPixels > 100);
    }
    assert.equal((await sharp(png).metadata()).height, captionLayout.height);
  });
  // Accent pages after a keyword retain exactly the plain rendering.
  await withDirectory(async accentDirectory => {
    await withDirectory(async lineDirectory => {
      await prepareCaptions({ ...base, edit: { ...base.edit!, captionStyle: 'accent' } }, transcript, accentDirectory, new AbortController().signal, undefined, { fonts: ['Noto Sans'] });
      await prepareCaptions({ ...base, segments: [{ startSeconds: 3, endSeconds: 5 }] }, transcript, lineDirectory, new AbortController().signal);
      assert.deepEqual(await cueImage(accentDirectory, 4), await cueImage(lineDirectory, 1));
    });
  });
});

test('caption pages ease in over several frames instead of popping', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'riflo-caption-motion-'));
  try {
    const words = [{ text: 'Ease', start: 0, end: 1 }, { text: 'in', start: 1, end: 2 }];
    const result = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 3 }] } as never,
      { text: 'Ease in', words } as never, directory, new AbortController().signal, [{ startSeconds: 0, endSeconds: 3 }]);
    const files = (await readFile(result.path, 'utf8')).split('\n').filter(line => line.startsWith('file ')).map(line => line.slice(5));
    const opacity = async (name: string) => (await sharp(join(directory, name)).extractChannel(3).raw().toBuffer()).reduce((max, value) => Math.max(max, value), 0);
    // Entrance frames get steadily more opaque before the settled page.
    const entrance = files.slice(0, transition.enterFrames + 1);
    const levels = await Promise.all(entrance.map(opacity));
    for (let i = 1; i < levels.length; i++) assert.ok(levels[i]! >= levels[i - 1]!, `${entrance.join(',')}: ${levels}`);
    assert.ok(levels[0]! < levels.at(-1)!);
    // A trailing gap fades the last page out.
    assert.match(files.join(' '), /-out-t0\.png/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

async function colourPixels(directory: string, cue: number, rgb: number[]) {
  const data = await sharp(await cueImage(directory, cue)).raw().toBuffer();
  let count = 0;
  for (let i = 0; i < data.length; i += 4) if (rgb.every((value, channel) => data[i + channel] === value) && data[i + 3] === 255) count++;
  return count;
}

// Identical settled frames may reuse their final tween (or the preceding held state).
async function cueImage(directory: string, index: number) {
  const names = (await readdir(directory)).flatMap(name => {
    const match = /^caption-(\d+)(?:-t(\d+))?\.png$/.exec(name);
    return match && Number(match[1]) <= index ? [{ name, cue: Number(match[1]), frame: match[2] === undefined ? Infinity : Number(match[2]) }] : [];
  }).sort((a, b) => b.cue - a.cue || b.frame - a.frame);
  return readFile(join(directory, names[0]!.name));
}

test('all styles measure their actual typography and retain long words and a single keyword', async () => {
  for (const captionStyle of captionStyleNames) for (const tokens of [
    ['Extraordinarily', 'international', 'engineering', 'organisations'],
    ['Lead', 'W'.repeat(100)],
  ]) await withDirectory(async directory => {
    const words = tokens.map((text, index) => ({ text, start: index, end: index + 1 }));
    const result = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: words.length }], edit: {
      captionStyle, cuts: [], phrases: [{ from: 0, to: words.length - 1, keyword: words.length - 1, punchIn: false }],
    } }, { text: tokens.join(' '), words }, directory, new AbortController().signal, undefined, { fonts: ['Noto Sans'] });
    const pages = result.cues.filter((cue, index) => !index || cue.page !== result.cues[index - 1]!.page);
    for (const [index, token] of tokens.entries()) assert.equal(pages.flatMap(cue => cue.parts).filter(part => part.wordIndex === index).map(part => part.text).join(''), token);
    assert.equal(pages.flatMap(cue => cue.parts).filter(part => part.keyword).length, 1);
    assert.equal(result.pages.flatMap(page => page.keywords).length, 1);
    if (captionStyle === 'box') {
      const cueIndex = result.cues.findIndex(cue => cue.keywordWordIndex !== undefined);
      assert.ok(await colourPixels(directory, cueIndex, [255, 212, 0]) > 0);
      const cue = result.cues[cueIndex]!;
      if (cue.parts.find(part => part.keyword)!.prefix === '\u2028') {
        const { data, info } = await sharp(await cueImage(directory, cueIndex)).raw().toBuffer({ resolveWithObject: true });
        let rows = 0, count = 0;
        for (let i = 0; i < data.length; i += 4) if (data[i] === 255 && data[i + 1] === 212 && data[i + 2] === 0 && data[i + 3] === 255) { rows += Math.floor(i / 4 / info.width); count++; }
        assert.ok(rows / count > info.height / 2, 'The box follows the keyword fragment onto the second row');
      }
    }
  });
});

test('word edges preserve Hindi combining marks and meaningful symbols', async () => {
  const tokens = ['नमस्ते', 'दुनिया', 'कैसे', 'हो', '$5', '50%', '#tag', 'C++', '©', '™'];
  await withDirectory(async directory => {
    const words = tokens.map((text, index) => ({ text, start: index * 0.2, end: (index + 1) * 0.2 }));
    const { pages } = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 2 }] }, { text: tokens.join(' '), words }, directory, new AbortController().signal, undefined, { fonts: ['Noto Sans'] });
    assert.equal(pages.flatMap(page => page.lines).join(' '), tokens.join(' '));
  });
});

test('a skipped punctuation token preserves the following no-space separator', async () => {
  await withDirectory(async directory => {
    const words = ['你好', '，', '世界'].map((text, index) => ({ text, start: index * 0.2, end: (index + 1) * 0.2 }));
    const { pages } = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 1 }] }, { text: '你好，世界', words }, directory, new AbortController().signal);
    assert.deepEqual(pages.map(page => page.lines), [['你好，世界']]);
  });
});

test('fallback phrases break at pauses and duration limits with no keyword', async () => {
  await withDirectory(async directory => {
    const words = [{ text: 'One', start: 0, end: 0.2 }, { text: 'two', start: 0.5, end: 0.7 }, { text: 'three', start: 0.7, end: 2.2 }];
    const { pages } = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 3 }] }, { text: 'One two three', words }, directory, new AbortController().signal);
    assert.deepEqual(pages.map(page => page.lines), [['One'], ['two'], ['three']]);
    assert.ok(pages.every(page => page.keywords.length === 0));
  });
});

test('the stream holds identical frames and preserves its frame duration', async () => {
  await withDirectory(async directory => {
    const words = ['One', 'two'].map((text, index) => ({ text, start: index, end: index + 1 }));
    const result = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 2 }] }, { text: 'One two', words }, directory, new AbortController().signal);
    const manifest = await readFile(result.path, 'utf8');
    const durations = [...manifest.matchAll(/^duration (.+)$/gm)].map(match => Number(match[1]));
    assert.ok(Math.abs(durations.reduce((sum, duration) => sum + duration, 0) * 30 - 60) < 0.00001);
    const files = [...manifest.matchAll(/^file (.+)$/gm)].map(match => match[1]!).slice(0, -1);
    let previous: Buffer | undefined;
    for (const file of files) {
      const pixels = await sharp(join(directory, file)).raw().toBuffer();
      assert.ok(!previous?.equals(pixels), 'Adjacent identical frames must be held in one entry');
      previous = pixels;
    }
  });
});

test('fallback phrases ignore punctuation timing but retain standalone sentence breaks', async () => {
  for (const punctuation of [',', '。']) await withDirectory(async directory => {
    const words = [
      { text: 'Hello', start: 0, end: 0.3 },
      { text: punctuation, start: 0.3, end: punctuation === '。' ? 0.4 : 0.9 },
      { text: 'world', start: punctuation === '。' ? 0.4 : 0.9, end: 1.2 },
      { text: 'again', start: 1.25, end: 1.5 },
    ];
    const { pages } = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 2 }] }, { text: `Hello${punctuation} world again`, words }, directory, new AbortController().signal);
    assert.deepEqual(pages.map(page => page.lines), [[`Hello${punctuation}`], ['world again']]);
  });
});

test('back-to-back words on fractional frame boundaries keep their own timing', async () => {
  // 1.52 s is frame 45.6: the next page must still start on frame 45, not be spread evenly across the run.
  const texts = ["You're", 'not', 'procrastinating', "You're", 'chasing', 'comfort'];
  const edges = [0, 0.24, 0.4, 1.52, 1.68, 2.16, 2.8];
  const words = texts.map((text, i) => ({ text, start: edges[i]!, end: edges[i + 1]! }));
  const plan = { status: 'ok', segments: [{ startSeconds: 0, endSeconds: 3 }], edit: { cuts: [], phrases: [{ from: 0, to: 2, keyword: 2, punchIn: false }, { from: 3, to: 5, keyword: 5, punchIn: false }] } } as ShortVideoContent;
  const directory = await mkdtemp(join(tmpdir(), 'riflo-caption-boundary-'));
  try {
    const { cues } = await prepareCaptions(plan, { text: texts.join(' '), words } as Transcript, directory, new AbortController().signal, plan.segments);
    const secondPage = cues.find(cue => cue.lines.join(' ').startsWith("You're chasing"))!;
    assert.equal(secondPage.startFrame, 45);
    assert.equal(cues.find(cue => cue.lines[0] === "You're not procrastinating" && cue.spokenWordIndex === 2)!.startFrame, 12);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

// Render with the bundled fallback font so typography checks need no network.
async function sampleCaption(tokens: string[], captionStyle: typeof captionStyleNames[number], run: (result: Awaited<ReturnType<typeof prepareCaptions>>, directory: string) => Promise<void>, colours?: string[]) {
  await withDirectory(async directory => {
    const words = tokens.map((text, index) => ({ text, start: index * 0.2, end: (index + 1) * 0.2 }));
    const result = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: words.length * 0.2 + 1 }], edit: {
      captionStyle, cuts: [], phrases: [{ from: 0, to: words.length - 1, keyword: words.length - 1, punchIn: false }],
    } }, { text: tokens.join(' '), words }, directory, new AbortController().signal, undefined, { fonts: ['Noto Sans'], colours });
    await run(result, directory);
  });
}

test('oversized words stay whole on their own page in every style', async () => {
  for (const style of captionStyleNames) for (const token of ['antidisestablishmentarianism', 'https://example.com/abcdefghijklmnopqrstuvwxyz']) {
    await sampleCaption(['go', token], style, async ({ pages, cues }) => {
      assert.deepEqual(pages.map(page => page.lines), [['go'], [token]]);
      assert.equal(cues.filter(cue => cue.parts.some(part => part.text === token)).length, 1);
    });
  }
});

test('CJK and Thai touching tokens omit provider spaces, including after skipped punctuation', async () => {
  for (const tokens of [['我', '很', '喜欢'], ['今日', 'は', 'カメラ'], ['ภาษา', 'ไทย', 'ดี'], ['你好', '，', '世界']]) {
    const words = tokens.map(text => ({ text, start: 0, end: 1 }));
    const separators = transcriptWordSeparators({ text: tokens.join(' '), words });
    if (!tokens.includes('，')) assert.deepEqual(separators, ['', '', '']);
    for (const style of captionStyleNames) await sampleCaption(tokens, style, async ({ pages }) => {
      assert.equal(pages.flatMap(page => page.lines).join(''), tokens.join(''));
    });
  }
});

async function solidMask(bytes: Buffer, rgb: number[]) {
  const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let left = info.width, right = -1, top = info.height, bottom = -1;
  const solid = (x: number, y: number) => { const i = (y * info.width + x) * 4; return rgb.every((v, c) => data[i + c] === v) && data[i + 3] === 255; };
  for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) if (solid(x, y)) { left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y); }
  assert.ok(right >= left);
  const mask = [];
  for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) mask.push(Number(solid(x, y)));
  return { width: right - left + 1, height: bottom - top + 1, mask };
}

test('accent keyword casing preserves brands and addresses while capitalising plain words', async () => {
  for (const [text, expected] of [['hello', 'Hello'], ['iPhone', 'iPhone'], ['eBay', 'eBay'], ['macOS', 'macOS'], ['riflo.app', 'riflo.app'], ['x?y=2', 'x?y=2']]) {
    await sampleCaption([text!], 'accent', async (_, directory) => {
      let reference = await sharp({ text: { text: `<i><span foreground="#FFD400" size="114688">${expected}</span></i>`, font: 'Noto Sans Bold 112', dpi: 72, rgba: true, wrap: 'none' } }).png().toBuffer({ resolveWithObject: true });
      if (reference.info.width > 780 || reference.info.height > 106) reference = await sharp(reference.data).resize({ width: 780, height: 106, fit: 'inside', withoutEnlargement: true }).png().toBuffer({ resolveWithObject: true });
      assert.deepEqual(await solidMask(await cueImage(directory, 0), [255, 212, 0]), await solidMask(reference.data, [255, 212, 0]));
    });
  }
});

test('accent lead tracking is limited to Latin Greek Cyrillic and ASCII digits', async () => {
  for (const text of ['hello', 'γειά', 'привет', '123', 'ภาษาไทย', 'नमस्ते', 'مرحبا', 'שלום', '你好']) {
    await sampleCaption([text, 'key'], 'accent', async (_, directory) => {
      const spacing = ['hello', 'γειά', 'привет', '123'].includes(text) ? 3000 : 0;
      let reference = await sharp({ text: { text: `<span foreground="#ffffff" letter_spacing="${spacing}">${text.toUpperCase()}</span>`, font: 'Noto Sans Bold 40', dpi: 72, rgba: true, wrap: 'none' } }).png().toBuffer({ resolveWithObject: true });
      if (reference.info.width > 780 || reference.info.height > 44) reference = await sharp(reference.data).resize({ width: 780, height: 44, fit: 'inside', withoutEnlargement: true }).png().toBuffer({ resolveWithObject: true });
      assert.deepEqual(await solidMask(await cueImage(directory, 1), [255, 255, 255]), await solidMask(reference.data, [255, 255, 255]));
    });
  }
});

test('controls are removed per word and invisible-only tokens never reach the renderer', async () => {
  const invisible = ['\u200b', '\u2060', '\u00ad', '\u034f', '\ufe0f', '\u200d', '', ' ', '\u0000'];
  for (const style of captionStyleNames) await sampleCaption(['a\u0007b\u0085c\u202ed\u2066e\u2069\u200e\u200f', ...invisible, 'safe'], style, async ({ cues }) => {
    assert.deepEqual(cues.map(cue => cue.parts.find(part => part.wordIndex === cue.spokenWordIndex)!.text), ['abcde', 'safe']);
  });
});

test('standalone ampersand and plus remain visible', async () => {
  for (const token of ['&', '+']) await sampleCaption([token], 'line', async ({ pages }, directory) => {
    assert.deepEqual(pages[0]!.lines, [token]);
    assert.ok(await colourPixels(directory, 0, [255, 212, 0]) > 10);
  });
});

test('short pages hold their last state to 12 frames or the next page, then fade', async () => {
  await withDirectory(async directory => {
    const words = [{ text: 'Yes.', start: 0, end: 1 / 30 }, { text: 'No.', start: 0.6, end: 0.7 }, { text: 'Go.', start: 0.8, end: 0.9 }];
    const { cues, path } = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 2 }] }, { text: words.map(w => w.text).join(' '), words }, directory, new AbortController().signal);
    assert.deepEqual(cues.map(c => [c.startFrame, c.endFrame]), [[0, 12], [18, 24], [24, 36]]);
    const frames: string[] = []; let file = '';
    for (const line of (await readFile(path, 'utf8')).split('\n')) {
      if (line.startsWith('file ')) file = line.slice(5);
      if (line.startsWith('duration ')) frames.push(...Array(Math.round(Number(line.slice(9)) * 30)).fill(file));
    }
    assert.equal(frames[11], 'caption-0.png');
    assert.equal(frames[12], 'caption-0-out-t0.png');
    assert.equal(frames[24], 'caption-2-t0.png');
  });
});

test('every style uses the same readable brand accent secondary or yellow fallback', async () => {
  for (const style of captionStyleNames) for (const [colours, rgb] of [
    [['#FF0000'], [255, 0, 0]], [['#112244'], style === 'box' ? [17, 34, 68] : [255, 212, 0]], [['#112244', '#00FF00', '#222222'], [0, 255, 0]],
  ] as const) await sampleCaption(['Punch'], style, async (_, directory) => {
    assert.ok(await colourPixels(directory, 0, [...rgb]) > 100);
  }, [...colours]);
});

test('13: punctuation survives every style and edit cuts still exclude words', async () => {
  for (const style of captionStyleNames) await sampleCaption(['really?', 'today.', '世界！', '。', '&'], style, async ({ pages }) => {
    assert.equal(pages.flatMap(page => page.lines).join('').replaceAll(' ', ''), 'really?today.世界！。&');
    assert.ok(pages.some(page => page.lines.some(line => line.includes('世界！。'))));
  });
  for (const style of captionStyleNames) await sampleCaption(['W'.repeat(100), '。'], style, async ({ pages }) => {
    assert.deepEqual(pages.map(page => page.lines), [['W'.repeat(100) + '。']]);
  });
  await withDirectory(async directory => {
    const words = ['kept?', 'cut!', 'today.'].map((text, i) => ({ text, start: i, end: i + 1 }));
    const { pages } = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 3 }], edit: { cuts: [], phrases: [{ from: 0, to: 0, keyword: 0, punchIn: false }, { from: 2, to: 2, keyword: 2, punchIn: false }] } }, { text: '', words }, directory, new AbortController().signal);
    assert.deepEqual(pages.map(page => page.lines), [['kept?'], ['today.']]);
  });
  // The big accent keyword drops closing , ; : . and keeps ? !
  for (const ending of [',', ';', ':', '?', '!', '.', '…', '...']) await sampleCaption([`hello${ending}`], 'accent', async (_, directory) => {
    const text = `Hello${[',', ';', ':', '.'].includes(ending) ? '' : ending}`;
    let reference = await sharp({ text: { text: `<i><span foreground="#FFD400" size="114688">${text}</span></i>`, font: 'Noto Sans Bold 112', dpi: 72, rgba: true, wrap: 'none' } }).png().toBuffer({ resolveWithObject: true });
    if (reference.info.width > 780 || reference.info.height > 106) reference = await sharp(reference.data).resize({ width: 780, height: 106, fit: 'inside', withoutEnlargement: true }).png().toBuffer({ resolveWithObject: true });
    assert.deepEqual(await solidMask(await cueImage(directory, 0), [255, 212, 0]), await solidMask(reference.data, [255, 212, 0]));
  });
});

test('14: box reserves only keyword-adjacent gaps with stable glyph positions', async () => {
  await sampleCaption(['one', 'two', 'three', 'key'], 'box', async (_, directory) => {
    const before = await sharp(await cueImage(directory, 2)).raw().toBuffer();
    const after = await sharp(await cueImage(directory, 3)).raw().toBuffer();
    for (let i = 0; i < before.length; i += 4) if (before.subarray(i, i + 4).equals(Buffer.from([255, 255, 255, 255]))) assert.deepEqual(after.subarray(i, i + 4), before.subarray(i, i + 4));
    const reference = await sharp({ text: { text: '<span foreground="#ffffff">one two three</span>', font: 'Noto Sans Bold 48', dpi: 72, rgba: true, wrap: 'none' } }).png().toBuffer();
    assert.deepEqual(await solidMask(await cueImage(directory, 2), [255, 255, 255]), await solidMask(reference, [255, 255, 255]));
  });
});

test('15: two-line pages balance real line widths', async () => {
  for (const style of ['line', 'box'] as const) await sampleCaption('Nobody tells you how hard it is'.split(' '), style, async ({ pages }) => {
    assert.equal(pages.length, 1);
    assert.equal(pages[0]!.lines.length, 2);
    assert.ok(pages[0]!.lines.every(line => line.split(' ').length > 1));
  });
});

for (const outOfOrder of [false, true]) test(`${outOfOrder ? 17 : 16}: ASR starts remain timely across pages`, async () => {
  await withDirectory(async directory => {
    const words = 'We tried everything and nothing worked until we changed one small thing today'.split(' ').map((text, i) => ({ text, start: 0.5 + i * 0.45, end: 0.5 + i * 0.45 + 0.7 }));
    if (outOfOrder) for (const i of [3, 9]) { const a = words[i]!, b = words[i + 1]!; [a.start, b.start] = [b.start, a.start]; [a.end, b.end] = [b.end, a.end]; }
    const { cues } = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 8 }], edit: { captionStyle: 'line', cuts: [], phrases: [{ from: 0, to: words.length - 1, keyword: words.length - 1, punchIn: false }] } }, { text: '', words }, directory, new AbortController().signal);
    let start = 0;
    for (const [i, word] of words.entries()) { start = Math.max(start, word.start); const cue = cues.find(cue => cue.parts.some(part => part.wordIndex === i) && cue.spokenWordIndex >= i)!; assert.ok(Math.abs(cue.startFrame - Math.floor(start * 30 + 1e-9)) <= 1); }
  });
});

test('19: manifest durations equal the clip and repeat its actual final image', async () => {
  for (const end of [0, 0.5, 1]) await withDirectory(async directory => {
    const { path } = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 1 }] }, { text: 'Hello.', words: [{ text: 'Hello.', start: end, end }] }, directory, new AbortController().signal);
    const manifest = await readFile(path, 'utf8');
    assert.equal(Math.round([...manifest.matchAll(/^duration (.+)$/gm)].reduce((sum, match) => sum + Number(match[1]) * 30, 0)), 30);
    const files = [...manifest.matchAll(/^file (.+)$/gm)].map(match => match[1]);
    assert.equal(files.at(-1), files.at(-2));
    if (end === 1) assert.notEqual(files.at(-1), 'caption-blank.png');
  });
});

test('20: abort after writing cleans up and retry owns exactly its output files', async () => {
  await withDirectory(async directory => {
    const controller = new AbortController();
    const pending = prepareCaptions(plan, source, directory, controller.signal);
    const timer = setInterval(async () => { if ((await readdir(directory)).length) controller.abort(); }, 1);
    try { await assert.rejects(pending, { name: 'AbortError' }); } finally { clearInterval(timer); }
    assert.deepEqual(await readdir(directory), []);
    await prepareCaptions(plan, source, directory, new AbortController().signal);
    await withDirectory(async fresh => {
      await prepareCaptions(plan, source, fresh, new AbortController().signal);
      assert.deepEqual((await readdir(directory)).sort(), (await readdir(fresh)).sort());
    });
  });
});

test('emoji are dropped (no emoji font in production) without failing the clip', async () => {
  for (const style of captionStyleNames) await sampleCaption(['Love', '🇮🇳', 'my', '👨‍👩‍👧', 'team👩‍💻', '❤️', '1️⃣'], style, async ({ pages }) => {
    assert.equal(pages.flatMap(page => page.lines).join(' ').replace(/\s+/gu, ' '), 'Love my team 1');
  });
});

test('hostile word text caps combining marks and removes lone surrogates', async () => {
  for (const style of captionStyleNames) await sampleCaption(['b\uDFFFc', 'Z' + '\u0301'.repeat(199)], style, async ({ pages }) => {
    assert.equal(pages.flatMap(page => page.lines).join(' '), 'bc Z' + '\u0301'.repeat(8));
  });
});

test('no-space box padding preserves every solid neighbouring glyph pixel', async () => {
  for (const tokens of [['你好', '世界', '今天'], ['今日', '日本', '明日'], ['ภาษา', 'ไทย', 'ดี']]) await withDirectory(async directory => {
    const words = tokens.map((text, i) => ({ text, start: i, end: i + 1 }));
    await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 3 }], edit: { captionStyle: 'box', cuts: [], phrases: [{ from: 0, to: 2, keyword: 1, punchIn: false }] } }, { text: tokens.join(''), words }, directory, new AbortController().signal, undefined, { fonts: ['Noto Sans'] });
    const before = await sharp(await cueImage(directory, 0)).raw().toBuffer();
    const after = await sharp(await cueImage(directory, 2)).raw().toBuffer();
    for (let i = 0; i < before.length; i += 4) if (before.subarray(i, i + 4).equals(Buffer.from([255, 255, 255, 255]))) assert.deepEqual(after.subarray(i, i + 4), before.subarray(i, i + 4));
    // Both neighbours are white after the keyword; their solid pixels must be outside the box's x bounds.
    const box = await solidMask(await cueImage(directory, 2), [255, 212, 0]);
    assert.ok(box.width > 24);
    const { data, info } = await sharp(await cueImage(directory, 2)).raw().toBuffer({ resolveWithObject: true });
    const yellowXs: number[] = [], whiteXs: number[] = [];
    for (let i = 0; i < data.length; i += 4) if (data[i + 3] === 255 && data[i] === 255) {
      if (data[i + 1] === 212 && data[i + 2] === 0) yellowXs.push(i / 4 % info.width);
      if (data[i + 1] === 255 && data[i + 2] === 255) whiteXs.push(i / 4 % info.width);
    }
    assert.ok(whiteXs.every(x => x < Math.min(...yellowXs) || x > Math.max(...yellowXs)));
  });
});

test('standalone en and em dashes have normal spaces on both sides', async () => {
  for (const dash of ['—', '–']) await sampleCaption(['paused', dash, 'then'], 'line', async ({ pages }) => {
    assert.deepEqual(pages[0]!.lines, [`paused ${dash} then`]);
  });
});

test('clustered and reversed word starts light together without one-frame highlights', async () => {
  for (const starts of [[0, 0, 0], [0, 0.01, 0.02], [0.2, 0.1, 0]]) await withDirectory(async directory => {
    const words = starts.map((start, i) => ({ text: `word${i}`, start, end: i === 2 ? 1 : start + 0.1 }));
    const { cues } = await prepareCaptions({ status: 'ok', segments: [{ startSeconds: 0, endSeconds: 2 }], edit: { cuts: [], phrases: [{ from: 0, to: 2, keyword: 1, punchIn: false }] } }, { text: '', words }, directory, new AbortController().signal);
    assert.equal(cues.length, 1);
    assert.equal(cues[0]!.spokenWordIndex, 2);
    assert.equal(cues[0]!.keywordWordIndex, 1);
    assert.ok(cues[0]!.endFrame - cues[0]!.startFrame >= 2);
  });
});
