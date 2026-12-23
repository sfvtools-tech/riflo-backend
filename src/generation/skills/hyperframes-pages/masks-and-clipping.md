# Masks and clipping

Three ways to show part of an element, each with its own fault: an `overflow: hidden` wrapper, `clip-path`, and `mask-image`. Text-specific masks (the rise inside a line band) are in text.md.

## Contents
- Choosing the mechanism
- Overflow masks
- clip-path: what interpolates
- Wipes and reveals with clip-path
- Gradient masks driven by a variable
- Bleed at the clip edge

## Choosing the mechanism

- A wrapper with `overflow: hidden` clips to a fixed box while the content moves inside it. The window stays still; the content travels.
- `clip-path` on the element itself moves or reshapes the window while the content stays still. It clips everything the element paints, shadows and outlines included.
- `mask-image` with a gradient gives a soft edge, which neither of the others can.
All three work on a wrapper around a video copy in full-frame. On the video element itself, the renderer copies clip-path and mask to the frame image it swaps in (read from the renderer source; filters on the video were checked).

## Overflow masks

- The wrapper's own `border-radius` clips the children to the rounded shape, which is how a rounded window onto the short is built.
- Children's shadows are clipped with them. A shadow meant to fall outside the window goes on the wrapper, or on a sibling layer behind it, never on the text inside a text mask.
- A transformed child still clips correctly. A transformed wrapper moves the window and the content together.

## clip-path: what interpolates

GSAP pairs the two ends number by number, so both ends use the same function with the same count of values. Checked in this renderer at mid-tween:
- `inset(0 100% 0 0)` or `inset(0% 100% 0% 0%)` to `inset(0% 0% 0% 0%)` interpolates, and so does a pair with `round 60px` on both ends, which keeps the corners rounded through the wipe.
- Anything to `none` (and any change of function, such as `inset` to `polygon`) cannot be paired: the element jumps to the end state on the tween's first frame, so the reveal looks instant and early. End on `inset(0% 0% 0% 0%)` instead of `none`.
- `circle(0% at 50% 50%)` to `circle(75% at 50% 50%)` interpolates. A circle's percentage is of the box's diagonal divided by the square root of 2, so clearing the corners from the centre takes about 71%; 75% is safe. The `at` position can move in the same tween.
- `polygon()` interpolates point by point when both ends have the same number of points. To grow a shape from a point, write the start as the same polygon with every point at that position.

## Wipes and reveals with clip-path

- Write the start state in CSS and tween with `gsap.to`. A second `fromTo` on clip-path shows its from state from load, which reads as the element vanishing early.
- To wipe out, keep going the same direction (`inset(0% 0% 0% 100%)`) rather than reversing, unless the element should retract to where it came from.
- A wipe's edge is hard. A soft edge needs a gradient mask (next section).

## Gradient masks driven by a variable

GSAP cannot tween a gradient string whose structure changes, but it can tween a custom property inside it (checked):

```css
#word { --p: 0%;
  -webkit-mask-image: linear-gradient(90deg, #000 var(--p), transparent calc(var(--p) + 10%));
          mask-image: linear-gradient(90deg, #000 var(--p), transparent calc(var(--p) + 10%)); }
```

`tl.to("#word", { "--p": "100%", duration, ease }, time)` sweeps a soft edge across. The soft band (10% here) is part of the travel: at `--p: 100%` the band sits past the right edge, so to fully reveal, end at 100% or more. Opaque in the mask shows, transparent hides; only alpha counts. The same variable trick drives a radial mask's radius, or two variables drive two edges.

## Bleed at the clip edge

A clip is measured from the element's border box, so anything painted outside that box (a shadow, a stroke, a descender, an italic overhang) is cut along the clip edge.
- Clip a wrapper with padding that holds the bleed, and start the wipe past that padding.
- A blurred element spreads past its box by about its blur radius: a clipped element that also blurs shows a hard cut on the blur, so keep it at opacity 0 until it starts moving out from behind the edge.
