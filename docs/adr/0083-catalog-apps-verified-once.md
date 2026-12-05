# ADR 0083 — Catalog apps verified once, not at every cold start

- Status: proposed (M5, 2026-12-05; the dex metadata path measured the same day). Follows ADR 0067 (installs without
  dex2oat). Nothing here is built yet; the ready-made phones and the catalog
  are unchanged.

## Context
The hypothesis was that the phone's own Java runtime (ART) interprets or
JIT-compiles app code on the emulated CPU. Measured with
`tools/aosp/art-probe.mjs` on the published light phone (image fc198d7),
build VM, headless Chrome with WebGL, one core online (docs/progress/M5.md,
2026-12-05; jobs 00021 and 00032):

- The system is already compiled: Settings, Launcher3, SystemUI, the
  WebView, SettingsProvider are `speed`; the boot image `speed-profile`;
  system_server's jars AOT. During an app start the in-guest JIT threads
  ("Jit thread pool") use 0.0–0.1 s of guest CPU and the interpreter (nterp)
  ~3% of Settings' samples. The hypothesis is false for the system.
- Catalog apps run from the APK (`run-from-apk`, ADR 0067). Minesweeper's
  cold start costs its process 5.0 s (4.6–5.2) of guest CPU; with a vdex
  (`cmd package compile -m verify`) 1.6 s, with `speed` the same 1.6 s.
  am's TotalTime (guest clock) 7.4 → 4.0 s. In its profile, ~30% of the
  app's samples are zlib inflating classes.dex out of the APK and ~30% the
  dex file verifier; the rest of the gap is class verification. Flowit
  (small dex) and warm starts gain nothing.
- Compiling both apps on one core: `verify` 84 s wall, 30 s of guest CPU,
  +9.5 MB in /data/app; `speed` 664 s, 232 s, +26.9 MB.
- `speed-profile` without a profile falls back to `verify` (Settings got
  worse than its prebuilt odex).

## What Android 15 honours (AOSP android-15.0.0_r36 sources)
- `runtime/oat/oat_file_assistant.cc`, `GetBestInfo`: for an installed app
  (dex directory not writable) the runtime tries the dalvik-cache oat, the
  odex, a vdex, then **the dex metadata file next to the APK** (`base.dm`,
  `dm_for_oat_`/`dm_for_odex_`). `OatFileInfo::LoadFile` opens its
  `primary.vdex` (`VdexFile::OpenFromDm`), which must not contain dex code
  (rejected otherwise). `GivenOatFileStatus` checks the dex checksums and
  the class loader context; the image checksum test is skipped for a
  vdex-only file.
- `runtime/oat/oat_file.cc`, `OatFileBackedByVdex::Open`, no dex section:
  the APK's dex files are opened with `verify=false` ("No need for any
  verification when loading dex files as we already have a vdex file"), so
  the dex file verifier does not run; classes verified in the vdex are not
  verified again. The dex is still inflated from the APK (it is compressed
  there, and the catalog's APKs are the developers' own files).
- `PackageInstallerSession.maybeStageDexMetadataLocked` stages a `.dm`
  written into the install session next to its APK (`<name>.dm` for
  `<name>.apk`) as `base.dm`; `pm install A.apk A.dm` writes both.
  `DexMetadataHelper.validateDexMetadataFile` requires a manifest.json or an
  fs-verity signature only with `pm.dexopt.dm.require_manifest` /
  `pm.dexopt.dm.require_fsverity`, both unset on the image.
- ArtService's cleanup (`ArtManagerLocal.cleanup`) keeps a vdex that the
  runtime can use.

## Measured: the dex metadata file (2026-12-05, job 00046)
Light phone from the VM's mirror, `cpus=1`, functional job, Minesweeper
(6,238,865-byte APK) uninstalled and installed again before each first cold
start, `pm.dexopt.install=skip` as the page sets it, 2 interleaved rounds:

| first cold start after the install | app's process CPU | whole guest busy | am TotalTime (guest clock) |
|---|---|---|---|
| APK only | 5.71, 5.82 s (5.03 s in job 00040) | 11.9, 12.1 s (11.4 s) | 8.26, 8.26 s (7.48 s) |
| APK + base.dm | 3.35, 3.31 s | 11.2, 10.6 s | 5.85, 5.53 s |
| APK + damaged dm (random bytes) | 5.27 s | 11.6 s | 7.64 s |

- The vdex was made on the phone by `dex2oat64 --compiler-filter=verify
  --copy-dex-files=false` (class loader context `PCL[]`, as artd used):
  133,168 bytes; the dm (stored zip, `tools/aosp/art/zip.mjs`) 133,296.
- With the dm, `pm art dump` shows `status=verify reason=vdex`, "primary.vdex
  mapped directly in memory from …/base.dm", artd logs it `kOatUpToDate`,
  and the app maps `base.dm`. No dex2oat ran.
