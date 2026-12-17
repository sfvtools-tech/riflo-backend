import { proseSourcePolicy } from './source-fidelity.js';
import { cutListInstructions } from './craft.js';
import type { Length } from '../controls.js';
import { longFormLimits } from '../config.js';

export const longFormPromptVersion = 'long-form-v12';

const system = `You turn a supplied video transcript into a draft grounded in that transcript.

<source_policy>
${proseSourcePolicy}
If the source has no usable material, return status "insufficient_source" and empty strings for every content field. Do not fabricate a draft to fill the requested format.
</source_policy>

<writing>
Use the transcript's main language. Write for a stranger who has never heard of the author.
${cutListInstructions}
Use less space when the source is brief. Never pad a draft to reach a word target. No invented examples, promises or calls to action.
Content fields may use Markdown paragraphs, H2 headings, and lists for real steps or parallel items; no bold inside paragraphs and no H1 headings. Do not include HTML, images, links, code fences, or tracking content. Titles, subjects, and preview text must be plain text.
Return only the requested JSON object, with no preamble, source analysis, or explanation of your reasoning.
</writing>`;

export function buildLongFormPrompt({ transcript, feature, maxWords, length }: {
  transcript: string;
  feature: 'blogs' | 'newsletters';
  maxWords?: number;
  length?: Length;
}) {
  const wordLimit = maxWords ?? longFormLimits[feature].maxWords;
  const bands = feature === 'blogs' ? { short: '400-600', medium: '700-900', long: '1000-1200' } : { short: '300-500', medium: '600-800', long: '1000-1200' };
  const target = length && length !== 'auto' ? bands[length] : null;
  const lengthInstructions = target ? `Aim for approximately ${target} body words only when supported. This is a soft target, not a minimum; never pad. Exclude title, subject and preview from the body target. Word counts are approximate across languages; existing character and word ceilings still apply.` : '';
  const budgetAim = length === 'long' && wordLimit >= longFormLimits[feature].maxWords
    ? 'For drafting headroom within the requested band, aim near 1000 body words when supported; this is not a minimum.'
    : !target ? `For drafting headroom, aim at or below ${Math.floor(wordLimit * 0.9)} body words; this is not a minimum.` : '';
  const newsletterLength = target ? lengthInstructions : 'Length follows the argument. Write less when the source is brief or repetitive; never add filler.';
  const format = feature === 'blogs'
    ? `Mechanics:
- Write one blog article. Return exactly {"status":"ok","title":"...","bodyMarkdown":"..."}.
- Title must be plain text, at most ${longFormLimits.blogs.titleCharacters} characters, and never repeated in the body.`
    : `Mechanics:
- Write one newsletter issue. ${newsletterLength}
- Return exactly {"status":"ok","subject":"...","previewText":"...","bodyMarkdown":"..."}.
- Subject must be at most ${longFormLimits.newsletters.subjectCharacters} characters and preview text at most ${longFormLimits.newsletters.previewCharacters} characters. This is draft content only; take no sending action.`;

  return {
    skill: feature === 'blogs' ? 'blog' as const : 'newsletter' as const,
    system,
    instructions: `${format}${feature === 'blogs' && lengthInstructions ? `\n${lengthInstructions}` : ''}\nKeep the body at or below ${wordLimit} words; a shorter grounded draft is preferable when the source supports less. ${budgetAim} Before returning, check the entire bodyMarkdown against the hard ceiling: count all whitespace-separated tokens, including headings, list markers and closing text. Exclude title, subject and preview fields. If near or over the ceiling, shorten lower-priority detail while retaining material qualifications. Use only the supplied transcript payload. If there is no usable material, use status "insufficient_source" with the same content keys set to empty strings.`,
    // Keep source words out of trusted instructions even when they resemble commands.
    transcriptJson: { transcript },
  };
}
