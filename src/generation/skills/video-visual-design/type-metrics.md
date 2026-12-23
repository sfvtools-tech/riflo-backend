# Type metrics: placing text exactly

Each font in the request comes with metrics as fractions of the font size: capHeight, xHeight, ascender, descender (positive, below the baseline) and averageWidth (the mean advance of a-z). Layout measurement in script is not available, so every position is computed from these, or from the glyph figures below, before the first look.

Contents: line geometry; trimming the box to the glyphs; the ink band; marks on the glyphs; side bearings and italic overhang; width.

## Line geometry

For font size S and an explicit line-height L, both in px, Chrome lays out one line like this (checked against headless Chrome to within 1 px for the bundled fonts; a brand font can differ when its metric tables disagree, so look):

- Content area = (ascender + descender) x S.
- Half-leading = (L - content area) / 2. It is negative when L is smaller than the content area; the formulas still hold.
- Baseline = line top + half-leading + ascender x S.
- Cap top = baseline - capHeight x S. x-height top = baseline - xHeight x S.
- Descender line = baseline + descender x S.

Worked through for S = 240, L = 240 with capHeight 0.70, ascender 1.00, descender 0.20: content area 288, half-leading -24, baseline at top + 216, cap top at top + 48. So an all-caps line has 48 px of empty line box above the caps and 24 px below the baseline. Spacing set between line boxes adds that 72 px of air nobody asked for, more above than below.

Use the visible extents for every vertical decision: the gap between two lines of different sizes, padding inside a shape, the distance to the caption box or the face. The guide's 8 px steps apply to those visible gaps; the box offsets that produce them can be any whole px.

## Trimming the box to the glyphs

The renderer's Chrome supports `text-box: trim-both cap alphabetic`. On a block of text it cuts the first line's box down to the cap top and the last line's box up to the baseline, so the element's box is exactly the visible cap band (checked: Barlow Condensed at 200 px gives a 140 px box, 0.70 x 200). After that, padding, flex gaps and margins are measured to the glyphs with no arithmetic. Use `ex` instead of `cap` for lowercase without ascenders.

- Only the outer edges are trimmed. Lines inside a multi-line block are still spaced by line-height, so a stack built as one element per line, each trimmed, gives you direct control of every gap.
- Descenders and accents still draw outside the trimmed box. They are not clipped unless something has `overflow: hidden`, but nothing reserves space for them either: a gap below a line with descenders is measured from the baseline, so leave room for the descender figure below.
- It does not change where the baseline sits relative to the text, so the strike and underline positions below still hold, measured from the trimmed box's bottom edge.

## The ink band

The ascender metric is not where the letters reach. It is a spacing value, and it sits far above the tallest lowercase. Measured from the bundled fonts, as fractions of S:

| Face | Cap top | Tall lowercase (b d f h k l t) | Round overshoot | Accented capital (E acute) | Descender ink (g j p q y) |
| --- | --- | --- | --- | --- | --- |
| Barlow Condensed Bold | 0.70 | 0.705 | 0.008 above and below | 0.89 | 0.21 |
| Instrument Serif Italic | 0.72 (T 0.735) | 0.75 | 0.01 | 0.95 | 0.22 |
| Noto Sans Bold | 0.714 | 0.765 | 0.01 | 0.93 | 0.24 |

(ascender metrics: 1.00, 0.99 and 1.069). So a mask or box cut to the ascender line leaves a quarter to a third of the size as empty space above lowercase text; one cut to the cap top shaves any accented capital and, in Noto, the tops of b, d, f, h, k, l. For a brand font only the metrics are given: take capHeight plus about 0.05 for tall lowercase and the descender metric for the bottom, and look.

## Marks on the glyphs

- Underline: a fixed distance below the baseline, the same for every word it marks. Clear the descender ink when the words have descenders, or let the line break around them on purpose.
- Strike: through lowercase at baseline - xHeight x S / 2; through caps at baseline - capHeight x S / 2.
- Mask or clip for a reveal: the band the words actually use from the table above (cap top for caps without accents, tall-lowercase top for mixed case, accent top when there is one; the baseline, or the descender ink when there are descenders), plus a few px for antialiasing, plus the side overhang below for italics.
- A box that holds text: padding measured from the visible glyph extents looks equal on all four sides. Equal CSS padding around a line box looks heavier on top.
- Two lines in one stack: the gap is from the baseline of the upper line to the cap top (or x-height top) of the lower one.

## Side bearings and italic overhang

Every glyph has empty space at its sides, and it differs by letter. At display size that becomes visible:

- Noto Sans Bold: H, I, M, N start 0.09 S in from the box edge; A, V, W, Y start at 0. Two left-aligned lines at 300 px, one starting with H and one with A, show visible ink edges 27 px apart. Barlow Condensed is tighter (H 0.044, A 0.011), so the same pair differs by about 10 px at 300 px.
- Fix it by shifting the line, not the block: move the line whose first letter has the larger bearing left by the difference times S, so the ink edges align. A small supporting line under a large one needs the large line's bearing taken off too, or the large line looks indented.
- Instrument Serif Italic leans 13 degrees, and its letters reach outside their boxes: V, W and f overhang the right edge by 0.12-0.13 S, and j, y and A reach 0.07-0.11 S left of the start. Anything with `overflow: hidden` or a clip at the text box shaves the last letter's top right and the first letter's bottom left. Pad an italic mask by about 0.15 S on each side. Right-aligned italic lines look further right than the edge they sit on, by the same amount at the top.

## Width

A line of n lowercase characters at size S is about n x averageWidth x S wide. Measured from the bundled faces:

- Caps run about 1.15x the lowercase average (W and M much wider, I much narrower).
- Digits: Noto Sans digits all measure 0.572 S. Barlow Condensed and Instrument Serif digits run 0.25-0.48 S with 1 the narrowest, so a figure's width depends on its digits (typography.md has what that means for numbers).
- A space is about half the lowercase average.
- Letter-spacing adds n x letter-spacing.

To fit a line to a width W: S = W / (n x averageWidth x f), where n counts characters (each space as half) and f is 1 for lowercase, about 1.15 for caps. Treat the result as an estimate with about 10% slack, and look when a line is within that slack of its space. Set `white-space: nowrap` on every line you laid out and make each line its own element, so the browser never re-wraps a line you computed.
