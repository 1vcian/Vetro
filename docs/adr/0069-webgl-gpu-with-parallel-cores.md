# ADR 0069 — The WebGL-backed GPU with the cores in parallel

- Status: accepted (M4, 2026-12-03). Amends ADR 0042 ("The web app": the
  cores no longer stay in turns with `gpu=webgl`). Builds on ADR 0037, 0047.

## Context
With the guest's cores in parallel (ADR 0042) a device is serviced by
whichever core touches it, under the board's lock, on that core's host
thread. The accelerated graphics (ADR 0037, the default since ADR 0047) run
gfxstream's GLES batches through `vetro_host.gl_execute` on a WebGL2 context
that belongs to the page's machine Worker, where core 0 runs. A core Worker
has no such context (a WebGL context cannot be shared or reached
synchronously from another Worker), so a 3D batch serviced there would run
nowhere, and read-backs (`glGet*`, pixels, fences) would read zeros. The app
therefore kept the cores in turns with `gpu=webgl`: multi-core was useless
for most users, since `autoCpus` gives them 2 or 4 cores and webgl is the
default. In turns, 2 cores on one thread are slower than 1.

Options considered:

1. **Proxy each batch** from the core Worker to the machine Worker
   (shared buffer, `Atomics.wait` for the reply). The machine Worker runs
   core 0 and only reaches JS between its slices; core 1 would wait holding
   the board's lock, which core 0 may be waiting for: deadlock, or core 0
   would have to poll for GL requests inside Rust's lock acquisition.
2. **An OffscreenCanvas per core Worker**: separate contexts do not share
   objects; the guest's textures and buffers live in one.
3. **Service the GPU only on core 0's thread.** A virtio queue can be
   serviced at any later time after the notification: the guest learns of
   completed requests from the used ring and the interrupt, not from the
   moment it wrote QueueNotify.

## Decision
Option 3.

- `Board::host_slots` (a bit per virtio slot), set by
  `Machine::set_gpu_on_host_thread(true)` for the GPU's slot.
  `vetro_gl_enable` calls it when it installs the WebGL executor, on the
  thread that owns the context. Host configuration: not in snapshots,
  nothing changes with the cores in turns.
- A core other than 0, in parallel, services every virtio device except the
  host's slots (`Virt::service_virtio_except`). If it touched one of them (an
  MMIO access to its slot), or the host changed it (`Machine::device`), it
  sets `Cores::host_due` and kicks core 0.
- Core 0 looks at `host_due` at the top of its run loop (a kick ends its JIT
  run at the next region boundary), in its WFI wait (it returns to its
  caller without leaving WFI), and in the host's `par_sync`, and then
  services the devices on its own thread. `stop_parallel` turns a pending
  `host_due` into `virtio_dirty`, serviced in turns.
- A device reset (Status = 0) is an MMIO write, done on the writing core's
  thread: gfxstream destroys its contexts and resources there and flushes
  the ops. Those batches read nothing back; the executor is wrapped in
  `ThreadBound` (vetro-wasm `gl.rs`), which keeps batches from other threads
  and runs them on the owner thread before its next batch, in order (the
  board's lock orders them). A batch with read-backs on another thread
  cannot happen (every queue is serviced by core 0); it would read zeros and
  is counted (`stray_reads`).
- The web app no longer keeps the cores in turns with `gpu=webgl`; the
  core Worker's `gl_execute` import stays a no-op that is never called.

Latency: a command another core submits waits until core 0 looks, at most
one JIT region (a kick zeroes its step limit) or, when core 0 sleeps in WFI,
the kick wakes it at once. Rendering stays on one thread, as it is in turns:
what runs in parallel is everything else.

Determinism, record & replay and snapshots are unaffected: they run with the
cores in turns, where `host_slots` is not looked at; one-core machines never
go parallel.

## Verification
- `machine::parallel::tests::a_host_slot_is_serviced_on_core_0s_thread`:
  two cores in parallel on threads, a virtio-blk slot marked as the host's;
  core 1 notifies its queue while core 0 only counts; every disk read runs on
  the host's (core 0's) thread and the request completes with the cores
  still in parallel. Red without `host_slots` in `Board::service_virtio_on`.
- `gl::tests::batches_from_another_thread_run_on_the_owner_thread`
  (vetro-wasm): deferred write-only batches, in order; no read off the
  owner thread.
- `.github/workflows/smp-webgl.yml` (push `smp-webgl/<name>`): Android's
  cold boot to the home screen in headless Chrome with `gpu=webgl`, 1 and 2
  cores, each twice; the page reports `parallelCores` and the GL counters at
  the home screen.

## Measurements
Android's cold boot in headless Chrome on hosted runners (4 threads, WebGL2
on Chrome's SwiftShader), `gpu=webgl`, `smp-webgl.yml` run 47077270991
(commit e8ba032), wall time from the page's start to the home screen:

| cores | run 1 | run 2 | guest time to home |
|---|---|---|---|
| 1 | 907 s | 937 s | 415 / 403 s |
| 2, in parallel | 615 s | 584 s | 241 / 247 s |

About 1.5x. Run 47072780510 (commit ba71308, without the probe): 1 core
847/1078 s, 2 cores 807/691 s. After the home screen, the probe opens
Settings: 9.5-10.0 s (`am start -W` TotalTime) with 2 cores against
10.8-13.5 s with 1; 68-73 frames presented in the next 20 s on both, the
same screen colors (57-58 on the home screen, 8-9 in Settings); no batch
from another thread (`deferred` 0, `strayReads` 0).

One difference not explained yet: before the home screen the one-core boot
runs about 7,800 GL batches with 17 GB read back by the guest (about 2.2 MB
each), the two-core boot 150-750 batches and 2 MB-1.4 GB. After the home
screen both behave the same.
