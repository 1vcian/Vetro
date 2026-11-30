# ADR 0054 — An image for embedded phones

- Status: proposed (M10, 2026-11-30). Builds on ADR 0022 (AOSP image), 0037
  (the `vetro_arm64_go` variant pattern), 0043 (slim image), 0052 (embedded
  phones). Details: `docs/specs/guest-image.md`, "Embed image".

## Context
An embedded phone (ADR 0052) shows one app, pinned. Its cold boot and its
prebuilt snapshot (the guest's RAM, saved in the visitor's browser) are the
whole system. An app-only snapshot made by disabling the launcher apps at
run time (`prebuilt-chrome.mjs --app-only`) saved only ~10% (717 → 646 MiB
for Minesweeper on `phone-light`): the weight is the system processes.
Measured RSS on `phone-light`: system_server 385 MB, systemui 312 MB,
launcher3 217 MB, gms (microG) 211 MB, settings 191 MB. Two of these five
are processes an embedded phone never shows: the launcher (behind the pinned
app) and Settings (FallbackHome during the first boot, then its boot
receivers and cached process).

## Decision
A third product, `vetro_arm64_embed` (lunch target
`vetro_arm64_embed-bp1a-userdebug`): `vetro_arm64.mk` plus `embed/embed.mk`,
like `vetro_arm64_go`. Same `PRODUCT_DEVICE` (one board, one
`out/target/product/vetro_arm64` on the build VM: `pack.sh` checks that the
product last built there is the lunch target's). Its images are published as
their own version (`upload.sh` appends `-embed`), never as the site's
default; embedded pages select them with `manifest=`.

1. **Removing inherited packages.** AOSP 15's make has no
   `PRODUCT_PACKAGES` subtraction: an inherited list is merged after the
   product's own assignments, so `filter-out` in our makefile does not see
   it. The supported mechanism is the one ADR 0040/0043 already use:
   `LOCAL_OVERRIDES_MODULES` of an installed module. `main.mk`'s
   `product-installed-modules` filters the overridden names out of the
   product list *and* out of the `REQUIRED` expansion. Only make modules,
   apps, RROs, binaries and libraries carry overrides into make (a Soong
   `prebuilt_etc`'s `overrides` is dropped), so the removal module is an ETC
   module in `Android.mk` (`VetroEmbedRemovals`) and the home app, a Soong
   `android_app`, overrides the launcher itself. Verified after the build
   on the staging directories (`out/target/product/vetro_arm64/*/app`,
   `priv-app`), not assumed; `pack.sh` checks a sample.
2. **Home.** An embedded phone still needs a HOME (the first activity after
   boot, and what is behind the pinned app). Options:
   - *Launcher3 kept*: 217 MB RSS behind every pinned app, its widgets and
     recents service, and dexpreopt at `speed`. Rejected: the largest
     single item an embed never shows.
   - *Settings' FallbackHome only*: it is not a home. With no other HOME it
     polls `resolveActivity` every 500 ms forever ("User unlocked but no
     home; let's hope someone enables one soon?") and keeps the Settings
     process (191 MB) alive. Rejected.
   - *A home of our own* — chosen. `VetroEmbedHome` (`it.vetro.launcher`):
     one activity with no code (`android.app.Activity` from the framework,
     `hasCode="false"`, a framework-like trick AOSP's own resource APKs use),
     the wallpaper behind it, `directBootAware` so it is also the home while
     the user is locked and FallbackHome never starts. Not a `LAUNCHER`
     activity, so `--app-only` leaves it alone. Its package name contains
     "launcher", so the page's home detection (`isHome` in
     `web/node/android.mjs`, the focused window) and the 40-colour drawn
     check (the wallpaper has ~240 on the grid) work unchanged. The
     snapshot pipeline then opens and pins the app as today.
   Without Launcher3 there is no recents provider
   (`config_recentsComponentName` names Launcher3's QuickStep): SystemUI's
   overview proxy retries its bind with backoff and the Recents button does
   nothing. With the app pinned, recents is locked anyway.
3. **microG: kept.** Catalog and third-party apps may need it (push,
   location, the Play services checks many apps do at start: without it
   some show a dialog or exit). The cost is ~211 MB RSS when it runs. Making
   it a build option would double the variants (and the snapshots); instead
   the snapshot pipeline can stop it per app at run time
   (`pm disable-user com.google.android.gms` when the APK does not
   reference Play services) — a follow-up, measured separately.
4. **What else goes, and what stays.** Removed (`VetroEmbedRemovals`):
   ThemePicker and WallpaperCropper (the launcher's pickers), StorageManager,
   AvatarPicker, MusicFX (its receiver runs on every audio session),
   DeskClock (boot and alarm receivers), Gallery2, Contacts, and
   SettingsIntelligence (Settings' search), plus Launcher3QuickStep
   (overridden by the home). The stopped-state list is replaced by an empty
   one: Settings also starts "stopped", so its boot receivers (battery usage
   jobs, initialisation) do not run until something opens it. Kept:
   SystemUI (status and navigation bars, wallpaper, the pinning UI),
   Settings (apps open its screens for permissions and app details; an
   `ActivityNotFoundException` would crash them), PackageInstaller,
   DocumentsUI and the photo picker (file choosers), IntentResolver (share
   sheet), LatinIME (text input), WebView and Browser2 (apps open links;
   no browser = `ActivityNotFoundException`), Provision (sets
   `device_provisioned`), every provider, microG, and everything ADR 0043
   kept. Not changed: the Go low-RAM defaults (they change app behaviour;
   they can still be switched on at boot with `androidboot.vetro.profile=go`).

## Results
To be measured: images and `super.img` against vetro_arm64 (build VM), then
the `phone-light` app-only snapshot with `manifest=` (the `android-snapshot`
job).

## Consequences
- A third image line to build and publish per AOSP change, used only by
  embedded phones (`manifest=`); the site's default image is unchanged.
- The embed image is not a usable general phone: no launcher, no app list.
  A visitor who unpins sees the wallpaper.
- `pack.sh` checks the product name and the embed removals; build-info.txt
  records `product=`; `upload.sh` suffixes the version.
