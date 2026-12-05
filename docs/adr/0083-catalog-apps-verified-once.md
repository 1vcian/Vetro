# ADR 0083 — Catalog apps verified once, not at every cold start

- Status: proposed (M5, 2026-12-05). Follows ADR 0067 (installs without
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

## Proposal
1. **Ready-made phones with catalog apps** (the demo phone): when they are
   next remade (with the image rebuild), the maker runs
   `cmd package compile -m verify -f <package>` on each preinstalled
   catalog app after the installs and before the settle, compaction and
   save (`prebuilt-chrome.mjs`, an option such as `--verify-apps`). Cost:
   30 s of guest CPU and 84 s wall on one core for Minesweeper and Flowit
   together, +9.5 MB of disk overlay for both; a visitor pays a cold start of these apps only after the guest
   killed one or the visitor removed it from Recents.
2. **Installs from the page** (the first opening right after an install):
   the catalog ships, per image, a dex metadata file with a `primary.vdex`
   (no dex section) made once by the maker for that image, and the page's
   install pushes it with the APK and runs `pm install -r A.apk A.dm`
   (still `pm.dexopt.install=skip`: no dex2oat). Expected: the dex file
   verifier and class verification gone from every cold start, including
   the first; the zlib inflate stays. To be checked by one functional run
   (guest CPU and TotalTime of the first opening, with and without the dm)
   before it is built; the catalog format change needs its spec and this
   ADR accepted first.
3. **Not chosen:** `speed` (no faster than verify, 8x the compile);
   verify at install (ADR 0067: dex2oat on the critical path); a root-copied
   full vdex in the app's oat directory (removes the inflate too, but
   bypasses the package manager, 2–3x the bytes); a background verify
   after the install (competes with the visitor's first opening, which is
   when it is most likely).

## Consequences
- The system images and the published phones do not change for this.
- `tools/aosp/art-probe.mjs` and `tools/aosp/art/` stay as the measuring
  tool (its settle rule: the last screen change before 5 s of stillness,
  tested in `tools/aosp/art/settle.test.mjs`).
