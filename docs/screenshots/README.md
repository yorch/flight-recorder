# Screenshots

The Flight Recorder console, screen by screen. Click a picture to see it in full size with an explanation.

## [Creating a run](creating-a-run.md)

<p>
  <a href="creating-a-run.md#new-run"><img src="new-run.webp" width="400" alt="The new run form: goal, start URL, model, credentials and a preflight summary"></a>
  <a href="creating-a-run.md#plan-review"><img src="plan-review.webp" width="400" alt="A run awaiting approval, with an editable plan"></a>
</p>

## [Watching runs](watching-a-run.md)

<p>
  <a href="watching-a-run.md#runs-board"><img src="runs-board.webp" width="400" alt="The runs board with one running, one cancelled, one failed and one passed run"></a>
  <a href="watching-a-run.md#live-run"><img src="live-run.webp" width="400" alt="A running test: the browser feed next to the counters and the plan track"></a>
</p>

## [Reviewing a result](reviewing-a-run.md)

<p>
  <a href="reviewing-a-run.md#passed-run"><img src="run-passed.webp" width="400" alt="A passed run: verdict, conclusions, recording and chapters"></a>
  <a href="reviewing-a-run.md#recording-and-criteria"><img src="recording.webp" width="400" alt="The recording paused in a chapter, above the success criteria"></a>
  <a href="reviewing-a-run.md#failed-run"><img src="run-failed.webp" width="400" alt="A failed run: the verdict names the check that failed"></a>
</p>

## [Digging into the evidence](evidence.md)

<p>
  <a href="evidence.md#screenshots"><img src="evidence.webp" width="400" alt="Screenshots grouped by plan step"></a>
  <a href="evidence.md#timeline"><img src="timeline.webp" width="400" alt="The event timeline of a run"></a>
  <a href="evidence.md#network"><img src="network.webp" width="400" alt="The HTTP requests of a run"></a>
  <a href="evidence.md#artifacts"><img src="artifacts.webp" width="400" alt="The egress summary and the files of a run"></a>
</p>

## Retaking them

The pictures come from real runs against the bundled fixture site: the browser, the recording, the checks and the verdicts are
real. Only the model is scripted (the `stub` provider), so no API key is needed. That is why the model shows as `stub`, with 0 tokens.

You need the fixture credentials, `ffmpeg` with WebP support and Google Chrome (or set `SCREENSHOT_CHROME` to another Chromium).
Start with an empty `data/`: the script refuses a console that already has runs, because their titles would show in the pictures.

```bash
FIXTURES=1 just dev
```

Then, in a second terminal:

```bash
just screenshots
```

This takes about two minutes. It replaces every `.webp` here and the poster of the documentation site, and fails if a picture is
larger than 250 KB. The runs are defined in [`scripts/screenshots/runs.ts`](../../scripts/screenshots/runs.ts).
