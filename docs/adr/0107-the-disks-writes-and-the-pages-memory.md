# ADR 0107 — The disk's writes and the page's memory: what they cost, where the ceiling is

- Status: proposed (M6, 2026-12-19, branch `disk/overlay-outside-memory`).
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

Runs: (filled in below as they come back).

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
