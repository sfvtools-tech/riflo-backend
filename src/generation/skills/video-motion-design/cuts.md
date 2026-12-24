# Motion tied to cuts and punch-ins

The short has its own motion before any graphic exists: cuts between shots, punch-ins that scale the picture, and caption pages turning over. The viewer's eye resets on each of them. A graphic that moves with those resets looks edited into the short; one that moves a few frames off them looks like a second, unrelated edit.

## Contents
- What the facts give you
- Snap to the cut, or stay well clear
- Getting the frame exactly
- Entrances and exits on a cut
- A graphic that spans a cut
- Punch-ins
- Caption page turns

## What the facts give you

shots lists every shot with from, to, zoom (1 = none, above 1 = punched in) and face, the speaker's face box in output pixels for that shot, or null. A new entry in shots is a visible change in the picture: a cut, or a change of zoom within the same take. Both jolt the eye the same way.

## Snap to the cut, or stay well clear

A move within 3 to 8 frames of a cut reads as a stumble: the viewer gets two jolts close together and the second looks like a mistake. When a planned move lands near a cut, move it onto the cut, or move it clearly away from it (at least about a third of a second), whichever keeps it closest to its word. Choosing between the two:

- An entrance whose word is near a cut can usually start on the cut: the cut already reset the eye, and the new picture plus the new graphic read as one new frame.
- An exit near a cut is cleanest gone on the cut or starting on it. An element that survives into the new shot for 3 frames and then leaves looks left behind.
- A state change near a cut that must land on its word stays on its word; then check the frame of the cut and the frame before it to make sure the two changes do not read as one stutter.

## Getting the frame exactly

Each frame shows the page at its start time, n / 30. The first frame that shows the new shot is the first frame whose time is at or after the shot's from. A set placed at from shows on that frame. A tween placed at from is still at progress 0 on that frame (or within a fraction of a frame of it), so an entrance meant to be moving on the cut starts one frame before from. Shot and caption-page times are frame boundaries rounded to 3 decimals, so the cut's first frame is n = Math.round(from * 30). Write any time on it in the script as n/30 (371/30, not 12.367): the fraction is exact, while the rounded decimal can sit a hair after the frame and miss it by one, which is exactly the stumble.

Check it by looking at the frame containing from and the frame before it. The first should show the new shot with the graphic's new state; the second the old shot with the old state.

## Entrances and exits on a cut

- Entering on the cut: start the tween one frame before from, so the cut's frame already shows its first step. An out ease puts most of its travel in the first frames, so the graphic's motion and the cut's jolt coincide and read as one event. An inOut entrance on a cut looks late, because its first frames barely move.
- Leaving on the cut: either the element is gone on the cut's frame (its exit ends at from), or it leaves with a cut-to (a hard set to invisible on the cut's frame, no tween). The cut is the exit's motion; a tween after it is redundant.
- A hard change (a zero-duration set) is right on a cut and almost nowhere else: the picture also changed with no transition, so the graphic changing with it reads as part of the same edit.

## A graphic that spans a cut

A graphic that stays put across a cut reads as a layer on top of the video, independent of the picture, which is fine for anything not tied to what is in the shot. Check its placement against every shot it spans: the face box changes at each cut, and a graphic clear of the face in one shot can cover it in the next.

A graphic tied to the picture (placed beside the face, pointing at something, sized to a gap in the shot) loses its relation when the picture changes. Moving it at the cut with a tween makes it look like it is chasing the picture. Move it on the cut's frame with a hard set to its new place for the new shot, so it changed when the picture changed; or let it leave before the cut and arrive again in the new shot.

## Punch-ins

A punch-in scales the picture about a point, usually towards the face: the face box grows and moves. For the viewer it is a cut with forward motion in it, an emphasis the editor placed on a line.

- It is a natural beat to land on: the edit has already stressed this moment. A graphic that lands on the punch-in adds to the emphasis; a graphic that lands a few frames after it competes with it.
- The face takes more of the frame after a punch-in, so the free space shrinks. A graphic that spans it needs to fit the punched-in shot, or change with the cut.
- A graphic scaling up at the same moment the picture scales up doubles the push and looks like the whole frame lurched. If something on top moves on a punch-in, a different property or a different direction keeps the two apart.

## Caption page turns

captionPages times mark when the burned-in caption text is replaced. They are smaller resets than cuts but the eye still jumps to the new text. A graphic's change on the same frame shares that jump; 2 to 6 frames off, the viewer reads the captions and the graphic as two separate changes in quick succession. When a graphic sits near the caption box, align its moves with page turns or keep them clearly away. Captions are burned in, so a full-frame page that covers the caption box also covers the captions until it uncovers them.
