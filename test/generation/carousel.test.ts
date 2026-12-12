import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { createCarouselRenderer } from '../../src/generation/carousel.js';
import { assetPath } from '../../src/generation/asset-paths.js';
import { validateCarousel } from '../../src/generation/validation.js';
import { parseSelection, type CarouselContent, type GenerationClaim } from '../../src/generation/service.js';

const plan = (): CarouselContent => ({ status: 'ok', slides: Array.from({ length: 5 }, (_, index) => ({ title: `Idea ${index + 1}: Café & "quotes"`, body: 'Use plain source-based text with care & check each result.' })) });
const claim = (attempt = 1) => ({ project: { uid: 'alice', id: 'project-id' }, slot: { id: 'carousels-1' }, attempt } as GenerationClaim);

function createRenderFixture(failure?: 'third-upload' | 'existing') {
  const images = new Map<string, Buffer>();
  const removed: string[] = [];
  let uploads = 0;
  const existing = assetPath('alice', 'project-id', 'carousels-1', 1, 1);
  if (failure === 'existing') images.set(existing, Buffer.from('existing-object'));
  const render = createCarouselRenderer({ storage: {
    uploadBytes: async (path, bytes) => {
      uploads++;
      if (images.has(path)) throw Object.assign(Error('Already exists.'), { code: 412 });
      if (failure === 'third-upload' && uploads === 3) throw Error('Upload interrupted.');
      images.set(path, bytes);
    },
    remove: async (path) => { removed.push(path); images.delete(path); },
  } });
  return { render, images, removed, uploads: () => uploads, existing };
}

test('carousel plans require five to ten bounded plain-text slides and one output per request', () => {
  assert.equal(validateCarousel(plan()).content.slides.length, 5);
  assert.equal(validateCarousel({ ...plan(), slides: [...plan().slides, ...plan().slides] }).content.slides.length, 10);
  assert.throws(() => validateCarousel({ status: 'insufficient_source', slides: [] }), { code: 'insufficient_source', retryable: false });
  for (const value of [null, { ...plan(), slides: plan().slides.slice(1) }, { ...plan(), extra: 'field' }, { ...plan(), slides: [...plan().slides, ...plan().slides, plan().slides[0]] }]) {
    assert.throws(() => validateCarousel(value));
  }
  for (const title of ['x'.repeat(81), 'word '.repeat(13), '<img src=x>', 'https://evil.example', '**bold**', 'title\nline']) {
    const invalid = plan();
    invalid.slides[0]!.title = title;
    assert.throws(() => validateCarousel(invalid));
  }
  for (const body of ['x'.repeat(241), 'word '.repeat(46), '[link](/path)', '![asset](image.png)', 'body\u0000text', 'body\u0085text']) {
    const invalid = plan();
    invalid.slides[0]!.body = body;
    assert.throws(() => validateCarousel(invalid));
  }
  const multiline = plan();
  multiline.slides[0]!.body = 'First short line.\nSecond short line.';
  assert.equal(validateCarousel(multiline).content.slides[0]!.body, 'First short line.\nSecond short line.');
  assert.deepEqual(parseSelection({ carousels: 1 }), { x_posts: 0, linkedin_posts: 0, carousels: 1 });
  assert.throws(() => parseSelection({ carousels: 2 }));
});

test('the real renderer produces five valid private 1080 square PNGs with escaped text', async () => {
  const fixture = createRenderFixture();
  const assets = await fixture.render(plan(), claim(), new AbortController().signal);
  assert.equal(assets.length, 5);
  assert.equal(fixture.images.size, 5);
  for (const asset of assets) {
    const bytes = fixture.images.get(asset.storagePath)!;
    const metadata = await sharp(bytes).metadata();
    assert.equal(metadata.format, 'png');
    assert.equal(metadata.width, 1080);
    assert.equal(metadata.height, 1080);
    assert.equal(asset.contentType, 'image/png');
    assert.equal(asset.bytes, bytes.length);
    assert.ok(asset.storagePath.startsWith('accounts/alice/projects/project-id/outputs/'));
  }
  const retried = await fixture.render(plan(), claim(2), new AbortController().signal);
  assert.ok(retried.every((asset) => !assets.some((previous) => previous.storagePath === asset.storagePath)));
});

test('partial uploads are removed while an existing object remains untouched', async () => {
  const failed = createRenderFixture('third-upload');
  await assert.rejects(failed.render(plan(), claim(), new AbortController().signal), { code: 'carousel_render_failed' });
  assert.equal(failed.images.size, 0);
  assert.equal(failed.removed.length, 3);
  const existing = createRenderFixture('existing');
  await assert.rejects(existing.render(plan(), claim(), new AbortController().signal), { code: 'carousel_render_failed' });
  assert.equal(existing.images.get(existing.existing)!.toString(), 'existing-object');
  assert.deepEqual(existing.removed, []);
});

test('an aborted carousel does not upload any images', async () => {
  const fixture = createRenderFixture();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(fixture.render(plan(), claim(), controller.signal), { code: 'generation_interrupted', retryable: true });
  assert.equal(fixture.uploads(), 0);
});

test('carousel footer uses brand name with XML escaping and fits max-length names without overflowing', async () => {
  const withBrand = (name?: string) => ({
    ...claim(),
    batch: name === undefined ? undefined : { brand: { status: 'applied', writingStatus: 'none', visualStatus: 'applied', profile: { name } } },
  }) as GenerationClaim;

  const noBrand = createRenderFixture();
  const noBrandAssets = await noBrand.render(plan(), withBrand(undefined), new AbortController().signal);
  const specialBrand = createRenderFixture();
  const specialAssets = await specialBrand.render(plan(), withBrand('A & B <Co>'), new AbortController().signal);
  const longBrand = createRenderFixture();
  const longAssets = await longBrand.render(plan(), withBrand('W'.repeat(120)), new AbortController().signal);

  const noBrandSlide = noBrand.images.get(noBrandAssets[0]!.storagePath)!;
  const specialSlide = specialBrand.images.get(specialAssets[0]!.storagePath)!;
  const longSlide = longBrand.images.get(longAssets[0]!.storagePath)!;

  for (const bytes of [noBrandSlide, specialSlide, longSlide]) {
    const metadata = await sharp(bytes).metadata();
    assert.equal(metadata.format, 'png');
    assert.equal(metadata.width, 1080);
    assert.equal(metadata.height, 1080);
  }
  assert.notEqual(Buffer.compare(noBrandSlide, specialSlide), 0, 'Brand name must visibly render in the slide footer.');
  assert.notEqual(Buffer.compare(noBrandSlide, longSlide), 0, 'Long brand name must visibly render truncated in the slide footer.');
});
