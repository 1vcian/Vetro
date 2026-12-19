# ADR 0105 — Lazy restore as the default: the order of first use with the site, and the numbers that decide

- Status: accepted for the order of first use and the fetcher fix; **the
  default is not flipped** (the stop rule is not met, below) (M10, 2026-12-19). Builds on ADR 0078 (lazy restore),
  0090 (prefetch lists shipped with the site), 0084 (the first action).
- Branch `snapshot/lazy-default`.

## Context

A first visit downloads the whole ready-made phone (708-728 MiB on image
160cb2d) before anything shows: about 122-125 s at 50 Mbit/s (ADR 0090),
against PLAN's B1 bar of the phone on screen within 30 s. Lazy restore (ADR
0078, `?lazy=1`) shows the phone after its head (87-102 MiB) and brings the
RAM in on first touch and in the background. It stayed opt-in because the
published side files hold no order of first use, so the visitor's first taps
wait for pieces of RAM one by one, and because nothing measured it on the
current image. The build VM that ran its measurements is gone (2026-12-10).

State on 2026-12-19 (HEAD requests and downloads from the bucket):

| phone | side file | pieces | head | snapshot | order |
|---|---|---|---|---|---|
| tablet (`snapshots/7d11bd86…`) | 903 304 B | 9740 | 87.1 MiB | 707.9 MiB | 0 pieces |
| phone (`snapshots/4fb6b9a2…`) | 924 292 B | 9726 | 89.6 MiB | 709.4 MiB | 0 pieces |
| demo (`apps/demo/snapshots/4fb6b9a2…`) | 859 860 B | 9833 | 101.9 MiB | 728.2 MiB | 0 pieces |

Each side file's snapshot length matches the published `.snap`. The app
phones (`apps/minesweeper/`, `apps/flowit/`) are the demo phone: their info
files point at `apps/demo/` (`base`), so they restore from the demo's
snapshot and side file. The bucket's files are not changed by this work.

## Decision

### The order of first use ships with the site

As ADR 0090's disk prefetch lists: one file per phone,
`web/app/prefetch/<image>/<folder>/snapshots/<key>.lazy-order.json` (the
side file's path, `.lazy-order.json`), named in `SITE_LAZY_ORDERS`
(`web/app/prefetch/lists.mjs`), found with the same lookup
(`sitePrefetchList`: the image's version and the folder that served the
phone, on any server or mirror). It holds runs of piece numbers and is bound
to the side file it was made for by that side file's own SHA-256 (its last
32 bytes) and piece count: `lazyOrderPieces` refuses it for any other side
file, and the page then uses the side file's order. The page moves those
pieces to the front of the background download (`firstUseOrder`, with or
without the fetcher Worker); nothing else changes: every piece is still
checked against the side file's SHA-256, so a wrong order list can only make
the download slower, never give the guest other bytes. `?lazyorder=0`
leaves it out (measurements).

Made by `tools/aosp/lazy-order.mjs` from traced first visits
(`?lazy=1&lazybg=0`, `stats.lazy.trace`), kept in `tools/aosp/lazy-traces/`.
Several traces (the drawer, Settings, an app, the demo's app) are merged by
the earliest place a piece has in any of them, then sorted within windows of
32 pieces with gaps of one piece filled, so the requests stay large.

Rejected: a new side file with the order on the bucket (the owner keeps
published files as they are; a new name would be one more file per phone to
upload and keep in step); the order inside the module through a new ABI
call (the background download's order is the page's business; no ABI
change needed).

### The stop rule (written 2026-12-19, before any measurement of this unit)

Measured on GitHub's hosted runners (`tools/aosp/lazy-runner.sh`: one
shaped line, a shared token bucket and 20 ms per response for the page and
all its Workers, `tools/aosp/shaped-serve.mjs`; the image mirrored into the
job), eager and lazy interleaved in the same job, fresh profile per visit,
at least 3 visits per variant, medians compared, at 20 Mbit/s, 50 Mbit/s and
unshaped.

The **first action** is: on the demo page (`/app/?embed=1&demo=1`, what
Vetro Live frames) Minesweeper opened through the embed API 3 s after the
phone shows, tap to the screen settled; on the tablet page (`/app/`, the
default profile) the drawer swiped 2 s after the phone shows, then Settings
tapped in it, swipe to Settings' window settled.

