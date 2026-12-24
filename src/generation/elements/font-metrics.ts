import { readFile } from 'node:fs/promises';
import type { FontMetrics } from './types.js';

const cache = new Map<string, Promise<FontMetrics>>();

/** Reads TTF/OTF head, hhea, OS/2, hmtx and cmap (format 4). Descender is positive, below the baseline. */
export const fontMetrics = (path: string) => {
  let metrics = cache.get(path);
  if (!metrics) {
    metrics = readFile(path).then(parseFontMetrics);
    metrics.catch(() => cache.delete(path));
    cache.set(path, metrics);
  }
  return metrics;
};

// ponytail: hhea ascender/descender only (no USE_TYPO_METRICS), kerning ignored, cmap format 4 only (BMP); add format 12 if a font lacks 4.
export function parseFontMetrics(font: Buffer): FontMetrics {
  const tables = new Map<string, number>();
  for (let i = 0, count = font.readUInt16BE(4); i < count; i++) tables.set(font.toString('latin1', 12 + i * 16, 16 + i * 16), font.readUInt32BE(20 + i * 16));
  const table = (tag: string) => { const offset = tables.get(tag); if (offset === undefined) throw new Error(`font_missing_${tag.trim()}`); return offset; };
  const head = table('head'), hhea = table('hhea'), os2 = table('OS/2'), hmtx = table('hmtx'), cmap = table('cmap');
  const units = font.readUInt16BE(head + 18);
  if (!units) throw new Error('Font has no units per em.');
  if (font.readUInt16BE(os2) < 2) throw new Error('font_os2_version');
  let sub: number | undefined;
  for (let i = 0, count = font.readUInt16BE(cmap + 2); i < count; i++) {
    const at = cmap + font.readUInt32BE(cmap + 8 + i * 8);
    if (font.readUInt16BE(at) === 4 && [0, 3].includes(font.readUInt16BE(cmap + 4 + i * 8))) { sub = at; break; }
  }
  if (sub === undefined) throw new Error('font_missing_cmap4');
  const segments = font.readUInt16BE(sub + 6) / 2, ends = sub + 14, starts = ends + segments * 2 + 2, deltas = starts + segments * 2, ranges = deltas + segments * 2;
  const glyph = (code: number) => {
    for (let i = 0; i < segments; i++) {
      if (font.readUInt16BE(ends + i * 2) < code) continue;
      const start = font.readUInt16BE(starts + i * 2), delta = font.readInt16BE(deltas + i * 2), range = font.readUInt16BE(ranges + i * 2);
      if (start > code) return 0;
      if (!range) return (code + delta) & 0xffff;
      const id = font.readUInt16BE(ranges + i * 2 + range + (code - start) * 2);
      return id ? (id + delta) & 0xffff : 0;
    }
    return 0;
  };
  const advances = font.readUInt16BE(hhea + 34);
  const advance = (id: number) => font.readUInt16BE(hmtx + Math.min(id, advances - 1) * 4);
  let total = 0;
  for (let code = 97; code <= 122; code++) total += advance(glyph(code));
  const fraction = (value: number) => Math.round(value / units * 1000) / 1000;
  return {
    capHeight: fraction(font.readInt16BE(os2 + 88)),
    xHeight: fraction(font.readInt16BE(os2 + 86)),
    ascender: fraction(font.readInt16BE(hhea + 4)),
    descender: fraction(-font.readInt16BE(hhea + 6)),
    averageWidth: fraction(total / 26),
  };
}
