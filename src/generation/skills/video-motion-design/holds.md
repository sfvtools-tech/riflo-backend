# Holds, secondary motion and changes that keep a graphic alive

The hold is the part of a graphic the viewer actually reads; the entrance and exit are only the way in and out. This file is about what happens between the landing and the exit: when stillness is right, when something should move, and how small motion supports the main one without becoming noise.

## Contents
- Stillness is the default
- Counting the hold
- Secondary motion: follow-through and settle
- Changes in place on later words
- Drift
- What reads as idle motion

## Stillness is the default

A viewer on a phone reads while listening and while the picture moves behind the graphic. Anything that moves during a hold competes with the reading, so nothing moves unless the movement says something. The speaker, the captions and the footage are already moving; a still graphic over them is calm by contrast, and that calm is what lets it be read once.

## Counting the hold

The hold starts at the last visible landing, including the last follower and the last word of a build, not at the first entrance. A tween's invisible settle (the tail after its 90% point) does not count against it; anything the eye can still see moving does. The guide's minimum hold is measured from that point to the exit's visible start ([curves.md](curves.md), Timing an exit).

## Secondary motion: follow-through and settle

Secondary motion is motion caused by the main move, not motion of its own. It makes the main move feel physical and finished, and it must end before the hold starts:

- Follow-through: a part attached to the lead (a line, a unit, a mark) lands 2 to 4 frames after the lead, on the same direction, with less travel. The lead stops; the attached part catches up. This is the timing in [choreography.md](choreography.md), seen from the hold's side: the hold starts when the follower lands.
- Settle: a small overshoot on a light element (curves.md has the sizes) is secondary motion in time: it adds a few frames of motion after the arrival. Count the hold from the end of the visible settle.
- Overlap: properties of one element finishing at slightly different times (opacity done first, position last, a blur clearing on the landing) make one move read as soft rather than mechanical. Keep the spread within a few frames so it reads as one move.

Secondary motion that starts after the hold has begun is not follow-through: it is a second event, and it needs a word.

## Changes in place on later words

A graphic that stays up across a longer stretch of speech can stay alive by responding to later words: a second value arriving, a word taking the emphasis, a mark completing when the speaker completes the thought. Each of these is a small landing on its own word, scheduled like any landing. This is stronger than drift because it carries meaning, and it keeps the graphic tied to the voice for its whole life rather than only at its entrance.

Each change resets the hold for what it changed: the viewer needs time to read the new state too. One change at a time per element: two changes on one element in the same frames read as a glitch.

## Drift

Slow, constant motion during a hold (a scale creeping up, a position sliding a few pixels) is the one kind of motion allowed without a word. It works only when it is slow enough not to be seen as motion: the viewer should feel the graphic is alive, not watch it move.

- Use linear (ease none). At drift speeds the start and stop are too small to see, and an eased drift has a visible speed-up and slow-down that reads as a separate move.
- Compute what the edges do: a 900 px wide block scaling from 1 to 1.03 over 3 s about its centre moves each edge 13.5 px, 0.15 px per frame. At well under a pixel per frame the drift reads as life; at several pixels per frame it reads as a move with no reason.
- Drift must not change the graphic's relation to anything: it must not creep into the face, the captions, or the frame edge by the end of the hold. Check the last frame of the hold, not only the first.
- The drift ends where the exit begins. Because an in-ease exit starts at zero speed, there is a tiny stop at the joint; at drift speeds it is invisible, and that is why the pair works.
- A full-frame takeover that hides the speaker has nothing moving under it, so a frozen hold there reads as a slide. Carry its hold on a camera: a linear push of about 1 to 1.04 on the panel's wrapper, or a reframe to the part being named on its word; with layers, the near layer drifts more than the far one, same direction. The camera stops where the exit begins.

## What reads as idle motion

The guide rules out loops added to fill time. The test: if the motion would be the same with the sound off and the words removed, it is idle.
