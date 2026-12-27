# Illustration craft: drawings that look finished

Read before drawing an illustration, diagram or full-frame panel. Strokes over footage, shadow direction and depth cues are in finish.md.

## Build an object in layers

Steps 2-4 are for a shaded style; a flat one skips them.

1. **Silhouette first.** Draw the object as one flat filled shape, built from circles, rectangles and triangles at standard angles with as little detail as the idea needs, and judge it alone: if at a quarter size it is not this object rather than its neighbour, no detail will save it. Ask what else it reads as at that size: a mirror-symmetric outline often reads as a sign or a ball, so let one side differ. Find the feature that makes it this thing (a part its neighbour lacks) and push it to about 1.2-1.5x its true proportion.
2. **A view with volume.** A dead-front view shows one face and reads as a sign. A slight top or three-quarter view shows two faces, so the object has a side to shade.
3. **Two or three tonal planes.** Planes follow the faces the view shows (top, front, side); a flat front view split down its middle is a seam, not a plane. A shape with no second face stays one fill and gets its weight from silhouette and shadow. One light direction for the whole short, taken from the footage. Split the form into a lit plane, a shade plane and at most one middle: flat shapes with hard edges, clipped to the silhouette, never gradients (they band and read as rendered). The lit plane is a mix toward ink (`color-mix(in oklab, var(--brand-surface) 70%, var(--brand-ink))`); the shade is neutral black at partial opacity over the base fill. Keep the steps far enough apart to separate in greyscale.
4. **One highlight.** A single sliver of ink on the lit edge (a rim, a glint on glass). Several read as shine.
5. **One contact shadow.** A tight, flat ellipse of neutral black at partial opacity where the object meets its ground, a little wider than the contact. It makes the object sit instead of float.
6. **Detail last, cut in.** Inner detail is a darker or lighter plane or a hole in the shape, not a line laid on top. Moving parts (a hand, a lid, a pan) are their own elements so they turn about their real joint.

## One system of line and corner

- Outlines are a short-wide choice: if used, every drawing has them in one colour, weight and join. A filled object beside an outline-only icon reads as two artists.
- At most two stroke weights: edges, and about half that for inner detail, sized from the largest drawing. When a drawing scales in a move, keep the weight with `vector-effect="non-scaling-stroke"` or draw it at its landed size.
- One corner family. Nested shapes keep parallel edges: inner radius = outer radius minus the inset. Round caps with round corners, square caps with sharp ones.

## Detail for a phone

- Squint at the half-scale still: one shape and one accent should show. Three to five readable parts for a featured object; fewer when shown smaller.
- When a drawing is busy, merge parts into planes; never thin the lines.
- Every drawing in a short sits at one level of detail. A shaded object beside a pictogram figure breaks the short in two.
- A person the speaker names is a figure whose posture does the action, at the objects' level of detail.

## Type with a drawing

- A label belongs to a part: align it to that part's edge, axis or ground line, with the gap to the drawing tighter than the margin around the pair, so they read as one lockup.
- Labels on one drawing share one size and alignment. A leader line, if needed, is at the inner weight and stops exactly at its part.
- Never fit a word into a shape too small for it. Size the shape from the glyph band (type-metrics.md) with visibly equal margins, or put the word outside.
- A headline beside a drawing shares one edge with it (left, top, or the drawing's ground line as its baseline), not two centred blocks stacked.

## Staging a panel or cutaway

- The ground is designed: --brand-surface plus at most one large form in a nearby value (a floor band, a big shape bleeding off an edge), so there is a place, not a void. The subject holds the strongest contrast and the accent; the ground stays quiet.
- Size the subject from the panel, its visual weight slightly above the centre of its area, margins clear and uneven.
- Three depths read as space: ground, subject, and one nearer element overlapping it or cropped by the frame edge.
- A panel sharing the frame with the speaker never crosses them or covers their body: its straight seam sits in free space, or where the picture has been moved clear, and it is tall enough that its subject reads as the frame's subject; a strip that only holds a thumbnail is a lower third.
- A cutaway shows the shell first, then opens on the word. The cut face takes its own flat tone, darker than outside and inside, so the two separate.

## One language across the short

Before the first drawing, write the short's style in one line: flat or shaded (kept for every drawing), light direction, outlines and weights, corner, number of tones, shadow, level of detail, where labels sit. Put the values in :root custom properties (`--stroke`, `--radius`, `--shade`) and draw everything from them. A named interface object (a toggle, a timer) is drawn in that language, not as flat app UI.

## Building it in on the words

A drawing enters the way it was built: silhouette first, then planes, then the telling detail, each beat landing on the word that names it. With outlines, the outline draws on and the fills rise inside it. The accent is held back until its word, so it is usually the last thing to land. Strokes draw on along their path, parts arrive from where they belong, a fill rises the way the thing fills. Once in, it keeps answering the speech (a state change, a part moving, a label landing) until its idea is done, then hands over. A whole drawing that fades or slides in at once, or sits frozen while the speech moves on, reads as a placed asset, not an animation.

## What reads as junior

- Concentric outlines standing in for a solid form or for layers.
- Empty rounded boxes holding a place for something.
- A generic shape plus surface marks standing in for the named object.
- Pictogram people and stock objects (laptop, briefcase, ball, robot head) in a row of equal icons.
- A word crammed into a box as a tag, or a nameplate standing in for the object it names.
- A panel's subject small and centred in an empty field.
