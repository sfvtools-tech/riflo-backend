# Colour over moving footage

Contents: the brand roles, computed; contrast over footage by eye; darkening with exact amounts; what video encoding does to colour; colour as meaning; tints and mixes.

## The brand roles, computed

The values change per creator, so compute every pair you use from the values given (code execution does the WCAG relative-luminance arithmetic in a few lines) instead of trusting the names. How the server picks them tells you what can vary:

- --brand-ink is always white: the main text colour over footage, since most footage is mid to dark.
- --brand-surface is the creator's primary colour when white text on it passes 4.5:1, otherwise a neutral dark. So it can be a saturated mid-dark blue, green or red, not just near-black. As a fill over footage it is a large opaque area that changes the picture, so it needs a reason as strong as covering the speaker. As a full-frame ground it sets the whole short's temperature.
- --brand-muted is the creator's secondary colour when it passes 4.5:1 on the surface, otherwise a grey, otherwise white. It is guaranteed on the surface only; over footage, check it like any other text colour.
- --brand-accent is the caption highlight colour, anything from a pale yellow to a deep red. Compute it two ways before deciding how it appears: against dark footage as text (a dark accent fails as thin text) and under white text as a fill (a pale accent fails). On a pale accent fill, text in --brand-surface usually passes where white does not; compute it.
- --brand-line is a color-mix of white at 22% for hairline borders only. Its value depends on what is behind it, so it never carries anything the viewer must see.

Lightness is the channel contrast responds to. A pair that fails is fixed by moving one side lighter or darker, not by changing hue: a hue change moves the ratio far less than it seems to on screen.

## Contrast over footage, by eye

You cannot sample pixels from a still, so judge the worst patch against grey levels. For white text, the patch behind it must be no lighter than:

- #767676 (a mid grey, 46% grey) for 4.5:1, text under about 60 px;
- #959595 (58% grey) for 3:1, larger text and meaningful marks.

Anything lighter than a mid grey fails for small white text: a lit forehead, a pale shirt, a white wall, a window, sky, a desk lamp. Indoor walls behind a speaker are often in the 40-60% grey range, which is why white text beside a head often passes for large type and fails for small. Find the worst patch across every frame the text is up, including after a cut or a punch-in moves the speaker.

Two colours of different hue but similar lightness vibrate and blur on a phone even when the hues look far apart. A still judged in greyscale tells you whether a pair separates.

## Darkening, with exact amounts

Browsers composite in sRGB values, so a black layer at opacity a multiplies each channel value by (1 - a). For a patch whose grey level is v (0 to 1, so #c8c8c8 is 0.78), white text reaches 4.5:1 when v x (1 - a) <= 0.465, and 3:1 when v x (1 - a) <= 0.584.

- A white wall at v = 0.9 needs a >= 0.48 for small text and a >= 0.35 for large text.
- A mid wall at v = 0.6 needs a >= 0.23 for small text and almost nothing for large.

This sizes every darkening tool: a neutral black text-shadow (its darkest point sits right behind the glyphs, falling off with the blur radius, so it lifts glyphs only where the shadow's own opacity reaches a), or a dimmed copy of the short in full-frame. The figure also tells you when a tool cannot work: a shadow faint enough to stay invisible as a shape rarely exceeds a of about 0.4 at the glyph, so on anything brighter than about #c0c0c0 a shadow alone will not carry small text; move the text or raise its size.

## What video encoding does to colour

The output is H.264 in yuv420p at CRF 23, and the platform re-encodes it again. Two consequences:

- Colour is stored at half resolution in each direction. Brightness keeps full detail; hue does not. A thin coloured line, small coloured text or a coloured edge against a different hue of similar lightness smears and loses its colour at 2-4 px. Let lightness carry every edge that matters; hue can only tint areas.
- Large smooth gradients and soft vignettes band into visible steps, and fine noise turns to blocks. Flat fills and hard edges survive compression best.
- When a fade edge or scrim is needed, ease its stops the way the eye reads light: several stops along an exponential curve (opacity roughly 0, 0.02, 0.06, 0.15, 0.3, 0.55, 0.8, 1 across the fade), not two linear stops, which leave a visible line where the fade starts and ends.

## Colour as meaning

- In this short the accent already means "the word being said now", because the captions teach it every second. Accent on a graphic links it to the spoken word: right when it marks that word at that moment, confusing anywhere else.
- Viewers carry colour conventions into every frame: red reads as loss, danger or stop; green as gain or go. A brand accent that is red, put on a gain, reads as a loss. When a moment's meaning fights the accent's hue, carry the meaning with lightness, size or position instead.
- Hues within about 15 degrees of each other read as one colour with a mistake, not two colours. Two brand colours that close cannot mean two different things in one frame.
- One colour, one role across the short. If the accent marked the key figure in one moment, it marks the key figure in the next, not a decorative line.

## Tints and mixes

color-mix tints of brand colours are still brand colours. Mix in oklab for an even lightness across the mix (`color-mix(in oklab, var(--brand-accent) 40%, var(--brand-surface))`); sRGB mixes darken and grey out in the middle. A tint with transparency over footage has no fixed value: its contrast depends on what shows through, so judge it on the still against the brightest frame behind it.
