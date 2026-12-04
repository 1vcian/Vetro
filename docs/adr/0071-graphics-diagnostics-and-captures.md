# ADR 0071 — Graphics diagnostics: GL errors and captures for bug reports

- Status: accepted (M10, 2026-12-03). Builds on ADR 0037 (the gfxstream op
  stream on WebGL2), 0047 (WebGL by default), 0069 (the GPU on core 0's
  thread).

## Context
With `gpu=webgl` the guest's GLES calls become batches of ops that
`web/app/gl.mjs` runs on a WebGL2 context. When WebGL refuses an op (a
format it does not take, a binding the decoder got wrong, an incomplete
framebuffer) it sets an error flag and does nothing: the frame is drawn
wrong and nobody learns why. Only JavaScript exceptions reached the
executor's log.

A rendering bug on a user's machine is also hard to reproduce: it depends
on their GPU and driver, and the guest state that led to it took minutes
of emulation to reach.

An outside fork (ArchiveBox/Vetro f04d711, `?gldebug=1`) calls
`gl.getError()` after every op, off by default because each call is a
synchronous round trip to Chrome's GPU process. Another of its commits
(4a99dc8, `?glrecord=1`) records every batch from the page's start, up to
512 MiB, in the native `Recorder` format: it must be turned on before the
bug happens and grows with the session.

## Decision

### 1. GL errors, always on
- **One `getError()` per batch** (`WebGlExecutor.diag`, `checkEvery` = 1).
  WebGL's error flags stay set until read, so a check per batch sees every
  error of the batch; a sampled check (`checkEvery` > 1) would still see
  them, later. The cost is measured and kept in the report (`checks`,
  `checkMs`): see Measurements.
- **The failing op is named by a probe, not by a replay.** A batch that
  reports an error turns on, for the next batches (up to 64, at most one
  probe every 10 s), a check after every op. Replaying the failing batch op
  by op on the live context would run its ops twice (objects created
  again, draws drawn twice): rendering would change. The guest redraws the
  same way frame after frame, so the error comes back while the probe is
  on; the probe stops after the batch where it named an op. An error that
  does not come back is reported by batch ("op not identified").
  (Amendment, 2026-12-03:) the batch it is reported with is the one that
  raised it, not the one where the probe ended. A snapshot restore's replay
  of the objects (from `ResetAll` to `ResetState`) never comes back: the
  error flag is read at its end and an error left there is reported as the
  restore's (`restore INVALID_OPERATION`, `phase: 'restore'`; with
  `?gldiag=ops` each op is named, with the same phase), never blamed on a
  later batch.
- **Once per kind.** A kind is the op's name and the error
  (`DrawElements INVALID_OPERATION`), with the op's first 16 argument
  words, the batch and frame where it was first seen, and a count (times
  seen while probing); other failing batches only add to `batchErrors`.
  At most 64 kinds. A lost context is one kind, and stops the checks.
- **Reported** in `vetroState.gpu.errors` (with the ring's counters in
  `vetroState.gpu.ring`) every second with the executor's statistics; each
  new kind once in the console (`vetro-gl:`), the first three in the status
  line, and a summary under Tools. `window.vetroAndroid.glErrors()` returns
  the report; `tools/aosp/prebuilt-chrome.mjs --probe` prints it.
- The first batch that reported an error is kept (up to 4 MiB) for the
  capture.

### 2. The ring of recent batches
Every batch is copied, in the `Recorder` format, into a 16 MiB buffer
allocated at the first batch (`BatchRing`, `web/app/gl-capture.mjs`): no
allocation per batch; the oldest batches are overwritten. A batch over a
quarter of the ring keeps its words only. The ring is the capture's
`history`: the ops that ran before it, to read; it cannot replay by itself,
since its objects were created earlier.

### 3. Captures that replay outside the page
A capture is a **keyframe** followed by the batches of the next frames:

- The keyframe is a snapshot of the renderer (ADR 0037, "Snapshots") saved
  with the contents read back from the live context now, restored into a
  scratch renderer whose executor is a `Recorder`
  (`Gfxstream::capture_keyframe`, `vetro_gl_capture_keyframe`): the
  restore's rebuild (reset, every object with its old id, contents), a
  present of scanout 0 (the keyframe alone shows the screen), then
  `state::transition` from the default state to the one the decoder last
  applied on the live context (capabilities, bindings, program, pixel
  store). The batches that follow were encoded against that state, so
  they replay after the keyframe as they ran. The live renderer is only
  read from; nothing of the guest's rendering changes.
- Then the executor appends every batch, with what its reads returned,
  until 3 presents, 3 s or 128 MiB; at each present during the capture it
  reads the canvas back, so the file also holds the last frame the page
  showed (`screen`).