Lazy restore (with the site's order) becomes the default only if all hold:

1. **B1**: at 50 Mbit/s the demo and the tablet phone are on screen within
   30 s of the page opening (median), and earlier than eager at 20 and 50.
2. **The roadmap's abandon criterion**: on both pages, at 20 Mbit/s,
   50 Mbit/s and unshaped, the first action's median (tap to settled) is no
   more than 500 ms slower than eager's.
3. **ADR 0078's rule for a fast line**: unshaped, adb ready and the short
   path's end (page open to Home after Settings) within 5% of eager.
4. **Nothing that works breaks**: every path in "Every path to guest RAM"
   and the app features listed below either has a test that passes with the
   default flipped, or is named here as not covered and accepted.

If 2 fails only at 20 Mbit/s, the default does not flip; the numbers go to
the owner with what would remove the gap.

## What else must work on a phone whose memory is still arriving

Read against ADR 0078's "Every path to guest RAM" and the features added
since. "Test" names what proves it; "not covered" says so.

| What | Behaviour while the memory arrives | Covered by |
|---|---|---|
| Every guest access, the JIT, devices' DMA, cores on their Workers | through `Ram::ensure` (ADR 0078's table) | ADR 0078's `machine::lazy` tests (debug poison, interpreter and JIT, two cores) in `cargo test` |
| Saving: the Save button, deferred and periodic saves (ADR 0046) | a requested save waits for the whole phone, then saves; automatic saves are skipped with a status line | `tests/web/android-lazy.mjs` `use` (the save asked for while arriving waits, then lands; a reload restores the saved phone from the browser, not lazily); ADR 0078's F1 (VM, 2026-12-05) |
| Closing the tab or the page lifecycle's save (ADR 0091) before the memory is whole | no save ("the phone is still arriving"): what the visitor did in the first minutes is not kept; what has arrived is kept and the next visit resumes the download | `android-lazy.mjs` `reload` (resume); the lost changes: not covered, a behaviour change against eager (where the lifecycle save keeps them) |
| A second tab (the machine lock, ADR 0091) | the lock is the page's, not the restore's: the same as eager | not covered with a lazy restore |
| Export and import of a saved phone (ADR 0097) | refused with "The phone is still arriving. Wait until it has finished, then try again." | `phoneFileReady` (code); not covered by a Chrome test |
| The diagnostic report (ADR 0095) | reports `machine.lazy.*` | `tests/web/unit.mjs` (the report's lazy fields) |
| Analysis tools that read memory from outside: the memory scanner, the TLS secret search (ADR 0092) | their reads go through `Ram::read`: correct, but each absent piece is fetched on the machine's thread, one at a time, until the memory is whole | not covered |
| Parallel cores and bringing cores online (0084, 0102) | core Workers fault for themselves | ADR 0078's two-core tests; `android-lazy.mjs` waits for the cores online |
| The network gone while pieces are missing (0099) | a core that needs a missing piece waits up to 10 minutes, the page says it waits for the network; then the machine stops with the reason; a reload resumes | ADR 0078's T2b and cutstop (VM, 2026-12-05/06); not rerun on hosted runners |
| A device's DMA on an absent page (ADR 0078, "Known limit") | waits with the board's lock held; after the 10-minute give-up the core Workers stay blocked until a reload | not fixed; the visitor sees the stop message and reloads |
| The embedded phone (`/live/`, `?embed`), the app phones (`apps/<id>/`) | the same Worker code; the app phones restore from the demo's snapshot and side file (their info files point there), so they get the demo's order | the demo page is measured here (`?embed=1&demo=1`); `?app=` traced, not measured |
| A page that is not cross-origin isolated (a 4-thread host, where `auto` picks one core and the page is not isolated, or `dip=0` in a frame) | no SharedArrayBuffer: no fetcher Worker, the machine's own Worker downloads between slices and the line is used badly | `android-lazy.mjs` on `lazy-tablet` (run 50530634162): adb ready 398 s after the page opened, the memory complete at 390 s, against seconds isolated |
| Vetro Connect | restores phones its own way (no lazy restore) | unchanged |
| Firefox and Safari (ADR 0101) | synchronous requests in Workers and SharedArrayBuffer exist; not run | not covered |

## Measurements (hosted runners, 2026-12-19)

GitHub's `ubuntu-24.04` runners (4 threads, Chrome with WebGL2 on
SwiftShader), `tools/aosp/lazy-runner.sh` in a temporary `lazy-matrix` job
of `nightly.yml` (branches `android-run/lazy-<n>`, never merged): one line
for the page and all its Workers (`shaped-serve.mjs`, a shared token bucket
and 20 ms before each response; "unshaped": no limit and no delay), the
image mirrored into the job from the bucket, a fresh Chrome profile per
visit, the variants interleaved, 3 rounds. Seconds from the page opening to
the phone shown / adb ready; the first action from its tap to its outcome.
`noorder` is `?lazy=1&lazyorder=0` (the published side files' order: file
order), `order` is `?lazy=1` with the site's order. Medians, single visits
in brackets where they matter.

