# Depth, filters and blending

How 3D transforms, CSS filters, blend modes and backdrop-filter render here, and the one fact that decides most of it: only a full-frame page can see the footage.

## Contents
- What each mode can see
- 3D: perspective and rotation
- Things that flatten 3D
- Filters
- Blend modes
- backdrop-filter

## What each mode can see

An overlay page is rendered on a transparent background and composited over the short afterwards, so inside the page there is no footage. Checked in this renderer:
- In overlay, `mix-blend-mode` blends only with the page's own layers; over the short it renders as if it were `normal`. A white `difference` box shows as plain white.
- In overlay, `backdrop-filter` has nothing behind it and does nothing visible.
- In full-frame, the base video is in the page, so both act on the footage: `difference` inverts the picture under it, and `backdrop-filter: blur() grayscale()` treats the picture behind the element.
Filters on an element itself (`blur`, `drop-shadow`, `brightness`, `grayscale`) work in both modes. So do inline SVG filters through `filter:url(#id)`, including feTurbulence with feDisplacementMap, and several nested blur() layers (checked in overlay, stills and full render). Keep the turbulence seed fixed, and give a displacement filter a larger region (x and y -10%, width and height 120%) or its displaced edges are clipped.

## 3D: perspective and rotation

Checked in both modes: `perspective` on a container with `transform-style: preserve-3d` on the turning element and `backface-visibility: hidden` on each face renders foreshortening and hides back faces; a single element takes `transformPerspective` in its first tween, with the same value in every later one.
- Perspective is the viewer's distance in px. Roughly 800-1500 px on a 1080 px wide stage gives visible depth without the near edge ballooning; much shorter distances exaggerate the near edge and pinch the far one.
- The vanishing point is the container's `perspective-origin` (default its centre). Elements rotating at the edge of a stage-sized container foreshorten off-axis; give each its own container or `transformPerspective` when they should turn symmetrically.
- Rotate about the edge the element hinges on (`transformOrigin`), as with any transform.
- Mid-turn, text is foreshortened and hard to read; reading happens before and after the turn, not during it.
- At 90 degrees the element is edge-on and nearly invisible for a frame or two. That is where a swap of content can hide.

## Things that flatten 3D

By the CSS rules, these on an element with `transform-style: preserve-3d` flatten its children into its own plane, so the turn stops reading as depth: `overflow` other than visible, `opacity` below 1, `filter`, `clip-path`, `mask`, `mix-blend-mode` and `isolation: isolate`. Put those on a wrapper outside the 3D container, or on the faces themselves.

## Filters

- `filter` tweens as a string: same functions in the same order at both ends, `blur(12px)` to `blur(0px)`, or `brightness(1) blur(0px)` to `brightness(0.6) blur(8px)`. A function missing at one end makes it jump.
- After an entrance that clears a blur, `tl.set` the filter to `none` at the landing time. Any filter other than `none`, even `blur(0px)`, keeps the element a separate group: it flattens 3D (below) and isolates it from blend modes around it.
- `drop-shadow()` follows the alpha of what is drawn, so it hugs glyphs and SVG shapes; `box-shadow` follows the box. Shadows stay neutral black (the guide).
- A blurred element spreads past its box by about the blur radius (masks-and-clipping.md, Bleed at the clip edge).
- On a copy of the short in full-frame, `filter` on its wrapper or on the video itself treats the picture: brightness, contrast, saturation, blur (checked on the video element). The amounts that make text legible over it are in /skills/video-visual-design/colour.md.

## Blend modes

- `mix-blend-mode` blends an element with everything painted under it in the same stacking context. `isolation: isolate` on a parent makes a group blend only within itself, so the footage underneath is untouched.
- In full-frame over the base video, `multiply` keeps darks and drops white (white becomes transparent); `screen` keeps lights and drops black.
- Blend results depend on the footage under them on every frame: the same layer reads differently over a dark shirt and a bright wall. Judge it on stills across the span.
- Brand colours under a blend mode stop being the brand colour on screen. For a brand-true accent, draw it without a blend.

## backdrop-filter

Full-frame only. It filters whatever is under the element's box: footage, page layers or both. Its edge is hard, along the element's border box and radius. A blurred backdrop behind a panel of text is the frosted-glass look the guide rules out; the mechanism has other uses, such as treating a band of the picture without a separate video copy.
