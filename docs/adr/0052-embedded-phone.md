# ADR 0052 — Embedded phones: one app's live demo on another site

- Status: accepted (M10, 2026-11-30). Extends ADR 0031 (prebuilt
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
   and warm-up), the files attached to a prerelease; the owner publishes
   them on R2 with `upload-snapshot.sh` (CI has no R2 credentials).
5. **The link stays.** The badge is not optional: a site gets a free phone
   in its page, and visitors see what runs it. Since ADR 0055 Vetro is
   AGPL-3.0-only or PolyForm Noncommercial: embedding the published page is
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
  (Web Lock `vetro-machine`, `holdMachineLock`).
- Only catalog apps open by themselves. An app not in the catalog has to
  be added to it first (the catalog's licence and source rules apply).
