Research-backed reference for short-video visual effects. Code constants cite its sections; skills hold only the judgement parts.

# VFX rulebook for auto-edited talking-head shorts (1080x1920, 30 fps)

**Sources.** Reports in `vfx/research/`:
- [M] `measure.md` (frame-by-frame measurements of the Orion and AI Fire pairs)
- [SK] `skills.md` (skill files in `vfx/skills/`)
- [Z] `zoom.md`, [TR] `transitions.md`, [TX] `text.md`, [L] `layout.md`, [P] `pacing.md`
- [CF] `codex-forums-report.md`, [CM] `codex-motion-report.md` (both present)

Anything marked **J** is judgement. Where a measurement and advice disagree, the measurement wins and the conflict is stated. No number here was tested on viewers; varg itself says so [SK].

**Code facts checked** (`src/generation/video.ts`):
- The punch-in is `crop=iw/1.12:ih/1.12`, centred on the frame, not on the face.
- The output is `scale…force_original_aspect_ratio=decrease` + `pad`, so a 16:9 source becomes a letterboxed band.
- Captions are sharp-rendered PNGs composited with `overlay`. That same path can carry any static text or card PNG now.
- `sfx.ts` already synthesises pop, whoosh, whoosh_out, tick, hit, ping, riser, shimmer, boom, ding and tick_train.

## 0. Why the 1.12x punch read as a glitch (fix these first)
1. **Bare cut.** None of the 7 pro talking-head pairs changes zoom on a bare cut. Every zoom change hides inside a whip, a card or an eased move [M, H/M confidence]. Skill authors say the opposite: a hard 1-frame cut to 1.18–1.30 [SK add-zooms, Z scarlet]. **Measurement wins.** We do not cut straight between zoom levels on a bare jump cut.
2. **Too small.** 1.12 is above the "hide a cut" level (1.075–1.10) and below the "emphasis" level (1.18–1.30) [SK, Z].
3. **Centred on the frame.** Changing scale around the frame centre makes the face slide sideways and up [Z].
4. **Letterbox.** On a 16:9 source the face is about 1/3 of its size after a full-height crop, so any zoom is small on screen [L].

**Rule zero (ffmpeg, cheap; needs a face detector, or the centre as fallback):**
- One speaker, source wider than 9:16: crop to full height, `cw = ih·9/16`, `x = clamp(faceX − cw/2, 0, iw − cw)`. Use one static crop per clip, at the median face position [L].
- Screen recording, slides or a wide two-shot: blurred fill [L].
- Every zoom below is anchored on the face: eyes at y ≈ 0.40 of the output height (no face found: cx 0.5, cy 0.42) [Z, M face y 0.40–0.48]. Use the translation `b = q − s·p` (p = eyes in the source, q = target position) [CF].

## Shared maths
- `u = clamp((f − f0)/D, 0, 1)` with f in frames. `outCubic(u) = 1−(1−u)³`, `inCubic(u) = u³`, `inOutCubic`, `smooth(u) = 3u²−2u³` (≈ After Effects Easy Ease [CM]).
- Interpolate zoom in log space: `s = s0·(s1/s0)^E(u)` [SK varg].
- Source quality cap: `srcFit = max(1080/cropW, 1920/cropH)`, `maxLevel = min(1.35, 1.25/srcFit)` [Z, J]. If an effect would need `s > maxLevel`, skip it [CM].
- Overshoot: none was measured anywhere [M]. Energy comes from blur, glow and flicker. **Default: no bounce on video, and at most 4% on text.**

---

## 1. Punch-in / zoom cut
**What and when.** A step change in shot size on an emphasised phrase: a key claim, number, reveal, question or punchline, or the plan's `punchIn`.

**Overdone when:**
- it lands on every sentence;
- it follows a strict wide/tight/wide alternation (this "exposes the automation" [SK imMamdouh]);
- the level sits between 1.00 and 1.10;
- it lands off the beat;
- the ramp back out is slow;
- it is stacked with a whip, shake and flash at once [Z].

