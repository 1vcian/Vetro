# ADR 0080 — Guest graphics in a Worker of its own

- Status: proposed (M4, 2026-12-04; branch `gpu/gl-worker`). Not built: the
  measurement that was its first step says it does not pay today (below).
  Would amend ADR 0037 (the executor's thread), ADR 0069 (the GPU serviced
  on core 0's thread) and ADR 0071 (diagnostics and captures).

## Context

The guest's OpenGL ES reaches the browser through gfxstream (ADR 0037,
default since ADR 0047): the decoder in vetro-wasm turns the guest's calls
into op batches, and `WebGlExecutor` (`web/app/gl.mjs`) runs each batch on a
WebGL2 context of an OffscreenCanvas owned by the machine's Worker, the
thread that also runs core 0. With the cores in parallel the GPU is serviced
only on that thread, under the board's lock (ADR 0069). The idea: run the
executor in its own Worker with its own OffscreenCanvas, so that core 0
keeps running guest code while frames are drawn and the board's lock is not
held during WebGL calls; plus `KHR_parallel_shader_compile` so links do not
block, and `Atomics.pause()` in lock hand-offs.

## Step 1: what share of the time is graphics

### Instruments (kept)

- `vetro_machine::hosttime` (vetro-wasm exports `vetro_host_timing_on`,
  `vetro_host_timing`; import `vetro_host.now_ms`, the Worker's
  `performance.now()`): the wall time the host's slots (the WebGL GPU) are
  serviced (gfxstream's decoding plus the executor's WebGL calls, all under
  the board's lock), and per core the time spent waiting for the board's
  lock, in all and for waits that began while the GPU held it. Only
  contended acquisitions are timed (`try_lock` first). Host measurement,
  never seen by the guest; with no clock every probe is one atomic load.
- `WebGlExecutor.timing`: the batches' wall time on the executor's thread
  and, of it, the synchronous points: read-backs the guest waits for
  (`readPixels`, `getBufferSubData`, `ReadTexture`, the snapshot capture's
  reads), the per-batch `getError` check (ADR 0071), program links with
  their `LINK_STATUS` query, presents.
- The page's `stats` carry both (`gpuTime`), with the WebGL renderer's name;
  `tools/aosp/live-path.mjs` reports per action the GPU's share of the
  machine Worker's wall time and each core's lock waits behind the GPU, and
  has two new steps: `--idle-secs N` (the home screen without input) and
  `--scroll` (three swipes up and one down in Settings). `--gpu-native` runs
  Chrome with the host's GPU (Metal on a Mac) instead of SwiftShader.

### Results

`live-path.mjs --idle-secs 20 --scroll` from the ready-made `light` phone
(image fc198d7, a fresh Chrome profile each run: the first visit's
download and restore, Settings stopped and Home pressed first), 2026-12-04,
branch `gpu/gl-worker` at 97f886e (main 6d300c3 plus the counters).
"Path" is the sum over the drawing actions (the app drawer, Settings, its
scrolling, Home, and on the Mac the catalog app's openings); "GPU" is the
GPU slot's service as a share of core 0's Worker wall time (WebGL calls in
brackets), "waits" each other core's waits for the board's lock begun
while the GPU held it, as a share of the same wall time.

| Machine, renderer | cores | runs | GPU over the path | per action (max) | waits behind the GPU, per other core |
|---|---|---|---|---|---|
| Mac M2 Pro, Chrome 158, ANGLE Metal | 1 | 2 | 1.19%, 0.63% (WebGL 1.07%, 0.50%) | 4.8% (an app's warm start), drawer 0.8-2.5% | — |
| same | 2 | 1 | 0.82% (0.66%) | 1.8% (scrolling) | 0.41% |
| same | 4 | 2 | 0.66%, 0.95% (0.52%, 0.78%) | 1.6% | 0.21-0.34% |
| build VM, Chrome 154, SwiftShader | 1 | 1 | 0.75% (0.67%) | 3.0% (the app drawer) | — |
| same | 2 | 1 | 1.21% (1.10%) | 3.6% (the drawer), scrolling 3.2% | 0.79% (3.0% in the drawer) |
| same | 4 | 1 | 2.71% (2.52%) | 9.4% (the drawer), Home 7.5% | 1.31-1.90% (up to 7.2% in the drawer) |

On the VM the second round (2 x 3 more runs) was dropped: each run waited
about an hour for the shared measurement lock, and the first round already
answers the question. On the VM's runs the catalog app could not be
installed (the local mirror of R2 has no catalog), so their path ends at
Home; Settings' start is the app start there.

The one place where the share is not small is the VM with 4 cores, and
there it is mostly one synchronous point: the per-batch `getError` check
of ADR 0071 took 290 ms of the drawer's 385 ms of GPU time (7% of the
action) and 187 ms of Home's 495 ms. With SwiftShader every `getError`
waits for the GPU process to finish the batch, and with 4 cores in
parallel on 8 threads the GPU process competes for them. On the Mac the
same check is 5-50 ms per action.

The home screen at rest draws nothing (0 frames in 20 s, GPU 0-0.1%). Of
the synchronous points: the per-batch `getError` 6-105 ms per action;
read-backs only around Home (2.6-7 ms, the page's home-screen check);
links 10-183 ms for the six programs of Settings' first start, 0 after;
presents 1-155 ms per action. One action's GPU time is decoding plus
WebGL, and the WebGL part is two thirds or more of it.

## Decision

Not built. A Worker of its own can take off core 0's thread at most the
WebGL part of this share, less the copy of every batch into its ring, and
off the other cores at most their waits behind the GPU: 0.6-1.2% of the
path on the Mac and 0.75-2.7% on the VM, at most 9% of one action (the
VM's app drawer with 4 cores, mostly `getError`, below), below the
run-to-run spread of the path itself (ADR 0042: 76-118 s for the same five
actions with one core). The guest is CPU-bound on its own code (ADR 0062);
graphics is not where the time goes. The step-1 rule of the brief applies:
the share is small, so the prototype behind `?glworker=1`, its
measurements and the TLS handshake comparison were not made.

What is kept: the counters (cheap: contended lock acquisitions and the GPU
slot's service only, one `performance.now()` pair each), so the question
can be re-measured on any machine with one `live-path.mjs` run.

## The design, should the numbers change

These are the answers the design needs; they come from what the code does
today, and are recorded so that the question is not reopened from scratch.

- **What needs a round trip.** The decoder answers every query the guest
  makes from its own state (`glGetError`, `glGet*`, sync objects: fences are
  signalled at once, `glClientWaitSync` returns ALREADY_SIGNALED; query
  availability is always 1 and `GetQueryResult` is answered 0 by the
  executor without reading WebGL). The only results that come from WebGL are
  the read-backs: `glReadPixels` into client memory, a read mapping
  (`GetBufferSubData`), `rcReadColorBuffer` (`ReadTexture`) and the snapshot
  capture's reads (`ReadTextureLevel`, `ReadBufferData`). In `Gl::flush`
  they are exactly the batches with `out_len > 0`. Those would be a
  synchronous round trip (a shared ring, `Atomics.wait` on the reply); every
  other batch would be copied into the ring and not waited for. `glFinish`
  already runs no WebGL `finish`. Order is the ring's order, so a read sees
  every earlier batch.
- **Frame pacing and vsync.** Unchanged for the guest: presents are
  write-only ops, and the guest's vsync is virtio-gpu's in guest time. The
  frame would go from the GL Worker to the page directly
  (`transferToImageBitmap`, or the page canvas transferred to that Worker).
- **A page that is not cross-origin isolated** (no SharedArrayBuffer: every
  embedded phone today, one core in turns) cannot block one Worker on
  another, so it cannot do the read-backs' round trips: it keeps today's
  path. Streaming write-only batches with `postMessage` copies while reads
  stay local is impossible (the reads need the same context that drew).
  With `Document-Isolation-Policy` (ADR 0076, proposed, `?dip=1`) an embed
  becomes isolated and could take the same path as the site.
- **Snapshots, capture, context loss, diagnostics, replay.** The capture's
  keyframe reads back, so it is a run of round trips (slow, rare). A
  restore's replay (ADR 0071/0072: `ResetAll` … `ResetState`) is write-only,
  streamed; its error check would have to be asked of the GL Worker and
  answered before the restore reports done. Context loss and `?gldiag`
  counters would live in the GL Worker and reach the page by message, as the
  `gl` stats do now. Record and replay run with the cores in turns; the
  guest sees only the read-backs' bytes, which do not depend on when the GL
  Worker ran.
- **Determinism.** The guest observes only read-back results, produced in
  ring order after all earlier batches: timing cannot change them. A full
  ring blocks the producer (wall time only).
- **Composition with `smp/one-phone-default` (ADR 0074).** That branch
  changes `worker.mjs` and the cores' start and stop (parked cores brought
  online at run time). The GL Worker would be started with the machine, not
  with the cores, and the GPU stays a host slot serviced on core 0's thread
  (`set_gpu_on_host_thread`), so parking cores changes nothing for it; the
  only shared lines are the executor's creation in `worker.mjs`.
- **`KHR_parallel_shader_compile`** (Khronos WebGL registry, extension 37,
  rev. 6): `COMPLETION_STATUS_KHR` lets a program's link be polled without
  stalling. The executor queries `LINK_STATUS` right after `linkProgram`
  only to log host compiler errors; the query could move to a later batch.
  Measured cost of those links with their queries: 10-183 ms in all for
  the six programs of Settings' first start, nothing after. Checked in a
  run on 2026-12-04: Chrome 158 on the Mac (ANGLE Metal) offers the
  extension, Chrome 154 on the VM (SwiftShader) does not.
- **`Atomics.pause()`.** The board's lock is Rust's `std::sync::Mutex` in
  the threads build (`memory.atomic.wait32` after a short spin);
  `core::hint::spin_loop` compiles to nothing on wasm32, and reaching
  `Atomics.pause` would cost an import call per spin. Lock waits behind the
  GPU are 0.2-1.9% of each core's time over the path (above): there is
  little for it to win here. `typeof Atomics.pause` is `function` in both
  Chromes above (same run).

## Consequences

- Graphics stays on core 0's thread (ADR 0069). The counters stay on with
  `gpu=webgl`; `live-path.mjs` reports the share for every action.
- Re-open this ADR if a run shows the GPU's share of core 0 or the waits
  behind it above ~10% of an action the user waits for (a heavier app, a
  game, a slower GPU path), or if read-backs become frequent (they would be
  the round trips).
- `getError` after every batch (ADR 0071) is the largest synchronous point
  measured: under 2% of any action on the Mac and with 1 or 2 cores on the
  VM, 7% of the app drawer with 4 cores on SwiftShader. The cheaper
  follow-up than a GL Worker is to check less often (the error flags stay
  set until read, so `checkEvery` > 1, or a check every few milliseconds,
  still finds every error, ADR 0071); `?gldiag=0` turns it off and is the
  A/B to run first.
