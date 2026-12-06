# ADR 0088 — A save the heap cannot hold is refused, and a trap stops the phone visibly

- Status: accepted (M4, 2026-12-06, branch `snapshot/save-without-memory`).
  Amends ADR 0028 (chunked snapshots) and 0046 (deferred saves: the
  foreground path they fall back to). vetro-wasm ABI 24.

## Context

VM job 00120 (the embedded phone, Minesweeper's phone, 4 cores) installed
Chromium from the catalog. The install ended ("Success", 276.8 s), the app
asked for a snapshot ("app installed"), the deferred save was refused ("no
memory for a deferred save with 99 MiB of GPU contents: save in the
foreground"), and then the whole machine stopped at once: core 0's steps,
cores 1-3's instruction counters and the guest clock frozen between two
reads 5 s apart, the host idle (load 0.07, one runnable thread), no adb
shell answering, until the job's limit. The core counters taken every 30 s
during the install show the cores advancing evenly until that moment: not a
core that does not step.

The foreground save (`vetro_snapshot_save_stream`) holds in the module's heap
the whole part of the snapshot before the RAM: the devices, the disks'
written clusters (about 4 KiB each, `cow × 4109 + 16 MiB` reserved up front)
and the GPU's contents read back (`vec![0; n]`, 99 MiB here) and compressed.
Its allocations are infallible. In the case where the deferred save was just
refused because a fallible probe of the same order failed, they fail too:
`handle_alloc_error`, an abort, a wasm `unreachable` trap. The board is a
`std::sync::Mutex` (`BoardCell`, ADR 0042); a trap does not unwind, so a
guard alive at that moment is never dropped and the lock stays held. In JS
`snapshotSaveTo` throws, `saveSnapshot`'s `finally` calls `resumeCores`, whose
`vetro_parallel_start` takes the board's lock on the machine Worker's own
thread and waits for it for good. The loop's `catch` (which would have said
"snapshot not saved") runs after that `finally`, so the last status line
stays the refusal of the deferred save. That is exactly what the dump showed.

The path is the same on main (868bb15): `saveSnapshot`, `saveSnapshotNow`,
`saveSnapshotBackground`, `resumeCores`, `persist.mjs` and the refusal rule
are byte-identical in main, the embedding branch and the candidate. A
visitor on the ordinary page can meet it after installing a large app.

## Decision

1. **vetro-wasm refuses a save it cannot hold, before it takes anything.**
   `vetro_snapshot_save_stream` first asks, fallibly, for what the save will
   hold in the heap (the writer's reserve, twice the GPU's contents, 32 MiB
   for the compression's buffers) and gives it back at once; without room it
   returns 0 with the reason in the message ("no memory for a save in the
   foreground (N MiB needed): the phone goes on unsaved"). Nothing is
   written, no lock is taken. `vetro_snapshot_save_limit(vm, bytes)` caps
   that amount for tests and measurements (`?savelimit=MiB` in the app).
   ABI 24.
2. **A refused save leaves the phone running and says so.** `snapshotSaveTo`
   throws an error with code `Memory`; the Worker resumes the cores, posts
   `save-refused` (`vetroState.saveRefused`) and the status line says the
   snapshot was not saved. The partial `<key>.new` is removed; the previous
   `<key>.snap` was never touched (it is replaced only by the move of a
   complete file).
3. **A trap inside vetro-wasm stops the phone, visibly.** After any
   `WebAssembly.RuntimeError` out of a save, the machine is not trusted: no
   `resumeCores` (it would wait for a lock nobody releases), the loop ends,
   and the page shows "Vetro stopped (the machine failed (…); reload the page
   to resume from the last saved phone)".
4. **A save in the foreground is visible while it runs.** The busy overlay
   on the screen says "saving the phone" with the MiB written so far, every
   32 MiB, so a long save does not look like a dead phone.

The probe in (1) is a bound, not a guarantee: an allocation that fails for
fragmentation after it, or a panic under the lock elsewhere, is still
possible. (3) makes that case a stopped phone with words and a way out,
never a frozen one.

## Not done here (headroom)

The threads build's shared memory is declared with a 4 GiB maximum
(`tools/wasm-threads.sh`, the whole wasm32 space) and the page creates it
with that maximum (`web/node/vetro.mjs`); in the dump the memory was 2.56 GB.
A higher maximum is not possible in wasm32. The room a save needs comes from
holding the part before the RAM whole: the disks' written clusters are
already in the module's memory and are copied into the writer, and the GPU's
contents are read back in one buffer. Streaming the written clusters straight
to the sink and reading the GPU's contents back in pieces would make a save's
extra need small and constant. That is a change of the snapshot writer
(vetro-machine, vetro-gfxstream), to be done next, with its own measurements.

## Tests

- `cargo test -p vetro-wasm save_without_room`: a save above the limit is
  refused with the reason, nothing is kept, the board's lock can be taken
  and the machine runs; without the limit the same save goes through and
  restores.
- `tests/web/save-memory.mjs` (threads build, Node): the cores run and stop,
  the heap is filled until 4, 24 or 64 MiB are free, a save is asked for,
  then the cores start and run again, each in a child process with a time
  limit. VM job 00133: on main 868bb15 the save with 4 MiB free trapped
  ("unreachable", in the writer's reserve, before the board's lock, so this
  small machine ran on); with this change 4 and 24 MiB are refused, 64 MiB
  saved, and the cores run after each.
- `tests/web/android-save.mjs` (build VM): the demo phone with `bgsave=0`,
  refused with `savelimit=1` (the phone goes on, an adb shell answers, no
  snapshot), and saved without it (a foreground snapshot, the phone goes on).
  VM job 00149, 4 cores in parallel: refused in 1.0 s with "269 MiB needed:
  21526 written disk clusters, 68 MiB of GPU contents; heap 2424 MiB";
  saved in the foreground, 725 MB in 22.2 s, the module's memory going from
  2,541,879,296 to 2,824,077,312 bytes during the save (the probe's estimate
  holds). `--install` (Chromium from the catalog, the page's own saves) is the
  real case; its run is in `docs/progress/M4.md`.

## Measured

Right after a restore the demo phone's save in the foreground needs about
270 MiB of spare heap (above), with the module at 2.4 GiB of its 4 GiB. After
a large install the written clusters grow by the app's size and its compiled
code, and the GPU contents with what is on screen: in VM job 00120 that need
did not fit, and the deferred save's probe (the same order, plus a second
copy of the GPU contents) had already failed.
