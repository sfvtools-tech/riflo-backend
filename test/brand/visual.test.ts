import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { brandFonts, readBrandFontBytes, resolveBrandFont } from '../../src/brand/fonts.js';
import { createHandler } from '../../src/http/app.js';
import { contrastRatio, defaultCarouselThemes, resolveCaptionColour, resolveCarouselTheme, resolveGraphicsSurface } from '../../src/brand/visual.js';
import { createGenerationProviders } from '../../src/generation/providers.js';
import { readsSkill } from '../generation/tagged.js';

const fakeTtf = Buffer.concat([Buffer.from([0x00, 0x01, 0x00, 0x00]), Buffer.alloc(64, 0x20)]);

test('resolveBrandFont returns Noto Sans without network for default/unknown and caches valid Google Fonts .ttf on disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'riflo-font-test-'));
  try {
    let calls = 0;
    const request: typeof fetch = async (input, init) => {
      calls++;
      const url = String(input);
      if (url.startsWith('https://fonts.googleapis.com/css2?')) {
        assert.equal(new Headers(init?.headers).get('User-Agent'), 'node');
        return new Response('@font-face { font-family: "Inter"; src: url(https://fonts.gstatic.com/s/inter/v18/inter-700.ttf) format("truetype"); }', { status: 200 });
      }
      if (url === 'https://fonts.gstatic.com/s/inter/v18/inter-700.ttf') {
        return new Response(fakeTtf, { status: 200 });
      }
      throw new Error(`Unexpected url: ${url}`);
    };

    assert.deepEqual(await resolveBrandFont(undefined, { cacheDir: dir, request }), { font: 'Noto Sans' });
    assert.deepEqual(await resolveBrandFont('Noto Sans', { cacheDir: dir, request }), { font: 'Noto Sans' });
    assert.deepEqual(await resolveBrandFont('Not In Catalog', { cacheDir: dir, request }), { font: 'Noto Sans' });
    assert.equal(calls, 0);

    const first = await resolveBrandFont('Inter', { bold: true, cacheDir: dir, request });
    assert.equal(first.font, 'Inter, Noto Sans');
    assert.ok(first.fontfile?.endsWith('inter-700.ttf'));
    assert.equal(calls, 2);

    // Second call hits local disk cache with zero network requests.
    const second = await resolveBrandFont('Inter', { bold: true, cacheDir: dir, request });
    assert.deepEqual(second, first);
    assert.equal(calls, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveBrandFont fails soft to Noto Sans and logs error codes on untrusted font host or invalid binary', async (context) => {
  const warnings = context.mock.method(console, 'warn', () => {});
  const dir = await mkdtemp(join(tmpdir(), 'riflo-font-bad-'));
  try {
    const evilHost: typeof fetch = async () => new Response('@font-face { src: url(https://evil.example/font.ttf); }', { status: 200 });
    assert.deepEqual(await resolveBrandFont(brandFonts[2], { bold: true, cacheDir: dir, request: evilHost }), { font: 'Noto Sans' });

    const badBytes: typeof fetch = async (input) => String(input).includes('googleapis.com')
      ? new Response('@font-face { src: url(https://fonts.gstatic.com/s/poppins/bad.ttf); }', { status: 200 })
      : new Response('not-a-font-binary', { status: 200 });
    assert.deepEqual(await resolveBrandFont('Poppins', { bold: true, cacheDir: dir, request: badBytes }), { font: 'Noto Sans' });

    let cancelled = false;
    const errorStatus: typeof fetch = async () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 503 });
    assert.deepEqual(await resolveBrandFont('Merriweather', { bold: true, cacheDir: dir, request: errorStatus }), { font: 'Noto Sans' });
    assert.equal(cancelled, true);

    assert.deepEqual(warnings.mock.calls.map(call => {
      const { event, code } = JSON.parse(call.arguments[1]);
      return { event, code };
    }), [
      { event: 'brand.font_fallback', code: 'font_url_missing' },
      { event: 'brand.font_fallback', code: 'font_invalid_binary' },
      { event: 'brand.font_fallback', code: 'font_css_503' },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveBrandFont isolates concurrent caller aborts from shared in-flight downloads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'riflo-font-abort-'));
  try {
    let releaseCss!: () => void;
    const cssGate = new Promise<void>((resolve) => { releaseCss = resolve; });
    let cssCalls = 0;
    const request: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith('https://fonts.googleapis.com/css2?')) {
        cssCalls++;
        await cssGate;
        assert.equal(init?.signal?.aborted, false);
        return new Response('@font-face { font-family: "DM Sans"; src: url(https://fonts.gstatic.com/s/dmsans/v15/dmsans-700.ttf) format("truetype"); }', { status: 200 });
      }
      if (url === 'https://fonts.gstatic.com/s/dmsans/v15/dmsans-700.ttf') {
        assert.equal(init?.signal?.aborted, false);
        return new Response(fakeTtf, { status: 200 });
      }
      throw new Error(`Unexpected url: ${url}`);
    };

    const controller1 = new AbortController();
    const controller2 = new AbortController();
    const firstPromise = resolveBrandFont('DM Sans', { bold: true, cacheDir: dir, request, signal: controller1.signal });
    const secondPromise = resolveBrandFont('DM Sans', { bold: true, cacheDir: dir, request, signal: controller2.signal });

    controller1.abort();
    assert.deepEqual(await firstPromise, { font: 'Noto Sans' });

    releaseCss();
    const second = await secondPromise;
    assert.equal(second.font, 'DM Sans, Noto Sans');
    assert.ok(second.fontfile?.endsWith('dm-sans-700.ttf'));
    assert.equal(cssCalls, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('visual brand palette enforces WCAG contrast on captions and 60/30/10 carousels', () => {
  assert.equal(resolveCaptionColour(undefined), '#FFD400');
  // Bright amber accent passes contrast >= 4.5 against dark shadow
  assert.equal(resolveCaptionColour({ colours: ['#0f172a', '#f8fafc', '#f59e0b'] }), '#f59e0b');
  // Dark royal blue fails text contrast; a near-white secondary is not an accent.
  assert.equal(resolveCaptionColour({ colours: ['#0f172a', '#f8fafc', '#1d4ed8'] }), '#FFD400');
  // All-dark palette -> falls back to yellow
  assert.equal(resolveCaptionColour({ colours: ['#0f172a', '#1e293b', '#1d4ed8'] }), '#FFD400');

  const autoTheme = resolveCarouselTheme({ colours: ['#0f172a', '#f8fafc', '#38bdf8'] }, 'auto');
  assert.equal(autoTheme.background, '#0f172a');
  assert.equal(autoTheme.title, '#f8fafc');
  assert.equal(autoTheme.accent, '#38bdf8');
  assert.ok(contrastRatio(autoTheme.title, autoTheme.background) >= 4.5);

  // Low-contrast secondary on dark primary auto-corrects to readable ink
  const guarded = resolveCarouselTheme({ colours: ['#111827', '#1f2937', '#111827'] }, 'auto');
  assert.equal(guarded.background, '#111827');
  for (const colour of [guarded.title, guarded.accent]) {
    assert.ok(!['#111827', '#1f2937'].includes(colour));
    assert.ok(contrastRatio(colour, guarded.background) >= 4.5);
  }

  const midGray = resolveCarouselTheme({ colours: ['#777777'] }, 'auto');
  assert.equal(midGray.background, '#777777');
  assert.ok(contrastRatio(midGray.title, midGray.background) >= 4.5);
  assert.ok(contrastRatio(midGray.body, midGray.background) >= 4.5);

  // Explicit light override preserves light canvas while keeping readable brand accent
  const explicitLight = resolveCarouselTheme({ colours: ['#111827', '#f9fafb', '#6d28d9'] }, 'light');
  assert.equal(explicitLight.background, '#f9fafb');
  assert.equal(explicitLight.accent, '#6d28d9');

  // Accent text must meet 4.5:1 AA contrast (~4.0:1 indigo falls back; ~6.0:1 indigo passes)
  const subAaAuto = resolveCarouselTheme({ colours: ['#111827', '#f9fafb', '#6366f1'] }, 'auto');
  const subAaDark = resolveCarouselTheme({ colours: ['#111827', '#f9fafb', '#6366f1'] }, 'dark');
  for (const theme of [subAaAuto, subAaDark]) {
    assert.notEqual(theme.accent, '#6366f1');
    assert.ok(contrastRatio(theme.accent, theme.background) >= 4.5);
  }
  const aaDark = resolveCarouselTheme({ colours: ['#111827', '#f9fafb', '#818cf8'] }, 'dark');
  assert.equal(aaDark.accent, '#818cf8');
});

test('short video selection receives only audience/description niche context and excludes writing style', async () => {
  const source = { text: 'A useful idea from the source.', words: [{ text: 'A', start: 1, end: 2 }, { text: 'idea.', start: 10, end: 11 }] };
  let seenMessages = '';
  let seenSystem = '';
  const providers = createGenerationProviders({
    config: {
      anthropicKey: 'test', deepgramKey: 'test', ffmpegPath: '/usr/bin/ffmpeg',
      textModel: 'claude-sonnet-5-5', videoModel: 'claude-opus-5-5', newsletterModel: 'claude-opus-5-5',
      transcriptionModel: 'nova-3', transcriptionLanguage: 'en', maxOutputTokens: 1200, stageTimeoutMilliseconds: 60_000,
      rates: { inputMicrosPerMillion: null, outputMicrosPerMillion: null, cacheReadMicrosPerMillion: null, cacheWriteMicrosPerMillion: null, transcriptionMicrosPerMinute: null },
      videoRates: { inputMicrosPerMillion: null, outputMicrosPerMillion: null, cacheReadMicrosPerMillion: null, cacheWriteMicrosPerMillion: null, transcriptionMicrosPerMinute: null },
      newsletterRates: { inputMicrosPerMillion: null, outputMicrosPerMillion: null, cacheReadMicrosPerMillion: null, cacheWriteMicrosPerMillion: null, transcriptionMicrosPerMinute: null },
    },
    audio: async () => { throw new Error('unused'); },
    request: async (_url, options) => {
      const body = JSON.parse(String(options!.body));
      // The selection turn must carry no brand data; the later edit turn adds caption fonts/colours on purpose.
      seenMessages ||= JSON.stringify(body.messages);
      seenSystem = JSON.stringify(body.system);
      return Response.json({
        id: 'msg-1', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
        content: [readsSkill, { type: 'text', text: JSON.stringify({ status: 'ok', segments: [{ startSeconds: 1, endSeconds: 11 }] }) }],
        stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      });
    },
  });
  const clip = await providers.generate(
    source,
    { id: 'slot-1', feature: 'short_videos', ordinal: 1, attempts: 1, status: 'pending', errorCode: null },
    { x_posts: 0, linkedin_posts: 0, short_videos: 1 },
    new AbortController().signal,
    async () => {},
    { deadline: Date.now() + 180_000,
      actualDurationSeconds: 12,
      brand: {
        audience: 'Indie SaaS founders',
        description: 'Weekly growth breakdowns',
        voice: 'secret-voice-sentinel',
        writingExample: 'secret-sample-sentinel',
        colours: ['#0f172a', '#f8fafc', '#f59e0b'],
        fonts: ['Inter'],
      },
    },
  );
  assert.match(clip.promptVersion!, /\+niche-v1\+skill-short-video@\d+$/);
  assert.match(seenSystem, /audience_context/);
  assert.match(seenMessages, /Indie SaaS founders/);
  assert.match(seenMessages, /Weekly growth breakdowns/);
  assert.doesNotMatch(seenMessages, /secret-voice-sentinel|secret-sample-sentinel|writing_preferences|#0f172a/);
});

test('public brand font route serves allowlisted TTF with public caching and fails closed on unknown or unavailable fonts', async () => {
  let mode: 'ok' | 'unavailable' = 'ok';
  const server = createServer(createHandler({
    verifyToken: async () => { throw new Error('must not require auth'); },
    loadGrant: async () => null,
    readBrandFont: async (family, weight) => {
      assert.equal(family, 'Plus Jakarta Sans');
      assert.equal(weight, 700);
      return mode === 'ok' ? fakeTtf : null;
    },
  }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as { port: number };
    const ok = await fetch(`http://127.0.0.1:${port}/v1/brand/fonts/plus-jakarta-sans/700.ttf`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'font/ttf');
    assert.equal(ok.headers.get('cache-control'), 'public, max-age=86400');
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), fakeTtf);

    const unknown = await fetch(`http://127.0.0.1:${port}/v1/brand/fonts/comic-sans/400.ttf`);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.headers.get('cache-control'), 'no-store');

    const defaultFont = await fetch(`http://127.0.0.1:${port}/v1/brand/fonts/noto-sans/400.ttf`);
    assert.equal(defaultFont.status, 404);

    mode = 'unavailable';
    const unavailable = await fetch(`http://127.0.0.1:${port}/v1/brand/fonts/plus-jakarta-sans/700.ttf`);
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.headers.get('cache-control'), 'no-store');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('brand fonts clean up staged .tmp files on rename failure, verify TTF magic on disk hits, and cache bytes in memory', async (context) => {
  context.mock.method(console, 'warn', () => {});
  const dir = await mkdtemp(join(tmpdir(), 'riflo-font-hardening-'));
  try {
    let downloads = 0;
    const requestFor = (slug: string): typeof fetch => async (input) => {
      downloads++;
      const url = String(input);
      if (url.startsWith('https://fonts.googleapis.com/css2?')) {
        return new Response(`@font-face { src: url(https://fonts.gstatic.com/s/${slug}/font.ttf); }`, { status: 200 });
      }
      return new Response(fakeTtf, { status: 200 });
    };

    // Force rename() failure (EISDIR) by pre-creating a directory at the target path; staged .tmp must be deleted.
    await mkdir(join(dir, 'inter-700.ttf'));
    assert.deepEqual(await resolveBrandFont('Inter', { bold: true, cacheDir: dir, request: requestFor('inter') }), { font: 'Noto Sans' });
    assert.deepEqual(await readdir(dir), ['inter-700.ttf']);

    // Corrupt cached file (valid size >= 12, invalid TTF magic) must be rejected on disk hit and replaced.
    const corruptTarget = join(dir, 'oswald-700.ttf');
    await writeFile(corruptTarget, Buffer.alloc(64, 0x41));
    downloads = 0;
    const recovered = await readBrandFontBytes('Oswald', 700, { cacheDir: dir, request: requestFor('oswald') });
    assert.deepEqual(recovered, fakeTtf);
    assert.equal(downloads, 2);

    // Subsequent readBrandFontBytes hits in-memory cache without touching disk or network.
    await unlink(corruptTarget);
    const fromMemory = await readBrandFontBytes('Oswald', 700, { cacheDir: dir, request: async () => { throw new Error('must not fetch'); } });
    assert.deepEqual(fromMemory, fakeTtf);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('caption accents skip neutral colours and choose contrasting text or brand-filled boxes', () => {
  for (const neutral of ['#FFFFFF', '#808080', '#000000']) {
    assert.equal(resolveCaptionColour({ colours: [neutral, neutral, neutral, '#FF6B00'] }), '#FF6B00');
    assert.equal(resolveCaptionColour({ colours: [neutral] }), '#FFD400');
  }
  for (const colour of ['#E10600', '#6A0DAD', '#1A237E', '#FFFF00']) {
    assert.equal(resolveCaptionColour({ colours: [colour] }, true), colour);
    assert.equal(resolveCaptionColour({ colours: [colour] }), contrastRatio(colour, '#000000') >= 4.5 ? colour : '#FFD400');
  }
});

test('graphics surfaces follow the brand palette and fall back to dark defaults when white ink would not read', () => {
  const dark = defaultCarouselThemes.dark;
  assert.deepEqual(resolveGraphicsSurface(undefined), { surface: dark.background, muted: dark.body });
  assert.deepEqual(resolveGraphicsSurface({ colours: ['#1A237E', '#f8fafc'] }), { surface: '#1A237E', muted: '#f8fafc' });
  assert.deepEqual(resolveGraphicsSurface({ colours: ['#1A237E', '#283593'] }), { surface: '#1A237E', muted: dark.body });
  assert.deepEqual(resolveGraphicsSurface({ colours: ['#FFFF00', '#f8fafc'] }), { surface: dark.background, muted: '#f8fafc' });
  assert.deepEqual(resolveGraphicsSurface({ colours: ['#747474'] }), { surface: '#747474', muted: '#ffffff' });
});
