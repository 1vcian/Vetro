# ADR 0087 — A saved phone keeps its image when the default image changes

- Status: accepted (M5, 2026-12-05), with the image after fc198d7 (the
  Launcher3 navigation keys, ADR 0081). Extends ADR 0052 (the visitor's
  saved phone), 0066 (`forgetRetired`), 0074 (phones saved with other core
  counts).

## Context
The page finds a visitor's saved phone by the machine's snapshot key, which
contains the image (its manifest, boot images and disk map). When a new
image becomes the default, its key is new: a returning visitor would get the
new image's ready-made phone (about 0.7 GB downloaded) and their own phone,
with their apps and files, would stay in OPFS unused, reachable only by
choosing the old image by hand. The owner: losing it by default is a
regression that is not shipped.

## Decision
1. **A saved phone of a still-published image wins.** For a start on the
   default image that nobody chose (no `manifest=`, no choice in the System
   selector or the manifest field, no `prebuilt=`) the page passes the other
   images of `ANDROID_VERSIONS`, newest first (`olderImages`). The Worker,
   when no phone is saved for the default image (and none with another core
   count, ADR 0074), looks for one saved on those images
   (`findOlderPhone`, web/node/prebuilt.mjs): only images that an Android
   snapshot in OPFS is tagged with (`meta.image`) are opened (their
   manifest and disk map), so a new visitor costs one OPFS listing and no
   fetch. A phone found is resumed on its own image (the machine is rebuilt
   with that image's disk, boot images and, if saved so, core count).
2. **The page says it once, without blocking**: a note under the progress
   line (`olderImageNote`): a newer system is available, and how to move to
   it (Tools → Delete saved data, or the System selector with
   `?advanced=1`). Shown once per new default image (`localStorage`, a
   per-browser convenience; without storage it shows every time).
3. **New visitors get the new image.** So does a visitor who chooses it:
   once a phone is saved for the new image it is found first.
4. A retired image (`RETIRED_ANDROID`) is never offered: its saved data is
   deleted as before.

## Consequences
- An image stays on the bucket as long as it is in `ANDROID_VERSIONS`: its
  disk is read with HTTP Range by every phone saved on it.
- A start with no saved phone for the default image but with some phone of
  an older image (another profile, say) opens that image's manifest and disk
  map (two small fetches) before downloading the new phone.
- `?olderimage=URL` replaces the list (tests:
  `tests/web/browser-older-image.mjs`); unit test in `tests/web/unit.mjs`.
