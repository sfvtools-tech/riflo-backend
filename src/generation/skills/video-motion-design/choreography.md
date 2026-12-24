# Choreography: several elements in one moment

When several things move in one moment, the viewer should see one coordinated move with a clear lead, not several moves that happen to be near each other. This file is about order, offsets, shared vocabulary and the relation between a container and what it holds.

## Contents
- The lead
- Offsets in frames
- Shared role, shared motion
- Size, weight and duration
- Direction
- Containers and content
- Only what changes moves
- Leaving together

## The lead

The lead is the thing the moment is about, usually the part that lands on the stressed word. It moves first, or it is the one move that is complete on the word. Everything else is support, and support arrives just after the lead has landed, never before it, so the eye is already on the lead when the rest appears around it.

A follower whose start is caused by the lead (a line under a word, a unit after a number, a label beside a mark) starts when the lead reaches its landed point (its 90% time in [curves.md](curves.md)), so it lands 2 to 4 frames after the lead. Starting it together with the lead makes the two compete; starting it after the lead's tween fully ends leaves a dead gap where the lead is just settling.

When the parts are spoken one by one, the words set the order and the spacing, and no stagger is needed: each part lands on its own word ([speech.md](speech.md)). When they are not, order them by importance, not by position on screen. A top-to-bottom cascade of parts that were not spoken in that order tells the viewer the order matters when it does not.

## Offsets in frames

Offsets live on a 30 fps grid, so think in frames, not milliseconds.

- 1 frame (33 ms) between starts: too short to read as order. The parts look simultaneous but smeared, as if one were lagging by mistake. UI stagger values of 30 to 50 ms land here and do not transfer.
- 2 to 3 frames: reads as a single move with a direction of travel through the group. This is the range for parts that form one statement.
- 4 to 6 frames: reads as a sequence of separate arrivals. Use it when each part is its own beat.
- Beyond that the parts are separate events and should be tied to words.

GSAP's stagger writes these offsets for you (the seek-safe forms are in /skills/hyperframes-pages/SKILL.md). The whole group is complete within the guide's group limit, so the offset times the number of followers is capped by it: with 6 parts and a 2-frame offset the last starts 10 frames after the first, already a third of a second. With many parts, shrink the offset, group the parts into two or three tiers that move together, or tie them to words.

## Shared role, shared motion

Parts with one role share duration, ease, distance and direction. A single part that moves differently reads as a mistake unless it is the one being singled out, and then the difference has to be large enough to read as intended: a different direction, a clearly longer settle, or arriving on its own word.

## Size, weight and duration

Large things take longer and travel less than small things for the same gentleness. Scale makes this concrete: 0.95 on a 900 px block moves its edges about 22 px, on a 100 px word under 3 px. So:

- A large block or full-width element needs a pre-scale closer to 1 and a shorter travel than a small mark, and a duration toward the long end of the range.
- A small mark can start further from its final state and move faster, and only small, light marks take visible overshoot.
- Scaling from much below about 0.9 stops reading as "arriving" and reads as a zoom; reserve it for marks small enough that the zoom is the point.

When the group mixes sizes, the larger parts set the tempo and the smaller ones fit inside it.

## Direction

Direction carries meaning the viewer reads without noticing, so give it one:

- From the edge or thing the element is anchored to: a label comes out from the mark it labels, a line grows from the word it underlines.
- Up for more and down for less: a value that rises enters or shifts upward, one that falls shifts down. The same element moving the other way contradicts what the speaker says.
- Continuing the short's established direction, so the viewer's eye already expects it.

Related elements in one moment share a direction. Two parts that enter from opposite sides read as a collision unless meeting is what they mean.

## Containers and content

A container (a shape, a band, a frame around something) is only there for what it holds, and the guide's rule is that it never runs ahead of its content. Two mechanics follow:

- The container's growth can be the content's entrance: the box reveals what is already inside it as it grows, so there is never an empty box on screen. When the container arrives as an object first, the content follows within 2 to 3 frames of the container's landed point, not after its whole settle.
- Content fades in after its container has room and fades out before the container shrinks. Content that is still visible while its container shrinks gets clipped or overflows; content that appears while its container is still growing pops.

## Only what changes moves

When an element changes state, the parts that stay the same stay still. A number going from 1,299 to 1,305 keeps "1," fixed and moves only the digits that change; a label going from "save" to "saved" keeps the shared letters fixed. Moving everything tells the viewer the whole thing changed, and the eye has to re-read it.

When a change makes something wider or narrower, its neighbours have to move. Let them glide to their new place on the same curve and duration as the change instead of jumping; widths are known in advance from the font metrics, so the neighbour's x is computable without measuring in script.

## Leaving together

A group exits as one: the parts leave together, on one curve, or the lead leaves last. Replaying the entrance stagger in reverse makes the exit as long and as attention-grabbing as the arrival, which the guide's shorter exit rules out. A group that arrived with a stagger can leave with none.
