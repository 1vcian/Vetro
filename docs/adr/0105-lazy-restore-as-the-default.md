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

## Measurements

(to be filled from the runs)
