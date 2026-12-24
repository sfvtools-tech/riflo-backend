# Text on the page

How to build text that changes over time so every frame renders as planned. Each section builds a form already chosen from its relation; none is a default. Sizes and bands come from the font metrics in /skills/video-visual-design/type-metrics.md; masks and clip-path mechanics are in masks-and-clipping.md.

## Contents
- Layout is fixed before anything moves
- Units smaller than a line: words and letters
- Masked rises
- Recolouring and restyling a word
- Changing what the text says
- Counting numbers
- Outlined text
- Text along a path
- Text as a window onto the footage
- Tracking and size changes

## Layout is fixed before anything moves

Text that reflows while it animates looks broken: lines rewrap and earlier words jump. Lay out the whole block in its final positions from the start and only reveal, move or restyle pieces of it with transforms, opacity, clip or colour. Fix the line breaks yourself with a set width or explicit `<br>`, so the block wraps where you planned rather than where a width happens to break it. Never insert words, change text content or toggle `display` during the timeline: none of these interpolate, and each relays out everything after it.

## Units smaller than a line: words and letters

There is no SplitText; split by hand in the markup.
- Each unit is its own `inline-block` span (inline elements ignore transforms). Keep the spaces between word spans as ordinary text so the line keeps its natural word spacing.
- For letters, kerning between spans is lost, because each span is shaped on its own: pairs like AV, To and Ty open up. At display sizes this is visible. Split into letters only when the letters move independently, and look at a still of the settled word.
- A per-unit cascade is one tween with a seek-safe `stagger` (SKILL.md), all units sharing one ease.
- Each unit looks complete on its word's start, not its end; compute the tween start with /skills/video-motion-design/curves.md (Scheduling a landing).

## Masked rises

A mask is a wrapper with `overflow: hidden` and the text moving inside it by `yPercent`, so the travel scales with the text.
- One mask per line, or one per word when words arrive separately: a single mask over several lines lets one line's rise show inside another's band.
- Size the mask from the glyph band in /skills/video-visual-design/type-metrics.md (Marks on the glyphs), not the line box, and start the text far enough below that no ink shows at the start: an italic or descender can need `yPercent` of 120 or more.
- Blur and shadows on the text meet the mask edge: masks-and-clipping.md (Bleed at the clip edge).

## Recolouring and restyling a word

- `color` tweens between any formats, and the end value can be `var(--brand-accent)` (checked). The middle frames pass through a mix of the two colours, which over a few frames reads as a change, not a third colour.
- For a mix GSAP cannot tween directly (a tint between two brand variables, or a mix that holds part-way), write `color: color-mix(in oklab, var(--brand-accent) var(--k), var(--brand-ink))` with `--k: 0%` in CSS and tween `--k` (checked with srgb; oklab follows the same path).
- A change of weight or face cannot be tweened: the files are fixed instances. Stack the two styles in the same spot and switch with `tl.set` on one frame, or wipe from one to the other with a clip. The two must share a baseline and nearly the same width, or the switch reads as a jump; size them from the metrics.

## Changing what the text says

Text content cannot change on the timeline. Lay out each state as its own element in the same spot and switch, wipe or move between them. Switching on one frame (`tl.set` visibility or opacity) is clean; a crossfade shows both states on every frame of the overlap.

## Counting numbers

A callback that writes the current value into the text cannot be used (callbacks re-fire on every seek). Two seek-safe ways:
- Discrete values: one span per value, stacked in the same spot, switched with `tl.set` at chosen times. Good for a few steps.
- Rolling digits: each digit is a fixed-width masked column holding 0-9 stacked vertically; tween the column's `yPercent` to the digit wanted. The value is a pure function of time and digits roll like a counter. A `steps(n)` ease makes a column tick digit by digit instead of sliding.
- Keep the number's width fixed while it changes: `font-variant-numeric: tabular-nums` where the face has it (/skills/video-visual-design/typography.md, Numerals and symbols), otherwise a set width per digit cell. Otherwise the number and anything aligned to it jitter sideways.
- The final value is the spoken one and lands on its word.

## Outlined text

`-webkit-text-stroke: <width> <colour>` with `color: transparent` draws outlines only (checked). The stroke is centred on the outline, so half its width eats into the counters: as the stroke thickens, small counters (e, a, 8) close up first. Look at a still at the real size. The outline face and a filled copy of the same text in the same spot share every glyph position, so a wipe or a switch between them reads as one word changing state.

## Text along a path

SVG `<text><textPath href="#id">` sets glyphs along a path, and `startOffset` tweens as an attribute: `tl.to("#tp", { attr: { startOffset: "45%" } })` slides the text along it (checked). Set `font-family`, `font-weight` and `font-size` on the `<text>` with a declared family. Tight curves crowd the letters on the inside of the bend; keep the radius large against the font size. Text that slides along a path is read while moving, which costs reading time.

## Text as a window onto the footage

Full-frame only, since an overlay page cannot see the short. A layer filled with black, with the text in white, set to `mix-blend-mode: multiply` over the base video shows the footage only inside the letters (checked). The inverse (`screen`, white layer, black text) shows the footage around the letters. Isolation and how blends treat brand colours are in depth-filters-blend.md. The footage inside the letters moves and changes brightness, so judge the legibility on stills across the span, at the darkest moment.

## Tracking and size changes

`letterSpacing` tweens (checked), but it changes the text's width and pushes everything after it, so anchor the block at the edge that should stay still: a left-aligned line grows rightward. `font-size` tweens relayout the text on every frame and move everything around it; scale the element with a transform instead, with `transformOrigin` at the anchored edge.
