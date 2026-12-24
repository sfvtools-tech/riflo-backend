---
name: video-motion-design
description: Times and shapes how graphics move over a short vertical video - when each element arrives, holds, changes and leaves against the speaker's words, which curve carries each move, how several elements and consecutive graphics hand over, and how moves meet cuts and punch-ins. Use before the first write_page to schedule every move against the words and shots, and when a look still shows an element early, late, doubled, stuck or left behind.
---

# Motion for graphics over a short

The viewer sees each move once, at speed, on a phone, while listening. Nothing waits and nothing replays, so motion has one job: put the right thing in front of the eye at the moment the voice makes it matter, then get out of the way. Motion that is correct but early, late or busy fails that job as surely as motion that is broken.

The guide sets the motion bars (landing on the word, hold length, entrance and exit rules). This skill is how to meet them precisely. How the page is built (fromTo rules, masks, seek safety) is in the hyperframes-pages skill (/skills/hyperframes-pages/SKILL.md); this skill is about when and how things move.

## Files

speech.md, curves.md and cuts.md are needed on every short: read all three before scheduling. Open the others when their moment comes; no file repeats another.

- [speech.md](speech.md): reading the words as a score: tempo, phrases and pauses, finding the stressed word from the timings, building text with the speech, multi-word values, moving beside the captions.
- [curves.md](curves.md): measured landing and exit points for every core ease, overshoot, velocity across chained tweens, how far along an element is in a still, strobing limits.
- [cuts.md](cuts.md): shot changes, punch-ins and caption page turns, getting a change onto the exact frame, graphics that span a cut.
- [curves-more.md](curves-more.md): before using anticipation, a spring, a custom bezier, steps or a curved path.
- [choreography.md](choreography.md): when more than one thing moves in one moment. The lead, offsets in frames, size and direction, containers and their content.
- [transitions.md](transitions.md): when one graphic gives way to the next, when a value or text changes in place, and when the frame goes back to the speaker.
- [holds.md](holds.md): when a graphic stays up for more than a beat. Counting the hold, secondary motion, changes on later words, drift.

## Schedule from the words, in frames

Write the schedule before the page: for each element, the word each state lands on, the tween start computed back from that word with the curve's landing point (curves.md), the hold, and the exit's visible start in a gap or on a cut. Code execution does this arithmetic reliably; doing it by eye is how landings end up 0.2 s early.

Count durations in frames at 30 fps. Six frames (0.2 s) is the shortest move that reads as motion; under about four frames it reads as a cut, which is right when a cut is what you mean. Offsets between parts are 2 frames or more, or they read as one smeared move.

## Sizes of a move

UI motion values are measured on a phone screen about 390 points wide; the short is 1080 px wide and shown at that width, so one UI point is about 2.8 px here. Translated, an entrance that shows direction without travelling travels about 20 to 90 px; a quiet text change shifts about 11 px; anything over about 110 px of travel reads as a slide, not an arrival, and is for elements that come from an edge. Blur used to soften a move is about 6 to 10 px and clears by the landing. For text, think in em: about 0.15 em for a change the viewer should barely notice, up to about 0.5 em for one they should.

Pick the start state from what the entrance should say, not from habit:
- Travel says it came from somewhere, so its direction needs a reason (from its anchor, up for more, the short's established direction; choreography.md).
- Scale says it arrived or grew in place, and how far from 1 depends on size: large things start closer to 1.
- A reveal (clip or mask) says it was already there and is being uncovered: it suits text already laid out in place and lines that grow from a point.
- One main property, paired with opacity. Travel, scale, blur and rotation together read busy, and each extra property is one more thing that can drift out of sync.

An exit carries less travel and blur than its entrance and never overshoots.

## Reading motion in stills

Stills are the only view of motion you get. The still-reading loop (predict, look, describe, compare, fix, re-look) is in the video-visual-design skill (/skills/video-visual-design/SKILL.md); these are the motion checks to fold into it. Choose look times from your own schedule and predict, in numbers, what each still should show; a still that differs from the prediction is the finding.

Where motion faults hide, in order of how often they appear:
- The frame of the landing word: the meaningful state is complete, and was not complete long before.
- In flight: at the curve's half-way time (curves.md), not at a fixed fraction. On a hard out ease that is the first frame or two of the tween. Shows a wrong origin, a strobe, a glyph sheared by its mask, a blur spilling out, content popping while its container still moves.
- Two times in one hold: identical apart from deliberate change. A difference means something is still moving.
- The frame of a cut and the frame before it, for any element near or across a cut (cuts.md).
- The frame after an exit ends: nothing left behind, the next element not early.

What a fault in a still usually means:

| The still shows | Usual cause |
| --- | --- |
| Element complete well before its word | Tween end was scheduled on the word instead of its landing point, or a hard ease with a long duration |
| Element still moving on its word | Soft ease or inOut with the start computed from the tween end; or the word start was misread |
| Two copies, or a gap in a line of travel | Travel per frame over the strobe limit (curves.md) |
| Element in its start state at a time it should be visible | A later tween's from state showing early, or a tween starting after the look time |
| Old and new states both visible in one spot | Exit and entrance overlap in time |
| Text visible while its box is still small, or clipped by it | Content timing not tied to its container's (choreography.md) |
| Graphic in a different relation to the face than planned | A cut inside its span changed the face box (cuts.md) |

The look budget is small. Spend it where the schedule is least certain: fast moves, reveals, hand-overs and cuts, before anything resting. When it runs out, the tables in curves.md let you compute what any frame shows: finish with edits whose result you can compute, not ones you would need to see.

When a still shows a motion fault, fix the cause in this order: correct the timing or the curve, correct the origin, then, if it still strobes or competes, shorten its travel or drop a property. A move that needs several fixes usually wants a simpler move.