### Run 50531158510 (tree a3c4326: the order, before the fetcher fix)

| line, page | eager: shown / adb / first action | noorder | order |
|---|---|---|---|
| unshaped, demo (Minesweeper at +3 s) | 4.0 / 11.4 / 32.3 (29.4-34.6) | 2.0 / 16.1 / 49.9 | 2.0 / 10.7 / 34.3 (32.2-37.1) |
| unshaped, tablet (drawer at +2 s) | 7.5 / 17.3 / 3.5 (2.3-4.0) | 3.0 / 38.3 / 16-49 | 3.0 / 54.9 / 30-57 |
| unshaped, tablet short path (end) | 11.4 / 20.7 / path 139.2 | 4.2 / 20.8 / 161.6 | 3.9 / 20.7 / 180.4 |
| 50 Mbit/s, demo | 126.8 / 134.7 / 25.9 | 22.1 / 124.3 / **no outcome in 90 s** (3 of 3) | 22.1 / 66.7 / **no outcome in 90 s** (3 of 3) |
| 50 Mbit/s, tablet | 131.5 / 150.9 / 5.1 | 21.7 / 207.1 / **no outcome in 60 s** (3 of 3) | 21.6 / 155.3 / **no outcome in 60 s** (3 of 3) |

Waits for a piece (lazy, whole visit): unshaped demo 2512-2603 (13-22 s)
without the order, 433-452 (0.7-3.8 s) with it; 50 Mbit/s demo 1831-1876
(105-121 s) without, 1470-1478 (68 s, longest 118-202 ms) with it; 50 Mbit/s
tablet 3209-3243 (145-165 s) without, 2593-2649 (100-108 s) with it. The RAM
was whole 140-206 s after the page opened at 50 Mbit/s, 22-67 s unshaped.

At 20 Mbit/s (same run), demo: eager shown 312.4, adb 319.7, Minesweeper
69.9 s after its tap (page open to its outcome 384 s); lazy shown at 52.0-53.0
with or without the order, adb 138-155 with the order (none within the
visit without it), Minesweeper **no outcome within 90 s** in all 6 lazy
visits (waits 1715-1832, 181-206 s, longest 346-551 ms).

### Run 50534075051 (tree 82df756: with the fetcher fix)

Unshaped. The longest wait fell from 3.0 s to 12-61 ms in every lazy visit.

| page | eager: shown / adb / first action | noorder | order |
|---|---|---|---|
| demo (Minesweeper at +3 s) | 7.3 / 16.5 / 33.7 (26.0-42.5) | 3.2 / 17.3 / 48.3 (waits 2650-2693, 5.4 s) | 3.1 / 14.1 / 43.3 (38.8-48.4; waits 450-517, 0.9-1.0 s) |
| tablet (drawer at +2 s) | 10.9 / 26.6 / 5.6 (3.7-5.7) | 4.5 / 38.6 / 16.4 (15.7-18.6) | 4.7 / 38.9 / 13.6 (12.9-14.0) |

So with the waits gone, lazy still costs the first action 8-10 s unshaped
on these 4-thread hosts: the work of taking the pieces in, not the line.
The 20 and 50 Mbit/s jobs of this run were still running at hand-back.

### Run 50532042007 (tree 238fec4: the site's disk list with a lazy restore)

Unshaped, demo, Minesweeper at +3 s: eager 32.3 (30.9-43.5), lazy with the
order and the disk list from the RAM complete 53.4 (45.3-53.7), with the
disk list at the restore (`&prefetchat=restore`) 40.6 (40.0-45.7). Tablet
drawer at +2 s: eager 6.1, lazy 27.6-60.7.

### What the runs found

1. **The order of first use works where the line can carry it**: unshaped,
   the demo's waits fell from about 2550 to about 440 and the first action
   matched eager's within the runners' noise; adb at 50 Mbit/s came at 67 s
   instead of 124 s.
2. **A fetcher bug: a fault waited 3 s** in nearly every lazy run (the
   longest wait was 3002-3038 ms): the fetcher Worker waited for pool slots
   with `Atomics.wait` on its own event loop, so a request already on its
   way could not land while the machine's Worker, the only thread that
   frees slots, waited for that very piece (the fault's 3 s limit broke the
   cycle). Fixed (`PieceStore.reserveAsync`, test red without it).
