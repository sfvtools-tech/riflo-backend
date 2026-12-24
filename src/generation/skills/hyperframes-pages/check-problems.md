# Check problems and render faults

write_page and edit_page run the check on every change; look runs it first and returns the problems instead of stills, without spending a look. A page with any problem left fails the job. Most of the check is text patterns over the whole page source with `xmlns` attributes removed: comments, CSS and text content included, so a forbidden word in a comment fails exactly like real code.

## Contents
- What each check problem means
- Errors from look
- Faults the check cannot see
- Debugging a still that does not match the code

## What each check problem means

| Problem text starts with | Cause | Fix |
|---|---|---|
| `immediateRender:false is not needed` | Written to stop a later fromTo showing early. | Remove it. If the tween is the first on that property, use fromTo with explicit from values; if not, use `gsap.to` (a second fromTo is its own problem below). |
| `Math.random is not deterministic` | The text `Math.random` anywhere; each worker would get different values. | Hardcode the values. |
| `random values, random stagger and shuffle are not deterministic` | A `"random(...)"` string, `from: "random"` in a stagger, or `gsap.utils.random` / `shuffle`: GSAP calls Math.random for these. | Hardcode the values and the order. |
| `Date is not seek-safe` | `Date.now` or `new Date` anywhere. | Drive everything from the timeline. |
| `timers and requestAnimationFrame` | `setTimeout(`, `setInterval(` or `requestAnimationFrame(` anywhere. | Put the change on the timeline at its time. |
| `onUpdate callbacks are not seek-safe` | The word `onUpdate` anywhere. | Replace the callback with tweens or `tl.set` (text.md, Counting numbers). |
| `media play()/currentTime` | `.play(` or the word `currentTime` anywhere. | Remove it; the framework drives video. |
| `remote URL found` | Two slashes followed by a letter, digit, `_`, `[`, `%`, `\`, `&` or `-`, with the slashes in any form: `//` comments, `http://`, or escaped as `\/`, `\2f`, `\x2f`, `\u002f`, `&#47;`, `&#x2f;` or `&sol;`. | Write comments as `/* */`; use only the supplied local file names. |
| `only <script src="gsap.min.js"> may be loaded` | A script tag with any other `src`. | Inline your code in the one script; GSAP core only, no plugins. |
| `typographic character` | An en or em dash, curly quote, ellipsis character or any arrow character anywhere. | Plain hyphen, straight quotes, three dots, or reword. |
| `page needs a <head> element` | No `<head` tag. | Add `<head>`; the renderer inserts its security policy there. |
| `root element must declare data-width="1080" data-height="1920"` | Either attribute missing or another value. | `data-width="1080" data-height="1920"` on the stage. |
| `second fromTo on <selector> <property>` | Two `fromTo` calls with the same quoted selector both name this property in their from vars. | Keep the first; make the later ones `gsap.to`, or move one onto a wrapper. |
| `font family "X" has no @font-face in the page` | X is named in a `font-family`, a `font:` shorthand or a variable one of them uses, with no matching `@font-face`; or a list starts with a generic family. | Declare it from the supplied files or remove it; start every list with a declared family. |
| `root element needs data-composition-id` | The stage lost the attribute. | `data-composition-id="main"`. |
| `register the timeline as window.__timelines["main"]` | No assignment to `__timelines.main` or `__timelines["main"]`. | `window.__timelines.main = tl;` |
| `root element must declare data-duration` | Missing on the stage, or more than one frame away from D. | `data-duration="D"` with the exact value. |
| `full-frame composition must show the short via SHORT_VIDEO_SRC` | Full-frame mode without the placeholder. | Add the base video (full-frame.md), or switch to overlay. |
| `plan element <id> runs <from>-<to>s, outside 0-Ds` | Only in the final answer: a plan entry starts below 0, ends after D, or does not end after it starts. | Fix fromSeconds and toSeconds. |

The second-fromTo check compares selector strings, so `"#a"` and `"#stage #a"` count as different targets even when they are the same element, and a variable target is not checked at all. It catches the common case, not every case.

## Errors from look

look renders real frames, so it can fail where the check passed. The error text names the cause.
- `Render blocked by ... sub_timeline_script_failure ... runtime-error: <message>`: the script threw before the timeline was registered, usually a typo, an undefined name or a syntax error. The message and position after `runtime-error:` point at it. Nothing renders until it is fixed.
- Other `Render blocked by ... warning` errors mean a font or the video was not ready when frames were captured. Check file names against the request.

## Faults the check cannot see

These pass the check and render wrongly, so they only show in stills:
- Every Timeline rule in the guide not in the table above: callbacks other than onUpdate, relative and function values, layout measurement, `gsap.from` over a hidden start (it never appears), CSS animations and transitions, and overlapping tweens on one property (the winner depends on seek direction).
- A string tween whose two ends do not pair (clip-path to `none`, a filter function missing at one end, path data with different commands): it jumps instead of moving.
- The CSS form of `strokeDashoffset` on a path with `pathLength`: the line stays hidden, then appears whole (shapes-and-paths.md).
- `visibility: hidden` on a video or its wrapper: the video still shows (full-frame.md).
- Blend modes or backdrop-filter in overlay mode: they cannot see the footage (depth-filters-blend.md).
- The two font faults in SKILL.md (Fonts).

## Debugging a still that does not match the code

Work from the frame model: the still is the page as loaded plus one seek. Find the layer that is wrong before changing anything.
1. Element missing entirely: check its CSS start state, whether the tween that reveals it is a `gsap.from`, whether a later `fromTo` re-hides it, its `z-index`, that it sits inside the stage, and in full-frame that nothing opaque sits above it.
2. Element visible too early: a `fromTo` from state or a CSS state that is not hidden, a second `fromTo` on the same property, or a string tween that jumps to its end on its first frame.
3. Element in the wrong place: a CSS transform GSAP replaced with pixels (use `xPercent`/`yPercent`), a relative value, or an SVG child turned without `transformOrigin` in its first tween.
4. A transition that jumps instead of moving: string ends that do not pair (clip-path, filter, path data, gradients).
5. Text in the wrong face or a different width than planned: the font declaration or file name.
6. Video showing the wrong moment, or a copy that stopped moving: its `data-media-start`, `data-start`, `data-playback-rate`, or a tween on the video's own box instead of its wrapper.
7. Only a single still is wrong: look at the frames just before and after it; a fault at one time often comes from a tween that starts or ends near it.
