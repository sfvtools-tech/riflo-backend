# Full-frame pages

A full-frame page is opaque and replaces the short's picture; the short's audio is kept. The page shows the short through video elements whose `src` is the placeholder `SHORT_VIDEO_SRC`, which the renderer swaps for the real file. The burned-in captions are part of that picture. Everything below marked checked was rendered through this renderer with a test short whose picture encodes its own time.

## Contents
- The base video
- How video renders here
- Copies of the short
- Windows, crops and zoom on a point
- Time: windows, slow motion and near-holds
- Layering
- What the check enforces

## The base video

```html
<video id="base" src="SHORT_VIDEO_SRC" muted playsinline
  data-start="0" data-duration="D" data-track-index="0" data-media-start="0"></video>
```

Size it to fill the stage: `position: absolute; left: 0; top: 0; width: 1080px; height: 1920px`. The renderer shows the matching frame of the short in it on every frame, so the speaker and captions show wherever nothing covers them. D is the short's duration, the same number as on the stage.

## How video renders here

The renderer never plays a `<video>`. For each output frame it decodes the matching source frame and swaps in an image that takes the video's box (its laid-out position and size) and copies its visual styles: object-fit, object-position, opacity, filter, transform, border-radius, clip-path, mask, mix-blend-mode, z-index. Consequences, checked:
- `opacity` on a video works; `visibility: hidden` on the video does not hide it (the swapped image is shown regardless). Hide a copy with `opacity` on the video or its wrapper. The swapped image also forces itself visible under a `visibility: hidden` wrapper (renderer source), so visibility does not hide video at either level.
- `filter` on the video element treats the picture (grayscale and blur checked).
- Never call `play()`, `pause()` or set `currentTime`: the framework owns media timing (the check rejects `.play(` and `currentTime`).

## Copies of the short

To crop, zoom, split, frame or move the picture, add another video with the same `src` and data attributes, its own unique `id` and its own `data-track-index` (1, 2, ...): clips on one track cannot overlap in time.
- Put every copy inside a wrapper div and make the video fill it: `width: 100%; height: 100%; object-fit: cover; display: block`, with `object-position` choosing which part shows. Animate the wrapper (position, size, scale, rotation, radius, border, shadow, clip-path, filter), never the video's own width, height, top, left, `visibility` or `display`. Tweening the video's own size or position can freeze its frames; the wrapper is the safe path, and it is also what gives a crop its window and rounded corners.
- `data-media-start` of 0 shows the same moment as the base, in sync with the audio. Any other value shows another moment of the short, out of sync with what is heard.
- A crop that should not carry the captions excludes the caption box (captionBox in the request). A zoom on a region with captions in it magnifies them.
- Checked: a wrapper scaled and rotated over time, with `overflow: hidden` and a radius, keeps showing the live picture.

## Windows, crops and zoom on a point

`object-fit: cover` can only show the whole width of the short in a portrait window, because the short is 1080x1920. To magnify a point (a face, a hand, an object), use two wrappers (checked):

```html
<div id="win">            <!-- the window: position, size, overflow: hidden, radius -->
  <div id="frame">        <!-- 1080x1920, transform-origin: 0 0, scaled by s -->
    <video id="copy" ...> <!-- 100% of #frame -->
  </div>
</div>
```

To put the short's point (fx, fy) at the centre of a window W x H at scale s, give `#frame` `transform: translate(Xpx, Ypx) scale(s)` in CSS with X = W/2 - s*fx and Y = H/2 - s*fy (pixels with no rotation, which GSAP reads back exactly as x, y and scale). Example: window 500x500, s = 2, point (540, 960) gives X -830, Y -1670. Tween `#frame`'s x, y and scale to reframe, never left and top: layout properties snap to whole pixels, so a slow move on them steps 1 px every few frames (checked); tween `#win` to move or resize the window. Every number comes from the request, so nothing is measured in script.
- The face box in `shots` moves at cuts. A window that follows a face sets new frame values at each cut time with `tl.set`, so it never shows the wrong part of the picture for a frame after a cut.
- A reframe on the speaker pivots on the eye line, so the face does not slide while the scale changes. The short is already punched in by its shot's zoom, so your scale multiplies it.
- A push-in on a stressed sentence starts in the pause before it, eases in over 0.4-0.6 s (power2.inOut) to about 1.08-1.15, holds still through the sentence and eases back out in the next pause. Under about 1.05 it does not read. Back-to-back stressed sentences step to the next level instead of returning to 1. Add force3D: false to these tweens so the picture does not shift when the tween ends.
- Any scale above 1 enlarges the short's own pixels (it is 1080 px wide); by about 2x the softness is visible, and a shot the edit already punched in (zoom above 1) starts softer.
- A split is two or more windows, each with its own frame and copy, sharing one edge or gap.

## Time: windows, slow motion and near-holds

- A copy can live for part of the short: `data-start="T" data-duration="L"` shows it only from T to T+L, starting at source time `data-media-start` (checked: hidden before, live during, gone after). It is not held on screen after its window.
- `data-playback-rate` plays a copy slower or faster, from 0.1 to 10 (0.1 checked). At 0.1 each source frame stays for about ten output frames, so a one-second hold advances three source frames: close to a freeze, with small steps. A true freeze of a chosen frame is not available; the base video and any copy at rate 1 always show the moment being heard.
- A copy that is not at the heard moment (other start, other rate) shows lips out of sync with the voice. On a talking face that reads as a fault unless the picture plainly reads as a different moment from the one being heard.

## Layering

- The page is opaque: give `#stage` `background: var(--brand-surface)` so nothing transparent shows through.
- Order layers with positive `z-index`. A negative z-index on an opaque page paints behind the stage background and the element disappears.
- Blend modes and backdrop-filter act on the footage only in this mode (depth-filters-blend.md).

## What the check enforces

The check rejects a full-frame page that does not contain `SHORT_VIDEO_SRC`, and any `.play(` or `currentTime`. Everything else above is not checked, so it only shows in stills: look at a frame just after each cut a window spans, and at each copy's first and last frame.
