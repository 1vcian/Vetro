# ADR 0052 — Embedded phones: one app's live demo on another site

- Status: accepted (M10, 2026-11-30; amended 2026-12-03: one shared demo
  snapshot instead of one per app; amended again 2026-12-03: the visitor's
  saved phones kept apart per ready-made phone, and the live demo,
  `demo=1`, starting at Home with the demo phone). Extends ADR 0031 (prebuilt
  snapshots), 0035 (device profiles), 0039 (the light profile) and the
  zero-choice page (`web/app/launch.mjs`). Interfaces:
  `docs/specs/device-profiles.md` (a new starter), the page's URL
  (`docs/user/embedding.md`).

## Context
On 2026-11-30 ArchiveBox put a live demo of its Android app on its site
(`android.archivebox.io/live/`) with a fork of Vetro: an iframe showing only
the phone's screen, with their app already open. It is a use the project had
not planned and fits it well: a developer shows an Android app to visitors
who install nothing, and nothing runs on the developer's servers.

The fork shows the problem of doing it from outside. The only ready-made
snapshots are landscape (`light`, `default`), so the fork asks Android for a
portrait window inside the 960x600 screen and crops the black bands with
CSS: the app gets about 270x600 real pixels, the crop depends on constants
measured once, and Vetro is not named anywhere a visitor looks.

## Decision
Embedding becomes a feature of the app, driven by the URL.

1. **`?embed=1`** shows only the guest's screen, whole, at its own aspect
   ratio (taken from the frames), as large as the frame allows, never
   cropped or stretched. Under it, a 40-pixel strip with a small "Vetro"
   link to the project, and Back, Home and Recents when the screen is
   landscape (in portrait Android draws its own navigation bar). The progress line covers the screen until the
   guest draws, then becomes a pill over the screen while something is
   happening. Everything else on the page is hidden; it starts at once.
   `advanced=1` turns embedding off.
2. **`app=<id>`** (also without `embed`) opens that catalog app once the
   phone is ready: installed first if the phone does not have it (the
   catalog's verified download), then opened. The launch is claimed once,
   whichever of "catalog loaded" and "adb ready" comes last
   (`web/app/embed.mjs`, `appLauncher`), so it never installs twice.
3. **A portrait profile with a ready-made snapshot.** New starter
   `phone-light`: 540x960 at 240 dpi, the `phone` profile's 360x640 dp
   layout and identity with 56% of its pixels, as `light` is to `default`.
   Embedded Android uses it unless the URL names a profile; it is in
   `PREBUILT_PROFILES` (snapshot `e3db6f3f…`, 694 MiB, on R2 since
   2026-11-30, made by the job below in 27 minutes).
4. **Snapshots without the build VM.** Pushing `android-snapshot/<profile>`
   runs `nightly.yml`'s `android-snapshot` job: a cold boot of that starter
   in headless Chrome on a hosted runner (`prebuilt-chrome.mjs` with settle
   and warm-up), the files attached to a prerelease; maintainers publish
   them on R2 with `upload-snapshot.sh` (CI has no R2 credentials).
5. **The link stays.** The badge is not optional: a site gets a free phone
   in its page, and visitors see what runs it. Since ADR 0055 Vetro is
   AGPL-3.0-only: embedding the published page is
   free for any site; a modified self-hosted copy carries the AGPL's source
   obligations, or needs a commercial licence.

## Consequences
- A visitor's first start downloads the phone-light snapshot (about as
  large as the light one), then the app from the catalog; later visits
  restore the visitor's own saved phone, with the app installed, in
  seconds. The saved phone lives in the browser's storage for the
  embedding site (storage is partitioned by top-level site), so two sites
  embedding Vetro do not share phones.
- **Per-app snapshots** (update of 2026-11-30): with `app=<id>` the page
  looks for `apps/<id>/snapshots/<key>.json` next to the image first, then
  the image's own snapshot. The app's snapshot is the light phone with the
  app installed from the catalog and open (`prebuilt-chrome.mjs --app`, the
  job's `android-snapshot/<profile>--<app>` branch, `VETRO_SNAPSHOT_APP` for
  the upload); restored from it, the app is on the screen at once and is not
  started again. Without one, the app is installed and opened as above.
