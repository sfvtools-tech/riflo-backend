---
name: video-visual-design
description: "Visual craft for motion graphics over a vertical short: hierarchy, type, colour over moving footage, placement around the speaker and captions, and a finish that reads as designed rather than generated. Use before the first write_page to size, place and colour every element, and whenever look stills come back, since it holds the loop for reading them."
---

# Visual design for graphics over a short

The guide sets the bars (sizes, ratios, the Never list). This skill is how to meet them on a picture you did not shoot, and how to tell from a still whether you did. The depth is in six files. Read all six before the first write_page, in one command: `cat /skills/video-visual-design/{frame,type-metrics,typography,colour,finish,illustration}.md`.

- [frame.md](frame.md): platform UI zones, the speaker's mass from a face box, free space across shots, the caption box, overlay or full-frame, balance and look room.
- [type-metrics.md](type-metrics.md): line geometry, the real ink band of each bundled face, side bearings and italic overhang, width estimates, text-box trimming.
- [typography.md](typography.md): what each supplied face can and cannot do, measured, and how type hierarchy works at video scale.
- [colour.md](colour.md): brand roles computed per creator, contrast over moving pictures with exact thresholds, what video compression does to colour, colour as meaning.
- [finish.md](finish.md): surfaces, strokes, shadow and light, depth without a matte, and the decided-or-defaulted test for a still that looks correct but flat.
- [illustration.md](illustration.md): building a drawing from layered filled shapes, one line and corner system, staging a panel, building it in on the words, and what makes a drawing look junior.

## The medium

Nothing can be re-read or zoomed, so a graphic is understood in the first quarter second or not at all: one entry point, big enough to read without effort, legible against the worst frame of footage behind it, not the average one. The frame also belongs to someone else first: the speaker, the captions and the platform's buttons are already there, and the graphic earns its space by being clearer than what it covers.

## Hierarchy over video

Over video the levers rank differently from a web page. Size and light-dark contrast carry almost everything; position and isolation come next; weight is a small lever because every supplied face is a single weight; hue is the weakest, and the accent hue is already spent on the caption highlight.

- The speaker's face is the strongest attractor in any frame: eyes win over text. A graphic beside a face needs more size or contrast to be read first than the same graphic on an empty frame.
- Promotion without demotion is not hierarchy. When one thing must read first, the second thing gets smaller, dimmer or further away; making the first bigger while the second stays equal only makes two loud things.
- The floor is for the smallest supporting word. Text that is the moment sits well above it, large enough that the frame is plainly about it.
- Scale is one lever, not the look. When the relation is size, order or position, geometry or the picture itself carries it (see /skills/choosing-video-graphics/SKILL.md). A short where every graphic is a big word is one device repeated.

## Reading a still

Stills are half scale (540 px wide), so 40 px text shows as 20 px and a 2 px line as 1 px. That is close to what a phone shows, so judge size and weight at that scale. The look budget is small and stated in the short message; batch several times into each look call and spend it as one feedback loop rather than a tour.

1. **Predict.** Before calling look, write what each requested still should show: which element, at what state, where in px (from your metrics), over what part of the picture. Done when every time you request has a written prediction.
2. **Choose the times.** Rank moments by how unsure you are, not by order in the short: text near the face or captions, anything over a bright or busy patch, each graphic's landing, an entrance part way in, the frame after an exit, any cut a graphic spans. Done when each time tests a named doubt.
3. **Describe.** For each still, say what is there before comparing it with the plan: what reads first, what sits where, what is behind each piece of text. A still is evidence about the page, not about your intention.
4. **Check.** Answer each from the still itself:
   - Entry point: one thing reads first, and it is the thing you meant.
   - Legibility: contrast at the worst patch behind every word and every mark that carries meaning (colour.md has the thresholds as grey levels you can judge by eye).
   - Collisions: face, hair and raised hands, the caption box and its longest page, platform zones, frame edges.
   - Edges and gaps: one alignment edge per moment, equal gaps where things are equal, measured to the glyphs.
   - Greyscale: the emphasis survives without hue.
   - Timing: the landed state is complete on its word; nothing early, late, doubled or left behind (what to look for is in /skills/video-motion-design/SKILL.md).
   - Generated look: anything from the guide's Never list or from finish.md.
   Done when every item has an answer taken from the still, not from the code or the plan.
5. **Fix.** Every mismatch between prediction and still is an edit. Change the cause (a wrong metric, a mis-sized box, a colour pair that fails), not the symptom. Done when each fault has an edit.
6. **Re-look.** Spend the next look on the stills you changed plus the doubts you have not yet tested.

When the budget is spent, keep fixing, but only with edits whose result you can predict exactly: positions and sizes from the metrics, colours from computed ratios, timing from the word times. A known fault is never left in because no look remains to confirm the fix.