3. **At 50 Mbit/s the first action does not come**: the phone shows at 22 s
   (B1 met), but Android touches most of its RAM in its first two minutes
   (ADR 0078: 75% in 2 minutes) and the line needs 100-150 s to bring it,
   so an app opened at +3 s or the drawer at +2 s waited past the tools'
   limits (60-90 s), in every lazy visit, with or without the order.
4. **Unshaped on a 4-thread host, lazy costs the first action too**: taking
   the pieces in (download, check, give, keep) competes with the guest for
   the host's threads; the tablet's drawer at +2 s took 16-61 s against
   2-7 s eager.
5. **A page that is not cross-origin isolated** (a host with fewer than 6
   threads, where `auto` runs one core unisolated: the live site's setup on
   such a host) has no fetcher Worker: phone-tests run 50530634162,
   `lazy-tablet`, from the bucket: the phone shown at 5 s, adb at 398 s, the
   RAM whole at 390 s; `lazy` (demo page): adb not ready within 600 s.

## Second round (2026-12-19, evening)

### End to end: page open to the first outcome (run 50537472643, tree 045bfe5)

The same runner and line as above, a 400 s limit on the first action, the
order on. "Answer": the page opening to the first change on the screen
after the tap; "outcome": to Minesweeper settled (demo) or the drawer open,
then Settings where the tool saw it (tablet). Medians of 3 (tablet lazy at
50 Mbit/s: 2 of 3, one drawer swipe got no outcome within 400 s).

| line, page | eager: answer / outcome | lazy with the order: answer / outcome | lazy: shown, adb, RAM whole |
|---|---|---|---|
| 50 Mbit/s, demo | 132.0 / 169.0 | 26.6 / 170.0 | 23.1, 70.0, 156.5 |
| 50 Mbit/s, tablet | 134.1 (drawer) | 123.6 (drawer) / 128.6 (Settings) | 19.9, 142.1, 173.5 |
| 20 Mbit/s, demo | 316.4 / 386.2 | 55.8 / 374.1 | 52.3, 153.9, 350.0 |
| 20 Mbit/s, tablet | 316.3 (drawer) | 238.9 (drawer) / 249.4 (Settings) | 46.6, 279.6, 366.1 |

So the visitor's first app opens at the same time either way on the demo
(170 against 169 s at 50, 374 against 386 s at 20): with lazy restore the
app comes about 14-24 s after the memory is whole, with eager about 40-70 s
after the phone shows. On the tablet the drawer comes 10 s (50) and 77 s
(20) earlier. What lazy restore buys is a phone on screen and answering
(the demo's first change on the screen at 27 against 132 s) long before it
can do anything costly. The demo's "answer" is the first change of the
screen after the tap, which may be the launcher's own feedback, not the
app. The short path's end at 50 Mbit/s (run 50534075051): eager 289.1, lazy
with the order 278.0.

### The demand curve (run 50537472643, `curve-*`; 64 KiB pieces)

`tools/aosp/lazy-curve.mjs`, unshaped, `?lazy=1&lazybg=0`, 2 visits per
phone (the second agrees within 2%). Stored MiB (compressed, what a
download carries) of the pieces first touched, by the phase's end:

| phone (stored RAM) | +5 s | +10 s | +20 s | +30 s | idle 60 s | drawer + 30 s | app + 60 s |
|---|---|---|---|---|---|---|---|
| demo (626 MiB) | 87 (guest +0.2 s) | 140 (+1.3) | 334 (+2.1) | 409 (+5.0) | 466 (74%) | 484 | 495 (79%) |
| tablet (621 MiB) | 67 (+0.1) | 110 (+0.8) | 231 (+1.4) | 343 (+2.2) | 415 (67%) | 451 | 478 (77%) |

(seconds of wall time after the phone showed; in brackets the guest's own
seconds since the first sample.) **There is no knee: the idle phone touches
55-65% of its stored RAM within its first 2-5 guest seconds after the
restore**, and two thirds to three quarters within the idle minute; the
drawer and an app add 3-5% more.

**Layout:** of 7500-7800 touches per visit, the longest run of consecutive
pieces is 5 (demo) and 19-22 (tablet), 0-0.6% of touches are in runs of 8
or more, and 5% continue an ascending walk with gaps of 8 pieces at most.
Nothing walks memory in physical order: not compaction or khugepaged (the
guest's counters at the end: `compact_*` 0, `thp_collapse_alloc` 0, THP
`madvise`, no KSM in this kernel), not our own code (a save, `hash` or any
whole-RAM reader would fault pieces in file order). The guest's own
counters say kswapd has scanned 157-163 k file pages since the image's boot
(cumulative; the part after the restore is not known). Memory at the end:
`Cached` 689 MB, `Mapped` 611 MB, `AnonPages` 523 MB, with 25 processes of
110-385 MB RSS (system_server, systemui, gms, the launcher, zygote64, …).
The touches are the burst of a whole Android system resuming: the same
scattered pattern whatever the phase. Which code makes the first 2 guest
seconds' burst is not identified (it needs the guest's PC or process at
the fault). It is not the cores step at the restore (ADR 0084): run
50541350526, the same curve with `&coresfirst=0` interleaved, 2 visits
each: demo 346-352 MiB at +30 s without the step against 359-367 with it,
450 at the idle minute's end in all four; tablet 396-401 against 396-400,
436 in all four.

