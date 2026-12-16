import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createId } from '../shared/id.js';
import { safeWorkerCode, workerEvent } from '../worker-health.js';

// macOS Pango defaults to CoreText, which ignores libvips' Fontconfig fontfile registration.
// Select Fontconfig before the first text render so downloaded brand fonts actually apply.
if (process.platform === 'darwin') {
  process.env.PANGOCAIRO_BACKEND ??= 'fontconfig';
  // Prebuilt libvips looks under /usr/local even on Apple Silicon Homebrew.
  const config = ['/opt/homebrew/etc/fonts/fonts.conf', '/usr/local/etc/fonts/fonts.conf'].find(existsSync);
  if (config && !process.env.FONTCONFIG_FILE) {
    process.env.FONTCONFIG_FILE = config;
    process.env.FONTCONFIG_PATH ??= dirname(config);
  }
}

export const brandFonts = [
  'Noto Sans',
  'Inter',
  'Montserrat',
  'Poppins',
  'Plus Jakarta Sans',
  'DM Sans',
  'Oswald',
  'Space Grotesk',
  'Playfair Display',
  'Merriweather',
] as const;

export type BrandFont = (typeof brandFonts)[number];
export type ResolvedBrandFont = { font: string; fontfile?: string };

const allowedFonts = new Set<string>(brandFonts);
const defaultFont = 'Noto Sans';
export const brandFontSlug = (family: string) => family.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
const downloadableFontsBySlug = new Map<string, BrandFont>(
  brandFonts.filter(family => family !== defaultFont).map(family => [brandFontSlug(family), family]),
);
export const brandFontBySlug = (slug: string): BrandFont | undefined => downloadableFontsBySlug.get(slug);
const defaultCacheDir = join(tmpdir(), 'riflo-google-fonts');
const maxFontBytes = 2 * 1024 * 1024;
const maxCssBytes = 32 * 1024;
const fetchTimeoutMilliseconds = 5_000;
const inFlight = new Map<string, Promise<ResolvedBrandFont>>();
const fontBytesCache = new Map<string, Buffer>();

function fontError(code: string) {
  return Object.assign(new Error(code), { code });
}

function hasTtfMagic(bytes: Buffer): boolean {
  if (bytes.length < 12 || bytes.length > maxFontBytes) return false;
  const tag = bytes.subarray(0, 4);
  return (tag[0] === 0x00 && tag[1] === 0x01 && tag[2] === 0x00 && tag[3] === 0x00)
    || tag.toString('ascii') === 'OTTO'
    || tag.toString('ascii') === 'true';
}

async function readBoundedBytes(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw fontError('empty_font_response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > limit) throw fontError('font_too_large');
      chunks.push(part.value);
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function readValidFontFile(path: string): Promise<Buffer | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size < 12 || info.size > maxFontBytes) return null;
    const bytes = await readFile(path);
    return hasTtfMagic(bytes) ? bytes : null;
  } catch {
    return null;
  }
}

function withSignal(task: Promise<ResolvedBrandFont>, signal?: AbortSignal): Promise<ResolvedBrandFont> {
  if (!signal) return task;
  if (signal.aborted) return Promise.resolve({ font: defaultFont });
  return new Promise<ResolvedBrandFont>((resolve) => {
    const onAbort = () => resolve({ font: defaultFont });
    signal.addEventListener('abort', onAbort, { once: true });
    task.then(resolve).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export async function resolveBrandFont(
  family: string | undefined,
  { bold = false, cacheDir = defaultCacheDir, request = fetch, signal }: {
    bold?: boolean;
    cacheDir?: string;
    request?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<ResolvedBrandFont> {
  const trimmed = family?.trim();
  if (!trimmed || trimmed === defaultFont || !allowedFonts.has(trimmed)) return { font: defaultFont };
  const weight = bold ? 700 : 400;
  const slug = brandFontSlug(trimmed);
  const target = join(cacheDir, `${slug}-${weight}.ttf`);
  const cachedDisk = await readValidFontFile(target);
  if (cachedDisk) {
    fontBytesCache.set(target, cachedDisk);
    return { font: `${trimmed}, ${defaultFont}`, fontfile: target };
  }
  fontBytesCache.delete(target);
  if (signal?.aborted) return { font: defaultFont };

  const key = target;
  let task = inFlight.get(key);
  if (!task) {
    task = (async (): Promise<ResolvedBrandFont> => {
      const timeout = AbortSignal.timeout(fetchTimeoutMilliseconds);
      try {
        const cssUrl = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(trimmed).replace(/%20/g, '+')}:wght@${weight}`;
        // Non-woff2 User-Agent instructs Google Fonts CSS2 to serve direct .ttf URLs compatible with Pango/FreeType.
        const cssResponse = await request(cssUrl, {
          headers: { 'User-Agent': 'node' },
          redirect: 'error',
          signal: timeout,
        });
        if (!cssResponse.ok) {
          await cssResponse.body?.cancel().catch(() => undefined);
          throw fontError(`font_css_${cssResponse.status}`);
        }
        const css = (await readBoundedBytes(cssResponse, maxCssBytes)).toString('utf8');
        const match = css.match(/url\((https:\/\/fonts\.gstatic\.com\/[^)\s'"]+)\)/);
        if (!match?.[1]) throw fontError('font_url_missing');
        const fontUrl = new URL(match[1]);
        if (fontUrl.protocol !== 'https:' || fontUrl.hostname !== 'fonts.gstatic.com') throw fontError('font_host_rejected');

        const fontResponse = await request(fontUrl.toString(), { redirect: 'error', signal: timeout });
        if (!fontResponse.ok) {
          await fontResponse.body?.cancel().catch(() => undefined);
          throw fontError(`font_download_${fontResponse.status}`);
        }
        const bytes = await readBoundedBytes(fontResponse, maxFontBytes);
        if (!hasTtfMagic(bytes)) throw fontError('font_invalid_binary');

        await mkdir(cacheDir, { recursive: true });
        const staged = `${target}.${createId()}.tmp`;
        try {
          await writeFile(staged, bytes, { mode: 0o600 });
          await rename(staged, target);
        } catch (err) {
          await unlink(staged).catch(() => undefined);
          throw err;
        }
        fontBytesCache.set(target, bytes);
        return { font: `${trimmed}, ${defaultFont}`, fontfile: target };
      } catch (error) {
        workerEvent('brand.font_fallback', { code: safeWorkerCode(error) }, 'warn');
        return { font: defaultFont };
      } finally {
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, task);
  }

  return withSignal(task, signal);
}

export async function readBrandFontBytes(
  family: BrandFont,
  weight: 400 | 700,
  options: { cacheDir?: string; request?: typeof fetch; signal?: AbortSignal } = {},
): Promise<Buffer | null> {
  if (options.signal?.aborted) return null;
  const trimmed = family.trim();
  if (!trimmed || trimmed === defaultFont || !allowedFonts.has(trimmed)) return null;
  const target = join(options.cacheDir ?? defaultCacheDir, `${brandFontSlug(trimmed)}-${weight}.ttf`);
  const cached = fontBytesCache.get(target);
  if (cached) return cached;
  const resolved = await resolveBrandFont(trimmed, { ...options, bold: weight === 700 });
  if (!resolved.fontfile) return null;
  const populated = fontBytesCache.get(resolved.fontfile);
  if (populated) return populated;
  const bytes = await readValidFontFile(resolved.fontfile);
  if (bytes) fontBytesCache.set(resolved.fontfile, bytes);
  return bytes;
}
