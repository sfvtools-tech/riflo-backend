---
name: video-motion-design
description: Times and shapes how graphics move over a short vertical video - when each element arrives, holds, changes and leaves against the speaker's words, which curve carries each move, how several elements and consecutive graphics hand over, and how moves meet cuts and punch-ins. Use before the first write_page to schedule every move against the words and shots, and when a look still shows an element early, late, doubled, stuck or left behind.
---

# Motion for graphics over a short

The viewer sees each move once, at speed, on a phone, while listening. Motion's one job is to put the right thing in front of the eye when the voice makes it matter, then get out of the way. Motion that is correct but early, late or busy fails as surely as broken motion.

The guide sets the motion bars (landing on the word, hold length, entrance and exit rules); this skill is how to meet them precisely. How the page is built (fromTo rules, masks, seek safety) is in the hyperframes-pages skill (/skills/hyperframes-pages/SKILL.md).

## Files

Read speech.md, curves.md and cuts.md before scheduling any short. Open the others when their moment comes; no file repeats another.

- [speech.md](speech.md): the words as a score: tempo, phrases and pauses, finding the stressed word, building text with the speech, multi-word values, moving beside the captions.
- [curves.md](curves.md): measured landing and exit points for every core ease, overshoot, velocity across chained tweens, how far along an element is in a still, strobing limits.
- [cuts.md](cuts.md): shot changes, punch-ins and caption page turns, getting a change onto the exact frame, graphics that span a cut.
- [curves-more.md](curves-more.md): before using anticipation, a spring, a custom bezier, steps or a curved path.
- [choreography.md](choreography.md): more than one thing moving in one moment: the lead, offsets in frames, size and direction, containers and their content.
- [transitions.md](transitions.md): one graphic giving way to the next, a value or text changing in place, the frame going back to the speaker.
- [holds.md](holds.md): a graphic staying up for more than a beat: counting the hold, secondary motion, changes on later words, drift.

## Schedule from the words, in frames

Write the schedule before the page: for each element, the word each state lands on, the tween start (0 to 5 frames before that word) and its landing before the word ends (curves.md), the hold, and the exit's visible start in a gap or on a cut. Do this arithmetic with code execution; by eye, landings end up 0.2 s early.

Count durations in frames at 30 fps. Within the guide's ranges, take the shorter value when unsure. Six frames (0.2 s) is the shortest move that reads as motion; under about four frames reads as a cut, which is right when a cut is meant. Offsets between parts are 2 frames or more, or they read as one smeared move.

## Sizes of a move

UI motion values are measured on a phone about 390 points wide; the short is 1080 px wide and shown at that width, so one UI point is about 2.8 px here. An entrance that shows direction without travelling travels about 20 to 90 px; a quiet text change shifts about 11 px; over about 110 px of travel reads as a slide, not an arrival, and is for elements that come from an edge. Blur softening a move clears on the move's own ease (/skills/hyperframes-pages/depth-filters-blend.md, Filters). For text, think in em, on one axis: about 0.15 em for a change the viewer should barely notice, up to about 0.5 em for one they should.

Pick the start state from what the entrance should say, not from habit:
- Travel says it came from somewhere, so its direction needs a reason (from its anchor, up for more, the short's established direction; choreography.md).
- Scale says it arrived or grew in place; how far from 1 depends on size: large things start closer to 1, type at about 1.04.
- A reveal (clip or mask) says it was already there and is being uncovered: it suits text already laid out in place and lines that grow from a point.
- One main property, paired with opacity. Travel, scale, blur and rotation together read busy, and each extra property is one more thing that can drift out of sync.

An exit carries less travel and blur than its entrance and never overshoots.

## Reading motion in stills

Stills are your only view of motion. How to read a still is in the video-visual-design skill (/skills/video-visual-design/SKILL.md); fold these motion checks into it. Choose look times from your own schedule and know, in numbers, what each still should show; a still that differs is the finding.

Where motion faults hide, most frequent first:
- The landing word: the move starts at most 5 frames before its start and looks complete before its end.
- In flight: at the curve's half-way time (curves.md), not at a fixed fraction; on a hard out ease that is the tween's first frame or two. Shows a wrong origin, a strobe, a glyph sheared by its mask, a blur spilling out, content popping while its container still moves.
- Two times in one hold: identical apart from deliberate change. A difference means something is still moving.
- A cut's frame and the frame before it, for any element near or across a cut (cuts.md).
- The frame after an exit ends: nothing left behind, the next element not early.

| The still shows | Usual cause |
| --- | --- |
| Element complete before its word | Tween started more than 5 frames before its word |
| Element still moving after its word ends | Soft ease or inOut too long for the word; or the word times were misread |
| Two copies, or a gap in a line of travel | Travel per frame over the strobe limit (curves.md) |
| Element in its start state at a time it should be visible | A later tween's from state showing early, or a tween starting after the look time |
| Old and new states both visible in one spot | Exit and entrance overlap in time |
| Text visible while its box is still small, or clipped by it | Content timing not tied to its container's (choreography.md) |
| Graphic in a different relation to the face than planned | A cut inside its span changed the face box (cuts.md) |

The look budget is small: spend it where the schedule is least certain (fast moves, reveals, hand-overs and cuts) before anything resting. When it runs out, compute what any frame shows from the curves.md tables, and finish with edits whose result you can compute, not ones you would need to see.

A move that needs several fixes usually wants a simpler move: shorter travel or one property fewer.
