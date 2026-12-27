# Choreography: several elements in one moment

When several things move in one moment, the viewer should see one coordinated move with a clear lead, not several moves that happen to be near each other.

## The lead

The lead is what the moment is about, usually the part that lands on the stressed word. It moves first, or it is the one move complete on the word. Everything else is support, and support arrives just after the lead has landed, never before it, so the eye is already on the lead when the rest appears around it.

A follower caused by the lead (a line under a word, a unit after a number, a label beside a mark) starts when the lead reaches its landed point (its 90% time in [curves.md](curves.md)), so it lands 2 to 4 frames after the lead. Starting it with the lead makes the two compete; starting it after the lead's tween fully ends leaves a dead gap while the lead is just settling.

When the parts are spoken one by one, the words set the order and spacing and no stagger is needed: each part lands on its own word ([speech.md](speech.md)). When they are not, order them by importance, not by position on screen: a top-to-bottom cascade of parts not spoken in that order tells the viewer the order matters when it does not.

## Offsets in frames

Offsets live on a 30 fps grid: think in frames, not milliseconds.

- 1 frame (33 ms) between starts: too short to read as order. The parts look simultaneous but smeared, as if one were lagging by mistake. UI stagger values of 30 to 50 ms land here and do not transfer.
- 2 to 3 frames: a single move with a direction of travel through the group. The range for parts that form one statement.
- 4 to 6 frames: a sequence of separate arrivals, for parts that are each their own beat.
- Beyond that the parts are separate events and should be tied to words.

GSAP's stagger writes these offsets (the seek-safe forms are in /skills/hyperframes-pages/SKILL.md). The whole group completes within the guide's group limit, which caps the offset times the number of followers: 6 parts at a 2-frame offset puts the last start 10 frames after the first, already a third of a second. With many parts, shrink the offset, group the parts into two or three tiers that move together, or tie them to words.

## Shared role, shared motion

Parts with one role share duration, ease, distance and direction. A single part that moves differently reads as a mistake unless it is the one being singled out, and then the difference must be large enough to read as intended: a different direction, a clearly longer settle, or arriving on its own word.

## Size, weight and duration

For the same gentleness, large things take longer and travel less than small things. Scale 0.95 on a 900 px block moves its edges about 22 px, on a 100 px word under 3 px. So:

- A large block or full-width element needs a pre-scale closer to 1 and a shorter travel than a small mark, and a duration toward the long end of the range.
- A small mark can start further from its final state and move faster, and only small, light marks take visible overshoot.
- Scaling from much below about 0.9 reads as a zoom, not an arrival; reserve it for marks small enough that the zoom is the point.

When the group mixes sizes, the larger parts set the tempo and the smaller ones fit inside it.

## Direction

Direction carries meaning the viewer reads without noticing, so give it one:

- From the edge or thing the element is anchored to: a label comes out from the mark it labels, a line grows from the word it underlines.
- Up for more and down for less: a rising value enters or shifts upward, a falling one shifts down. The same element moving the other way contradicts what the speaker says.
- Continuing the short's established direction, which the viewer's eye already expects.

Related elements in one moment share a direction. Two parts entering from opposite sides read as a collision unless meeting is what they mean.

## Containers and content

A container (a shape, a band, a frame around something) is only there for what it holds, and the guide's rule is that it never runs ahead of its content. Two mechanics follow:

- The container's growth can be the content's entrance: the box reveals what is already inside it as it grows, so there is never an empty box on screen. When the container arrives as an object first, the content follows within 2 to 3 frames of the container's landed point, not after its whole settle.
- Content fades in after its container has room and fades out before the container shrinks. Content still visible while its container shrinks gets clipped or overflows; content appearing while its container still grows pops.

## Only what changes moves

When an element changes state, the parts that stay the same stay still. 1,299 to 1,305 keeps "1," fixed and moves only the digits that change; "save" to "saved" keeps the shared letters fixed. Moving everything tells the viewer the whole thing changed, and the eye has to re-read it.

When a change makes something wider or narrower, its neighbours glide to their new place on the same curve and duration as the change instead of jumping; widths are known in advance from the font metrics, so the neighbour's x is computable without measuring in script.

## Leaving together

A group exits as one: the parts leave together, on one curve, or the lead leaves last. Replaying the entrance stagger in reverse makes the exit as long and as attention-grabbing as the arrival, which the guide's shorter exit rules out. A group that arrived with a stagger can leave with none.
