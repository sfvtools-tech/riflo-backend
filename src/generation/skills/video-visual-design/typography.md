# Typography at video scale

Contents: the faces you have; pairing and contrast; size and scale; case, tracking and leading; breaking lines; numerals and symbols; font features worth using.

## The faces you have

Every short gets the same three bundled faces plus, sometimes, the creator's brand face (bold). Each file is one weight and style, so what a face can do is fixed. Measured from the files:

- **Noto Sans Bold.** Wide and sturdy: lowercase averages 0.568 of the size, stems about 0.12-0.15 of the size, so it holds up small and over busy footage. Its digits are already all one width. It has the widest symbol coverage of the three (it alone draws the rupee sign).
- **Barlow Condensed Bold.** About 27% narrower than Noto (lowercase average 0.412), with similar stroke weight. The same line fits at about 1.38x the size, which is why it tempts every headline: width is cheap, so size is cheap. That is the trap that makes every short giant condensed caps; it is the right face when the words are many or the space is a narrow column, not by default.
- **Instrument Serif Italic.** A light display serif at weight 400. Its hairlines are about 0.025 of the size, a fifth of the bold faces' strokes: at 80 px the hairline is 2 px, which yuv420p encoding and the platform's re-compression turn soft or broken over moving footage. It needs display size (roughly 100 px and up) and a calm, dark ground. Its 13-degree lean and overhang are in type-metrics.md.
- **The brand face**, when present, is the creator's own and is listed first in --brand-font. Its metrics come in the request; its character you learn from a still. Using it is the strongest single way a short reads as this creator's rather than a template.

## Pairing and contrast

Two faces read as hierarchy only when they differ in more than one property. Noto Sans and Barlow Condensed are both bold grotesque sans; they differ in width only, so at similar sizes they read as a mistake, and they pair only when size separates them strongly too. Either sans with Instrument Serif differs in style, stroke contrast and texture at once.

Switching to the italic face for one word is the most common generated emphasis; use it only when the second face differs from its neighbours in more than slant and the word carries the stress. One face for a whole moment, with hierarchy from size and light, is often the stronger choice: fewer decisions on screen, each more visible.

## Size and scale

- A ratio between levels of 1.5x or more reads as hierarchy (the guide's bar); 2-3x reads as one thing and its note. Close sizes (1.1-1.3x) are the generated default and read as an error.
- Size the top level from the space and the reading time, not from a scale: the moment's words at the largest size that fits its free space with margins, then everything else down from that.
- Lines of one level share one size. Resizing lines inside a level so every line fills the same width (a justified stack) is a template move unless the words themselves call for it.

## Case, tracking and leading

- Uppercase suits a few words at display size, set with tight or zero tracking. Small uppercase with wide tracking is the template label the guide bans.
- Tracking follows size. Display text slightly negative (about -0.01 to -0.03em, more as it grows); text near the floor 0 or slightly positive, since tight small text closes up after compression. Condensed faces need less negative tracking than wide ones: their counters are already narrow.
- Leading: display lines tight, about 0.9-1.05 for caps and 1.0-1.15 for mixed case; smaller text 1.2-1.35. Caps-only lines can sit closer because they have no descenders. Instrument Serif's long descenders (0.22 of the size in ink) collide with the next line's tall letters below about 1.0.
- Sentence case for anything over a few words. Title Case On Every Word reads as a slide heading.

## Breaking lines

Break lines yourself, by sense: each line a phrase that could be said in one breath, no line ending on "the", "a", "of", "to", and no single short word stranded on the last line. The rag (the shape of the right edge) is part of the design: a stack whose lines step deliberately reads composed, one the browser wrapped reads generated. When the voice says the words one phrase at a time, line breaks that match the phrases let the build follow the speech.

## Numerals and symbols

- Keep the speaker's precision and format.
- Static figures use the face's default spacing. Barlow Condensed and Instrument Serif have proportional digits, so a static "1,100" sets evenly; forcing tabular width there opens gaps around each 1.
- Changing figures need one width per digit or they jitter. Noto Sans is already tabular. Barlow Condensed has `font-variant-numeric: tabular-nums`. Instrument Serif has no tabular digits at all, so a changing number in it needs fixed-width digit cells (/skills/hyperframes-pages/text.md, Counting numbers) or another face.
- A glyph missing from a face is drawn by the next family in the font-family list, in that face's style: a rupee sign in Barlow Condensed or Instrument Serif comes out in Noto Sans and looks pasted in. Set such a symbol in Noto Sans on purpose, sized to the digits beside it, or write the currency as the speaker said it.
- Currency symbols, % and units sit at cap height in all three faces and read large next to big digits; at display size they often look better at about 0.6-0.7 of the digits' size, aligned to the cap top or the baseline.

## Font features worth using

- Barlow Condensed has real small capitals (`font-variant-caps: small-caps`, and `all-small-caps` to set capitals as small caps too), true fractions (`font-variant-numeric: diagonal-fractions` turns 1/2 into a fraction) and ordinals (`font-variant-numeric: ordinal`). A unit or abbreviation in real small caps next to a large figure is quieter than a second size.
- Noto Sans has fractions; Instrument Serif has `font-feature-settings: "case"` (raises punctuation and brackets to sit with capitals) and a stylistic set (`"ss01"`) whose change you have to see in a still before relying on it.
- Kerning is on by default in all three; never turn it off to fix spacing.