- `pm install A.apk A.dm` fails (the shell command parses every file as an
  APK); an install session works (`pm install-create`, `install-write` of
  `base.apk` and `base.dm`, `install-commit`).
- The damaged dm: the install succeeds, ART logs "The dex metadata .vdex is
  not valid. Ignoring it.", the app runs from the APK as without one.
- The app saves ~2.4 s of guest CPU and TotalTime falls by ~2.6 s (31%);
  the whole guest's busy CPU falls by only ~1.1 s because system_server
  took ~1.4 s more in the two dm windows (275 and 251 ticks against
  114–123); not explained yet.
- The install with the dm: 83–100 s wall and 27–32 s of guest CPU against
  75–87 s and 23–26 s (artd ~1.6 s checking the vdex); one run each, noisy.

## Proposal (not implemented)
The install path works today and stays as it is until step 0 says go.

0. **Measure first.** Install + first cold start together, with and
   without the dm, interleaved, at least 3 rounds, same phone. Go only if
   the cold start improves by at least 20% of guest clock (am TotalTime)
   and install + first open together is not worse; explain or bound the
   extra system_server time.
1. **Catalog format** (`web/node/catalog.mjs`, format 1 unchanged): an
   optional per-entry field `dm: { "<image release>": { "url" (relative to
   the catalog), "size", "sha256" } }`. A malformed or missing `dm` drops
   only that field, never the entry: a catalog without it parses exactly as
   today (older pages ignore unknown fields). The page uses only the key of
   its running image.
2. **Install flow:** the page downloads and verifies the dm beside the APK;
   `adb.mjs` pushes both; `installCommand(path, { dm })` emits an install
   session (`pm.dexopt.install`/`install-fast` set to `skip`,
   `pm install-create -r`, `pm install-write -S <size>` of `base.apk` and of
   `base.dm`, `pm install-commit`, cleanup); without a dm, today's exact
   command. Any failure of the dm path (download, hash, write) retries the
   plain install: the dm is only an optimisation.
3. **Maker step:** `tools/catalog/dm.mjs` (build VM, functional job):
   restore the image's light phone, install the APK, read the class loader
   context from artd's dex2oat command line (as `tools/aosp/art/dm.steps`
   does), run `dex2oat64 --compiler-filter=verify --copy-dex-files=false`,
   pull `primary.vdex`, zip it stored (`tools/aosp/art/zip.mjs`, moved to
   `tools/catalog`), write the entry's `dm[<image>]`. Again for every new
   image.
4. **Spec:** a new `docs/specs/catalog.md` (format 1, the optional `dm`, the
   fallback rule, the per-image key): other sites embed the catalog format,
   documented today only in `catalog.mjs` and ADR 0033.
5. **Tests that fail without it:** catalog unit tests (an entry with `dm`
   resolves its URL; without it parses as today; a malformed `dm` keeps the
   entry); an `installCommand` unit test (the session form with a dm, today's
   string without); the zip test (`tools/aosp/art/zip.test.mjs`); an
   Android functional test (`tests/web/android-catalog.mjs`): after an install
   with the dm `pm art dump` shows `reason=vdex`, and a damaged dm still
   installs and opens.

**Open points:**
- system_server took ~1.4 s more guest CPU in both dm windows of job 00046
  (2.5–2.75 s against 1.1–1.2 s): not explained.
- A dm that does not match (another boot classpath, another version of the
  APK) is untested; the sources say the dex checksums and class loader
  context are checked and the verifier deps validated, so it should be
  ignored like the damaged one.

**Not chosen:** `speed` (no faster than verify, 8x the compile); verify at
install (ADR 0067: dex2oat on the critical path); a root-copied full vdex in
the app's oat directory (removes the inflate too, but bypasses the package
manager and costs ~4.7 MB per app); a background verify after the install
(competes with the visitor's first opening, which is when it is most likely,
and that opening still runs from the APK).

## For the next image remake (proposals)
- Ready-made phones with catalog apps (the demo phone): `cmd package compile
  -m verify -f <package>` on each preinstalled catalog app after the installs
  and before the settle, compaction and save (`prebuilt-chrome.mjs`, an
  option such as `--verify-apps`): 30 s of guest CPU and 84 s wall on one
  core for Minesweeper and Flowit together, +9.5 MB of disk overlay.
- A startup profile, hence an app image, for Settings and the launcher:
  class loading and linking is ~20% of a Settings cold start; it needs a
  real profile (from the image build, or collected and kept before the
  snapshot); `speed-profile` without one falls back to `verify` and is
  worse than today's prebuilt `speed`.

## Consequences
- The system images and the published phones do not change for this.
- `tools/aosp/art-probe.mjs` and `tools/aosp/art/` stay as the measuring
  tool (its settle rule: the last screen change before 5 s of stillness,
  tested in `tools/aosp/art/settle.test.mjs`).
