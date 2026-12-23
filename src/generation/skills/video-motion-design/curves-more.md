# Rarer curves: anticipation, springs, custom curves, steps, curved paths

Open this before using any of them. The core eases, landing and exit timing, velocity, stills and strobing are in [curves.md](curves.md); every figure here was measured the same way, and the custom curves were rendered through the production renderer to confirm they pass the check and land where computed.

## Contents
- Anticipation
- Springs and physical motion
- Custom curves
- Held states: steps
- Curved paths

## Anticipation

Anticipation (a small move against the direction before the main move) tells the viewer a move is coming. On video it costs more than it does in UI because the time is real: back.in(1.4) moves backwards for the first 58% of its duration, reaching -7% at 0.39, and only then leaves. That is a long, visible wind-up. Use it when the departure is itself the event the speaker is making (something dismissed, thrown out, rejected on a word), and time the reversal point, not the tween start, to that word. Anticipation on an entrance is impossible (there is nothing to pull back) and on a hand-over it delays the moment the viewer is waiting for.

| back.in( ) | 1.0 | 1.2 | 1.4 | 1.7 | 2.0 |
| --- | --- | --- | --- | --- | --- |
| Pull-back | 3.7% at 0.33 | 5.3% at 0.36 | 7.1% at 0.39 | 10% at 0.42 | 13% at 0.44 |

## Springs and physical motion

A real spring released towards its target starts at rest, accelerates, and then settles, with or without passing the target depending on its damping. That shape is not in core, and it differs from back.out in one way that shows on video: back.out starts at 4.4x the average speed, so its first frame jumps, while a spring starts at zero speed and its first frame is soft. The ease below is a damped spring normalised to the tween, settling to within 0.1% at the end:

```js
const spring = zeta => {
  const w = 6.9 / zeta, wd = w * Math.sqrt(1 - zeta * zeta);
  return p => p >= 1 ? 1 : 1 - Math.exp(-zeta * w * p) * (Math.cos(wd * p) + zeta * w / wd * Math.sin(wd * p));
};
/* tl.to(el, {y: 0, duration: 0.6, ease: spring(0.8)}, t) */
```

zeta is the damping ratio and must stay below 1 in this form. Measured:

| zeta | Overshoot | Peak at | Half-way at | 90% at | Busiest frame, 9-frame tween |
| --- | --- | --- | --- | --- | --- |
| 0.6 | 9.5% | 0.34 | 0.12 | 0.20 | 0.49 |
| 0.7 | 4.6% | 0.45 | 0.14 | 0.27 | 0.44 |
| 0.8 | 1.5% | 0.61 | 0.17 | 0.35 | 0.38 |
| 0.9 | 0.2% (invisible) | 0.94 | 0.21 | 0.44 | 0.32 |

At zeta 0.9 it is a spring with no visible bounce: it lands like power3.out (90% at 0.44) but without power3.out's first-frame jump (0.32 of the travel in the busiest frame of a 9-frame tween against 0.38). That is the property UI motion people mean by "a spring with no bounce", and it is the one curve here that arrives decisively and still looks smooth at a low frame count. zeta 0.7 is the most a large element can take; lower reads as wobble for the same reasons as back.out.

Other physical shapes, all in core:
- Gravity is constant acceleration: power1.in is exactly a fall from rest, power1.out exactly a throw upward slowing to its apex. A throw then a fall, chained, is continuous at the apex because both have zero speed there.
- Friction on a sliding object is close to expo.out or power4.out: fast, then a long coast.
- A heavy object pushed from rest is power2.inOut or power3.inOut: slow to start because it has inertia.

These are useful as reasoning, not as decoration: match the physics to what the element is. A number, a line or a word has no weight in the world, so the curve's physics is a choice of character, and the short should make it once.

## Custom curves

Any function from progress (0 to 1) to value is a valid ease, and it is seek-safe as long as it is pure: same input, same output, no state. That is different from function-valued tween vars (a property set to a function), which the guide forbids because each worker resolves them separately. An ease function is called with the progress at every frame and gives the same answer in every worker.

Two curves that core lacks are worth having:
- A soft start with a long settle, the shape of cubic-bezier(0.2, 0, 0, 1): zero speed at the start, half-way at 0.20, landed (90%) at 0.54, like power2.out in timing but with no first-frame jump (busiest frame 0.35 of the travel on a 9-frame tween). Good for large elements arriving where power2.out would smear the first frame.
- The spring above.

A CSS-style cubic-bezier as a GSAP ease, in plain script (bisection on x, 30 steps, exact to well under a pixel):

```js
const bez = (a, b, t) => ((1 + 3 * a - 3 * b) * t + 3 * b - 6 * a) * t * t + 3 * a * t;
const cubic = (x1, y1, x2, y2) => p => {
  let lo = 0, hi = 1, t = p;
  for (let i = 0; i < 30; i++) { if (bez(x1, x2, t) < p) lo = t; else hi = t; t = (lo + hi) / 2; }
  return bez(y1, y2, t);
};
/* tl.to(el, {x: 0, duration: 0.5, ease: cubic(0.2, 0, 0, 1)}, t) */
```

x1 and x2 must stay within 0 to 1; y1 and y2 may go outside to make overshoot (y2 above 1) or anticipation (y1 below 0).

Before using any custom curve, compute its 90% point and its busiest-frame share with code execution (sample p at 1/1000 steps) instead of guessing; the landing formula and the strobing check in curves.md need both.

## Held states: steps

steps(n) jumps between n + 1 held values, 0, 1/n, ..., 1, each for 1 / (n + 1) of the duration, so it reaches the final value at n / (n + 1) of the duration, not at the end: steps(4) is complete at 0.8. Schedule from that point. A step shorter than 2 frames is not seen as a state, only as flicker, so n + 1 can be at most duration x 15.

## Curved paths

How to bend a path in core is in /skills/hyperframes-pages/shapes-and-paths.md (Changing a shape). A path that leaves along one axis and arrives along the other feels thrown; a straight diagonal feels mechanical. Keep the bend small on text, which the eye tries to read along the way.
