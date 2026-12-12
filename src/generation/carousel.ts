import { assetPath } from './asset-paths.js';
import sharp from 'sharp';
import { resolveBrandFont, type ResolvedBrandFont } from '../brand/fonts.js';
import { defaultCarouselThemes, resolveCarouselTheme } from '../brand/visual.js';
import { escapePangoText } from './captions.js';
import { carouselLimits } from './config.js';
import { validateCarousel } from './validation.js';
import { GenerationError, type CarouselContent, type GenerationClaim, type OutputAsset } from './service.js';
import { isTransientStorageReadError } from '../storage/read.js';
import { isPreconditionFailed } from '../storage/thread.js';

export type CarouselStorage = {
  uploadBytes: (path: string, bytes: Buffer, signal: AbortSignal) => Promise<void>;
  remove: (path: string) => Promise<void>;
};
export const carouselThemes = defaultCarouselThemes;

async function fitText(text: string, colour: string, maximum: number, minimum: number, height: number, font: ResolvedBrandFont, bold = false) {
  // Fixed DPI and measured output avoid Pango's height-based auto-fit shrinking text without a floor.
  for (let size = maximum; size >= minimum; size -= 2) {
    const rendered = await sharp({
      limitInputPixels: 4_000_000,
      text: {
        text: `<span foreground="${colour}">${escapePangoText(text)}</span>`,
        font: `${font.font} ${bold ? 'Bold ' : ''}${size}`,
        ...(font.fontfile ? { fontfile: font.fontfile } : {}),
        dpi: 72, width: 900, rgba: true, wrap: 'word-char',
      },
    }).timeout({ seconds: 2 }).png().toBuffer({ resolveWithObject: true });
    if (rendered.info.width <= 900 && rendered.info.height <= height) return rendered.data;
  }
  throw new Error('The slide copy does not fit at a readable size.');
}

async function fitFooter(brandName: string | undefined, counterText: string, colour: string, font: ResolvedBrandFont) {
  const maxWidth = carouselLimits.width - 180;
  const render = (text: string) => sharp({
    limitInputPixels: 4_000_000,
    text: {
      text: `<span foreground="${colour}">${escapePangoText(text)}</span>`,
      font: `${font.font} 28`,
      ...(font.fontfile ? { fontfile: font.fontfile } : {}),
      dpi: 72, rgba: true,
    },
  }).timeout({ seconds: 2 }).png().toBuffer({ resolveWithObject: true });

  const trimmed = brandName?.trim();
  if (!trimmed) return (await render(counterText)).data;
  const full = await render(`${trimmed} · ${counterText}`);
  if (full.info.width <= maxWidth) return full.data;

  const chars = Array.from(trimmed);
  let low = 1;
  let high = chars.length - 1;
  let best: Buffer | undefined;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = await render(`${chars.slice(0, mid).join('').trimEnd()}… · ${counterText}`);
    if (candidate.info.width <= maxWidth) {
      best = candidate.data;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best ?? (await render(counterText)).data;
}

export function createCarouselRenderer({ storage }: { storage: CarouselStorage }) {
  return async (value: CarouselContent, claim: GenerationClaim, signal: AbortSignal): Promise<OutputAsset[]> => {
    const controls = claim.batch?.controls;
    const plan = validateCarousel(value, controls).content;
    const brand = claim.batch?.brand?.profile;
    const theme = resolveCarouselTheme(brand, controls?.formats.carousels?.theme);
    const [boldFont, regularFont] = await Promise.all([
      resolveBrandFont(brand?.fonts?.[0], { bold: true, signal }),
      resolveBrandFont(brand?.fonts?.[0], { bold: false, signal }),
    ]);
    const uploaded: string[] = [];
    try {
      const assets: OutputAsset[] = [];
      for (let index = 0; index < plan.slides.length; index++) {
        signal.throwIfAborted();
        const slide = plan.slides[index]!;
        // Model text is escaped before the local text renderer sees it.
        const title = await fitText(slide.title, theme.title, 56, 44, 250, boldFont, true);
        const body = await fitText(slide.body, theme.body, 42, 38, 500, regularFont);
        const counter = await fitFooter(brand?.name, `${index + 1}/${plan.slides.length}`, theme.accent, regularFont);
        const image = await sharp({
          limitInputPixels: 4_000_000,
          create: { width: carouselLimits.width, height: carouselLimits.height, channels: 4, background: theme.background },
        })
          .composite([{ input: title, top: 120, left: 90 }, { input: body, top: 420, left: 90 }, { input: counter, top: 980, left: 90 }])
          .timeout({ seconds: 2 }).png().toBuffer();
        if (image.length > carouselLimits.maxImageBytes) throw new Error('The rendered image exceeds its size bound.');
        signal.throwIfAborted();
        const path = assetPath(claim.project.uid, claim.project.id, claim.slot!.id, claim.attempt, index + 1);
        try { await storage.uploadBytes(path, image, signal); }
        catch (error) {
          // A rejected creation must not delete an object another attempt already owns.
          if (!isPreconditionFailed(error)) uploaded.push(path);
          throw error;
        }
        uploaded.push(path);
        assets.push({ id: `slide-${index + 1}`, storagePath: path, contentType: 'image/png', bytes: image.length, width: carouselLimits.width, height: carouselLimits.height });
      }
      return assets;
    } catch (error) {
      await Promise.all(uploaded.map((path) => storage.remove(path).catch(() => undefined)));
      if (error instanceof GenerationError) throw error;
      throw new GenerationError(502, signal.aborted ? 'generation_interrupted' : 'carousel_render_failed', 'The carousel images could not be prepared.', signal.aborted || isTransientStorageReadError(error));
    }
  };
}
