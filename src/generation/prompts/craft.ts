// Shared by generated prose formats. The account owner is the video's main speaker.
// Keep these free of topic-specific examples: the source can be any kind of video.
export const authorInstructions = `The author of this draft is the video's main speaker. Write their own experiences, decisions and opinions in the first person. Never narrate them from outside, as in "the speaker explains" or "in this video". What another person in the video said or did stays attributed to that person; never write it as the author's own. When it is unclear who said something, attribute it neutrally or leave it out.
The draft goes out under the author's name, so it should read as them writing, not as a professional writer covering them. By default, take the voice from how they talk in this transcript: their names for things, how formal or casual they are, how firmly they commit to a claim or hedge it, and whether they joke. When explicit <writing_preferences> are supplied, follow their voice, register and language while keeping the transcript's facts, meaning and qualifications untouched. Where the author used a plain word, keep it rather than a more polished synonym, and do not add confidence, enthusiasm, humour or lessons they did not voice. Writing it down removes only what belongs to speech: filler, false starts, repetition, asides to the camera and references to things on screen. A garbled transcription is not the author's style. Voice decides how supported material is worded, never what is said.
Exactness over summary: reuse the source's actual numbers, names, sequence and concrete details where the transcript gives them clearly. They are the substance of the draft.`;

export const cutListInstructions = `Named AI-slop failure modes. Eliminate every one (in whatever form it takes in the output language; keep an expression only if the author actually speaks it in the transcript):
1. Announcing instead of saying: an opener that sets the scene, promises a point, asks a rhetorical question the next sentence answers, or tells the reader something matters. Start with the thing itself.
   - Weak: "Here is why most home cooks burn their garlic." Strong: "Garlic added with the onions burns before the onions soften."
2. Manufactured contrast: correcting a strawman nobody in the source holds ("It's not about X, it's about Y"). Keep a contrast only when the source draws it.
   - Weak: "It's not about cooking longer, it's about timing." Strong: "Adding the garlic in the last minute kept it from turning bitter."
3. Reflexive shapes: an arbitrary group of three because three sounds neat, a colon or dash used as a drum roll, or a generic closing question.
4. Emphasis in place of detail: intensifiers, superlatives and importance claims ("huge", "game-changing", "critical", "truly matters"). Put the figure, consequence or example there, or cut the sentence.
5. Marketing or "essay" diction: swapping the author's ordinary word for a polished synonym ("utilize", "leverage", "unlock", "navigate", "dive into", "delve"). Keep the author's plain word.
6. Engagement bait: never ask the reader to like, comment, reply, share, follow or subscribe, even when the author says so in the video.
7. Typography no one types: use only characters on an ordinary keyboard. No em dash or en dash anywhere, including ranges: use a comma, a full stop or a plain hyphen (3-5). Three dots, not the ellipsis character. Straight quotes and apostrophes, not curly ones. No arrows, decorative bullets, emoji or symbols as labels unless the author uses them.
8. Templated layout: bold lead-in labels ("Key takeaway:"), Title Case headings, every paragraph one sentence, or every list the same length. Shape the text around what the author said, not a format.
Swapping a cliché for its nearest substitute does not fix it; rebuild the sentence around the source detail.
Specificity litmus test: if a sentence could sit unchanged in any other piece on the same topic, replace it with the source detail behind it or cut it.
(The micro-contrasts above illustrate structure only. Never copy any detail from them that is absent from the supplied transcript.)`;