- The file (`.vglcap`, downloaded gzip-compressed with the browser's
  `CompressionStream`): `"VGLC"`, version, a JSON header (device: WebGL
  vendor and renderer, unmasked if Chrome gives them, version, the limits
  the decoder relies on, which of the profile's limits are not met,
  extensions; the error report; the executor's and decoder's counters; the
  page's profile, address, cores, screen, image manifest and snapshot key,
  user agent) and the sections `replay` (Recorder format: what
  `replayRecording` and `node tests/web/gl.mjs --recording=FILE` replay),
  `history`, `error-batch` and `screen`. `replayCapture` (gl.mjs) replays
  one on a new context and compares its last frame with `screen`.
- **Taken** by the **Capture graphics** button under Tools (downloads it),
  by `window.vetroAndroid.glCapture({ save, bytes, frames, ms })` for tools
  and tests, and once per session after the first GL error, if the GPU
  contents are at most 128 MiB (otherwise the button still works, up to
  512 MiB): kept in the Worker, offered by a **Download error capture**
  button and `glCapture({ which: 'error' })`.

`?gldiag=0` turns all of this off; `?gldiag=ops` checks after every op
(f04d711's behaviour, for developers).

## Alternatives
- **`getError()` after every op, always:** about one call per op, tens of
  thousands per second during animations, each a GPU-process round trip
  (measured below at about 40 µs): it would cost whole frames.
- **Recording from the page's start (4a99dc8):** replays from a known
  state without a keyframe, but must be enabled before the bug, grows
  without bound, and a long session will not fit.
- **The ring alone as the capture:** cannot replay, its objects predate it.
- **Periodic keyframes, so the ring always replays:** every keyframe reads
  all GPU contents back (a stall of the Worker): not acceptable always on.

## Limits
- The keyframe has a snapshot's limits (docs/specs/gfxstream.md): depth and
  stencil contents, renderbuffers, float, packed, 3D and array textures are
  not kept. A frame that reads them before redrawing them replays
  differently.
- A capture holds the screen and the GPU contents: whatever was shown can be
  seen in it (said in docs/user/troubleshooting.md).
- Not tied to record & replay (web/node/recording.mjs): a recording replays
  the inputs, and the GPU batches follow from them; a capture taken at a
  replayed instruction would be the same file. Follow-up if needed.

## Measurements
- `tests/web/gl.mjs` on a Mac (headless Chrome, WebGL2 on SwiftShader):
  one `getError()` costs 42-45 µs (a round trip to the GPU process), with
  against without the check 42-45 µs per batch. After every op that would
  be that much per op.
- Android 15 restored from the prebuilt snapshot on a hosted runner
  (`android-run/gl-diag`, Chrome's SwiftShader through ANGLE/Vulkan, the
  nightly `android` job's session: taps, navigation keys, a WebView page,
  Settings scrolled): 561 batches in 158 s; 512 checks, 192 µs each, 98 ms
  in all (0.06% of the time); the ring 19 µs per batch, 10.7 MiB through it
  (about 68 KiB/s: 16 MiB hold minutes of history). Batches are few and
  large (a frame's worth), which is why one check per batch is cheap.
- The same session found a real error at once:
  `TexParameteri INVALID_ENUM 0xde1 0x8e42 0x1903` (`GL_TEXTURE_SWIZZLE_R`
  = `GL_RED` on a 2D texture: WebGL2 has no texture swizzle), 132 times.
- Captures there (two runs): keyframe 50-52 MiB read back in 428-512 ms (a
  one-off stall of the Worker), 63 MiB with the history, 1.0-1.1 MiB gzip
  (271-376 ms). While Settings scrolled: 10 batches and 3 frames after the
  keyframe; replayed in the page on a fresh context in 910 ms, its last
  frame equal to the page's (0 of 576,000 pixels differ), and the replay
  meets the same swizzle error: the file reproduces both outside the page.
  The automatic capture after the first error: 43 MiB keyframe in 485 ms,
  0.4 MiB gzip.
- Memory: the ring's 16 MiB, allocated at the first batch; a capture holds
  its raw bytes until compressed, then the gzip file (the automatic one is
  kept).

## Tests
- `capture_keyframe_rebuilds_then_applies_the_live_state`
  (vetro-gfxstream): the keyframe's rebuild, present and live state; the
  live renderer only reads back and goes on unchanged; the size limit.
- `tests/web/gl.mjs`: a keyframe taken in the middle of a session (the
  snapshot example's `capture` mode, with the read-backs of a real WebGL2
  context), followed by the guest's redraw on the same renderer, replays on
  a fresh context to the expected window, as raw batches and as a gzip
  capture file; the executor's capture with its `screen` replays
  (`replayCapture`) to the same frame; a failing op is named with its
  arguments after the batch check and reported once, an error that does not
  come back is reported by batch; the scene raises no error; the check's
  cost.
- `tests/web/unit.mjs`: the ring (newest batches in order across wraps,
  oversized batches, time covered) and the file format (sections, gzip,
  truncation).
- `tests/web/android-chrome.mjs` (nightly, and `android-run/*`): on
  Android restored from the prebuilt snapshot, the checks' cost, then a
  capture while Settings scrolls, replayed in the page: its last frame must
  equal the page's.
