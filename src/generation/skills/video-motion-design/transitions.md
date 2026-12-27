# Transitions: hand-overs between graphics and back to the speaker

A hand-over, where one thing gives the viewer's eye to the next, decides whether a short with several graphics reads as one argument or as a run of separate inserts.

## Continuing subject or new subject

Decide first whether the next moment is about the same thing.

- Continuing subject: the next words develop, answer, count up from or contrast with what is on screen. The element carries into its next state and the viewer keeps tracking one object, the strongest link two moments can have.
- New subject: the speaker has moved on. The old element is visibly gone before the new one starts moving, so the eye is never asked to read two ideas at once. When both must be on screen briefly, they live in different screen areas.

Treating a continuing subject as a new one (exit then enter) breaks a thread the speaker is holding; treating a new subject as a continuation (morphing one idea into an unrelated one) implies a link the speaker did not make.

## Carrying an element into its next state

The element moves, resizes, recolours or changes what it shows, and stays the same object throughout.

- It was at rest and comes to rest, so the carry is an inOut or a soft-start curve: an out ease starting from rest jumps in its first frame (velocity table in [curves.md](curves.md)).
- Its new state is complete on the word that causes it, scheduled like a landing.
- Tween a wrapper for position and scale, so the element's own entrance tween stays untouched (the guide allows only one fromTo per property).
- Change one thing at a time on one element, or several on one curve as a single change. Two changes on one element with different timings read as a glitch. A chart moving between states takes about 1 s per stage, one change per stage.
- Keep what both states share and move or reshape it; clear the rest before the carry, and add or swap parts in its fastest frames (the middle of an inOut), never at its ends. A showcase morph runs about 12 frames.
- A colour or weight change that marks emphasis is quick (4 to 8 frames); a slow colour change reads as a fade, not a statement.

## Changing text or a value in place

The guide rules out two states crossfading in one spot, because every frame of the overlap shows both. So a change in place is sequenced, or separated in space:

- Sequenced: the old text leaves (4 to 6 frames, opacity with a small move and a little blur), and the new text enters on its word. No overlap. Both moves are small, sized as in SKILL.md (Sizes of a move).
- Separated in space: the old text moves out along one axis while the new one moves in along the same axis behind a mask, so at every frame each pixel shows one or the other; it reads as one push. Size the mask from the glyph band in /skills/video-visual-design/type-metrics.md (Marks on the glyphs); its build is in /skills/hyperframes-pages/text.md.
- Direction and the still shared part follow [choreography.md](choreography.md) (Direction: up for more, down for less; Only what changes moves).
- A count through intermediate values reads as the value being reached, which suits a number the speaker builds up to; a sequenced swap reads as the value being replaced, which suits a correction or a comparison. Either way the spoken value is complete on its word and the end of the count does not crawl (an out or inOut curve, never linear).
- Digits that change in place need one width per digit: which faces have it, and the fallback, are in /skills/video-visual-design/typography.md (Numerals and symbols).

## New subject: clearing before arriving

The new element starts moving only once the old one is visibly gone. With the old one exiting on an in ease, "visibly gone" is its 90% point ([curves.md](curves.md), Timing an exit), so the new tween starts no earlier than that.

The gap between the old one leaving and the new one arriving is part of the rhythm. Zero gap reads as a swap and ties the two ideas; a gap of plain speaker (half a second or more) separates them and gives the next one room to land.

## One push across two elements

When the old element leaves in one direction and the new one enters from the opposite side moving the same way, the two read as one continuous push if their speeds match at the joint. With the same power on both sides (power2.in out, power2.out in), the speeds match when distance divided by duration is the same for the exit and the entrance: a 120 px exit in 0.2 s pairs with a 180 px entrance in 0.3 s. Mismatched, the push hitches at the handover even though each half looks fine on its own.

The push implies the two things are in sequence (next, then, instead): use it only when the speech says so.

## Where the eye has to travel

The eye is usually on the face, the caption line or the spot the last element left, and the next element's focal point starts there (/skills/video-visual-design/frame.md). It needs about 6 frames to reach anything far from that, so an element that must appear elsewhere starts its move earlier and is still arriving when the eye gets there; one that lands in its first few frames has landed before the eye arrives.

## Handing back to the speaker

The speaker is the default subject; a graphic borrows the eye. The hand-back is a transition like any other:

- Place it in a gap, ideally right before the speaker's next phrase starts, so the eye returns to a face about to say something.
- An element that leaves while the speaker is mid-phrase pulls the eye to the exit and away from the words; exit quickly and with a small move.
- The face is where the eye goes next: an exit that moves away from the face lets the eye go straight there; one that moves across the face drags the eye along.

## Covering and uncovering the picture

A graphic that covers most of the frame, or a full-frame page that reshapes the picture, is a cut for the viewer: the picture they were watching is replaced. Treat its arrival and departure like cuts:

- Its arrival is fast enough to read as a decision (under about 0.3 s for the part that covers), on the beat, or a few frames before a shot change it hides (/skills/hyperframes-pages/full-frame.md, Time).
- It can ride a move: accelerate into the switch and decelerate out, so the switch sits in the fastest frames. A scale carry across it stays small.
- Uncovering is the moment the speaker returns, and the viewer reads the speaker's face before anything else, so nothing of the graphic lingers in the frame afterwards, and the uncovering is timed to the speaker's next phrase.
- A takeover starts and ends between sentences, never mid-sentence. Two takeovers with only a second or two of face between them read as flicker: merge them into one, or keep the stronger.
