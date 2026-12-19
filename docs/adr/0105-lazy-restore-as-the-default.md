# ADR 0105 — Lazy restore as the default: the order of first use with the site, and the numbers that decide

- Status: proposed (M10, 2026-12-19). Builds on ADR 0078 (lazy restore),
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
| The diagnostic report (ADR 0095) | reports `machine.lazy.*` | unit tests of the report's fields |
| Analysis tools that read memory from outside: the memory scanner, the TLS secret search (ADR 0092) | their reads go through `Ram::read`: correct, but each absent piece is fetched on the machine's thread, one at a time, until the memory is whole | not covered |
| Parallel cores and bringing cores online (0084, 0102) | core Workers fault for themselves | ADR 0078's two-core tests; `android-lazy.mjs` waits for the cores online |
| The network gone while pieces are missing (0099) | a core that needs a missing piece waits up to 10 minutes, the page says it waits for the network; then the machine stops with the reason; a reload resumes | ADR 0078's T2b and cutstop (VM, 2026-12-05/06); not rerun on hosted runners |
| A device's DMA on an absent page (ADR 0078, "Known limit") | waits with the board's lock held; after the 10-minute give-up the core Workers stay blocked until a reload | not fixed; the visitor sees the stop message and reloads |
| The embedded phone (`/live/`, `?embed`), the app phones (`apps/<id>/`) | the same Worker code; the app phones restore from the demo's snapshot and side file (their info files point there), so they get the demo's order | the demo page is measured here (`?embed=1&demo=1`); `?app=` traced, not measured |
| A page that is not cross-origin isolated (a 4-thread host, where `auto` picks one core and the page is not isolated, or `dip=0` in a frame) | no SharedArrayBuffer: no fetcher Worker, the machine's own Worker downloads between slices and the line is used badly | `android-lazy.mjs` on `lazy-tablet` (run 50530634162): adb ready 398 s after the page opened, the memory complete at 390 s, against seconds isolated |
| Vetro Connect | restores phones its own way (no lazy restore) | unchanged |
| Firefox and Safari (ADR 0101) | synchronous requests in Workers and SharedArrayBuffer exist; not run | not covered |

## Measurements

(to be filled from the runs)
