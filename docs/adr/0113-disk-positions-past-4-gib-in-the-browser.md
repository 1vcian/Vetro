# ADR 0113 — Disk positions past 4 GiB in the browser: 64 bits, and the phones saved without them

- Status: accepted (M6, 2026-12-23, branch `cpu/guest-file-corruption`).
  Amends ADR 0017 (the overlay file's version for large disks); the snapshot's
  format version and key stay (ADR 0031).

## Context

Large files copied on the phone's `/data` sometimes came back with whole
4 KiB pages of random-looking bytes, in runs of consecutive pages (runs
51227735…, 51230820800, 51230825530).

**Cause.** The copy-on-write layer of the disk (`CowBackend`) took the
position of a request from `byte_range`, which returned a `Range<usize>`. In
WebAssembly `usize` is 32 bits: the position started again from 0 every
4 GiB. The phone's disk is 15 GiB; `/data` begins at 7235 MiB, so the disk's
8 GiB are 957 MiB inside it. The code is from 2026-09-24 (aede145f); on a
64-bit host it is right, which is why no native test, nor QEMU, showed it.

Two things follow.

1. *A read that does not find what was written.* A request is served in
   pieces of 64 KiB. A piece that begins below 8 GiB and ends after it kept
   counting past 4 GiB (its clusters stored at "4 GiB + n"); a read that
   begins after 8 GiB looks at "0 + n". It finds the disk's first clusters,
   which the guest then decrypts: random-looking bytes, at most 15 pages,
   always at the same place of the disk, the same bytes on every phone.
2. *Two places of the disk that are one.* Whatever `/data` writes past
   957 MiB lands on the first gigabytes of the disk: the `metadata`
   partition (the keys of `/data`) and the system partitions, which the
   guest reads as damaged from then on; and `/data` past 5053 MiB lands on
   `/data` past 957 MiB.

**Observed** (image 160cb2d, the ready-made phone, Chrome on hosted runners):

- Raw reads of the whole disk from the guest, past its cache (run
  51258123719): 100, 200 and 400 MiB after 8 GiB are, byte for byte, 100, 200
  and 400 MiB after 0. After two copies of a 364 MiB file the partition
  table, `metadata` and the first 133 MiB of `super` hold `/data`'s
  ciphertext, and the wrong pages of the next wrong copy are the first ones
  after 8 GiB.
- The same wrong bytes at the same place in two phones, with the JIT and with
  the interpreter (run 51253734480); none on a small disk of its own, with
  the phone's kernel, encryption and copy, under Vetro and under QEMU (runs
  51253734480, 51255279416).
- The three ready-made phones on the bucket (the default phone, its demo
  copy, the tablet; made on 2026-12-08 by the page in Chrome) hold only cut
  clusters, and 512 of them, 2 MiB, cover MiB 1135 and 1136 of the disk, in
  `system_ext`: the file `/system_ext/apex/com.android.vndk.v30.apex` reads
  damaged in every phone so far (runs 51259523946, 51259526363).
- After the copies, in the page of eaaf3c51, the guest's own `dd` no longer
  ran once its cache was dropped (run 51264653408).

**Inferred.** The effect on other files than those of the tests (an app's own
files and databases, a second visit to `metadata`): they take the same path;
no damage to them was looked for one by one.

**Other cuts of the kind.** Read for a position, size or index that can pass
4 GiB and goes through `usize`, `u32` or a 32-bit JavaScript operator:
`vetro-platform` (blk, virtqueue, mmio, gpu, vsock), `vetro-snapshot`
(overlay, pull, lazy, deferred, blocks), `vetro-machine` (snapshot, lazy,
record, files, board), `vetro-wasm` (disk, lib, replay), and `disk.mjs`,
`persist.mjs`, `prebuilt.mjs`, `phonefile.mjs`, `lazy*.mjs`,
`background-save.mjs`, `recording.mjs`, `vetro.mjs`, the Workers. `HostDisk`
and the JavaScript side count in `u64` and in Numbers (the `>>> 0` are
module addresses and fill words). Three lengths in `deferred.rs` were cut
before being limited to a buffer (a saved file of exactly 4 GiB would not
have ended): limited first now. The rest is guest RAM (at most 3 GiB here)
or a part of a file already bounded.

## Decision

1. `byte_range` returns `Range<u64>`; only `MemBackend`, whose bytes are in
   memory, turns it into `usize`.
2. **Saved phones are read as they were written.** A saved disk larger than
   4 GiB without the new mark, and with no cluster past 4 GiB, was saved with
   cut positions. Its clusters are kept apart (`cut`): a cluster of the disk
   that has not been written since is looked for there under the number a
   piece across 4 GiB gave it (case 1: those pages are found again), then
   under its cut number. Where both are there (at most 15 pages) the file does
   not say which is newer: the first is taken, because f2fs writes in long
   requests and few of them begin in those 60 KiB. (The other order, tried
   first, gave a copy 10 wrong pages of which the old page had read 7 right,
   run 51273694704.) A new
   write goes to its own position and no longer reaches the others.

   A cut cluster is let go when its place is written again, unless a lower
   position the guest writes may still need it (`metadata`, for the first
   64 MiB of `/data` past 8 GiB). Without this a phone with 1160 MiB of
   written clusters held its rewritten files twice and stopped with
   `StorageFull` at the second or third copy (runs 51264657272, 51266569359,
   51266572778, 51270539293, 51270543936, 51271532469, 51271533009). The
   positions 4 GiB further up are not considered: the phone's f2fs is mounted
   with `alloc_mode=reuse` (the lowest free segments first), so it gets there
   only with 4 GiB in use, more than the page's memory could hold; measured,
   the last segment in use after the copies is 1015 of 4065 (2 GiB).

   A native build's file has true positions and no mark. An Android phone's
   always has a cluster past 4 GiB (`/data` begins at 7 GiB), so it is read
   right. A native machine with a disk larger than 4 GiB that wrote only
   below 4 GiB would be taken for a cut one: what it wrote would also show
   4, 8 and 12 GiB further on. No page makes or offers such a file (the
   ready-made phones are made by the page or by vetro-wasm in Node).
