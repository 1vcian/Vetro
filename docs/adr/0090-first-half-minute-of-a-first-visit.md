# ADR 0090 — The first half minute of a first visit: a prefetch list for the demo phone

- Status: proposed (M10, 2026-12-18). The list is made and checked; it takes
  effect once it is published next to the demo phone and the phone's info
  file says so (a bucket upload, not done by this branch).
- Builds on ADR 0014 and 0044 (the disk on demand, prefetch lists), 0052
  (the demo phone of Vetro Live), 0084 (the first action after a restore).

## Context

On a first visit to Vetro Live, an app opened a few seconds after the phone
appeared took 16-22 s, and much less later (2026-12-09, M2 Pro Mac, image
160cb2d). The docs explained it as "the rest of the disk is still
downloading". That was never measured, and it is not what happens: with
image 160cb2d's demo phone (`apps/demo/snapshots/4fb6b9a2….json`,
`"prefetch": false`) nothing downloads in the background once the phone is
shown. The ready-made phone (728 MiB) is downloaded whole before it starts
(eager restore, the default); the disk is read only on demand, a block at a
time when the guest asks for it, and kept in the browser (OPFS) for later
visits.

## How it was measured

`tools/aosp/first-half-minute.mjs` (new): headless Chrome 159 with the Mac's
GPU (WebGL2), a fresh profile per first visit, the live site's embedded
demo phone (`https://1vcian.me/Vetro/app/?embed=1&demo=1`, what Vetro Live
frames), the app opened through the embed API (`vetro:open-app`, as Vetro
Live's buttons do) AT seconds after the phone first shows. Per step: tap to
"<app> is ready", to the screen settled (unchanged for 1.5 s), the disk wait
(`stats.feeder.waitMs`), blocks from the network and from the cache, guest
time and how far behind the real clock it is; every network request of the
page and its Workers (Range, time to first byte). M2 Pro Mac, about 700
Mbit/s, 2026-12-18, under the shared Mac lock, 8 first visits and 2 later
visits in all.

## Findings

1. **The first visit's extra time is the disk, read on demand one request
   at a time.** Minesweeper opened 3 s after the phone showed: 20.8 s to
   settled, of which 9.4 s waiting for the disk (119 blocks of 1 MiB from
   the network, 82 requests). The requests go out one after another (the
   guest's page faults on the app's and the framework's files are serial),
   each 50-150 ms to first byte; the line carried 2 MiB in about 25 ms, so
   bandwidth is not the limit (about 60 Mbit/s used of 700), latency is.
   While the guest waits for a block its time does not advance (2.9 guest s
   in 12.4 wall s at +30).
2. **It does not go away by itself after half a minute.** The idle phone
   reads almost nothing (2-4 blocks in its first 30 s): Minesweeper opened
   30 s after the phone showed still took 12.4 s, 7.5 s of it disk wait (60
   blocks). Whichever app opens first pays: Flowit at +3 s 26.0 s (12.7 s
   disk wait, 141 blocks); Minesweeper right after it 13.8 s with 0.4 s
   disk wait (the two apps share most blocks: ART, the framework, the
   graphics stack). The "2-6 s later" of 2026-12-09 was an app opened again.
3. **Not the cause:** hashing or copying (the download is finished and
   checked before the phone shows), storage writes (a later visit reads the
   same 186 blocks from OPFS in 0.16 s), bandwidth (above), background
   downloads (none), Chrome headless or visible (ruled out before).
4. **What remains is common to every visit.** A later visit, the disk all
   in the browser, Minesweeper at +3 s: 9.8 s (and 11.2 s in a second
   profile). It is adb (the app is opened with `am start`: adb is ready
   6-8 s after the phone shows) and the guest running slowly right after a
   restore (ADR 0084: 9-13 s behind the real clock in this window, host
   busy 40-80%).
5. **The blocks are few and the same in every visit:** the three first
   visits (Minesweeper at +3; Flowit at +3, Minesweeper, Home, Volume;
   Minesweeper at +30, Flowit, Volume) fetched 148, 157 and 155 blocks, 157
   different ones in all.

## Decision

A prefetch list (ADR 0044) for the demo phone, made from those three
traces (`tools/aosp/prefetch-list.mjs`): 157 blocks, 157 MiB,
`tools/aosp/prefetch-lists/<version>/apps/demo/snapshots/4fb6b9a2….blocks.json`,
with the traces beside it. The page already fetches a published list into
the disk cache after the restore, two requests at a time, behind the
guest's own requests; nothing in the page changes. Publishing it:

- the list to `aosp/<version>/apps/demo/snapshots/` (`upload-prefetch.sh`
  with `VETRO_PREFETCH_FOLDER=apps/demo/snapshots`, new);
- the phone's info file stamped `"prefetch": true`
  (`stamp-prefetch.mjs`: only that field changes) and uploaded again,
  otherwise the page does not ask for the list. The stamped file differs
  from the GitHub release asset `ready-phone-light-4core-demo-4fb6b9a2.json`
  (SHA-256 c759e56f… there, c87ee500… stamped), which the Downloads page
  lists with the bucket copy as its mirror: the release and the page's data
  need the same note or the same update.

## Results (with the list given by `?prefetchlist=data:…`, the page unchanged)

First visit, the same Mac and line, seconds from the tap to the app settled
(in brackets the disk wait inside it):

| Opened | without the list | with the list | later visit |
|---|---|---|---|
| Minesweeper 3 s after the phone shows | 20.8 (9.4) | 13.4 (0.5) | 9.8, 11.2 (0.1) |
| Minesweeper at +10 s | 15.9 (8.7) | 10.0 (0.1) | |
| Minesweeper at +30 s | 12.4 (7.5) | 3.8 (0.0) | |
| Flowit at +3 s | 26.0 (12.7) | 18.2 (0.4) | |
| Volume panel, first change | 3.0 at +55 s, 3.7 at +59 s (1.2-1.4) | 4.2 at +25 s (0.0) | |

The list's fetch starts 3-4 s after the phone shows and is complete 12.2
and 13.7 s after it (155 blocks at about 150 Mbit/s: two requests in
flight, blocks scattered over the disk); an app
opened before that waits for the blocks already on their way rather than
asking again. The restore is not touched: from "restoring" to the phone
shown stays 0.2 s with the list (0.2-2.0 s without); the time to the phone
is the snapshot's download and varied with the line (9.8-23.9 s from
opening the page in these runs). Later visits: unchanged (blocks already
cached are skipped; none fetched).

The volume panel's 4.2 s with the list came at +25 s, inside the slow
window of finding 4 (the guest 17 s behind the clock), so it is not
comparable with the baseline's +55 s: its own disk wait went from 1.2-1.4 s
to 0.

## What it does not fix, and the next image

- The 10-13 s left at +3 s and +10 s are adb and the slow restored guest,
  the same on later visits (ADR 0084): opening an app without adb (a
  request of vetro-files, as the cores' since image c60d1ad) and the JIT's
  cold start are their own work.
- Every ready-made phone of the next image should ship its list, made from
  first visits of its own (`first-half-minute.mjs --trace` for the demo and
  app phones; `live-path.mjs --trace` for the plain phone), and its info
  file stamped before release, so no release asset has to change later.
- The plain phone of 160cb2d (`snapshots/4fb6b9a2…`, the same machine key)
  and the tablet phones have no list; they were not measured here.
- A faster prefetch (more requests in flight on a fast line) would bring
  the list in sooner than 12-14 s after the phone shows; at 700 Mbit/s it would save at most the
  0.5 s of disk wait left, so it is not done.

## Rejected

- **A larger read-ahead on demand** (more than 1 block after each miss):
  every visitor would download more on every miss, on slow lines too; the
  list fetches only the blocks the visits used.
- **Fetching the list before the phone shows** (beside the snapshot): the
  first frame would come later on every line; after the restore the list
  is in before adb is ready on this line.
- **A note on the page** ("apps open slower while the disk arrives"): with
  the list a first visit opens apps as fast as a later one.
