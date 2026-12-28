import { proseSourcePolicy } from './source-fidelity.js';
import { cutListInstructions } from './craft.js';
import { shortPostLimits } from '../config.js';
import type { FormatControls } from '../controls.js';

export const shortPostPromptVersion = 'short-posts-v10';
export const xThreadPromptVersion = 'x-thread-v8';

const writingPolicy = (unit: 'post' | 'thread') => `Use the transcript's main language. Write for a stranger who has never heard of the author. The ${unit} stands on its own; do not mention the video it came from.
${cutListInstructions}
No hashtags, links, emoji, Markdown, or invented calls to action.
Return only the requested JSON object, with no preamble, commentary, source analysis, or explanation of your reasoning.`;

const system = `You turn a supplied video transcript into a social post grounded in that transcript.
<source_policy>
${proseSourcePolicy}
If the source has no usable material, return status "insufficient_source" with text set to an empty string. Do not invent a post to fill the format.
</source_policy>
<writing>
${writingPolicy('post')}
The text field must contain only the post.
</writing>`;

const threadSystem = `You turn a supplied video transcript into one coherent X thread grounded in that transcript.
<source_policy>
${proseSourcePolicy}
If the source has no usable material, return status "insufficient_source" with posts set to an empty array. Do not invent posts to fill the format.
</source_policy>
<writing>
${writingPolicy('thread')}
Each posts entry must contain only its unnumbered post.
</writing>`;

const platformInstructions = {
  x_posts: `Write one standalone X post from this transcript.

Mechanics:
- Stay within the standard ${shortPostLimits.x_posts} weighted-character limit. Without a requested length target, aim at or below 240 weighted characters for drafting headroom.
- Count spaces and punctuation; URLs count as 23 weighted characters, and CJK characters and emoji generally weigh 2. Check the final post before returning; shorten if uncertain. This is a single post, not a thread.`,
  linkedin_posts: `Write one LinkedIn post from this transcript.

Mechanics:
- Without a requested length, write about 150 to 300 words; write less when the source is brief. Stay within ${shortPostLimits.linkedin_posts.toLocaleString('en-US')} characters.`,
} as const;

export function buildShortPostPrompt({ transcript, feature, ordinal, total, length }: {
  transcript: string;
  feature: 'x_posts' | 'linkedin_posts';
  ordinal: number;
  total: number;
  length?: FormatControls['x_posts']['length'] | FormatControls['linkedin_posts']['length'];
}) {
  const bands: Record<string, string> = feature === 'x_posts'
    ? { short: '80-140 weighted characters', standard: '180-260 weighted characters' }
    : { short: '400-800 characters (~65-135 words)', medium: '900-1500 characters (~150-250 words)', long: '1600-2400 characters (~260-400 words)' };
  const target = length ? bands[length] : undefined;
  const lengthInstructions = target ? `\nAim for ${target} when supported. This is a soft target, never a minimum: accept less supported substance without padding. Preserve qualifications and attribution.${feature === 'x_posts' ? ' X weighted character counts include URL treatment; they are not plain string length.' : ''}` : '';
  return {
    skill: feature === 'x_posts' ? 'x-post' as const : 'linkedin-post' as const,
    system,
    instructions: `${platformInstructions[feature]}${lengthInstructions}${total > 1 ? `\nThis is variant ${ordinal} of ${total}. To keep variants genuinely distinct, focus on a different supported angle from the transcript: divide the eligible material into ${total} rough sections in source order and start from the strongest standalone detail in section ${ordinal} (falling back to the nearest distinct unused detail if that section is thin).` : ''}\nUse only the supplied transcript payload. Return exactly {"status":"ok","text":"..."} when a useful post is supported. Otherwise return exactly {"status":"insufficient_source","text":""}. Do not include extra keys.`,
    // Keep source words out of the instructions, even when they look like commands.
    transcriptJson: { transcript },
  };
}

export function buildXThreadPrompt({ transcript, maxPosts, numbering, length }: {
  transcript: string; maxPosts: number; numbering: 'include' | 'exclude'; length?: FormatControls['x_posts']['length'];
}) {
  const target = length === 'short' ? '80-140' : length === 'standard' ? '180-260' : null;
  const reserve = numbering === 'include' ? `${maxPosts}/${maxPosts} `.length : 0;
  return {
    skill: 'x-thread' as const,
    system: threadSystem,
    instructions: `Write one X thread from this transcript.

Mechanics:
- Write one complete, coherent X thread of 1 to ${maxPosts} posts (${maxPosts} is a maximum, never an exact count). Deliver fewer posts, including one, when that is all the source supports. Never stitch independently generated posts together, pad the sequence, or deliver a broken partial thread. Preserve qualifications and speaker attribution across the complete sequence.
- Return raw unnumbered posts. The application will ${numbering === 'include' ? `prefix each post with its actual position and actual delivered count, such as 1/${maxPosts}. Reserve ${reserve} weighted characters for that prefix` : 'leave numbering off'}. Each final post including numbering must fit ${shortPostLimits.x_posts} weighted characters, including URL treatment. For drafting headroom aim for 180-220 weighted characters per final post including any numbering, or within a shorter requested target. This drafting range is not a minimum; use less when the source supports less. Count spaces and punctuation; URLs count as 23 weighted characters, and CJK characters and emoji generally weigh 2. Before returning, check every post with its actual i/M prefix and following space when numbering is included; shorten any uncertain post while preserving its qualifications.${target ? ` Aim for ${target} weighted characters per final post only when supported; this is a soft target, never a minimum.` : ''}
- Return exactly {"status":"ok","posts":["..."]} with 1 to ${maxPosts} nonempty posts, or {"status":"insufficient_source","posts":[]} when no coherent supported sequence exists. Use only the supplied transcript payload. Do not add other keys or explanations.`,
    transcriptJson: { transcript },
  };
}