- **Switching apps without a reload.** The embedding page posts
  `{ type: 'vetro:open-app', app }` or `{ type: 'vetro:home' }` to the
  iframe; the running phone opens the app (installed first if needed). A
  reload with another `app=` restored the saved phone with the previous app
  in front and started over (the live page's app picker did that).
- **One machine per site.** Two pages of the same site running Vetro (the
  embedded phone and the site in two tabs) would open the same saved files,
  which OPFS allows only once: the second page holds back with a message
  (Web Lock `vetro-machine`, `holdMachineLock`). Since ADR 0091's
  amendment of 2026-12-19 it waits until the lock is free and then starts
  by itself.
- Only catalog apps open by themselves. An app not in the catalog has to
  be added to it first (the catalog's licence and source rules apply).

## Amendment of 2026-12-03: one shared demo snapshot

The per-app snapshots cost about 750 MB each on R2 and one cold boot each
in CI, and a visitor who tries the second catalog app on the live demo
downloads a second phone. We chose one snapshot for the catalog's
apps instead.

- **One snapshot, several apps.** The `phone-light` phone with Minesweeper
  and Flowit installed from the catalog and opened in turn: the last one
  opened is in front, the other is running in Recents. Its metadata says
  so: `meta.app` is the app in front, `meta.apps` all of them.
  `prebuilt-chrome.mjs --app=minesweeper,flowit` makes it (all installed
  before the compaction, opened after it in that order, each given
  `--app-settle`; the generator fails if an app behind is not running or
  the last one is not in front). `--app-only` keeps a single app.
- **Found from each app's folder, no extra request.** It is published once
  under `apps/<folder>/snapshots/` (`VETRO_SNAPSHOT_APP=demo
  upload-snapshot.sh`; the folder is not one of its apps), and each of its
  apps gets a copy of the info file at `apps/<id>/snapshots/<key>.json`
  with `"base": "../../demo/"`. The page's lookup for `?app=<id>` is the
  one it already made (one small request, then the image's own snapshot if
  missing); an info file with `base` sends the download and the prefetch
  list to that folder (relative to the info file, same origin only;
  `findPrebuilt`, `sharedPrebuiltInfos`). Nothing in the page names the
  apps or the folder; the catalog is not involved, so the lookup does not
  wait for it. A copy is checked as any info file (key, size, chunk
  hashes), so a copy that does not match the shared file fails the
  verified download instead of restoring something else.
- **The requested app comes forward.** Restored with `?app=<id>` (with or
  without `embed=1`): if `<id>` is `meta.app`, nothing more happens (as
  with a per-app snapshot). Otherwise the existing launcher opens it; it is
  installed and running, so `am start` only brings its task forward. That
  holds only for an intent equal to the one that started it, so the page
  and the generator share the command (`openAppCommand`,
  `web/node/android.mjs`). The visitor then uses the phone normally, with
  the other app in Recents.
- **Apps without it** keep the per-app lookup: their own folder if a
  snapshot was made, else the image's snapshot, then install and open.
- **The CI job**: `android-snapshot/<profile>--<a>,<b>` (a comma-separated
  list after `--`, passed as `--app=`; the prerelease's tag has `_` in
  place of the commas).
- Verified by unit tests (`tests/web/unit.mjs`: one request per app, both
  apps resolve to the same snapshot and prefetch list, the front app left
  alone and the other only opened, a base elsewhere refused, the open
  command shared). The two apps' behaviour after a restore (the app behind
  brought forward without a restart) is checked when the snapshot is made
  with the next image (ADR 0066) on the live page; the old
  `apps/minesweeper/` and `apps/flowit/` snapshots belong to the current
  image's key and go away with it.

## Amendment of 2026-12-03: the visitor's phones kept apart

The phone a visitor's browser keeps (OPFS, `SnapshotStore`) was stored
under the machine's snapshot key alone. The plain home-screen phone (next to
the image) and the shared demo phone (`apps/demo/`) have the same key for
the same profile, so whichever came first was reused for the other: after a
home-screen start, Flowit was installed from scratch (its first-run
tutorial); after a demo start, a plain start showed Flowit in front. The
decision was to keep them apart rather than merge the two phones.

