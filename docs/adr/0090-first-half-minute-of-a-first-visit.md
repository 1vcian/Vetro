# ADR 0090 — The first half minute of a first visit: prefetch lists shipped with the site

- Status: accepted (M10, 2026-12-18). The lists ship with the site; no file
  on the bucket changes.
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

**Prefetch lists (ADR 0044) shipped with the site**, one per ready-made
phone of the default image, and the page looks one up for the phone it is
restoring. No file on the bucket changes: the phones' info files are
released artefacts (their SHA-256 is on the Downloads page and equals the
GitHub release assets), and they say `"prefetch": false`, so the bucket
path is not used for them.

- The lists: `web/app/prefetch/<image version>/<folder>snapshots/<key>.blocks.json`,
  the same path as on the bucket under `aosp/` (folder '' for an image's
  own phones, `apps/<id>/` for an app's or the demo's: the demo phone and
  the plain phone-light phone share key `4fb6b9a2…` and differ by folder),
  named in `web/app/prefetch/lists.mjs`. The traces each was made from are
  in `tools/aosp/prefetch-traces/` at the same path.
- The lookup, `sitePrefetchList(blocksUrl, version, lists)`
  (web/node/prebuilt.mjs): the bucket URL the page would use for the
  phone's list, cut at the image's version directory, must be a path the
  site names; any server or mirror of the bucket gives the same answer.
- The order in `startPrefetch` (web/app/worker.mjs): `?prefetchlist=`
  first, then the site's list, then the bucket's exactly as before (asked
  only when the info file does not say false, a 404 remembered for a
  week). The site is asked only for a list it names: no request that can
  404. The list's disk hash, block size and range are checked as for any
  list (`prefetchBlocks`).
- Image 160cb2d's lists: the demo phone 157 MiB (three first visits of
  Vetro Live), tablet-light `7d11bd86…` 231 MiB (four first visits of
  Vetro Analysis: the path after adb, the drawer and Settings tapped at
  +3 s twice, the catalog install at +3 s), phone-light `4fb6b9a2…` 242 MiB
  (two: the drawer and an icon tapped at +3 s, the catalog install at
  +3 s).

**What it costs: a first visit downloads about 157 MiB (Vetro Live) or
231-242 MiB (Vetro Analysis) more**, in the background after the phone
shows, on top of the 728 MiB phone: 22-33% more data, which counts on a
metered line. Most of it is what these actions read anyway; it is extra
for a visitor who does little. On this Mac's line it is in 10-15 s after
the phone shows; at 50 Mbit/s the demo's list took 28 s. The page fetches
it only while the guest waits for no block, two requests of at most 4 MiB
at a time, so a block the guest asks for meanwhile can wait for those.

**When the page does not fetch it** (`prefetchWhyNot`, web/node/prebuilt.mjs):

- **Save-Data:** the browser asks to save data
  (`navigator.connection.saveData`): no list at all, the bucket's
  included (`?prefetchlist=`, a measurement knob, still works).
- **A slow line:** the site's list is fetched only on the visit that
  downloaded the phone, and only if the phone arrived at 40 Mbit/s or more
  (`SITE_PREFETCH_MIN_MBPS`; bytes and milliseconds of the download the
  page just made). At 20 Mbit/s one first action was slower with the list
  (below); at 50 Mbit/s none was. The limit sits between the two measured
  lines; nothing between them was measured. A later visit, a resumed
  download with nothing left to fetch and a lazy restore have no measured
  rate and fetch no site list (as before this ADR).

The site's pages and the guide say "about 0.7 GB, then up to about 0.2 GB
more in the background" (the landing page, Vetro Live, the embedding and
getting-started guides). The app's progress line during the download is
unchanged: it states the phone's own size, which is right, and whether
the list follows is only known once the download has ended.

## Results

### Vetro Live's demo phone (the list given by `?prefetchlist=data:…`, the page otherwise unchanged)

First visit, the same Mac and line, seconds from the tap to the app settled
(in brackets the disk wait inside it):

| Opened | without the list | with the list | later visit |
|---|---|---|---|
| Minesweeper 3 s after the phone shows | 20.8 (9.4); 16.8 (7.4)* | 13.4 (0.5); 10.0 (0.6)* | 9.8, 11.2 (0.1) |
| Minesweeper at +10 s | 15.9 (8.7) | 10.0 (0.1) | |
| Minesweeper at +30 s | 12.4 (7.5) | 3.8 (0.0) | |
| Flowit at +3 s | 26.0 (12.7) | 18.2 (0.4) | |
| Volume panel, first change | 3.0 at +55 s, 3.7 at +59 s (1.2-1.4) | 4.2 at +25 s (0.0) | |

\* a second pair by the coordinator, 17:26-17:28 the same day, the same
tool and Mac (108 blocks from the network without the list, 155 prefetched
with it). The absolute seconds vary between runs; the disk wait is what the
list removes.

These times include waiting for adb (the embed API opens the app with
`am start`), ready 6-8 s after the phone shows.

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

### Vetro Analysis: the tablet (default) and the phone, tapping at once

