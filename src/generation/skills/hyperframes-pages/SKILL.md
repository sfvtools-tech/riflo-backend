---
name: hyperframes-pages
description: "Explains how a HyperFrames page is rendered (one seek per frame, across parallel workers, in headless Chrome) and how to build anything the renderer can draw so the render matches the code, including the short's own picture in full-frame mode. Use before writing or editing a graphics page, when write_page, edit_page or look returns a problem, or when a still contradicts the page code (missing, jumping, frozen, wrong face)."
---

# HyperFrames pages

The guide's Renderer facts are the rules. This skill is the model behind them, so you can predict a frame before you look, plus measured mechanics for everything the renderer draws well. What to make is decided elsewhere (/skills/choosing-video-graphics/SKILL.md); this skill is how to build it so it renders as designed.

## How a frame is made

The renderer loads the page in headless Chrome, waits for fonts and media, then for each frame seeks the paused main timeline to `floor(t*30)/30` and screenshots the stage. Frames are spread over parallel workers: each loads its own copy of the page and renders frames in its own order (contiguous runs for stills and image sequences, interleaved blocks of up to 16 frames for the final MP4), and each look still is a fresh load. Checked on HyperFrames 0.10.61. A frame that depends on frames before it renders differently in the stills, in the final render and at worker boundaries.

So a frame is the page as loaded plus one seek. Every rule follows from that:
- Anything that depends on the previous frame, on time passing or on a callback having fired is wrong on some frame, because there is no previous frame.
- Anything resolved when a tween first renders (relative `+=` values, function-valued vars, `random(...)` strings, random staggers, measured sizes) can resolve differently in each worker, so one moment renders in two places and the video jitters between them.
- Whatever the CSS says is what a property shows until the first tween on it starts. A `tl.set` at 0 does show on frame 0 (checked in stills and in a full render), but CSS is still the place for start states: it is what every `gsap.to` starts from, so one value serves both.
- In the full render, `<video>` elements are not played: each frame, the renderer swaps in the matching decoded frame as an image that copies the video's box and visual styles. That is why media control is banned and why some video properties behave unlike a browser (full-frame.md).

## Page skeleton

The parts the check and the renderer depend on; everything inside the stage is yours.

```html
<!DOCTYPE html>
<html><head><meta charset="utf-8">
<style>
  :root { /* brand variables exactly as given */ }
  @font-face { font-family: "Family"; src: url("File.ttf"); font-weight: 700; font-style: normal; }
  #stage { position: relative; width: 1080px; height: 1920px; overflow: hidden; }
</style></head>
<body>
<div id="stage" data-composition-id="main" data-width="1080" data-height="1920" data-duration="D">
  <!-- elements, absolutely positioned in px -->
</div>
<script src="gsap.min.js"></script>
<script>
  const tl = gsap.timeline({ paused: true });
  /* tweens, each at an absolute time on the short's clock */
  tl.set({}, {}, D);
  window.__timelines = window.__timelines || {};
  window.__timelines.main = tl;
</script>
</body></html>
```

D is the short's duration, written as the same number in both places. `tl.set({}, {}, D)` keeps the timeline as long as the short so the last graphic is not cut. The stage is the positioned container: give every element explicit left/top (or right/bottom) in px.

## Tween mechanics the guide does not spell out

- `tl.set(target, vars, time)` is an instant, seek-safe switch: use it for anything that should change on one frame rather than over several.
- Strings interpolate number by number. Both ends need the same function, the same count of numbers and the same units, or GSAP cannot pair them and the value jumps. This governs clip-path, filter, transforms written as strings, SVG path data and gradients alike.
- Colours interpolate between any formats, including `var(--brand-accent)` as the end value (checked), so recolouring needs no hex in the script.
- CSS custom properties tween like any property: `tl.to(el, { "--p": "100%" })` with `--p: 0%` declared in CSS. One variable can drive a gradient stop, a mask edge or a `color-mix` share that GSAP could not tween directly (checked).
- `stagger` expands into fixed tweens and is seek-safe in every form but random: a number, `{ each }` or `{ amount }` (a total spread over the group), `from: "start" | "center" | "end" | "edges" | index`, an `ease` on the stagger object (power2.in bunches the later starts), and `grid: [rows, cols]`. `from: "random"` and `"random(...)"` strings are rejected by the check; write the order as explicit times.
- Tween `keyframes` and `steps(n)` eases are in core GSAP. EasePack (rough, slow, expoScale), CustomEase and every plugin (SplitText, DrawSVG, MorphSVG, MotionPath, Text, ScrambleText) are not loaded: each has a core equivalent in the files below.
- `transformOrigin` and `transformPerspective` go in the first tween on the element (or CSS) and stay the same in every later tween on it; a changed origin mid-element makes it jump.
- Keep every tween inside 0 to D. A tween that ends after D is cut mid-move on the last frame.

## Building an effect

A look that reads as one effect is usually a stack of plain layers in paint order: a shape, the text, a mask over the text, a shadow under the shape. Name each layer and the one job it does before writing it; give each its own element so its tweens never fight another layer's; and when a still is wrong, find which layer is wrong rather than adjusting the whole effect.

## Fonts

The guide gives the declaration. Two faults it does not:
- A misspelled file name is not reported: the text silently renders in a fallback face. Look at one still that has text in it.
- Asking for a weight or style the file does not have makes Chrome fake it by smearing the outlines (bold) or slanting them (italic), which looks cheap at display sizes.

Sizing text, masks and marks from the font metrics is in /skills/video-visual-design/type-metrics.md.

## Files

Each file is the single home of its mechanisms; open it before you use one. Several open in one command: `cat /skills/hyperframes-pages/{text,masks-and-clipping}.md`.
- [text.md](text.md): text split into units, text in a mask, switching between states, digit columns, strokes on glyphs, blend knockouts: what reflows, what cannot tween, what bleeds.
- [shapes-and-paths.md](shapes-and-paths.md): inline SVG, stroke dash offsets, scaled divs, path data and SVG transforms: which form does not draw, what stretches, which shapes cannot pair, which origin GSAP uses.
- [masks-and-clipping.md](masks-and-clipping.md): overflow wrappers, clip-path, gradient masks on a variable: which ends interpolate, what a clip cuts off.
- [depth-filters-blend.md](depth-filters-blend.md): 3D transforms, filters, blend modes and backdrop-filter: what flattens 3D, which string ends pair, what overlay mode cannot see.
- [full-frame.md](full-frame.md): the base video and copies of the short: what the swapped frame image copies, what freezes, what goes out of sync. Read before any full-frame page.
- [check-problems.md](check-problems.md): when the check, look or a still disagrees with the code: every problem with its cause and fix, faults the check cannot see, and how to debug a wrong still.