**Parameters:**

| Param | Range | Default | Source |
|---|---|---|---|
| Emphasis level | 1.18–1.30 | **1.20** (1.25 if the face is under 30% of frame width) | SK, Z, EditBuddy; 1.25 is J |
| Strongest line of the clip | 1.30–1.35 | 1.30, only if ≤ maxLevel | SK, CF, CM |
| Entry | hard 1 frame [SK] vs eased; [M] shows eased or hidden only | **6 frames, outCubic** | M (AI Fire eased moves of 6–10 frames), SK frame-pilot lean-in 0.18 s ≈ 5 frames, EditBuddy 8 frames |
| Lead | 0–3 frames before the onset | start 2 frames before the stressed word, so the zoom peaks on it | Z, J |
| Hold | 0.3 s on one word up to the whole phrase | through the phrase | SK, Z |
| Exit | 1-frame snap [M s05], never a slow ramp [Z] | **snap to 1.0 at the next render join or phrase boundary** | M, Z |

**Maths.** `s(f) = 1·(1.20)^outCubic((f − (f_on − 2))/6)`. x and y follow the same `u` toward the face-anchored target.

**Triggers.**
- Phrases with `punchIn`, or with score ≥ 3 (§ scheduling).
- Return out at the end of the thought, never mid-word.
- Phrases close together share the tight framing [Z].

**Density.**
- At most 3 emphasis punches per minute [Z EditBuddy, SK].
- At least 1.5 s apart [SK trial-reels].
- None in the first 0.6 s.
- A new scene opens at 1.0 [SK vlog-pacing].
- Hold 3 s after returning from a card before the next punch [Z].

**Jump cuts with no emphasis:** leave the zoom unchanged. Use the J/L cut, or a whip if the style allows it (§3). **Delete the automatic 1.0↔1.12 alternation.** That replaces the earlier choice of using 1.10 to hide jump cuts: [M] says pros never do that on a bare cut.

**Build.** ffmpeg now. Per segment, use `crop` with expressions for w, h, x and y evaluated per frame, then `scale=1080:1920`. A hard or eased step is safe. Integer crop rounding over a 6-frame move is invisible (J). Cost about 0 (the filter already exists).

## 2. Slow push-in (and the opening zoom-out)
**What and when.** A continuous, barely noticed zoom while the speaker talks. Measured running through cuts and whips at 1.0–1.8 %/s, linear [M]. Use it for a sustained thought or a stakes or reflective line.

**Overdone when:**
- it restarts on every phrase;
- it moves fast enough to notice;
- it is eased in and out on every short segment (reads "machine-made" [SK HF]).

**Parameters.**
- Rate 1.0–1.8 %/s; **default 1.5 %/s** [M; Z gives 1.5 %/s].
- Cap 1.08 total over 4–7 s [Z scarlet, CF], 1.12 at most [CM].
- **Linear, as measured** [M]. Vashi says the eased version feels organic [Z]; the measurement wins. Use a `smooth` ramp only on a visible start or stop.
- Exponential form, so the growth per second stays constant: `s(t) = s0·exp(k·t)`, `k = ln(1.015)` per second [CM].
- Reset to the base level only under a whip, a card or a layout change, never on a bare cut [M].

**Opening zoom-out (optional hook move).**
- Measured 1.35 → 1.00 over 12 frames, outCubic [M H].
- Default: `s0 = min(1.35, maxLevel)` → 1.0 over 12 frames, starting on frame 0.
- This conflicts with [P]'s "no zoom on frame 0". The measurement wins, but put it on the look-test list.

**Triggers.**
- Runs of one framing that last ≥ 4 s with no punch scheduled.
- At most 1–2 per short [Z].
- Never during a punch.

