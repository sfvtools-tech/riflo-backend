# Motion curves at 30 fps

Every figure here was measured from GSAP 3.15's own ease functions. Fractions are of the tween's duration. Anticipation, springs, custom beziers, steps and curved paths are in [curves-more.md](curves-more.md); open it only before using one.

## Contents
- What a curve is for
- The core eases and how each feels
- Scheduling a landing
- Timing an exit
- Overshoot
- Velocity across chained tweens
- How a curve reads in stills
- Strobing

## What a curve is for

A curve decides two things the viewer feels without naming: when the element looks arrived, and how hard it moves on its busiest frame. Duration alone says neither. A 0.5 s expo.out looks landed at 0.17 s and then creeps; a 0.5 s sine.out is still visibly moving at 0.35 s. So pick the curve from the character of the move, then set the duration from when it must look arrived, never the other way round.

The character comes from the speaker and the short, not from the element. One curve family for all arrivals in a short is what makes the motion feel authored; the size and weight of each element then adjust duration and travel inside that family.

## The core eases and how each feels

GSAP core ships power0-4 (power1 = quad, power2 = cubic, power3 = quart, power4 = quint), sine, expo, circ, back, elastic, bounce and steps, each as .in, .out and .inOut. Plugins such as CustomEase are not loaded; curves-more.md covers that gap.

| Ease | Feels like | Start speed vs average | Half-way at | 90% (looks landed) at | 97% at |
| --- | --- | --- | --- | --- | --- |
| sine.out | gentle, almost even; still moving late | 1.6x | 0.33 | 0.71 | 0.84 |
| power1.out | plain deceleration | 2x | 0.29 | 0.68 | 0.83 |
| power2.out | confident arrival, short settle | 3x | 0.21 | 0.54 | 0.69 |
| power3.out | firm, decisive | 4x | 0.16 | 0.44 | 0.58 |
| power4.out | snaps in, long quiet settle | 5x | 0.13 | 0.37 | 0.50 |
| expo.out | near-instant arrival, then drift | 6.9x | 0.10 | 0.33 | 0.47 |
| back.out(1.4) | arrives, passes, settles back | 4.4x | 0.14 | 0.33 (passes 100% at 0.42, peaks 7% over at 0.61) | - |
| power2.inOut | lifts off, travels, sets down | 0 | 0.50 | 0.71 | 0.80 |
| power3.inOut | same, more deliberate | 0 | 0.50 | 0.67 | 0.75 |
| sine.inOut | soft both ends, nearly even middle | 0 | 0.50 | 0.80 | 0.89 |
| power1.in | constant acceleration, a fall | 0 | 0.71 | 0.95 | 0.98 |
| power2.in | leaving with intent | 0 | 0.79 | 0.97 | 0.99 |
| power3.in | holds, then goes | 0 | 0.84 | 0.97 | 0.99 |

What the shapes mean on screen:
- Out eases say the thing was thrown at its place and caught. The harder the out, the more the move is about arriving and the less about travelling; the travel becomes one or two smeared frames.
- inOut eases say the thing was carried from one place to another. They suit an element that is already on screen and moves to a new state, because it was at rest and comes to rest. As an entrance from nothing they look hesitant: the first frames barely move, so the element seems to appear and then decide to travel.
- In eases say the thing is leaving under its own power. They suit exits because the last frames, the fastest, happen as it disappears.
- circ.out starts at an extreme speed (its first frame covers almost half the travel on a 9-frame tween), so it reads as a jump cut followed by a slide. Use it only if that is the intent.
- elastic oscillates several times; the guide rules it out, and the reasons are below under Overshoot.
- bounce.out imitates a dropped object hitting a floor, with three impacts. On anything but a literal drop it reads as a cartoon.

The figure most UI motion libraries call "smooth out", cubic-bezier(0.22, 1, 0.36, 1), lands at 0.37 of its duration and starts at 4.6x: within a frame of power4.out, so power4.out is that curve here.

## Scheduling a landing

The meaningful state must look complete on the word, not merely be complete. The eye reads a move as done once about 90% of the travel is covered, so:

start = word start - (90% fraction x duration) - 1/30 s

Example: 0.45 s on power3.out landing on a word at 12.40 s: 0.44 x 0.45 = 0.20 s, so start at 12.40 - 0.20 - 0.03 = 12.17 s. The tween keeps settling until 12.62 s. That tail is invisible and does not count against the hold, but nothing else may tween the same property of that element until it ends.

The harder the ease, the earlier the look of arrival and the more of the tween is slow settle. A hard ease with a long duration gives a quick arrival and a long quiet tail, which is how a large element can arrive crisply without its settle feeling cut short. A soft ease with a short duration gives a move that is visibly moving almost to the end.

Opacity on the same curve as a travel finishes visibly early on hard out eases, which is usually right: the element is solid while it is still settling. On inOut eases opacity lags the travel; give opacity its own shorter tween so the element is not ghosted mid-move.

## Timing an exit

An in ease does almost nothing at first: power2.in has moved 10% of the way only at 46% of its duration, and power3.in at 56%. Time the point where the exit visibly starts to the pause or the cut, not the tween start.

Example: a 0.3 s power2.in exit meant to start visibly in a pause at 20.00 s begins at 20.00 - 0.45 x 0.3 = 19.87 s and is gone by 20.17 s. On a cut, [cuts.md](cuts.md) applies instead: gone on the cut's frame, or a hard set.

An exit that should be gone by a moment (before the next element, before a cut) is timed from its other end: on power2.in the element is 90% of the way out at 0.97 of the duration, so the tween end is the time that matters.

