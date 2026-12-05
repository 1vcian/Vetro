# ADR 0078 — Lazy restore of a ready-made phone: the RAM on demand

> **Interim note (2026-12-04), for whoever remakes the phones: the `.snap`
> format does not change.** Lazy restore works on every format-4 snapshot as
> it is, the published phones and the "r2" phones included, through a side
> file (`<key>.lazy`) made later from the finished `.snap`. Nothing has to
> ride on the remake of the phones.

- Status: proposed (M10, 2026-12-04). Builds on ADR 0015 (snapshot format),
  0028 (chunked restore), 0031 (ready-made phones), 0044 (disk prefetch
  list), 0046 (deferred saves and the RAM write trap), 0042/0068/0074
  (parallel cores, one phone for every core count).
- Branch `snapshot/lazy-restore`. Prototype behind `?lazy=1`, off by default.

## Context

On a first visit the page downloads the whole ready-made phone (published
light phone, image fc198d7: 693.4 MiB) and checks it before anything is
shown. The disk already arrives on demand (ADR 0014, 0044); the snapshot's
memory does not. The idea (QEMU's post-copy migration): restore processor
and devices, show the phone, bring the RAM in when it is first touched and in
the background in the order it is used.

What the published light phone holds (`lazy-index` example on
`273917ced71ab0d11b6498794483e19b.snap`, Mac):

| | MiB | share |
|---|---|---|
| whole snapshot | 693.4 | |
| head: everything before the `RAM ` section (devices, disk copy-on-write layer, GPU contents) | 84.9 | 12% |
| `RAM ` section (2048 MiB of RAM, 341 421 non-zero pages = 1334 MiB) | 608.5 | 88% |

So a lazy restore needs 84.9 MiB before the phone can start instead of
693.4 MiB: at 20, 50 and 100 Mbit/s that is 36, 14 and 7 s of transfer
instead of 291, 116 and 58 s (bytes divided by the line rate; the measured
times on the user path are in "Measurements"). The phones are written with
one entry per page (encodings 0, 1 and 2), so a fault can fetch a small
piece.

## Decision

### No format change: a side file

The `RAM ` section is the last section of a snapshot; its entries name their
own pages; `lzh` frames (encoding 3) are self-contained; the only reference
between entries is encoding 2 ("same bytes as earlier block `s`"). So the
section can be cut between entries into **pieces** that can each be decoded
alone, and a side file says where they are. `vetro_snapshot::lazy::Index`
(made by `Index::build` from the finished `.snap`, example
`cargo run --release -p vetro-snapshot --example lazy-index -- <snap> <out> [order]`):

- every piece: byte range in the `.snap`, SHA-256 (target 64 KiB, cut only
  between entries: 9544 pieces for the light phone);
- the piece that writes each non-zero page (runs of pages); for an
  encoding-2 page, the piece that holds its entry (whose checked bytes name
  the source);
- encoding-2 sources copied by pages of other pieces (a hint for keeping
  their snapshot bytes: the guest may change the source page before the copy
  is made);
- the pieces in the order of first use (from a traced session, as the disk's
  prefetch list);
- its own SHA-256, and the snapshot's length, configuration hash and
  checksum, which a restore compares with the head it has.

Light phone: 1.0 MiB (0.15% of the snapshot). Old snapshots, phones without
a side file (404) and visits without `?lazy=1` restore the old way.

### Absent pages in the RAM

`vetro-machine` `Ram` keeps one bit per page, "absent", next to the bytes, in
`Store`, the only owner of the RAM's bytes. `Machine::load_state_lazy(head,
index, fetch)` restores everything before the RAM, marks absent every page
the snapshot writes and zeroes the others. Then:

- every access through `Ram` first calls `ensure`: one atomic load of the
  count of absent pages (zero once complete) and, if not zero, the bit of
  each page touched; an absent page is a **fault**: its piece is fetched with
  the blocking `fetch` on the thread of the access, checked (SHA-256, pages
  named by its own entries, page count), decoded and written, and the
  access goes on. The guest cannot tell: its time is its instruction count,
  and the access completes with the snapshot's bytes. No instruction is
  restarted, so the CPU's fault paths are untouched;
- a copy (encoding 2) whose source's piece has not arrived yet is written
  when that piece is filled, not fetched for: the first browser run fetched
  12 684 pieces for 9516 before this (every cross-piece copy fetched its
  source's piece again); now each piece is fetched once in any order
  (`pieces_in_any_order_give_the_ram`). An access to such a page fills at
  most two pieces, its own and the source's;
- `Ram::lazy_give` fills a piece fetched by the host in the background;
  `Ram::lazy_next` lists the next missing pieces in the side file's order;
- one lock serialises fills (and the fetches they make); a page's bytes are
  written before its bit is cleared (release), and read after its bit or
  the count is seen clear (acquire);
- whatever reads the whole RAM (a save, `hash`, comparisons, the deferred
  save's trap) completes it first (`lazy_complete`, blocking); an eager
  restore over a lazy one cancels it.

### Every path to guest RAM, and how it is covered

| Path | Covered by |
|---|---|
| Interpreter loads, stores, pairs across pages, exclusives, atomics, DC ZVA (`Phys::read/write/cmpxchg`) | `Ram::read/write/cmpxchg` → `ensure` |
| MMU table walks (`PhysMemory::read`, `read_ram`) | `Ram::read` |
| Instruction fetch, whole steps | `Phys::read` → `Ram::read` |
| Instruction fetch, plain steps (`page_offset` once per page, then `word`) | `page_offset` brings the whole page in; `word` is checked |
| JIT: code read for translation, walks, slow-path loads and stores (`SysPhys::ram_read/ram_write`) | `Ram::read/write` |
| JIT: direct loads and stores of translated code (software TLB) | an entry is filled only right after a successful `ram_read`/`ram_write` of that same page (`SysHost::ld/st`, also DC ZVA); a page never becomes absent again before the next restore, which empties the software TLB (new TLB epoch). So the JIT runs at full speed during a lazy restore |
| Devices' DMA (virtio blk, net, gpu, input, vsock, console: `GuestRam`) | `Ram`/`RamRef` → `Ram::read/write` |
| Host: image loading, introspection, hooks, replay writes, record reads | `Ram::read/write` |
| Whole RAM: `hash`, `chunks`, `bytes`, `same_bytes`, `save_chunks`, deferred save (`trap_arm`, `trap_take`) | complete first |
| Eager restore (`restore_from`) | cancels the lazy restore |
| Raw pointers: `host_ptr` (no users), `SysPhys::ram_region` (the JIT) | the JIT invariant above |

**The proof** (`crates/vetro-machine/src/machine/lazy.rs`): in debug builds
every `Store` accessor (`get`, `get_mut_shared`, `load`, `store`, `cmpxchg`,
`word`) panics on an absent page, and absent pages hold a poison pattern
(0xEB), so a path that skips `ensure` fails at once, and a raw-pointer read
(the JIT) gives a different run. Tests:

- `lazy_restore_runs_as_the_eager_one`: a guest that loads pseudo-random
  8-byte words, LDPs across a page end, exclusive adds and byte copies over
  3 MiB of snapshot pages; lazily and eagerly restored from the same
  snapshot (both compression levels; interpreter and JIT on wasmtime; pages
  only on demand, or also given in the background in order or scrambled):
  same instruction count, CPU, RAM hash, results and final snapshot; pages
  are still absent after the first quantum, and faults happened;
- `lazy_restore_with_cores_in_parallel`: two cores on host threads
  (interpreter, then JIT), faults on both threads, a slow fetch (200 µs):
  RAM and results equal to the eager run; every piece fetched exactly once;
- `every_ram_path_brings_absent_pages_in`: a device's `GuestRam` read and
  write, a compare-and-exchange, `page_offset`/`word`, `hash`;
- `an_uncovered_access_panics`: `word` on an absent page without
  `page_offset` panics (the guard works);
- `a_save_with_absent_pages_completes_them`: `save` and a deferred save of a
  lazily restored machine equal the eager machine's at the same instant;
- `a_restore_replaces_a_lazy_one`, `a_side_file_of_another_snapshot_is_refused`;
- `the_order_of_first_use_saves_waits` (below);
- `vetro-snapshot` `lazy` tests: pieces in any order rebuild the RAM at both
  levels and piece sizes; damaged pieces, damaged side files and side files
  whose routing lies are refused before a page is written;
- `vetro-wasm` `lazy_restore_from_the_api` (ABI 24);
- removing the `ensure` from `Ram::read` turns four of these red (checked).

### Waiting, cores, saves, network, integrity, replay

- **How a core waits**: inside the access, on its own thread (the disk's
  `Stop::Blocked` needs a device request that can be retried; an access in
  the middle of an instruction cannot, and does not need to: it waits). In
  the page the import `vetro_host.lazy_fetch` does a synchronous
  `XMLHttpRequest` with a `Range` header (allowed in Workers); the machine's
  Worker and each core Worker fetch for themselves.
- **Several cores**: a core faulting while another fills waits on the lock;
  a core touching present pages runs on. A phone restored with its cores
  parked (ADR 0074) and brought to 2 or 4 cores in parallel later is the
  same case: the core Workers get the snapshot's URL in their start message.
- **Saving**: the module completes the RAM before any save. The app does not
  let it get there: a save waits for the background download (it would
  otherwise fetch every missing piece at once, blocking).
- **Lost connection**: a blocking fetch retries with a growing pause for up
  to 120 s, then gives up and the machine stops with a message (it cannot go
  on without the bytes); the background download retries 8 times.
- **SHA-256 in the crate** (`vetro_snapshot::sha256`, tested against the
  FIPS 180-4 vectors, the padding edges of 55, 56 and 64 bytes and one
  million `a`): a piece is checked inside a guest memory access, on the
  machine's or a core's thread in wasm, where the browser's `crypto.subtle`
  (asynchronous) cannot be awaited; and `vetro-snapshot` has no dependencies
  by rule (ADR 0015: it builds for wasm32 alone, and every byte of its
  format is ours to keep stable). A digest crate would be the only
  dependency of the crate for about 80 lines.
- **Integrity**: the head's 16 MiB chunks against the info file's SHA-256
  before the restore; every piece against the side file's SHA-256 in the
  module before a page is written; at the end every 16 MiB chunk of the kept
  file against the info file before the cache keeps it (the next visit
  restores from it as today).
- **Record and replay**: guest time is the instruction count and a wait is
  inside one access, so nothing the guest sees changes; a recording's
  keyframe reads the whole RAM, so a recording started during a lazy
  restore first completes it.

### Taking the pieces in off the guest's threads (2026-12-05)

Measured natively on the published light phone: filling every piece takes
4.4 s, of which 2.7 s is the module's own SHA-256; in the browser all of it
ran on the machine's Worker, which also runs core 0, the devices and the GPU
(and cores 1..n wait at core 0's quantum, ADR 0042). Three changes:

- **A fault fetches without the lock.** `Ram::fault` and `lazy_complete`
  bring a piece in with `bring`: under the lock the piece is marked as being
  fetched (`LazyState::fetching`), the lock is released for the fetch, then
  taken again for the fill. A thread that needs a piece another is fetching
  waits on `Ram::lazy_cv`, which every fill (fault or `lazy_give`) and every
  failed fetch signals; so a piece is still fetched once, and a give or
  another core's fill no longer waits for a core's network round trip.
  `LazyFetch` became `Arc<dyn Fn + Send + Sync>`.
- **The fetcher Worker checks the pieces.** The module hands out the sums
  (`vetro_lazy_sums`, read from the side file it has verified); the fetcher
  hashes each piece with WebCrypto (native, on its own thread) and compares.
  A piece that differs is dropped from the pool and never given: its state
  goes back to "nobody has it", so the access that needs it fetches it
  itself, through the module's own check, or the background download's last
  loop fetches it again, also checked in the module. Only pieces whose sum
  matched are given with `checked` (`vetro_lazy_give(..., 1)`,
  `Loader::trust`): the module then skips only the SHA-256; the length, the
  pages its entries name, their routing and count are still checked.
- **The fetcher Worker gives them** (threads build): it instantiates the
  module a second time on the shared memory with a stack and thread-local
  storage the machine's Worker allocates (`Machine.lazyGiver`), and calls
  `vetro_lazy_ram_give` on the RAM `vetro_lazy_ram` handed out (an `Arc`
  kept until `vetro_lazy_ram_drop`). The machine's Worker only writes the
  arrived bytes to the cache. Without shared memory the machine's Worker
  gives them, as checked. `?lazygive=main&lazycheck=module` restores the old
  way (measurements).

**What makes "present" atomic.** One bit per page in `Store::absent`
(`AtomicU64` words) and the count `Store::left`. Only `Store::fill` clears a
bit: it copies the page's bytes first, then clears the bit with a `Release`
`fetch_and` and decrements `left` with `Release`. Every reader (`Ram::ensure`
on every access path, the debug check in each `Store` accessor) loads `left`
and the bit with `Acquire`: a thread that sees the bit clear sees the bytes.
Fills happen under the lazy lock only, one at a time, and a piece's pages are
written only after its bytes passed the check (in the module, or by the
fetcher for `checked`). Bits are never set again until the next restore. The
JIT's direct entries follow from a checked access (above). Tests:
`no_byte_of_a_piece_before_it_is_given_and_checked` (readers hammer the
pages of the piece being given that look present; damaged pieces given
unchecked are refused with nothing written; red when the bit is cleared
before the copy), `a_waiting_core_wakes_when_its_piece_is_in` (a second
thread waiting behind a blocked fetch returns only after, and right after,
the piece is given), `a_fetch_does_not_hold_the_lock`,
`a_piece_checked_by_the_host`, and in V8 `tests/web/lazy.mjs` (a
worker_threads giver against this thread's faults, a damaged piece refused
by the Worker's check).

### The order of the background download

`Ram::lazy_trace` (ABI 24 `vetro_lazy_trace`) lists the pieces the guest
waited for, in order: a session with `?lazy=1` and no background download
gives the order of first use, which goes into the side file
(`lazy-index ... order.txt`). `the_order_of_first_use_saves_waits`: the
snapshot's pages read in a scattered order with one piece given in the
background between two reads: with the order of an earlier session at most
2 reads wait, in file order more than 10.

### In the app (`?lazy=1`)

`web/node/lazy.mjs` `LazyPhone`: fetch the side file (none: the whole phone
as before), download and check the chunks holding the head, restore lazily,
give at once the pieces already inside those chunks. Then:

- **a fetcher Worker** (`web/node/lazy-fetcher.mjs`) downloads the missing
  pieces in the side file's order, 3 requests in flight, contiguous pieces
  merged up to 512 KiB, into a pool shared with the machine's Worker and the
  core Workers (`PieceStore`, one SharedArrayBuffer: a state per piece and
  512 slots). The machine's Worker gives what arrived to the module between
  slices (checked there), and writes it into the snapshot cache's download
  target. The first version downloaded on the machine's own Worker: its
  event loop is busy with the guest and stops in every blocking fetch, and
  the line was used at 15-39 Mbit/s out of 50 (`requests.jsonl` of the
  50 Mbit/s run); with the fetcher Worker the 20 Mbit/s line is full
  (19-20 Mbit/s every 30 s);
- **a fault** (machine's or core's thread) takes its piece from the pool, or
  waits for it if the fetcher has it on its way, else fetches it itself
  with a synchronous request (and marks it, so the fetcher skips it);
- the gaps (pieces a core Worker fetched) are filled, every chunk is
  checked, and the cache keeps the phone; a reload resumes from what was
  kept (the resume state lists the ranges; the head's chunks are checked
  again);
- the disk's prefetch list starts after the RAM is complete (one line; a
  missing RAM page stops a core, a missing disk block only its request);
- the page shows "the phone is still arriving (N% of its memory here)"
  under the progress line until it is complete, and says so if the rest
  could not be downloaded.

Stats (`stats.lazy`): waits (machine's and core Workers' threads), their
total and longest time, pieces and bytes in the background, what is still
missing.

## Measurements

### First visit in Chrome (build VM, 2026-12-04)

Build VM (e2-highmem-8, shared with other agents' measurements, each run
alone under `~/vm-measure.lock`), headless Chrome 154 with WebGL2, the new
4-core `light` phone (562c41b8, cores 1-3 parked, brought online by the page
after adb: 4 online in every run), a fresh profile per run,
`tools/aosp/lazy-path.sh` (live-path `--short`: three home taps, the app
drawer, Settings, Home). The page, the image, the phone and its side file
are served by `tools/aosp/shaped-serve.mjs`: **one line for everything**, a
shared token bucket at the rate given and 20 ms before every response
(Chrome's DevTools throttling is set per target: the page, the machine's
Worker and each core Worker would each get the whole rate). Seconds from
opening the page to: the phone ready (restored, running) / adb ready / the
app drawer open (the first action with an outcome) / the path done.

| line | eager (2 runs) | lazy, order of first use | change |
|---|---|---|---|
| 20 Mbit/s | 304 / 316 / 392 / 428; 304 / 318 / 398 / 434 | 47 / 121 / 289 / 358 (1 run; 54 / 130 / 313 / 383 with the 8 ms turns) | ready -257 s, adb -196 s, drawer -103 s, path -73 s |
| 50 Mbit/s | 131 / 143 / 215 / 248; 131 / 143 / 216 / 247 | 22 / 66 / 170 / 210 (1 run) | ready -109 s, adb -77 s, drawer -45 s, path -37 s |
| 100 Mbit/s | 71 / 82 / 152 / 184; 71 / 83 / 153 / 181 | 15 / 53 / 155 / 189; 15 / 52 / 154 / 187 | ready -56 s, adb -30 s, drawer and path +3 to +6 s |
| unshaped (VM to local disk) | 18 / 29 / 106 / 132; 17 / 29 / 106 / 135 | 6 / 42 / 121 / 153; 6 / 28 / 130 / 161 | ready -11 s, the rest later |

What a visitor pays, lazy with the order (same runs): waits for a piece,
in all / during the path (adb ready to Home):

| line | waits | total | longest | on the path |
|---|---|---|---|---|
| 20 Mbit/s | 1813-1844 | 121-122 s | 166-193 ms | about 770, 68-70 s |
| 50 Mbit/s | 1321 | 45 s | 81 ms | 429, 21 s |
| 100 Mbit/s | 1072-1120 | 27-28 s | 58-60 ms | about 310, 10-11 s |
| unshaped | 248-345 | 1-2 s | 21-27 ms | 0-96, under 1 s |

A wait stops one core for tens of milliseconds; while the RAM is arriving
there are many, and the first actions are slower than on a phone already
complete (the drawer took 1.6-2.3 s, Settings 8-11 s in both modes).

**The order of first use** (side file with the trace of one session run with
`?lazybg=0`): adb ready 252 → 121 s at 20 Mbit/s, 121 → 66 s at 50, 84 → 53 s
at 100; drawer / path 364 / 402 → 289 / 358 s at 20, 197 / 233 → 170 / 210 at
50, no difference at 100 (single runs; at 20 Mbit/s both with 4 MiB
requests).

**What the phone touches** (the same `?lazybg=0` session, unshaped, of the
1382 MiB of non-zero RAM in the snapshot): 450 MiB (33%) 30 s after ready,
1043 MiB (75%) after 2 minutes, 1134 MiB (82%) after 5: Android, its
launcher and the cores coming online touch most of the RAM within two
minutes. So lazy restore moves the wait from before the first frame to the
first minutes of use; it cannot remove it, and on a fast line the work of
taking the pieces in (checking, decoding, writing to OPFS on the machine's
Worker) costs more than the download it saves (the unshaped row).

**What the runs changed in the design**, in order:
1. The first runs fetched 12 684 pieces for 9516: every copy of a page held
   in another piece fetched that piece again. Copies now wait for their
   source's piece (each piece fetched once).
2. The background download ran on the machine's Worker and used 15-39 of
   50 Mbit/s (`requests.jsonl`); adb at 20 Mbit/s was 191 s and the path
   448 s, worse than eager. Now in a fetcher Worker: the line is full.
3. Requests of 4 MiB made the longest wait 4.9 s (a fault waits for the
   whole request holding its piece): 512 KiB.
4. Giving every arrived piece at once held the guest at 0 MIPS for 15 s on
   the fast line: turns of at most 8 ms.
5. With the turns the pool filled and a fault waited 10 s for a piece that
   could not land: slots are reserved before pieces are claimed, a fault
   waits at most 3 s. Not measured in Chrome yet (the VM was handed back).

### Mac (Apple silicon, shared with other agents)

- side files: published light phone (fc198d7, 273917ce) head 84.9 MiB, RAM
  section 608.5 MiB, 9544 pieces, side file 1.0 MiB; the r2 phones (VM):
  light 562c41b8 85.0 / 606.6 MiB, 9516 pieces, 0.9 MiB (0.9 MiB with the
  7070-piece order); default ac296c85 85.5 / 600.4 MiB; phone-light 354c1bc2
  81.3 / 607.0 MiB;
- cost of the check on the interpreter's hot path, native release build, a
  load/add/store loop over 1 MiB, best of 7 runs of 100 M instructions,
  twice each, alternated: base (293215b) 27.6 / 27.4 MIPS, this branch
  27.9 / 27.9 MIPS: no difference beyond the noise.

### Not measured yet

Runs of the last version at every line (most rows are single runs);
lazy without the order on the last version; 2 cores online while pieces
arrive (4 were online in every run); a save during the download and the
second visit from it; the check's cost in the browser engine (the same path,
eager, base against this branch).

## Rejected

- **A new snapshot format** (pages in the order of use, an index inside):
  not needed (above), and it would invalidate every published phone.
- **Restarting the instruction** on an absent page (`Stop::PageWait`): it
  needs every instruction's memory path to be restartable from any access
  (pairs across pages, atomics), a change in `vetro-cpu`/`vetro-mmu`; waiting
  inside the access needs none.
- **No direct JIT accesses while pages are absent** (`ram_region` → `None`):
  safe without the invariant above, but every JIT load and store would go to
  the host for the minutes the download lasts, which is when the visitor
  uses the phone.
- **Faults served only by the fetcher Worker** (the faulting thread posts a
  request and waits with `Atomics.wait`): the fetcher's own requests are
  queued on the same line; a fault's own synchronous request starts at once.
  The fault does wait for a piece the fetcher has on its way.

## Consequences

- vetro-wasm ABI 24 (`vetro_snapshot_restore_lazy`, `vetro_lazy_next`,
  `vetro_lazy_give`, `vetro_lazy_stats`, `vetro_lazy_trace`, import
  `vetro_host.lazy_fetch`); `Machine::load_state_lazy`; `Ram::lazy_*`.
- **Rule for whoever changes the JIT (`crates/vetro-jit`): a direct memory
  entry (software TLB, or any other way translated code reaches guest RAM
  without `SysPhys`) may be created only right after a checked access to that
  same page through `SysPhys::ram_read`/`ram_write` succeeded.** That is what
  `SysHost::ld`/`st` do today. Filling entries ahead of an access (a
  prefetch of neighbouring pages, entries carried in a precompiled-code
  hint, entries kept across a restore) would let translated code read a page
  that has not arrived: such a change must first ask `Ram` whether the page
  is present, or call `ram_read` on it. The `machine::lazy` JIT tests run
  over poisoned absent pages and catch a violation they exercise.
- Whoever adds a path to the RAM's bytes goes through `Store`'s accessors
  (checked) or completes the lazy restore first.
- A side file per published phone (made from the `.snap`, then given the
  order of a traced session); upload is a manual step like the prefetch list.

## What remains to make it the default

1. The measurements above that are missing, then the decision: lazy restore
   wins clearly at 20 and 50 Mbit/s (adb ready 1.6-2.6 times sooner, the
   first actions 37-103 s sooner), ties at 100 and loses on a fast line;
   a default could follow the rate measured while the head downloads.
2. Side files with the order for every published phone (the order recorded
   per phone with `?lazybg=0`; `tools/aosp/lazy-summary.mjs --order`,
   `lazy-index ... order.txt`), uploaded next to the `.snap` by the owner.
3. Taking pieces in costs the machine's Worker on a fast line: give them in
   a core Worker, or skip the per-piece SHA-256 once the 16 MiB chunk
   holding it is verified.
4. The head (about 85 MiB, mostly the disk's copy-on-write layer and the
   GPU's contents) could be lazy too: measure what it holds first.
