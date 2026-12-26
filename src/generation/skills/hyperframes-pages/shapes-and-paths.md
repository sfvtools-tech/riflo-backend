# Shapes, lines and paths

How to draw marks that render as planned: inline SVG, strokes that draw on, plain HTML lines and bars, and paths that change shape. Mask and clip mechanics are in masks-and-clipping.md.

## Contents
- SVG in the page
- Drawing a stroke on
- Lines and bars as HTML
- Changing a shape
- Transforms on SVG elements
- Marks on text

## SVG in the page

- Inline `<svg>` needs no `xmlns` in an HTML page. A quoted `xmlns` is ignored by the check, even inside an SVG data URL; any other `//` in the markup fails the remote-URL check.
- Give the `<svg>` explicit `width`, `height` and a `viewBox` with the same numbers, so one SVG unit is one page pixel and stroke widths and positions read as px. A viewBox that differs scales everything inside, strokes included.
- Fill and stroke take brand variables, as attributes (`stroke="var(--brand-accent)"`) or in CSS (checked).
- A stroke wider than its path's room is clipped at the SVG's edge. Leave half the stroke width plus the cap length as margin inside the viewBox.

## Drawing a stroke on

Checked in this renderer, in stills at the start, middle and after the end:
- On the path: `pathLength="1" stroke-dasharray="1 1" stroke-dashoffset="1"` in the markup.
- On the timeline: `tl.to("#path", { attr: { "stroke-dashoffset": 0 }, duration, ease }, time)`. The path draws from its start point to its end.
- The CSS form (`strokeDashoffset: 0`) on a path with `pathLength` does not draw: the line stays hidden for the whole tween and appears whole at its end. Use the attr form.
- It works with round caps (no cap dot shows at offset 1) and with `vector-effect="non-scaling-stroke"`.
- The line grows in the path's own direction. Write the path from the point it should grow out of; to draw from both ends toward the middle, use two paths that meet.
- To erase in the same direction it drew, tween the offset on to -1 (the start disappears first, checked); back to 1 retracts it toward its start.
- Drawing speed follows the path's length along the curve, so on a path with a long straight run and a tight loop, the loop flashes by. Split it into two paths with their own durations if the loop is the part that matters.
- Paint order is DOM order. A line that passes behind a shape comes earlier in the markup than that shape, or is clipped to stop at its outline, even when it draws on after it; otherwise it paints across the object.

## Lines and bars as HTML

A straight line or bar is simpler as a div with a background:
- Grow it with `scaleX` (or `scaleY`) from 0 with `transformOrigin` at its start edge. A line growing from its start edge is a draw, not an object appearing from nothing.
- Do not scale a div that has a radius or border: scaling stretches both. Reveal it with a clip-path wipe instead (masks-and-clipping.md), which keeps the corners true.

## Changing a shape

Core GSAP tweens the `d` attribute as a string, number by number (checked): `tl.to("#p", { attr: { d: "M20 200 L 200 20 L 400 180" } })`. That only morphs when both paths have the same commands in the same order with the same count of numbers; otherwise the shape jumps at the end. Write both states yourself with matching structure, absolute commands only (`M L C Q`, not `m l c q`, since relative commands accumulate and a small change moves every later point), and the same number of points: add points to the simpler shape where it needs to bend.
- `points` on a polygon or polyline tweens the same way.
- A circle's `r`, a rect's `width`, `height`, `rx`, and any `x`, `y` tween as attributes.
- For a shape that moves along a curve, there is no MotionPath plugin: tween `x` and `y` as two tweens with the same start and duration but different eases (x on sine.out with y on sine.in travels a quarter-arc that leaves horizontally and arrives vertically), or use `keyframes` for a path of points.

## Transforms on SVG elements

GSAP handles transform origins on SVG children itself: `tl.to("#rect", { rotation: 45, transformOrigin: "50% 50%" })` turns the rect about its own centre (checked). Without it, an SVG child turns about its own top-left corner, and percentages in a CSS `transform-origin` refer to the whole viewBox rather than the element, so either way it swings about the wrong point. Put the origin in the first tween, not in CSS. `svgOrigin: "x y"` turns an element about a point in viewBox units, the way to rotate several marks about one shared centre.

## Marks on text

An underline, strike or circle that belongs to a word sits on the glyphs, not the line box: place it from the bands in /skills/video-visual-design/type-metrics.md. Its length comes from the word's width, which the script cannot measure; estimate it from averageWidth, then correct it from a still.
