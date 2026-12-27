# Holds, secondary motion and changes that keep a graphic alive

The hold, between the landing and the exit, is the part of a graphic the viewer actually reads; the entrance and exit are only the way in and out.

## Stillness between changes

Anything that moves during a hold competes with the reading, so nothing moves unless the movement says something. The speaker, the captions and the footage are already moving; a still graphic over them is calm by contrast, and that calm is what lets it be read once.

## Counting the hold

The hold starts at the last visible landing, including the last follower and the last word of a build, not at the first entrance. A tween's invisible settle (the tail after its 90% point) does not count against it; anything the eye can still see moving does. It runs to the exit's visible start ([curves.md](curves.md), Timing an exit); the guide sets its length from the speech.

## Secondary motion: follow-through and settle

Secondary motion is caused by the main move, not motion of its own. It makes the main move feel physical and finished, and it must end before the hold starts:

- Follow-through: a part attached to the lead (a line, a unit, a mark) lands 2 to 4 frames after the lead, in the same direction, with less travel ([choreography.md](choreography.md)). The hold starts when the follower lands.
- Settle: a small overshoot on a light element (sizes in curves.md) adds a few frames of motion after the arrival. Count the hold from the end of the visible settle.
- Overlap: properties of one element finishing at slightly different times (opacity first, position last, a blur clearing on the landing) make a move read soft rather than mechanical. Keep the spread within a few frames so it reads as one move.

Secondary motion that starts after the hold has begun is not follow-through: it is a second event, and it needs a word.

## Changes in place on later words

A graphic up across a longer stretch of speech stays alive by responding to later words: a second value arriving, a word taking the emphasis, a mark completing when the speaker completes the thought. Each is a small landing on its own word, scheduled like any landing. This beats drift because it carries meaning and keeps the graphic tied to the voice for its whole life, not only at its entrance.

Each change needs its own reading time for what it changed. One change at a time per element: two changes on one element in the same frames read as a glitch.

## Drift

Slow motion during a hold (a scale creeping up, a position sliding a few pixels) is the one kind of motion allowed without a word, and only when too slow to be seen as motion: the viewer should feel the graphic is alive, not watch it move.

- Linear (ease none) only while every edge moves under a pixel a frame, where its start and stop are too small to see. Anything faster eases at both ends.
- Compute what the edges do: a 900 px wide block scaling from 1 to 1.03 over 3 s about its centre moves each edge 13.5 px, 0.15 px per frame. Well under a pixel per frame reads as life; several pixels per frame reads as a move with no reason.
- Drift must not change the graphic's relation to anything: no creeping into the face, the captions, or the frame edge by the end of the hold. Check the hold's last frame, not only the first.
- The drift ends where the exit begins. An in-ease exit starts at zero speed, so the joint has a tiny stop; at drift speeds it is invisible, which is why the pair works.

## Camera moves

A full-frame takeover that hides the speaker has nothing moving under it, so a frozen hold there reads as a slide; carry it on the panel's wrapper. The same moves serve the speaker's footage (/skills/hyperframes-pages/full-frame.md). Pick one per moment:
- Drift: 5-10% over the whole line, eased at both ends (sine.inOut, power1.inOut), barely noticed. For an emotional line or long talk.
- Push: 10-30%, for a long static stretch.
- Quick zoom: about 10 frames to about 1.3, out-eased, then hold or cut.
- Punch: a hard set to about 1.1-1.25 on the word, no tween.
- Pull-out: fast, then settles (power2.out).
- Reframe to the part being named, on its word.

A push starts on its stressed word. An ease-in only runs into a cut, to hide it at peak speed. Vary push and pull; never the same move twice in a row. With layers, the near layer moves more than the far one, same direction. The camera stops where the exit begins.

## What reads as idle motion

The guide rules out loops added to fill time. The test: if the motion would be the same with the sound off and the words removed, it is idle.
