# The 9:16 frame: where a graphic can go

## What the viewer's screen covers

The short plays full screen under the platform's interface. Across Reels, TikTok and Shorts, roughly: the top 250 px holds status and tabs; the bottom 400 px holds the account name, description and audio line; a column about 140 px wide on the right, from around the vertical middle down, holds the like, comment and share buttons. Keep about 60 px clear on the left for the bezel and the thumb. Anything meant to be read stays out of these areas; a shape or colour field can bleed into them. These are averages across apps and devices, so text right on a boundary is at risk on some phone.

## The speaker's mass

Each shot's face box is the face only. The person around it, in output px:

- Hair and the top of the head run about 0.3 face heights above the box.
- Shoulders start about one face height below the box and spread to about 2.5-3 face widths, centred under the face, down to the bottom of the frame.
- Raised hands are part of the mass while they are up; check the stills around the words where they gesture.

So the free column beside the head is much wider than beside the shoulders: with a 300 px face centred, each side has about 390 px beside the head but only about 90-165 px beside the shoulders. Side placement lives at head height; below the chin a graphic is over the body.

## Free space across shots

Free space is the frame minus the speaker's mass, the caption box while captions show, and the platform zones. It differs in every shot, and code execution can compute it from the shots list (one rectangle set per shot) faster than you can estimate it.

- Face boxes change at every cut: space beside the head in one shot can be the shoulder in the next. Check a graphic against every shot it spans, and prefer its span to stay inside one shot unless it has room in all of them.
- zoom is the punch-in on that shot. A higher zoom means a bigger face and less free space; the face box already includes it.
- A null face may be a cutaway, a turned head or a missed detection. Look at that shot before placing anything in it.
- Calm free space (a plain wall, a dark background) is worth more than busy free space (a bookshelf, a window): text reads on the first and fights the second.

## The caption box

- captionBox is in output px, and the captions are burned into the short. In overlay mode they always show, and anything drawn over the box hides them.
- Caption pages change on their own schedule and differ in length. A graphic near the box is judged against the longest page that shows while it is up.
- Graphic text in a similar size and colour just above or below the captions reads as a third caption line. Separate the two by clear distance (about 64 px or more), by scale, or by region.
- While a caption page is up, its spoken word is in --brand-accent, so an accent near the box competes with the highlight unless it marks the same word at the same time.

## Look room

A speaker turned or looking to one side opens the frame on that side (look room). A graphic in the space they face reads as the thing they are talking to or about; behind the back of their head it reads detached, as if pasted onto a different picture. Read the direction from the stills, not the face box: a box says where the face is, not where it points. When the speaker looks straight into the lens, both sides are neutral and balance decides.

## Overlay or full-frame

Overlay draws on a transparent page over the finished short. The speaker, the framing and the captions stay exactly as they were; the graphic can only add.

Full-frame replaces the picture with the page and keeps the audio. A copy of the short can be cropped, scaled, moved, rounded, dimmed or blurred, so the picture itself is a material: its size, position and shape are design variables like any element's. In full-frame:

- Whatever no element covers must be the short, or the frame shows the page's ground.
- A cutaway that covers the caption box takes over most of the frame and hides the captions for its length; the words are still heard, so the viewer loses the text, not the meaning. Decide that on purpose.
- The mechanics (the base video, copies, what freezes) are in /skills/hyperframes-pages/full-frame.md.

## Balance

- A graphic counters the speaker from the space they leave: on the side they do not fill, at a size that balances them, not stacked on the side they already weigh down. In a split or takeover, balance runs top and bottom: never crowd everything into one half.
- A graphic either is the moment or it is not. If it is, it is big and clear, and the face gives way (smaller, moved, or replaced by a full-frame takeover for the length of the idea). If not, it supports the speaker from the space they leave, at a size that reads at once. Halfway, it competes.
- A small object near a corner that does not change with the speech reads as a watermark or a platform badge, not as content.
- Vertical position carries meaning on a phone: the eye starts near the face, usually in the upper half. A graphic at the eye's height is read with the face; one near the captions is read with the captions.
- Then the eye is where the last thing left it (the caption line, the spot the last element left): start the next element's focal point there, not top right then bottom left; when it must be elsewhere, start its move earlier.
