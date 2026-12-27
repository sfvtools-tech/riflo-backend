# Motion that follows the speech

words gives every spoken word as [text, start, end] in seconds. Treat it as the score: a graphic that moves on the voice's beats feels caused by it; one that moves between them feels pasted on.

## The beat is the word's start

A listener registers a word at its onset. A move that starts with a stressed word and lands within it reads as caused by it; one landing after its end trails by the word's length (often 0.2 to 0.4 s, 6 to 12 frames). Every schedule in this skill counts from word starts; the landing arithmetic in [curves.md](curves.md) turns a start into a tween start.

Word times come from transcription and can be off by a frame or two, more on words that begin with a soft sound. Starting a few frames early is safe; landing late is not: a visual that follows the sound reads as lag, one that arrives with or just before it reads as sync.

## Tempo

Count words per second over the stretch a graphic lives in, and over the whole short. Around 2.5 is calm, 3 ordinary, 3.5 and up fast. At 3 words per second a word lasts 10 frames; at 4, under 8.

The whole short takes one tempo from the speaker's overall pace: fast delivery gets the short end of the duration ranges and harder out eases, calm delivery the longer end and softer ones. Graphics moving at two different tempos look assembled from parts, even if each part is good. Local pace still matters inside that one vocabulary: a speaker who slows down for the key line has made room for a slower, larger move there, the largest in the short; one who rattles through a list has made room only for small, quick changes.

## Phrases and pauses

Split the words wherever the gap from one word's end to the next word's start is about 0.25 s or more. Each run between gaps is a phrase: a breath, a unit of meaning.

- The gap is where the eye is free. Exits, hand-overs and resets in a gap do not compete with the words; the same moves during dense speech pull attention off the voice.
- A longer gap (0.5 s and up) is a beat the speaker has given: something can land in it and be seen alone.
- A sentence end closes a thought. An element tied to that thought can leave in the gap after it; leaving mid-sentence reads as cut off.
- A phrase is the natural unit for a group: parts arriving within one phrase read as one statement, parts split across a gap as two.

## Finding the stressed word

Land on the word the speaker leans on. The timings carry the evidence:

- Duration for its length: compare each word's (end - start) per letter with the speaker's median over the short; a word half again above it or more is being leaned on.
- A pause before it: a gap just before a word sets it up.
- Its kind: numbers, names, contrast words (but, only, never, not, instead) and the second half of a comparison usually carry the stress.
- Its place: the last content word of a phrase usually carries the phrase's main stress in English.

Two or three of these agreeing is a strong signal. Compute the per-letter durations and gaps over the whole words list with code execution, not by eye.

## Building with the speech

Text spoken one word at a time can build one word at a time, each word landing on its own word. The time between words decides whether that reads as speech or as noise:

- At 8 frames or more between word starts, each word can have its own small entrance (for example 6 frames on a firm out ease, starting 2 frames before its word) and still be complete before the next begins.
- Under about 6 frames, per-word entrances overlap into a shimmer. Build by phrase instead: the phrase arrives on its first word, or the stressed word arrives separately and the rest of the phrase is already up or arrives with it.
- Words that appear before they are said are read before they are heard, putting the viewer ahead of the speaker: it spoils the line. Words that appear after read as lag. Nothing spoken starts more than 5 frames before its word.

A build ends when the last word lands, and the hold starts there, not at the first word.

## Multi-word values and the word that completes them

A figure or name spoken over several words ("one point five million", "nine out of ten") is not known until the word that completes it. The full value on the first word puts the graphic ahead of the voice; landing it on the last word can feel late if the speaker drags. Decide which word changes the meaning, and complete there the state the viewer reads as "the answer". The earlier words can bring in what they establish (the digits before the magnitude, the first number before the ratio) if that helps the eye be in place.

A value that changes in place (a count, a fill) follows the same rule: its final state lands on the word that says it, scheduled exactly like a landing. Count up only when the speaker describes something rising; the run-up passes fast enough that the numbers on the way are not read as said.

A line that withholds its answer (a punchline, a reversal, "and the answer is") keeps anything that gives the answer away until the revealing word, and its frame arrives with it. A reaction to a line lands in the pause after it.

## Moving beside the captions

When captions are on, their highlight already moves at word rate, recolouring each word as it is said. A graphic also ticking at word rate beside it gives the eye two things to follow at once, and both lose. When captions are on and a graphic builds with the speech, build it at a different grain (by phrase, or only on stressed words), or place it where the captions are not in the same glance. Caption page turns are resets too ([cuts.md](cuts.md)).
