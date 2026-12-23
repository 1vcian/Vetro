# ADR 0107 — The disk's writes and the page's memory: what they cost, where the ceiling is

- Status: accepted, parts 1 and 2; option 3 open (M6, 2026-12-19/20, amended
  2026-12-23, branch `disk/overlay-outside-memory`).
  Roadmap item 0c, second half ("disk overlay outside page RAM"). Follows ADR
  0017 (the copy-on-write layer and its overlay file), 0046 (deferred saves),
  0088 and its amendment (a save or a write the heap cannot hold), 0098 (file
  drop), 0104 (the renderer's memory over an hour).

## Context

vetro-wasm is wasm32: one linear memory of at most 4 GiB holds the guest's
2048 MiB of RAM and the module's own heap. For Android every 4 KiB cluster
the guest ever writes to its disk is held in that heap (`CowBackend`,
vetro-platform: one `Box<[u8]>` per cluster in a `BTreeMap`); there is no
separate overlay file for Android (`web/app/worker.mjs`, `openDisk`): the
saved snapshot carries the clusters (ADR 0015), and a restore decodes all of
them back into the heap. virtio-blk offers no DISCARD, so a cluster once
written stays for the life of the phone, whatever the guest deletes.

The roadmap asks to move the written clusters out of the module's memory so
that large installs do not reach the 4 GiB ceiling. This ADR first measures
what the memory holds and what the ceiling does, then decides.

## What was already known (to verify, not to trust)

- ADR 0088 amendment, VM job 00151: Chromium (a 364 MiB APK) installed from
  the catalog took the written clusters from about 21 500 to 204 086 (+713
  MiB) and the module from 2.37 to 3.26 GiB. VM job 00187: Chromium,
  Minesweeper and a 381 MB copy inside the guest, 299 122 clusters (1.14
  GiB), module 3.75 GB (3.49 GiB); saved (2.13 GB) and restored at 3.61 GB.
- ADR 0088 amendment: a write the heap cannot hold stops the machine cleanly
  (`STORAGE_FULL`, the page's sentence "This page cannot hold more of the
  phone's storage…"), tested only with an artificial limit (`?cowlimit=`).
  The page warns once the module passes 3.5 GiB or a save no longer fits.
- ADR 0104, run 50525249021 (80 minutes of ordinary use, an app uninstalled
  and installed again every sixth cycle): the module's memory went from 2247
  MiB to 2684-3066 MiB and stayed there.

## Step 1: measurements

### The 80-minute sessions are not the disk (from run 50525249021's artifacts)

The live path's timeline samples `stats.memory` every 5 s. In the one-core
job the module grew in steps at 31-76 s (2247 → 2381 MiB, the first minutes
after the restore), at 236 s (→ 2611) and at 1082 s (→ 3066), and never
after; in job two-a at 248 s (→ 2682) and at 1048 s (→ 2945). Every large
step is the start of a deferred save ("app installed" at 237, 1085, 251 and
1053 s): `vetro_snapshot_bg_begin` asks fallibly for the writer's reserve
(clusters × 4160 bytes + 16 MiB + the GPU's contents) plus a second copy of
the GPU's contents, and the writer holds the copy of the part before the RAM
while the saver takes it. The memory never shrinks (wasm32), so the module
keeps the high-water mark of the first two saves. The disk's written
clusters at the end of the one-core job were 22 969 (90 MiB); ADR 0088
counted 21 526 right after the restore of an earlier ready-made phone, and
the fill runs below give this image's start. Either way, in 80 minutes of
ordinary use with six reinstalls of a 3 MiB app the copy-on-write layer
stayed under 100 MiB.

So ordinary use grows the module through the saves, not through the disk;
the disk's layer grows with what is written once and for all: installs,
downloads, dropped files.

### New counters

- `vetro_heap_used` (vetro-wasm, an addition without an ABI change): the
  heap's live bytes, from a counting wrapper around the system allocator
  (one relaxed atomic add per allocation and free). `memory - heapUsed` is
  the allocator's slack.
- `stats.heap = { used, saveNeed }` in the Worker's stats (`saveNeed`: what
  a save in the foreground would need now, the GPU's contents and 32 MiB,
  every 5 s).
- `tools/aosp/live-path.mjs`: every timeline sample gains `heapUsed`,
  `saveNeed`, `cow` (written clusters, all disks) and `cacheMiB` (base-image
  blocks held); `--fill PLAN` writes into the phone step by step (catalog
  installs, uninstalls, `dd` from /dev/urandom into /sdcard/Download, file
  drops, rm and fstrim, a save, a reload) and records after each step the
  module by part, the guest's free space, the renderer's VmData and what the
  page says.

Runs: `android-run/overlay-1` (CI run 50544192159, 2026-12-19, hosted
runners, the prebuilt tablet phone, `--webgl`, one core unless said): jobs
`ceil-dd` (Chromium from the catalog, then 256 MiB of /dev/urandom written
with `dd` into /sdcard/Download until the page stops, then a reload),
`giveback` (Chromium installed, uninstalled and installed again, 2 × 256
MiB, the files removed, 2 × 256 MiB again, a save, a reload), `ceil-dd-2c`
(as `ceil-dd` with two cores) and `ceil-drop` (256 MiB files dropped on the
screen, ADR 0098, until the stop).

### What the heap holds

The guest's RAM is not in the allocator's count (it is its own region of
the linear memory): the module is 2292 MiB right after the restore with 195
MiB of live heap, 81 MiB of it the ready-made phone's 20 719 written
clusters. Samples from `ceil-dd` (MiB; `cow` = written clusters × 4 KiB):

| s | step | memory | heap live | cow | what happened |
|---|---|---|---|---|---|
| 45 | start | 2292 | 195 | 81 | restored |
| 81 | Chromium downloading | 2625 | 436 | 81 | +240 MiB of heap before any cluster: the install's own buffers |
| 191 | Chromium installed | 3134 | 1075 | 704 | +623 MiB of clusters |
| 206 | "app installed" save starts | 3973 | 1138 | 738 | +839 MiB of memory at once: the deferred save's copy of the clusters (ADR 0046, `vetro_snapshot_bg_begin`: clusters × 4160 + 16 MiB + twice the GPU's contents, probed then held) |
| 236-316 | 4 × 256 MiB `dd` | 3973 | 1420 → 1863 | 1048 → 1478 | the heap refills the room the save gave back; the memory does not move |
| 333 | 5th `dd` | 4093 | 2030 | 1643 | **stopped: `StorageFull`** |
| 356 | reload | 2884 | 791 | 711 | the last saved phone (the "app installed" save) restored in 4.7 s |

`giveback`: the same install took the module to 3129 MiB and its save to
3962 MiB (+833 MiB at the save's start, with 703 MiB of clusters).

### How it grows with writes

- A write costs a cluster only the first time the filesystem uses that block
  of the disk. Chromium uninstalled and installed again: +0 clusters (`giveback`,
  179 939 before and after). 256 MiB written after the install's temporary
  copies had been freed: +12 MiB and +2 MiB of clusters; after removing 512
  MiB of files and writing 512 MiB again: +0. A fresh area of the
  filesystem: 256 MiB written, +313 MiB of clusters (`ceil-dd`, its first
  `dd`, the metadata included). The layer is the high-water mark of the
  blocks /data has ever used, not the sum of the writes.
- Nothing is ever given back to the module: the guest has no fstrim (the
  image has no `fstrim` binary) and virtio-blk offers no DISCARD; the memory
  of the module never shrinks (wasm32). A save and a reload give back what is
  not clusters (`giveback`: 3962 MiB before the reload, 2891 after, with the
  same 717 MiB of clusters).
- At the high-water mark every MiB of clusters costs about two: one in the
  layer, one in the copy the next deferred save makes of it.

### The ceiling

`ceil-dd`: the stop of ADR 0088's amendment, exactly as designed: no trap,
no I/O error in the guest, the tab alive (the renderer's VmData at most 6596
MiB, under Chrome's 8 GiB), the page's sentence "This page cannot hold more
of the phone's storage, so the phone stopped before a write that did not
fit. Reload the page to resume from the last saved phone.", and the warning
under the progress line since the save that followed the install. The
reload resumed the last saved phone in 4.7 s; the 1.25 GiB written after
that save was lost, as the sentence says.

### The ceiling, every run (runs 50544192159, 50548734871, 50550436521)

Ten runs drove the module to its limit (`ceil-dd` one core ×3, `ceil-dd-2c`
two cores ×4, `ceil-drop` one core ×3):

- **The stop.** 9 of 10: `StorageFull` with the page's sentence, the module at
  4089-4095 MiB, 1615-1653 MiB of clusters. 1 of 10 (`ceil-dd`, run
  50548734871): a trap in the run loop at 4072 MiB with 1628 MiB of clusters
  (some other allocation than a cluster failed first); the page said "Vetro
  stopped (the machine failed (unreachable); reload the page to resume from
  the last saved phone)", and the reload did that. Where it trapped was not
  recorded; the Worker now writes a trap's Rust frames on the status line.
- **The first reload after the stop failed in 6 of 10 runs** (all 4 with two
  cores, 2 of 3 with drops, 0 of 3 with `dd` on one core): "Something went
  wrong: RuntimeError: unreachable. Reload the page to try again." 0.4-0.8 s
  after the page opened, before any restore: the panic is in
  `Ram::with_consumers` under `Board::with_cpus` (vetro-machine), the new
  machine's 2 GiB RAM region (`Store::region`, `assert!` on `memory.grow`).
  The reloaded page runs in the same renderer, whose previous page still held
  its 4 GiB memory. **The second reload worked every time it was tried (3 of
  3)**, and so did every reload in the other runs: the saved phone is not
  damaged. Phones saved close to the ceiling restore in a fresh page: 1576
  MiB of clusters (a 2.67 GB snapshot) restored in 4.7 s at 3737 MiB.
- **Deferred saves stop after a large install.** With 0.7 GiB of clusters
  the deferred save's probe (twice the clusters, roughly) no longer fits:
  every later save went to the foreground ("deferred save refused: no memory
  for a deferred save with 46 MiB of GPU contents: save in the foreground"),
  each stopping the phone for the whole save (28 s for 1.9 GB in `giveback`).
- The renderer's VmData stayed at most 6.1-6.6 GiB: Chrome's 8 GiB data
  limit (ADR 0102) was not what stopped any run.

### The two numbers

- **G**: from the restore to the stop the module grew by 1801 MiB and the
  clusters by 1562 MiB: 87 %. At the stop the live heap was 2030 MiB, of
  which 1669 MiB clusters (with the allocator's 64-byte headers): 82 %.
- **R**: 1562 MiB of new clusters from the ready-made phone to the stop,
  with one deferred save in between.

By the rule below the move pays (G ≥ 70 %, R < 2 GiB). The rule does not
weigh a cheaper step the measurements show: the deferred save's copy of the
clusters is 0.8 GiB of the 1.8 GiB of growth. Without that copy (the save
sharing the clusters it has to write instead of copying them, copying only
a cluster the guest rewrites while the save runs) R would be about 1.5 + 0.8
= 2.3 GiB, over the rule's 2 GiB, and deferred saves would keep working
after a large install.

### What step 1 proposes (for the owner's decision; nothing built yet)

1. **The failed reload** (small, every visitor who reaches the ceiling meets
   it): the new machine's RAM region asked for fallibly, and the page waiting
   and retrying while the previous page's memory goes, with a sentence if it
   does not ("close this tab and open Vetro in a new one; your saved phone
   is kept") instead of "RuntimeError: unreachable". A test: a machine
   created in a memory that cannot grow to its RAM fails with the reason.
2. **The deferred save shares the clusters** (medium: vetro-platform's
   copy-on-write layer and the deferred writer, no format change): about 0.8
   GiB more room after a Chromium-sized install, and deferred saves after it.
3. **The clusters out of the module's memory** (large: where a save and a
   restore take them from, the kill-safe agreement of overlay file and
   snapshot, export and import, migration of today's phones): the roadmap's
   item. After 2, the rule above says it does not pay; before 2, it does.

## Stop rule (written before any change of behaviour)

Two numbers decide:

- **G**, the share of the module's growth that is the disk's written
  clusters, over the write steps of `--fill` (installs, `dd`, drops):
  Δ(clusters × 4 KiB) / Δmemory.
- **R**, the room: MiB written into the guest from the ready-made phone
  (fresh restore, after its first save) to the stop.

The move of the clusters out of the module's memory pays only if **G ≥ 70 %
and R < 2 GiB**. Below 70 %, moving the clusters leaves at least a third of
the growth where it is, and the same ceiling arrives after less than 3.3
times the writes; the work (the snapshot's head, the deferred save, the
restore, crash safety, export) is not worth a factor that small. At 2 GiB or
more of room (the size of the guest's RAM, about three Chromium-sized
installs on top of the ready-made phone) the ceiling is beyond what a visit
to a phone in a tab does, and the risk to the saves that work today is not
worth it.

Independently of the move: the ceiling must be a **handled case**. If
driving the module to it gives anything other than the worded stop of ADR
0088 (a trap, a guest I/O error, a dead tab), or if the saved phone does not
reopen after a reload, that is fixed in this unit first, with a test, whatever
G and R say. If the move does not pay, the unit ends there: the ceiling
handled, the real limit written for users in `docs/user/`, the numbers here.

## Decision, part 1 (2026-12-20): the RAM asked for fallibly, the page waits for it

The coordinator's decision on the proposals: 1, then 2, then measure again;
3 only after that.

- `vetro_machine::reserve_ram(size, limit)` (new, `pub` in vetro-machine;
  used by vetro-wasm): whether the RAM can be had now. A RAM above
  `isize::MAX` (wasm32, Android's 2-3 GiB) is grown with `memory.grow` and
  put in the list of free RAM regions, marked as still zero, so that the
  machine built next takes that very region (without clearing 2 GiB again);
  a smaller one is a fallible probe of the allocator. Every
  `vetro_machine_new*` asks first and returns null when it cannot;
  `vetro_machine_new_failure()` says why (1: memory, 2: cores). No ABI
  change: an addition JS calls only where it exists. `Machine`
  (web/node/vetro.mjs) throws an Error with code `Memory`.
- The Worker (`newMachine`, web/app/worker.mjs) asks again every second for
  20 s, with a status line ("waiting for the browser to give back the memory
  of the page before this one"); after that the page says: "The browser has
  not given back the memory of the page before this one yet, so the phone
  could not start. Reload the page once more, or close this tab and open
  Vetro in a new one: your saved phone is kept." Never "RuntimeError:
  unreachable".
- The page that stopped answering on a third reload (run 50550436521,
  `ceil-dd-2c`): the renderer's VmData had reached 8149 MiB, Chrome's 8 GiB
  data limit (ADR 0102), and stayed there; no crash event. The same cause:
  the reloads before it had not released their memory in that renderer
  (5.2 GiB after the failed reload, 8.1 GiB after the one that worked).

Result (run 50560367739, `android-run/overlay-4`, 2026-12-20, the same four
ceiling jobs as run 50550436521): **the first reload after the stop gave
the phone back in 4 of 4** (before: 6 failed of 10). Two of them (both with
two cores) found the RAM taken at first and had it after 3 and 4 tries,
2.3 and 3.0 s ("the phone's memory was had after 4 tries, 3.0 s"); ready in
7.8 and 8.2 s. The one-core and drop jobs reloaded three times each, every
time ready in 4.4-6.6 s. The run-loop trap of run 50548734871 did not come
back (4 of 4 stops were `StorageFull`).

Not fixed by this: **with two cores, the reload after that one hangs.** In
both two-core jobs the second (`ceil-dd-2c`) or third (`ceil-dd-2c-b`)
reload left the page without an answer, the renderer's VmData at 8140-8191
MiB: each reload of the two-core page keeps the previous page's memory in
the renderer for a while (VmData 5.3 GiB after the first reload with a
3.1 GiB module), and the next one reaches Chrome's 8 GiB data limit. With
one core three reloads in a row stayed at 5.1-6.1 GiB. A page with the same
renderer cannot ask Chrome to free the previous page's memory; ending the
machine's Worker (and with it the core Workers) when the page goes for good
(`pagehide`, not persisted) is being measured (`android-run/overlay-5`).

Test: `tests/web/ram-region.mjs` (in `tools/web-test.sh`): the module's
memory grown from JS to leave 1 GiB, a 2 GiB machine asked for, in the
ordinary and the threads build, one core and two: refused with code
`Memory`, then a small machine runs. Without the change it is a trap.
`cargo test -p vetro-machine reserve_ram`.

## Design, part 2 (2026-12-20, before the code): the deferred save shares the clusters

Today `vetro_snapshot_bg_begin` reserves `clusters × 4160 + 16 MiB + GPU`
and the deferred writer copies every written cluster into its raw head
(ADR 0046); the copy lives until the pump has handed the head to the saver.
With 0.7 GiB of clusters that is 0.84 GiB more at once, kept as the module's
high-water mark, and past about 0.7 GiB it no longer fits and every save
goes to the foreground.

- **What is shared.** The copy-on-write layer's clusters become
  reference-counted (`Arc<[u8]>` in `CowBackend`, vetro-platform). A
  deferred writer that shares (`Writer::deferred_sharing`, vetro-snapshot)
  takes, for each cluster, a second reference instead of its bytes
  (`compress_shared`): the same `Blocks` mark at the same raw offset, the
  bytes left out of its buffer and given later. Its output is a `Raw`
  (owned bytes and shared pieces in order) instead of a `Vec<u8>`; the raw
  stream it gives, piece by piece, is byte for byte the stream the copying
  writer holds. Every other writer (foreground, counting, streaming) treats
  `compress_shared` as `compress`.
- **For how long.** From the save's start until the pump has given that
  cluster: each shared piece is dropped as soon as it has been copied into
  the 4 MiB piece handed to the saver Worker, so the save holds at most what
  it has not given yet, and nothing once the head is through (the head
  goes first, before the RAM, as today).
- **A guest write to a shared cluster during the save.** The layer's write
  path takes `Arc::make_mut`: a cluster with a second reference is copied
  first (4 KiB), the save keeps the bytes of its instant, the guest writes
  the copy. The same rule as the RAM's write trap. A write's room check
  (ADR 0088 amendment, `room_for`) counts these copies as new clusters, so
  a write that cannot get them is still the clean `StorageFull` stop, never
  a trap inside the device.
- **What `bg_begin` asks for.** With sharing: the marks and references
  (about 64 bytes a cluster), 16 MiB and the GPU's contents twice, instead
  of 4160 bytes a cluster.
- **Unchanged.** The assembler, the plan, the file (no snapshot format
  change: the bytes are those of the instant the save started); the order
  of ADR 0046 and the kill-safe swap of ADR 0097 (the snapshot replaces the
  previous one only when complete); a restore or another save voids the one
  in progress (its references are dropped with it); export and import (ADR
  0097) read the finished file; the foreground save (ADR 0088 step 2)
  already streams the clusters.
- **The knob** (before the flip below). `?bgshare=1` turns sharing on (`vetro_snapshot_bg_share`,
  an addition without an ABI change); the default stays the copy until the
  flip, which is a separate last commit.
- **Measured before and after, in one push** (`--fill` with
  `install:chromium,dd:256*16,reload`, `bgshare=0` against `bgshare=1`): the
  module's high-water after the install, whether the saves after it are
  deferred or in the foreground, the room (new clusters at the stop), each
  save's time and the phone's pause (`saveMs` on the machine's thread).

## Part 2 measured (run 50564572460, `android-run/overlay-5`, 2026-12-20)

`--fill install:chromium,dd:256*16,reload`, one core, the copy (`share0`)
against sharing (`share1`, `share1-b`) in one push:

| | copy | share | share (b) |
|---|---|---|---|
| module after Chromium and its "app installed" save (MiB) | 3954 | 3120 | 3134 |
| the save: start on the machine's thread / all its time there (ms) | 436 / 927 | 155 / 556 | 218 / 788 |
| the save in the saver Worker (s) | 15.9 | 18.6 | 18.3 |
| deferred or in the foreground | deferred | deferred | deferred |
| clusters at the stop (MiB) | 1629 | 1634 | 1642 |
| module at the stop (MiB) | 4089 | 4082 | 4090 |
| the reload after the stop | 4.8 s | 4.7 s | 4.7 s |

Sharing takes 0.82 GiB off the high-water mark a large install leaves
and a third to a half of the save's start off the machine's thread. **It
does not raise the ceiling**, against what step 1 projected: the copy is
given back when the save ends, and the clusters written after it fill that
room; the stop comes at the same 1.63-1.64 GiB of clusters, with the live
heap at about 2.02 GiB either way. What sharing changes at the ceiling is a
save that starts close to it: copying, a deferred save no longer fits once
the clusters pass about 0.7 GiB (the earlier runs' "deferred save refused
... save in the foreground", the phone paused for the whole save); sharing
keeps it deferred. In this plan the only save came before the `dd` steps
(the copy was deferred in this run, refused in two of three before), so
that case is measured next with a save after each step.

The correction matters for option 3: the room R stays about 1.6 GiB of new
clusters with or without option 2, so by the stop rule the move of the
clusters out of the module's memory still pays; it is the only one of the
three that moves the ceiling.

### A save after every step (run 50568526728, `android-run/overlay-6`)

`--fill install:chromium,save,dd:256,save,...` (the page's Save state
after the install and after each 256 MiB), one core:

| | copy | share |
|---|---|---|
| the five saves | all in the foreground | all deferred |
| the phone paused per save (machine's thread) | 26.3, 30.8, 31.4, 33.2, 36.0 s | 0.70, 0.84, 0.78, 0.82, 0.95 s |
| the save in the saver Worker | - | 16-21 s |
| snapshot sizes (MiB) | 1633, 2116, 2190, 2347, 2603 | 1546, 2119, 2193, 2347, 2604 |
| module's high-water (MiB) | 4055 | 4064 |
| clusters at the stop (MiB) | 1649 | 1637 |
| the reload after the stop | 4.7 s, the last save (1454 MiB of clusters) | 4.8 s, the same |

Once a phone holds about 0.7 GiB of written clusters (one large app), the
copy cannot start a deferred save any more, and every save after it stops
the phone for half a minute; sharing keeps every one deferred, under a
second on the machine's thread. The ceiling is the same.

### Reloads in a row (run 50568526728)

Three reloads of the ready-made phone, the renderer's VmData (MiB, the
largest per phase), with and without the machine's Worker ended at
`pagehide` (`&unloadstop=1`, an experiment on the temporary branch only):

| cores | without: ready | without: VmData | with: ready | with: VmData |
|---|---|---|---|---|
| 1 | 3.9-4.0 s | 3950-3966 | 3.3-3.5 s | 3949-3994 |
| 2 | 4.7 s | 4112-4133 | 2.9-3.1 s | 4166-6556 |
| 4 | 3.2-3.3 s | 4136-6459 | 3.7-3.9 s | 4087-4134 |

Ordinary reloads stay well under the 8 GiB limit with or without it; the
peaks of 6.4-6.6 GiB (a reload while the page before it is still in the
renderer) come with and without. In the ceiling case (run 50564572460,
`unload-2c`, two cores) the Worker ended at `pagehide` did not prevent the
hang: the second reload stalled at 8191 MiB as without it. Ending the
Worker at `pagehide` is therefore not proposed: no measured gain. Checked
against ADR 0091 all the same: the machine lock is held by the page, not
the Worker (nothing changes there); a save started when the page went
hidden is cut by the page's own end a moment later in any case (the
kill-safe swap of ADR 0097 keeps the previous phone); a page kept in the
back/forward cache (`persisted`) was left alone.

The two-core hang after repeated reloads of a phone at the ceiling stays
open: two pages of nearly 4 GiB each in one renderer pass Chrome's 8 GiB
data limit, and nothing the new page does frees the old one sooner. The
user guide says what to do (`docs/user/troubleshooting.md`, Memory).

### At the ceiling with two cores: a core Worker failed (run 50564572460)

In `unload-2c` the stop at the ceiling was not `StorageFull` but "Something
went wrong: Error: core 1 stopped: its Worker failed": a trap in core 1's
Worker (an allocation other than a cluster, as in the one-core trap of run
50548734871). Where is not known: the machine's error now carries the core
Worker's Rust frames (`trapFrames`, web/node/vetro.mjs), so the next one
says it. 2 traps in 20 runs to the ceiling so far (the other 18 the worded `StorageFull`); the reload after them
gave the phone back.

### The flip (a separate commit)

The page's deferred saves share the clusters by default; `?bgshare=0` keeps
the copy. vetro-wasm's own default (`vetro_snapshot_bg_share` off) is
unchanged, so the Node tools, Vetro Connect and the tests that do not ask
for it save as before.

## Amendment, 2026-12-23: merged with ADRs 0108 to 0112

### Two waits in one start

A start after a reload now waits twice for the page before it: for its
files (ADR 0112, 15 s in all), then for its memory (part 1, 20 s). The order
is fixed: the files' lock comes free when the old Workers have ended, and
their memory can only go after that. Three things were changed for them to
meet safely:

- The files' limit was a point in time set at the start, so a long wait for
  memory used it up: a file still open after it would have been refused at
  once and the phone booted cold. The time spent waiting for memory is now
  given back (`waitForRam`, `web/node/ram-wait.mjs`; `extend`).
- A machine built a second time in the same start (a phone saved with another
  core count or on an older image) and refused its memory was caught as
  "snapshot cache not available", and the start went on with the machine just
  freed. It now ends with part 1's words, the saved phone untouched.
- Each wait is said on the status line in its turn; neither replaces the
  other while it lasts. The longest start before the page gives up is 35 s.

At the ceiling with two cores (run 51226197922): the first reload waited 2-6
ms for the files and 2.0 and 2.1 s for the memory (3 tries), and resumed the
saved phone in 6.7 and 6.8 s; the second in 4.7 s. The hang of the second
reload described above did not come back in these 2 runs. With one core
neither reload waited.

### Phones saved before and after

The snapshot's format and key are unchanged. On one origin and one Chrome
profile, the site of `dev` (0059d327) and this one opened each other's phones
five times in a row (dev, new, dev, new, new), each writing 96 MiB more and
checking every file written so far (run 51226205474): all resumed, all files
as written. The ready-made phones on the bucket have the key this vetro-wasm
computes (`prebuilt-key.mjs --require` in every phone run).

### The sharing itself

- `tests/web/snapshot.mjs` H (every CI run): a guest kernel writes 73 clusters
  or more, a sharing save starts and is held back while the guest writes other
  bytes over every one of them, then is taken. The file must be the
  synchronous save of the instant it started, the machine must keep the new
  bytes, and the restored machine must have the old ones.
- With the copy before a write taken out (a mutation, by hand), the two Rust
  tests of part 2 fail: "the save kept the bytes of its instant", "the file of
  the save's instant". In safe Rust a cluster with two references cannot be
  written at all.
- Phone test `android-save-large`: 1.1 GiB of written clusters, saved in the
  background, restored, both large files as they were before the save.

Saves after every step (as in run 50568526728), the fifth at about 1.46 GiB of
clusters: with the copy the first in the background and four in the foreground
(31-37 s each, run 51226197922); sharing, all five in the background in 3 of 3
(run 51231052877), and in 3 of 3 again on the final code (run 51235076913:
0.7-1.4 s on the machine's thread each). A larger margin in what a sharing save asks for first was
tried and taken back: it sent the fifth to the foreground in 4 of 5 runs
(51226197922, 51231047613). The buffer is now smaller by what the lists beside
it need; the total asked for is the same.

### Where the trap at the ceiling is

The trap that part 1 could not place is a `Vec` growing in vetro-gfxstream
(`handle_alloc_error`, named by the frames on the status line): at the ceiling
a graphics command needs memory before the disk does. It came with the copy (1
of 1) and with sharing (5 of 11 in the runs above, which save after every
step; 0 of 3 in the runs that only write); the reload after it resumed the
last save every time (6 of 6). Whether sharing makes it likelier than the copy
is not known. It is not fixed here.

### Not this ADR's: files that go wrong in the guest

The large phone's test found that a 364 MiB file copied inside the guest is
sometimes wrong before any save: whole 4 KiB pages of unrelated bytes. It
happens on `dev` too (0059d327: 1 phone of 3 with one copy, run 51227735874; 6
of 6 with eight copies, run 51230820800; this branch 6 of 6, run 51230825530).
In all 22 phones what a save held came back from the restore unchanged. See
docs/progress/M6.md.