- **Storage key.** `savedPhoneKey(key, source)` (`web/node/prebuilt.mjs`):
  the machine key for the plain phone, `<key>-<source>` for the others.
  The source is the folder that served the prebuilt snapshot, after
  following `base` (`apps/demo/` gives `demo`, an app's own folder its id,
  any other `?prebuilt=` folder `p` and 12 hex digits of its URL's
  SHA-256); when the image's own snapshot served an app start (the app has
  no snapshot of its own: the plain phone downloaded, the app then
  installed) or nothing was downloaded (cold boot, nothing published), it
  is the requested folder's (`prebuiltSource`). So an app without a
  ready-made phone (a third party's) gets a phone of its own under its id,
  the next visit resumes it with the app, and the plain phone stays clean
  of it.
- **Lookup, local first.** `findPhone`: the phone saved under the requested
  source (`?app=<id>` gives `apps/<id>/`, none for a plain start); for an
  app start, else a saved phone whose metadata lists the app (`meta.apps`:
  the demo phone downloaded for Flowit serves Minesweeper with no request);
  only then the server, with the machine key as before, and the download
  goes into the storage key of the folder that served it (a phone already
  kept there is resumed, never overwritten). A plain start never takes an
  app's phone, an app start never the plain one.
- **What uses which key.** The server's files (info, snapshot, prefetch
  list, JIT hint), the `snapshot-key` message for tools and the graphics
  capture header keep the machine key. Every OPFS read and write of the
  phone uses the storage key: restore, download target, foreground and
  background saves, the JIT hint kept next to it, and `forgetRetired`'s
  kept snapshot. The page gets it as `vetroState.savedPhone` (`key`,
  `source`, `local`). `prebuilt-chrome.mjs` reads the snapshot from its
  OPFS file and publishes it under the machine key.
- **Saved metadata.** The worker's later saves keep `meta.apps` (how an
  app start finds the demo phone) and `meta.from`, the folder that served
  it (its prefetch list and JIT hint are there, also after a restore from
  OPFS in a later visit).
- **Existing visitors.** A phone saved before this change, under the bare
  key, is the plain start's phone, as before: nothing is lost. If it was a
  demo phone, a plain start still shows it (with Flowit), and the next app
  start downloads the demo phone once into its own key.
- **The live demo's home screen (`demo=1`).** The goal is for the live
  page to start at Home with both demo apps already running, so its
  buttons switch at once. `?demo=1` (`launchPlan`) asks for the demo
  phone's folder (`apps/demo/`, `DEMO_PHONE`; `prebuiltRequest` in
  `web/app/embed.mjs`) when no app is named, so its storage key is the
  same `<key>-demo` as `app=minesweeper` or `app=flowit`: one saved demo
  phone for all three, in any order across reloads. After a restore the
  page presses Home once (`homeAfterRestore`: `demo=1`, no app, restored;
  `vetroState.homeAfterRestore`), so the launcher is shown with the apps
  in Recents. `web/site/live/` preselects Home screen and loads
  `?embed=1&demo=1`; its snippet stays the plain `?embed=1` (or
  `&app=<id>`), and a plain embed never gets the demo phone.
- Verified by `tests/web/unit.mjs` (sequence: home screen,
  Flowit, Minesweeper, home screen; the other order; a third-party app;
  an old phone under the bare key; cold boot; a phone kept for the serving
  folder not overwritten; the worker's uses of each key) and
  `tests/web/browser-phones.mjs` (the same starts in Chrome's OPFS through
  `downloadTarget`, the files left there); `demo=1` by `tests/web/unit.mjs`
  (the lookup, Home after restore, one demo phone for Home, Minesweeper
  and Flowit in both orders, the live page's markup) and
  `tests/web/pages.mjs` (the live page's frame and snippet).

## Amendment of 2026-12-04: the same phone with any core count (ADR 0074)

The plain, demo and app phones are those of the 4-core machine for every
start; an embedded phone (not cross-origin isolated before ADR 0076) runs
it with one core online and the others parked, the same phone the full page runs with
2 or 4. The storage keys above are unchanged in form (the machine key is
the 4-core one); a phone saved with 1 or 2 cores before is found under its
old key and kept.

## Amendment of 2026-12-04: embedded phones isolated (ADR 0076)

In Chrome and Edge 137 and later the phone's frame makes itself
cross-origin isolated with Document-Isolation-Policy (added by the app's
service worker to frame navigations), so `auto` gives it the cores it gives
the full page, `app=` and `demo=1` included. The first visit in a frame
reloads once before the app starts; `vetro:ready` is posted once, after it.
`dip=0` keeps the old behaviour (one core, no reload).
