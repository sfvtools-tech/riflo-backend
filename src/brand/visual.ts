import { hexColourPattern, type BrandProfile } from './service.js';

export type CarouselTheme = { background: string; title: string; body: string; accent: string };

export const defaultCarouselThemes = {
  dark: { background: '#111827', title: '#f9fafb', body: '#d1d5db', accent: '#a78bfa' },
  light: { background: '#f9fafb', title: '#111827', body: '#374151', accent: '#6d28d9' },
} as const satisfies Record<'dark' | 'light', CarouselTheme>;

function relativeLuminance(hex: string): number {
  const channel = (offset: number) => {
    const srgb = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

export function contrastRatio(first: string, second: string): number {
  const l1 = relativeLuminance(first);
  const l2 = relativeLuminance(second);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function resolveBrandPalette(colours?: readonly string[]) {
  const valid = (colours ?? []).filter(value => hexColourPattern.test(value));
  return {
    primary: valid[0],
    secondary: valid[1],
    accent: valid[2] ?? valid[0],
  };
}

// Text needs contrast against the shadow; a filled box supplies its own contrasting ink.
export function resolveCaptionColour(brand?: BrandProfile, background = false): string {
  const palette = resolveBrandPalette(brand?.colours);
  const chromatic = (colour: string) => {
    const channels = [1, 3, 5].map(offset => parseInt(colour.slice(offset, offset + 2), 16) / 255);
    const high = Math.max(...channels), low = Math.min(...channels);
    const saturation = high === low ? 0 : (high - low) / (1 - Math.abs(high + low - 1));
    return saturation >= 0.25 && low <= 0.8;
  };
  const accent = [palette.accent, palette.secondary, ...(brand?.colours ?? [])]
    .find((colour): colour is string => !!colour && hexColourPattern.test(colour) && chromatic(colour));
  return accent && (background || contrastRatio(accent, '#000000') >= 4.5) ? accent : '#FFD400';
}

export function resolveCarouselTheme(
  brand: BrandProfile | undefined,
  themeControl?: 'auto' | 'dark' | 'light',
): CarouselTheme {
  const palette = resolveBrandPalette(brand?.colours);
  if (themeControl === 'light' || themeControl === 'dark') {
    const base = defaultCarouselThemes[themeControl];
    const accent = palette.accent && contrastRatio(palette.accent, base.background) >= 4.5 ? palette.accent : base.accent;
    return { ...base, accent };
  }
  if (!palette.primary) return defaultCarouselThemes.dark;
  const background = palette.primary;
  let fallbackInk = contrastRatio('#f9fafb', background) >= contrastRatio('#111827', background) ? '#f9fafb' : '#111827';
  if (contrastRatio(fallbackInk, background) < 4.5) {
    fallbackInk = contrastRatio('#ffffff', background) >= contrastRatio('#000000', background) ? '#ffffff' : '#000000';
  }
  const title = palette.secondary && contrastRatio(palette.secondary, background) >= 4.5 ? palette.secondary : fallbackInk;
  const body = title;
  const accent = palette.accent && contrastRatio(palette.accent, background) >= 4.5 ? palette.accent : title;
  return { background, title, body, accent };
}

// Graphics panels carry white ink, so a brand colour becomes the surface only when white reads on it.
export function resolveGraphicsSurface(brand?: BrandProfile): { surface: string; muted: string } {
  const palette = resolveBrandPalette(brand?.colours);
  const surface = palette.primary && contrastRatio('#ffffff', palette.primary) >= 4.5 ? palette.primary : defaultCarouselThemes.dark.background;
  const grey = contrastRatio(defaultCarouselThemes.dark.body, surface) >= 4.5 ? defaultCarouselThemes.dark.body : '#ffffff';
  const muted = palette.secondary && contrastRatio(palette.secondary, surface) >= 4.5 ? palette.secondary : grey;
  return { surface, muted };
}
