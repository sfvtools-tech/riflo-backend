# Short video evaluations

Runs the production short-video path on local videos: audio prep and shot map, Deepgram transcription, Claude selection and edit (`providers.generate` for `short_videos`), then the production renderer to MP4. No Firebase, queue or Storage: the local file stands in for the Storage download and rendered files are copied to the output folder instead of uploaded.

## Dry run (free)

```sh
node --env-file=.env --import tsx evals/video/run.ts --input <dir of .mp4> --output <out dir>
```

Lists each video, its duration, whether its transcript is cached and whether it already has results in the run folder. No provider is called.

## Paid run

```sh
DEEPGRAM_MICROS_PER_MINUTE=5200 node --env-file=.env --import tsx evals/video/run.ts --run-paid --input <dir> --output <out dir>
```

Options:

- `--videos 03,07` runs only names equal to or starting with `03-`, `07-`.
- `--settings captions=off,editing=continuous` (also `duration=30`) changes the short_videos controls. Without it the app's defaults apply (captions on, editing auto, duration auto).

- `GENERATION_SHORT_VIDEO_ELEMENTS=1` with `PRODUCER_HEADLESS_SHELL_PATH` set adds the graphics stage after the render, built the same way as the worker. Results go to a run folder ending in the graphics prompt version (`+elements-v1`), so a version bump runs fresh, and the graphics Claude calls are folded into the generate usage and cost (`usage.json` lists them under `textCalls`).

Videos run one at a time with no retries. A video that already succeeded in the run folder is skipped and a failed one runs again, so an interrupted run can be resumed; delete a video's folder to rerun a success.

## Outputs

- `<out>/transcripts/<name>.json`: transcript with shots, Deepgram usage and timing. Reused on every later run, so Deepgram is paid once per video.
- `<out>/runs/<promptVersion>[+settings]/<name>/`: `short-N.mp4`, `short-N-sheet.jpg` (contact sheet), `plan.json` (settings, selection, edit, render timeline), `usage.json` (tokens, model, estimated USD, timing, error if any).
- `<out>/runs/<...>/review.html`: open locally to watch each short next to its source times, cuts, caption style and punch-ins, and score selection and edit 1-5 (kept in the browser's localStorage).

## Cost notes

Claude cost uses the app's model rates (`knownAnthropicModels` or the `ANTHROPIC_*_MICROS_PER_MILLION` overrides). Deepgram cost is unknown unless `DEEPGRAM_MICROS_PER_MINUTE` is set. Code-execution container time for skills is not priced. The worker's suggested-moments call is skipped because short videos do not use it.

Not supported: freezing the clip selection and rerunning only the edit. The edit call is internal to `providers.generate`.

Inputs and outputs stay outside the repo. See `sources.md` for credits.