3. **The bytes the guest never writes are the image's.** Which place a cut
   cluster belongs to cannot be told from its number, but the guest never
   writes the partition tables and the system partitions: the page declares
   them (`vetro_disk_base_only`, ABI 31, from the disk map), and there a phone
   saved with cut positions reads the image. This gives back to the phones
   already saved, and to the ready-made ones, the system bytes that `/data`
   had covered: the ready-made phones need not be made again.

   The guest's own memory is saved with the phone, with the damaged system
   pages its cache held: after the restore the kernel log had `erofs:
   corrupted dir block` (run 51271532469) with the disk already right. So the
   page has the guest drop its clean cache, once, in a phone a visitor saved
   whose clusters covered system bytes (`vetro_disk_covered`,
   `REREAD_COMMAND`; not in a ready-made one, where it would only cost time).
   Pages a running process has mapped stay as they are until it ends.
   Without it four of the phone's seven apps crashed when opened (contacts,
   clock, gallery, WebView shell; runs 51266569359, 51266572778, 51270539293,
   51270543936), with it none (runs 51277135857, 51277135495; the untouched
   ready-made phone has one crash of its own, a WebView service, there too).
4. A disk larger than 4 GiB is saved with bit 63 of its size set, then its
   clusters under their true numbers, then the `cut` ones left. The code
   before this one refuses such a file ("disk size"). Disks of up to 4 GiB
   are saved byte for byte as before.
5. **An older page never touches a phone saved by this one.** Refusing is not
   enough: the older page (a tab left open, the site put back) says "snapshot
   not used", starts another phone and saves it under the same name, over the
   visitor's. So this version keeps its phones under names of their own
   (`web/node/phonestore.mjs`: `w64.<key>.snap`), which the older page does
   not find: it starts a ready-made phone and keeps that one apart. A phone
   under the old name is read from there until the first new save, which
   replaces it as any save replaces the one before. With a phone under both
   names, this version uses its own and leaves the other. The older page's code
   cannot be changed: it says nothing about the newer phone. A phone exported to
   a file (ADR 0097) has version 2, which an older page refuses in words
   ("made by a newer version"); version 1 files are still read.
6. The overlay file (ADR 0017; no Android phone uses it) has version 2 for a
   disk larger than 4 GiB; in the browser a version 1 file of such a disk is
   discarded with the message a damaged one gets, since its clusters are
   under cut numbers.

## What cannot be repaired

A page of `/data` or `metadata` already overwritten by another is gone: the
phone keeps it as it is. Files made from a page read wrong (a copy) stay
wrong. The keys of `/data` are in `metadata`: in a phone whose `metadata` was
written over, a restart of Android inside the phone may not find them (not
tried; a reload of the page does not restart Android). "Delete saved data"
gives a new phone.

## Cost

Memory: a cut cluster and its rewritten one are both held only where
`metadata` may need the first (at most 64 MiB).

Per request, in WebAssembly (Node, `CowBackend` alone, code before / after,
run 51265053187, the best of several passes): a written cluster 206-274 /
199 ns per 4 KiB with the clusters of a ready-made phone, 400 / 388 ns with
100,000 clusters; a cluster of the image 146-147 / 143 and 156 / 148 ns; a
save 220-224 / 217 ms and 893 / 897 ms; a restore 290-296 / 291 ms and 1046 /
1028 ms. Nothing measurable. (Measured before clusters were let
go; that adds a few map lookups to the first write of a cluster, only in a
phone saved with cut positions.)

In the phone, the same job on the same machine, a copy of 364 MiB written
from a cold cache in the old page (copies 2 and 4) and in this one (copies 1
to 4), mean seconds: 35 / 34 (run 51273694704), 23 / 22 (51273696958), 29 / 28
(51277135495), 37 / 37 (51277135857); read back 23 / 23, 15 / 15, 18 / 18,
23 / 21. A background save of the phone after eight copies: 986 ms on the
machine's thread and 15.8 s in the saver before (run 51264661738), 722-1139 ms
and 15.9-16.4 s after (runs 51264642230, 51264645682, 51264650271).

## Tests

- `tests/web/far-disk.mjs` (ordinary CI, `tools/web-test.sh`): the guest
  kernel, in WebAssembly, on a 16 GiB disk; copies across and past 4, 8 and
  12 GiB, read back from both sides. Without the fix 9 of its 10
  reads are wrong, with the JIT and with the interpreter; with it none (run
  51269057894, both on the same machine).
- `cargo test -p vetro-platform`: a phone saved with cut positions, saved
  again, pulled; the rewritten clusters let go; a native file; a disk of
  4 GiB.
- Phone tests on demand (`tests/web/android-disk-files.mjs`): `disk-files`,
  and `disk-files-old`: the page of eaaf3c51 writes and saves, this one opens
  that phone, writes and saves, the old one comes back, then this one again.

| Phone in Chrome, 364 MiB copies | Before | After |
|---|---|---|
| Copies that read wrong | 14 of 32 (runs 51259268223, 51259273394, 51259276846, 51264661738) | 0 of 48 (runs 51259315671, 51259319917, 51259322636, 51264642230, 51264645682, 51264650271) |
| System partitions' MiB that differ from the image, at the start | 2 of 26 | 0 of 26 |
| the same after the copies | 5 of 26 | 0 of 26 |
| Files after a save and a reload | as before it | as before it |
