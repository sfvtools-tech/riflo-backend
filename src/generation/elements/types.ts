import type { GenerationUsage } from '../service.js';
import type { SoundName } from './sounds.js';

/** A spoken word, timed in seconds on the rendered short's own clock. */
export type ShortWord = { text: string; start: number; end: number };
/** Vertical metrics as fractions of the font size, and the average advance of a-z as a fraction of the font size. */
export type FontMetrics = { capHeight: number; xHeight: number; ascender: number; descender: number; averageWidth: number };
export type Box = { x: number; y: number; width: number; height: number };

export type ElementsInput = {
  /** The rendered short (1080x1920 H.264, captions burned in when captionBox is set). */
  shortPath: string;
  durationSeconds: number;
  words: ShortWord[];
  /** The short's shots in order, on its clock: punch-in zoom (1 = none) and the speaker's face box in output pixels, null when no face is found. A split-screen shot also has the second person's face2; a wide-layout shot has the close-up face as face and the whole-frame card's face as face2. */
  shots: Array<{ from: number; to: number; zoom: number; face: Box | null; face2?: Box }>;
  /** Where burned-in captions sit, if the short has captions. */
  captionBox?: Box;
  /** Burned-in caption pages, if the short has captions: when each shows and its text. The spoken word is highlighted in --brand-accent. */
  captionPages?: Array<{ from: number; to: number; text: string; /** Where this page sits when it is not at captionBox. */ box?: Box }>;
  /** CSS custom properties (--brand-*) the composition must use for colour and type. */
  brandVariables: Record<string, string>;
  /** Font files available to the composition by CSS family name. Each file holds exactly one weight and style. */
  fonts: Record<string, { path: string; weight: number; style: 'normal' | 'italic'; metrics: FontMetrics }>;
  /** Plain scratch directory (no dot segments in the path). */
  directory: string;
  signal: AbortSignal;
};

export type Composition = {
  mode: 'overlay' | 'full-frame';
  /** Complete HyperFrames page. Full-frame pages reference the short as SHORT_VIDEO_SRC. */
  html: string;
  /** sounds: effects mixed under the voice, each with its loudest moment on atSeconds (the short's clock). */
  plan: { elements: Array<{ id: string; fromSeconds: number; toSeconds: number; treatment: string; why: string }>; skipped: string; sounds?: Array<{ sound: SoundName; atSeconds: number }> };
};

export type ElementsRenderer = {
  /** PNG stills (540 px wide) of the composition over the short at the given times, in order. */
  stills: (composition: Composition, input: ElementsInput, times: number[]) => Promise<string[]>;
  /** Cheap problems found without a model (seek-unsafe code, remote URLs, forbidden characters, timing outside the short). */
  check: (composition: Composition, input: ElementsInput) => string[];
  /** Layout advice from frames sampled over the short: graphics that dim or cover the speaker's face, or hide the captions where they actually land. */
  measure: (composition: Composition, input: ElementsInput) => Promise<string[]>;
  /** Final 1080x1920 H.264 + the short's audio, written to outputPath. */
  render: (composition: Composition, input: ElementsInput, outputPath: string) => Promise<void>;
};

export type ElementsResult = { composition: Composition | null; usage: NonNullable<GenerationUsage['textCalls']> };
