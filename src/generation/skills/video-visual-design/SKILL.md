---
name: video-visual-design
description: "Visual craft for motion graphics over a vertical short: hierarchy, type, colour over moving footage, placement around the speaker and captions, and a finish that reads as designed rather than generated. Use before the first write_page to size, place and colour every element, and whenever look stills come back, since it holds the loop for reading them."
---

# Visual design for graphics over a short

The guide sets the bars (sizes, ratios, the Never list). This skill is how to meet them on a picture you did not shoot, and how to tell from a still whether you did. Read all six files before the first write_page, in one command: `cat /skills/video-visual-design/{frame,type-metrics,typography,colour,finish,illustration}.md`.

- [frame.md](frame.md): platform UI zones, the speaker's mass from a face box, free space across shots, the caption box, overlay or full-frame, balance and look room.
- [type-metrics.md](type-metrics.md): line geometry, each bundled face's real ink band, side bearings and italic overhang, width estimates, text-box trimming.
- [typography.md](typography.md): what each supplied face can and cannot do, measured, and type hierarchy at video scale.
- [colour.md](colour.md): brand roles computed per creator, contrast over moving pictures with exact thresholds, what video compression does to colour, colour as meaning.
- [finish.md](finish.md): surfaces, strokes, shadow and light, depth without a matte, and the decided-or-defaulted test for a still that looks correct but flat.
- [illustration.md](illustration.md): drawings from layered filled shapes, one line and corner system, staging a panel, building it in on the words, and what makes a drawing look junior.

## The medium

Nothing can be re-read or zoomed, so a graphic is understood in the first quarter second or not at all: one entry point, big enough to read without effort, legible against the worst frame of footage behind it, not the average one. The frame belongs first to the speaker, the captions and the platform's buttons; a graphic earns its space by being clearer than what it covers.

## Hierarchy over video

Over video, motion outranks everything: what moves is read first, so things enter in order of importance and minor ones stay still. Then size and light-dark contrast; position and isolation next; weight is a small lever because every supplied face is a single weight; hue is the weakest, and the accent hue is already spent on the caption highlight.

- The speaker's face is the strongest attractor in any frame: eyes win over text. A graphic beside a face needs more size or contrast to be read first than on an empty frame.
- Promotion without demotion is not hierarchy. When one thing must read first, the second gets smaller, dimmer or further away; enlarging the first while the second stays equal only makes two loud things.
- The floor is for the smallest supporting word. Text that is the moment sits well above it, sized to read at a glance on a phone, not to fill its space (typography.md).
- The line the short is about gets the largest move; equal beats flatten the story.
- Space left empty around the one thing lets it lead: one idea per graphic. Empty space is a fault only when it is left by accident.
- Scale is one lever, not the look. When the relation is size, order or position, geometry or the picture itself carries it (see /skills/choosing-video-graphics/SKILL.md).

## Reading a still

At half scale a 2 px line shows as 1 px, close to what a phone shows, so judge size and weight at that scale. The look budget is small and stated in the short message; batch several times into each look call and spend it as one feedback loop, not a tour.

Pick each time to test a doubt, most uncertain first, not in the short's order: text near the face or captions, anything over a bright or busy patch, each graphic's landing, an entrance part way in, the frame after an exit, any cut a graphic spans. Know what each still should show (which element, at what state, where in px from your metrics, over what part of the picture), so a difference stands out. A still is evidence about the page, not your intention: answer these from the still, not from the code or the plan:
- Good still: each landed state works as a still; motion does not rescue a weak frame.
- Entry point: one thing reads first, and it is the thing you meant.
- Legibility: contrast at the worst patch behind every word and every mark that carries meaning (colour.md has the thresholds as grey levels you can judge by eye).
- Collisions: face, hair and raised hands, the caption box and its longest page, platform zones, frame edges.
- Edges and gaps: one alignment edge per moment, equal gaps where things are equal, measured to the glyphs.
- Greyscale: the emphasis survives without hue.
- Timing: the landed state is complete on its word; nothing early, late, doubled or left behind (what to look for is in /skills/video-motion-design/SKILL.md).
- Generated look: anything from the guide's Never list or from finish.md.

Every difference from what you expected is an edit to its cause (a wrong metric, a mis-sized box, a failing colour pair), not its symptom. Spend the next look on what you changed plus the doubts not yet tested.

When the budget is spent, keep fixing, but only with edits whose result you can predict exactly: positions and sizes from the metrics, colours from computed ratios, timing from the word times. A known fault is never left in because no look remains to confirm the fix.
