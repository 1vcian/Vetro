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

## Amendment (2026-12-06): a disk write without room, the visitor's words

VM job 00151 measured the other side of the same limit: Chromium installed
from the catalog took the written disk clusters from about 21,500 to 204,086
and the module's memory from 2.37 to 3.26 GiB, because every written 4 KiB
cluster of the phone's disk is held in the module's memory (Android has no
separate overlay). A few more large installs would leave no room for the
guest's own writes: today a new cluster's allocation then fails inside
virtio-blk, under the board's lock, a trap.

1. **A write that cannot be held stops the phone cleanly.** The
   copy-on-write layer asks for a write's new clusters fallibly, all of them
   before any piece is applied (`BlockBackend::prepare_write` for the whole
   request, then `write_sectors`); without room it returns
   `BlockError::Full` and changes nothing. virtio-blk leaves the request in
   the queue unacknowledged, as for data not arrived yet; the machine stops
   (`Stop::Blocked` on core 0, from whichever core serviced the queue:
   nothing traps, no lock is left held) and vetro-wasm reports it as the new
   stop code `STORAGE_FULL` (6, ABI 25). The page stops there, cancels a
   deferred save in progress and saves nothing; it says: "This page cannot
   hold more of the phone's storage, so the phone stopped before a write
   that did not fit. Reload the page to resume from the last saved phone."
   Not an I/O error into the guest: a block device cannot say "no space",
   and a filesystem taking write errors on /data goes read-only or
   inconsistent; a save after that would keep a damaged phone for good.
2. **Before that point, a warning.** Every 10 s the page compares the
   module's memory with what a save of the phone as it is would need
   (`vetro_snapshot_save_need`, ABI 25): when the two no longer fit in
   4 GiB, or the module has passed 3.5 GiB, the note under the progress line
   says "This phone is close to what this page can hold: large installs may
   not be saved, and a very large one may stop it."
3. **A refused save is explained.** The note under the progress line and the
   Save button's tooltip: "This phone could not be saved in this browser:
   what you have done since <the last save> will be lost if you reload or
   close this page. Keep the page open to keep it." It goes at the next save
   that works. An embedding page gets `{ type: 'vetro:save-refused', since }`
   (`docs/user/embedding.md`).

`vetro_disk_limit(vm, index, clusters)` (ABI 25, `?cowlimit=N` in the app:
N more clusters than now) makes the stop testable.

Tests: `cargo test -p vetro-platform a_write_the_overlay_cannot_hold`
(refused whole, no cluster added, nothing applied, the request not
acknowledged, the device says why); `tests/web/android-save.mjs` case
`storage full` (the demo phone with `cowlimit=32` stops with the words,
saves nothing after, and a page without the limit resumes the last saved
phone) and the note in case `refused`.

## Step 2 (2026-12-06): the part before the RAM streamed

A save in the foreground no longer holds the part of the snapshot before
the RAM in one buffer. `vetro_snapshot::Writer` gained a counting and a
streaming mode: `Machine::save_stream_with` runs `save_head` once counting
(every byte measured, compression included, the section lengths recorded
in the order the sections start), then again streaming (the counted
lengths written where a buffered writer backpatches them, the bytes given
to the sink in pieces of about 1 MiB, the content hash fed as they go). The
file is the one a buffered writer makes, byte for byte: old phones restore,
the ready-made ones and their lazy side files stay valid. vetro-gfxstream's
save reads the GPU's contents back one item at a time, in the order it
writes them, instead of all of them into one buffer.

What a save needs free in the heap is now one GPU item (bounded by all of
them) and 32 MiB for the stream's buffer and the compression's scratch,
whatever the disks' written clusters (`save_room`): for the phone after a
Chromium install, about 100 MiB instead of 984. The price is a second
compression pass over the part before the RAM (and a second read-back of
the GPU's contents).

Test: `cargo test -p vetro-machine --test save_peak` (a counting global
allocator): a save with 50 000 written clusters held 385 MiB above the
machine before this step and holds under 16 MiB with it. The deferred
save (ADR 0046) still copies the part before the RAM as it is: its cluster
copy-on-write trap is the next step (2b).

## Step 3 (2026-12-06): the restore pulls the part before the RAM

The restore no longer reads the whole part before the RAM into one buffer
either (`vetro_snapshot::PullReader`, `Machine::load_state_pulled`,
vetro-wasm ABI 26): devices restore from a 1 MiB pull window, and disk
copy-on-write clusters and GPU contents decode straight into place.
`load_head` is split so `load_before_plat` keeps what lazy restore relies on.

Tests: `cargo test -p vetro-machine --test restore_peak` and
`--test restore_old_file` (backwards compatibility with existing snapshots);
VM job `00187-restore-agent` (image `c60d1ad`, 4 cores online via `vetro-files`,
`android-save.mjs` + `--two --restore`):
- `refused` (`bgsave=0&savelimit=1`): refused in 1.0 s ("102 MiB needed"),
  note says "in this visit", phone goes on;
- `saved` (`bgsave=0`): 725 MB saved in 24.4 s, module memory unchanged at
  2,455,371,776 bytes;
- `storage full` (`cowlimit=32`): stopped cleanly (`StorageFull`), zero saves
  after, reload resumes last saved phone;
- `install two` (Chromium + Minesweeper + 381 MB APK copy inside the guest =
  299,122 dirty clusters): 2.13 GB snapshot saved in 55.1 s with zero heap
  growth (3,748,855,808 bytes before and after), restored in 9.9 s at
  3.61 GB heap with both apps present and identical `md5sum` on the copied APK.
