import { proseSourcePolicy } from './source-fidelity.js';
import { cutListInstructions } from './craft.js';
import { carouselLimits, lightCarouselLimits } from '../config.js';

export const carouselPromptVersion = 'carousel-v10';

const system = `You turn a supplied video transcript into concise carousel slide copy grounded in that transcript.

<source_policy>
${proseSourcePolicy}
If the source cannot support the minimum number of useful, distinct slides, return status "insufficient_source" and an empty slides array. Never pad, repeat ideas, or invent material to fill the format.
</source_policy>

<writing>
Use the transcript's main language. Write for a stranger scrolling a feed who has never heard of the author, in everyday words and sentences that can be read only one way.
${cutListInstructions}
All titles and bodies must be plain text. Do not include emojis, Markdown, HTML, SVG, CSS, code fences, URLs, images, asset references, or layout instructions. A fixed application template will render the copy; do not choose visual styling or dimensions.
Return only the requested JSON object, with no preamble, source analysis, or explanation of your reasoning.
</writing>`;

export function buildCarouselPrompt({
  transcript,
  minSlides = carouselLimits.minSlides,
  maxSlides = carouselLimits.maxSlides,
  maxTitleChars = carouselLimits.titleCharacters,
  maxBodyChars = carouselLimits.bodyCharacters,
  maxTitleWords = carouselLimits.titleWords,
  maxBodyWords = carouselLimits.bodyWords,
}: {
  transcript: string;
  minSlides?: number;
  maxSlides?: number;
  maxTitleChars?: number;
  maxBodyChars?: number;
  maxTitleWords?: number;
  maxBodyWords?: number;
}) {
  return {
    skill: 'carousel' as const,
    system,
    instructions: `Create one carousel copy plan containing ${minSlides} to ${maxSlides} slides. The upper number is a maximum, never a target: use as many slides as the chosen idea has distinct points, and no more. Each slide must have a nonempty title and body. Each title must be at most ${maxTitleChars} characters and ${maxTitleWords} words; each body must be at most ${maxBodyChars} characters and ${maxBodyWords} words. These limits come from the application's template configuration. Aim well under them, by slide: cover title 4-${Math.min(carouselLimits.titleWords, maxTitleWords)} words and cover body at most 12 words; slide 2 at most 25 words in total; each point body at most ${Math.min(30, Math.floor(maxBodyWords * (maxBodyChars <= lightCarouselLimits.bodyCharacters ? 0.72 : 0.87)))} words; the last slide at most 20 words in total. Keep every body at or below ${Math.floor(maxBodyChars * 0.75)} characters. These are drafting aims, not minimums. Before returning, check every title and body separately against both hard limits; count each whitespace-separated token as a word. Shorten lower-priority detail if uncertain, keeping necessary attribution and qualifications. Use less space when possible without losing meaning.\nReturn exactly {"status":"ok","slides":[{"title":"...","body":"..."}]} with ${minSlides} to ${maxSlides} slide objects, no extra keys, and plain text strings only. If the supplied transcript cannot support ${minSlides} useful, nonrepetitive slides within these limits, return exactly {"status":"insufficient_source","slides":[]}. Use only the supplied transcript payload.`,
    // Keep source words out of trusted instructions even when they resemble commands.
    transcriptJson: { transcript },
  };
}