**Page granularity: not measured.** A side file cut one page per piece
(`VETRO_LAZY_PIECE=1`, 365 731 and 382 195 pieces) made the page post no
stats at all in 4 of 4 visits (adb never ready in 900 s); not investigated
within the two pushes. The module only records the piece of each fault, so
pages touched inside a piece cannot be told from these runs.

### A start that holds until the first-use set is here (computed, not built)

From the curves: the head plus the pieces touched by a phase's end, at the
line's rate (bytes / rate, no latency):

| set held for | demo: MiB / s at 20 / s at 50 | tablet: MiB / s at 20 / s at 50 |
|---|---|---|
| +5 s of idle | 189 / 79 / 32 | 154 / 65 / 26 |
| +20 s of idle | 436 / 183 / 73 | 318 / 133 / 53 |
| idle 60 s | 568 / 238 / 95 | 503 / 211 / 84 |
| drawer and an app | 586 / 246 / 98 | 538 / 226 / 90 |
| eager (the whole phone) | 728 / 305 / 122 (measured 312 / 128-131) | 708 / 297 / 119 (measured 309-316 / 129-142) |

A start that waited for what the first action needs would save 20% of the
download (59-82 s at 20 Mbit/s, 24-29 s at 50) and still miss B1 at 50
Mbit/s by 60-70 s. Holding only for the first 5 s of idle meets B1 but is
today's lazy restore: the rest is needed within seconds.

### The reload of run 50530634162

Not reproduced, and not general: phone-tests runs 50535807036 and
50537476111, `android-lazy.mjs`, cross-origin isolated: the lazy `reload`
restored from what was kept (146 MB resumed, WebGL both times) twice;
`reload-eager` (a page that downloaded the whole phone, reloaded after
adb) restored on WebGL. The failing run's pages were not isolated (one
core on a 4-thread runner, the background download on the machine's own
Worker, adb never ready in 600 s); the second load came up without WebGL2
(canvas 2D, so no ready-made phone and a cold boot). Why WebGL2 was missing
there is not known (the first load's state was not captured). That setup
no longer restores lazily: a page that is not cross-origin isolated now
downloads the whole phone and says why (`unisolated` case, run
50537476111: no lazy restore, the sentence in the status line, adb ready).

### The pool's waits

`reserveAsync`, `reserve` and `put` now read the change counter before
looking at the free count or the slots, so a release between the two wakes
the wait instead of costing its timeout. Not tested: the window is between
two loads on one thread and only another thread can hit it.

## The decision

**The stop rule is not met; the default stays the whole download.** Rule 1
(B1) holds at 50 Mbit/s (22 s against 127-131 s). Rule 2 fails at 50 Mbit/s
on both pages (no outcome within 60-90 s against 5-26 s eager) and unshaped
on the tablet (16-61 s against 2-7 s); rule 3 fails unshaped (the short
path 180 s against 139 s). What lands: the order of first use with the site,
the fetcher fix, the lazy restore's Chrome test (`phone-tests.yml` `lazy`,
`lazy-tablet`), the head's rate for the disk list, and the runner tools.

What would remove what is in the way, in the order it would pay:

1. **Faults before the background download**: a fault's 64 KiB waits behind
   up to three 512 KiB background requests on the same line (the longest
   waits with the order, 118-202 ms, are that). Pausing the background
   while faults are pending, or smaller background requests while the guest
   faults, makes each wait one piece's transfer.
2. **Less RAM to bring**: the phones are saved with about 1.3 GiB of
   non-zero RAM (600 MiB compressed) and Android touches most of it within
   two minutes. Phones saved after dropping the page cache and compacting
   (or a smaller RAM size for the ready-made phone) would shrink both the
   lazy and the eager download.
3. **Lazy only where it pays**: never without cross-origin isolation (no
   fetcher Worker), and perhaps only on lines where eager's download is the
   larger wait; that needs its own measurement at 20 Mbit/s.
4. **The device-DMA limit** (ADR 0078) stays a known limit either way.