## Overshoot

Overshoot (going past the target and settling back) tells the viewer the object has mass and was moving fast enough to need stopping. It earns its place on small, light marks arriving with energy: a dot, a short line, a single numeral. On a large block or a line of type the same percentage is many pixels, and a big thing that wobbles reads as unstable rather than lively. Measured peaks:

| back.out( ) | 1.0 | 1.2 | 1.4 | 1.7 | 2.0 | 2.5 |
| --- | --- | --- | --- | --- | --- | --- |
| Overshoot | 3.7% | 5.3% | 7.1% | 10% | 13% | 19% |

Turn the percentage into pixels before choosing: 7% of 60 px of travel is 4 px and reads as a settle; 7% of a 0.85 to 1 scale on a 900 px block moves each edge about 5 px and reads as a breath; 7% of 400 px is 28 px and reads as a mistake. An overshoot that is too small to see is free; one the eye can measure needs a reason. Overshoot belongs to arrivals only: an exit that overshoots looks like it changed its mind. Elastic fails both tests at once: several visible swings on every element it touches, which is why the guide excludes it.

## Velocity across chained tweens

Two tweens on one property that follow each other meet at a joint. If the speed on each side of the joint differs, the eye sees a kink: a hitch, a sudden stop, or a jolt. The speed at either end of a tween is the multiplier below times distance / duration:

| Ease | Speed at start | Speed at end |
| --- | --- | --- |
| none | 1x | 1x |
| sine.out / sine.in | 1.57x / 0 | 0 / 1.57x |
| power1.out / power1.in | 2x / 0 | 0 / 2x |
| power2.out / power2.in | 3x / 0 | 0 / 3x |
| power3.out / power3.in | 4x / 0 | 0 / 4x |
| power4.out / power4.in | 5x / 0 | 0 / 5x |
| expo.out / expo.in | 6.9x / 0 | 0 / 6.9x |
| back.out(1.4) / back.in(1.4) | 4.4x / 0 | 0 / 4.4x |
| any inOut | 0 | 0 |

Rules that follow:
- Rest to rest is always continuous: an out ease ending, then any tween starting with zero speed (inOut, in, or a soft-start custom curve), joins without a kink. This is why a state change after a landing should use an inOut or a soft start, not another out ease: an out ease starting from rest jumps from 0 to several times the average speed in one frame.
- An in ease into a hold slams: the element is at peak speed on its last frame and stops dead. That is right only when it is meant as an impact.
- To continue a move without a hitch, match the speeds: a power2.in over 0.3 s and 100 px ends at 3 x 100 / 0.3 = 1000 px/s, so the next tween on power2.out must start at 1000 px/s: 3 x d / T = 1000, for example 200 px in 0.6 s.
- The same arithmetic links two different elements: an element leaving on an in ease and the next one entering in the same direction on an out ease of the same power read as one continuous push when distance / duration is equal on both. See [transitions.md](transitions.md).

## How a curve reads in stills

A still taken at a fraction of the duration shows the element at the eased progress for that fraction, not at that fraction of the travel. On hard out eases the travel is nearly all in the first few frames:

| Ease | Progress at 0.1 | at 0.2 | at 0.4 |
| --- | --- | --- | --- |
| sine.out | 0.16 | 0.31 | 0.59 |
| power2.out | 0.27 | 0.49 | 0.78 |
| power3.out | 0.34 | 0.59 | 0.87 |
| expo.out | 0.50 | 0.75 | 0.94 |
| back.out(1.4) | 0.38 | 0.67 | 0.99 |
| power2.inOut | 0.00 | 0.03 | 0.26 |

So a look "part way in" must be placed at the half-way time from the first table, not at 40%: at 40% of an expo.out entrance the element is 94% done and the still cannot show a wrong origin or a smear. On a 0.3 s expo.out tween the half-way point is frame 1; the only in-flight still is the first frame of the tween.

A still never shows speed. A frame where the element is 50% along can come from a crawl or a smear. Read speed from the table, not from the picture; read position, overlap and clipping from the picture.

## Strobing

There is no motion blur in a rendered frame, so the eye joins two consecutive frames into motion only if the jump between them is small. The largest jump is the travel times the share covered in the busiest frame:

| Ease | 6 frames (0.2 s) | 9 frames (0.3 s) | 15 frames (0.5 s) |
| --- | --- | --- | --- |
| sine.out | 0.26 | 0.17 | 0.10 |
| power2.out, power2.in | 0.42 | 0.30 | 0.19 |
| power3.out, power3.in | 0.52 | 0.38 | 0.24 |
| power2.inOut | 0.35 | 0.30 | 0.19 |
| power3.inOut | 0.40 | 0.38 | 0.24 |
| power4.out | 0.60 | 0.45 | 0.29 |
| back.out(1.4) | 0.58 | 0.42 | 0.27 |
| expo.out | 0.68 | 0.53 | 0.37 |

Over about 100 px in one frame the eye sees separate copies instead of motion.

Example: 400 px on expo.out over 0.3 s: 400 x 0.53 = 212 px in the first frame. Strobes. The same 400 px on power2.out over 0.5 s: 400 x 0.19 = 76 px. Reads as motion. 160 px on expo.out over 0.3 s: 85 px, close to the limit; a few px of blur during the first frames, cleared by the landing, hides it.

The busiest frame is the first for an out ease, the last for an in ease (exits) and the middle for inOut. Scale tweens count too: use the distance the element's outer edge travels.