`tools/aosp/live-path.mjs --first-action settings|app --first-at 3` with
the host's GPU (`VETRO_CHROME_GPU=host`, new): real taps and swipes on the
screen 3 s after it shows, not waiting for adb (except the install, which
needs it). The runs with the lists went through the site's lookup itself:
the live site served at http://127.0.0.1:8080/Vetro/ by a local proxy that
answered `app/worker.mjs`, `node/prebuilt.mjs` and `app/prefetch/**` from
this branch and everything else from https://1vcian.me/Vetro/ (the
bucket's CORS allows that origin); the proxy's log shows the page asking
for `lists.mjs` and the phone's list, and nothing else under `prefetch/`.
One first visit per cell, seconds (disk wait in brackets):

| first action at +3 s | tablet, no list | tablet, list | phone, no list | phone, list |
|---|---|---|---|---|
| app drawer (swipe up), settled | 2.8 (1.3), 3.1 (2.1) | 1.9 (0.0) | 3.0 (1.6) | 1.6 (0.0) |
| icon tapped in the drawer, first response | 10.9 (20.6 in its 90 s window) | 8.7 (1.9) | 10.1 (16.8) | 5.5 (0.0) |
| Minesweeper installed from the Apps panel | 24.0 (11.3) | 20.2 (7.7) | 27.4 (14.7) | 21.4 (7.9) |
| then opened | 6.0 (0.5) | 5.6 (0.0) | 10.7 (2.5) | 5.6 (0.0) |

The icon was Settings on the tablet (`--settings 742,168`; the default
spot closes the tablet's drawer) and microG Settings on the phone (the
tool's default spot); the tool could not tell when their window replaced
the splash screen on these layouts, so the row is the first change after
the tap. The install still waits 7.7-7.9 s for the disk with the list:
its first minute writes the package and runs dexopt while the list is
still arriving. For scale, the same actions a minute or more after the
phone shows (tablet, the full path, no list): the drawer 0.8 s settled,
the install 8.7 s (disk wait 1.6 s), Minesweeper 6.9 s.

### Slow lines (2026-12-18)

`first-half-minute.mjs --mbps N`: Chrome's DevTools protocol limits the
download of the page, its Workers and its service worker to N Mbit/s
(every request of the app goes through the service worker, so in practice
one line; the phone's own download took 301-310 s at 20 Mbit/s and
122-125 s at 50, as the rate gives). First visits, the drawer swiped at
+3 s, then an app; with the list through the local proxy over the live
site (as above), without it from the live site. One run per cell, seconds
(disk wait in brackets):

| | demo, no list | demo, list | tablet, no list | tablet, list |
|---|---|---|---|---|
| 20 Mbit/s: drawer, settled | 3.1 (1.9) | **4.9 (3.0)** | 2.6 (2.0) | 0.8 (1.2) |
| 20 Mbit/s: Minesweeper (embed API, after the drawer) | 58.0 (47.6) | 39.9 (30.6) | | |
| 50 Mbit/s: drawer, settled | 2.9 (0.9) | 2.8 (0.8) | | |
| 50 Mbit/s: Minesweeper | 29.8 (21.5) | 13.7 (5.1) | | |

At 20 Mbit/s the demo's drawer was 1.8 s slower with the list: its blocks
waited behind the list's requests. That is the rule above. The tablet's
second step (a tap on Settings in the drawer) gave no usable time in
these runs (the screen settled in 0.7 s: the tap's outcome was not
checked), so it is left out; the tablet was not run at 50 Mbit/s (the
budget went to two runs lost to the tool's 240 s limit on the phone's
download, since raised).

## What it does not fix, and the next image

- The 10-13 s left at +3 s and +10 s are adb and the slow restored guest,
  the same on later visits (ADR 0084): opening an app without adb (a
  request of vetro-files, as the cores' since image c60d1ad) and the JIT's
  cold start are their own work.
- Every ready-made phone of the next image should get its list, made
  from first visits of its own (`first-half-minute.mjs --trace` for the
  demo and app phones, `live-path.mjs --first-action … --trace` for the
  plain ones), either shipped with the site as here or published next to
  the phone with its info file stamped before the release
  (`upload-prefetch.sh`, which now takes `VETRO_PREFETCH_FOLDER` for app
  and demo folders).
- The app phones of 160cb2d (`apps/<id>/`, opened by `?app=`) have no list.
- A faster prefetch (more requests in flight on a fast line) would bring
  the list in sooner than 12-14 s after the phone shows; at 700 Mbit/s it would save at most the
  0.5 s of disk wait left, so it is not done.

## Rejected

- **Publishing the lists on the bucket and stamping the phones' info files
  `"prefetch": true`** (the path ADR 0044 designed): the info files are
  released artefacts listed with their SHA-256; the owner keeps releases
  as published.

- **A larger read-ahead on demand** (more than 1 block after each miss):
  every visitor would download more on every miss, on slow lines too; the
  list fetches only the blocks the visits used.
- **Fetching the list before the phone shows** (beside the snapshot): the
  first frame would come later on every line; after the restore the list
  is in before adb is ready on this line.
- **A note on the page** ("apps open slower while the disk arrives"): with
  the list a first visit opens apps as fast as a later one.