**Build.**
- ffmpeg `crop` and `zoompan` move in whole pixels, which makes slow moves judder [Z trac #4298].
- Option A: upscale 2× before a per-frame `crop`, then downscale. About 2–3× render cost; test it.
- Option B: wait for the overlay renderer (sub-pixel transforms).
- **Defer until A passes a look test.**

## 3. Whip / blur transition
**What and when.** A fast directional smear that hides a cut and a zoom or layout change.
- **Use it:** face ↔ card or B-roll, a section or topic change, and (hype style only) a jump cut between thoughts.
- **Not for:** two phrases inside one thought; calm content [TR Rule A, CF].
- Billboard whips about every 1.5 s [M], so frequency depends on the style.

**Parameters:**

| Param | Range | Default | Source |
|---|---|---|---|
| Length | 4–12 frames | **6 frames**: 4 before the cut, 2 after | M (6 typical) |
| Blur profile (share of the peak per frame) | measured 90/141/180/291 → cut → 195/123 px | `[.31,.48,.62,1 │ .67,.42]` | M |
| Peak blur | TR 115 px; M 291 px horizontal, ≥360 px vertical | **280 px** (≈0.26·W) | M wins over TR; size it in the look test |
| Direction | vertical [TR, M layercut/spiral] or horizontal [M billboard] | vertical, flipping each time | M, TR J |
| Zoom change across the cut | 1–12% | **±6%, alternating in and out** | M |
| Ramp into the whip (optional) | — | 1.10 → 1.23 over 18 frames, inCubic | M |
| Bounce after landing | 12–31 px decaying over 5 frames | off by default (L–M confidence) | M |

**Maths.**
- Displacement: outgoing `d = D·inCubic(u)`, incoming `d = −D·(1−outCubic(u))` [CF].
- Blur at frame i = `profile[i]·R`, with the cut at the fastest frame and the incoming shot sharp at once [M, SK HF].

**Triggers.**
- `boundary: section|card` on a cut. Hype energy also allows jump cuts.
- At least 1.5 s apart in hype [M]; otherwise at most 1 per 4 s [TR J].

**Build.**
- ffmpeg now (tested in [TR]): `xfade=slideup:duration=0.2` plus one `dblur` per blur level, each gated with `enable` on its frames.
- Cost about 0.15 s per whip at 720p.
- Captions stay outside the whip layer [SK varg].

## 4. Shake / impact
**What and when.** A short decaying jolt on an impact word.
- No sustained shake in any example [M H]; Creative COW rejects it for calm content [CF].
- **Measured alternative:** an impact punch of +3% scale in 2–3 frames, held 1.4 s, snapped back in 1 frame [M s05, M confidence].
- **Overdone when:** it lasts longer than about 0.3 s, it is used on teaching or sad content, it lands on every keyword, or it is combined with a punch-in [SK Rejwan].

**Parameters.**
- Impact punch (default): `s = 1.03^outCubic(f/2)` on top of the current framing, held to the end of the phrase.
- Shake (opt-in, energy = high): `dx = A·e^(−τ/0.12)·sin(2π·12τ)`, `dy = 0.5A·e^(−τ/0.12)·sin(2π·9τ + 1.3)`.
  - A = 9–12 px (TR 9 px, J; measured post-whip bounce 12–31 px, M; codex 4–8 px, CF).
  - **Default A = 10 px**. It falls under 1 px after 8 frames.
  - No rotation, no `random()`.
  - Overscan `1 + 2.2A/W` [TR].

**Triggers.**
- `impact: true` from the plan (at most 2 per clip), or a payoff phrase.
- At least 8 s apart [TR].
- Never within 10 frames of a whip or flash.

**Build.** ffmpeg now: `crop` x and y expressions (tested [TR]). Cost about 0.4 s per second of video.

## 5. Speed ramp
**What and when.** Changing playback speed inside a shot. **Never on a speaking face**: it breaks lip sync or pitch [TR, CF]. Use it only on action B-roll.
- Measured alternative: billboard plays the whole clip at a constant 1.16× [M].
- Riflo's tightening already does this job.

**Parameters.** On B-roll only: a 6–12 frame `smooth` change of speed [CF J].

**Trigger.** None in v1. **Build:** skip. `minterpolate` costs 6.8 s per 1 s of video [TR].

## 6. Keyword / emphasis text (not used: replaced by accent captions)
Historical research only. The implemented captionStyle selects line, accent or box; emphasis stays inside the caption, with no separate keyword overlay.
- Orion uses one per phrase [TX], but that is a maximal style.
- **Overdone when:** it repeats the caption verbatim on every phrase, uses function words, uses the same word twice, bounces, or uses the same fade-up on everything [TX HF].

**Parameters:**

| Param | Default | Source |
|---|---|---|
| Size | font = min(250 px, the size that fits 0.9·1080 wide); about 12–13% of height | M billboard, TX eclipse |
| Position | centre y ≈ 0.16–0.22·H (≥ 288 px), above the head | TX |
| Entry | **4 frames, outExpo**: slide 200 px with blur, or scale 0.85→1 | M (3–5 frame entries, slide with blur and glow); codex 95→105→100 [CF] rejected because M measured no overshoot |
| Optional neon flicker | opacity 1→0.4→1 on 3 frames within 0.4 s after landing | M billboard |
| Hold | to the end of the phrase, min 0.4 s; landed text stays still | TX |
| Exit | 3 frames inCubic (about 45% of the entrance), or ride a whip | TX HF |

**Maths.** `y(f) = y1 + 200·(1 − outExpo(f/4))`; `blur = 12·(1−f/4)` px; `α = outCubic(f/2)`.

**Triggers.**
- The keyword of phrases with score ≥ 2.
- At most 1 per 4 s (J; [P] says overlays at most 1 per 5 s).
- Not on the same phrase as a stat card.

**Build.** Now, through the existing sharp-PNG + `overlay` path. Overlay y and alpha take per-frame expressions; for the blur, pre-render 2 blurred PNG variants for the first frames. Cost: low.

## 7. Title / hook card
Removed — rejected by the user; do not rebuild

## 8. Labels / lower thirds
**What and when.** A name or role, at most once per clip, only when the plan has one. Otherwise skip.

**Parameters.**
- Name 91 px with a 29 px kicker, x ≥ 120, y 1000–1248, on the side away from the face.
- Entry: 13 frames, back.out(1.5) from 40 px below, with an overshoot of about 3 px (allowed: it is position, not opacity).
- Hold 3–6 s, long enough to read twice.
- Exit: 9 frames, inCubic.
- All from [TX] and [CF].
- Simpler measured alternative: Orion plates fade over about 6 frames [M TX].

**Build.** Overlay renderer, or a PNG with an overlay y expression (cheap). **Defer:** no name field yet.

## 9. Stat / number cards
**What and when.** Only when the transcript contains a numeral or number word that carries the point. Not for incidental numbers (J).

**Parameters.**
- Number at 15–20% of height (290–380 px), centred at y ≈ 0.30–0.40·H [TX].
- Entry: 10 frames outCubic, rising 140 px and growing 8% [M explainer].
- Count-up over 15–24 frames, outCubic [TX J; M layercut rolls over about 20 frames].
- Landing pulse: scale 1.06 over 5 frames [TX HF].
- Hold to the end of the phrase, 1.4–3.5 s; the audio continues underneath [M].
- Exit: 8–10 frames.

**Triggers.**
- At least 3 s into the clip.
- At most 1 per 10 s for full cards; 1 per 5 s for a small chip [P].
- Not on two phrases in a row.

**Build.**
- Static card: PNG overlay now.
- Count-up: N pre-rendered PNGs (one per frame, about 20) via `overlay` with `enable`, cheap. Otherwise the overlay renderer.

## 10. Text behind the speaker
**What and when.** A big word partly covered by the head, reading best at 30–55% coverage [TX HF].

**Build.** Needs a person matte. CPU cost is about 7.5 min per 30 s clip, and it drops mic arms and flickers [TX]. **Skip in v1.** A big word above the head (§6) gives about 80% of the effect (J).

## 11. B-roll / cutaway
**What and when.** Show the thing being talked about. Never unrelated stock [CF].
- Not in the first 3–4 s, not on the call to action, not on emotional beats [L chatcut, Opus].
- Riflo has no library, so a "cutaway" here means a full-screen card (§9) or a screenshot the creator supplies [L].

**Parameters.**
- 2–4 s each [L].
- Total covered ≤ 50% of the clip [L Opus].
- May start 0.5 s before the noun is said [L].
- Enter and leave with a whip (§3) [M].

**Build.** Concat or overlay plus a whip in ffmpeg. **Defer** until assets exist.

## 12. Split / PiP layouts
**What and when.**
- Split (content above, speaker below) for a 16:9 image or chart.
- Circle speaker for a text, list or comparison card.
- Use them only when there is content to show [L, CF]. No corner PiP in vertical video [L].

**Parameters (measured from AI Fire, at 1080x1920) [L]:**
- Split card: x60 y236 w960 h528, radius 24.
- Speaker panel: x32 y1090 w1016 h796, radius 24.
- Caption sits in the seam at y ≈ 990.
- Circle: diameter 316, centre (540, 1410), 5 px ring.
- Transition: the speaker frame changes shape in 9 frames (outCubic). Content follows 5 frames later with an 11-frame fade and a 6% scale. On exit, content leaves first.
- No whip or flash on a layout change.
- Hold 2–6 s (target 4), at least 2 s between switches. Punch-ins only in the full layout.

**Build.** The overlay renderer for the shape morph. A hard-cut version of the static layout is possible in ffmpeg (`crop`, `scale`, `geq` rounded mask, `overlay`), at medium cost. **Defer.**

## 13. Glitch / light leak / flash
**Glitch.** Eclipse uses 3 frames of glitch smear plus 2–3 frames of blur-in [M].
- On a plain talking head it reads as a broken encode, which is the same complaint as the punch [TR].
- **Only as a style option, on whip peak frames:** `rgbashift=rh=-6:bh=6` (±0.5–1% of W) for 2 frames.

**Light leak.** No reference clip uses one. It needs licensed assets [TR]. **Skip.**

**White flash.**
- 1 frame at 100%, then a 6-frame fade [TR].
- Only on a section reveal.
- At most 2 per clip, at least 5 s apart, never more than 3 flashes per second (WCAG).
- Build: `fade=t=in:color=white:d=0.2` on the incoming segment, cost about 0.
- Never together with a glitch (the white hides it).

---

## Scheduling algorithm
Inputs:
- word timings in output time;
- plan phrases `{from, to, keyword, punchIn, impact?}`;
- cuts `{t, boundary?}`;
- render joins;
- clip `energy`.

Speed sets the style: words per second > 3.2 → hype, < 2.4 → calm [P J].

```
STYLE = {calm:{minGap:1.5,maxGap:5,frames10:2}, standard:{1.2,3.5,3}, hype:{0.8,2.5,5}}   # P
for p in phrases:
  t = words[p.from].start - 2/30                     # land the zoom on the onset
  p.score = 5*p.punchIn + 4*payoff(p) + 3*(question|turn) + 2*(number|list|newIdea) + 1*nearJoin(p)
events = [(opening_zoomout@0 if style!=calm)]
framing='base'; last={}                               # last time per kind
for p in phrases by time:
  if t<0.6 or t>dur-0.8: continue
  # 1 framing
  if p.score>=3 and framing=='base' and t-last.frame>=max(S.minGap,1.5)
     and punchesPerMin(t)<3 and level(p)<=maxLevel:
       emit(punch, p, level = p.isStrongest ? 1.30 : 1.20); framing='tight'
  elif framing=='tight' and (thoughtEnds(p) or p.newIdea): emit(unpunch@phraseStart|join); framing='base'
  # 2 transitions at cuts
  for c in cuts in p: if c.boundary in {section,card} or (style==hype and c.t-last.whip>=1.5):
       if c.t-last.whip>=(style==hype?1.5:4): emit(whip, c, zoomDelta=±6% alternating)
  # 3 text / cards (one per beat)
  if number(p) and t>=3 and t-last.card>=10: emit(stat_card, p)
  elif p.score>=2 and t-last.kw>=4 and t-last.card>=2: emit(keyword_big, p)
  # 4 impact
  if (p.impact or payoff(p)) and energy=='high' and t-last.impact>=8 and count(impact)<2:
       emit(impact_punch, p)
# 5 fill dead zones
for gaps between framing events > S.maxGap: add push_in over the gap (rate 1.5%/s, cap 1.08)
                                            else a punch at the best phrase inside it
# 6 conflict pass
drop events so that: <=2 events within any 10 frames (framing + one overlay);
  never whip+flash+shake within 10 frames (drop shake, then flash, then whip);
  new scenes (cards, B-roll, layout) <= 3 per 10 s (Lang); nothing new in the last 0.8 s;
  never same overlay kind twice in a row; punch never inside non-full layout or card.
```

## Build order (biggest visible gain first, cheapest first)
1. **Reframe to full height on the face, and drop the letterbox** (ffmpeg crop; a face detector or the centre). It fixes the root of "barely visible". Cost: 1 day, plus a detector dependency.
2. **Replace the punch-in:** face-anchored 1.20, eased over 6 frames, on scored phrases only. Delete the 1.12 alternation. ffmpeg, about half a day.
3. **Big keyword** through the existing PNG overlay path. Plus SFX pops. About 1 day.
4. **Whip** at section and card boundaries (ffmpeg, already prototyped). About 1 day.
5. **Stat card** (PNG, count-up frames). About 1 day.
6. **Impact punch / shake and flash** (ffmpeg expressions). About half a day.
7. **Push-in** (after the 2× upscale judder test) and the opening zoom-out.
8. **Overlay renderer** work: split/circle layouts, labels, animated cards.
9. **Skip:** text behind the speaker, light leaks, speed ramps.

## Sound pairing (all synthesised in `sfx.ts`)
- Punch-in: none by default. Hype style: a soft `tick` on the onset. Never a whoosh per zoom [P, Choppity].
- Push-in: none, or a quiet `riser` under a stakes line only.
- Opening zoom-out: `whoosh_out` peaking on the last zoom frame.
- Whip: `whoosh` with its peak on the cut frame.
- Impact punch / shake: `hit`, or `boom` on high energy, on frame 0 of the impact.
- Speed ramp: none (not built).
- Big keyword: `pop` on its landing frame.
- Label: `tick` on entry.
- Stat card: `tick_train` during the count, `ding` on landing.
- Text behind speaker: n/a.
- B-roll: `whoosh` via its whip.
- Split / PiP morph: a soft `whoosh_out` at about −6 dB.
- Flash: `shimmer`. Glitch: a short noise `tick`. Light leak: n/a.

Keep SFX at least 0.3 s apart, at most about 1 per 2 s, and ducked under the voice (J).

## Open questions for a look test
1. A hard 1-frame cut to 1.20 [SK] against a 6-frame outCubic ease [M]: which reads as intentional on our reframed footage? Test 1.20, 1.25 and 1.30.
2. Is "no zoom change on a bare jump cut" acceptable, or do the jumps show without the 1.10 hide? Compare a plain jump, a whip, and a J/L cut only.
3. Whip peak blur: 115 px [TR] against 280 px [M]; vertical against horizontal.
4. Opening zoom-out 1.35→1.0 against a static frame 0 [P].
5. Can a 2× upscale plus crop give a judder-free push-in, and at what render cost?
6. Big keyword on every scored phrase against 1 per 4 s: does it fight the caption accent?
7. Impact punch (+3%) against shake (10 px): does either read on a phone?
8. Do the 16:9 sources keep enough resolution for 1.30 after the 9:16 crop (`maxLevel`)?
