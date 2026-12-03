# ADR 0073 — Phone image releases on GitHub, and the Downloads page

- Status: accepted (M10, 2026-12-03). Builds on ADR 0030 (versioned images
  on R2), 0031/0047/0052 (ready-made phones, shared demo phone), 0055
  (licensing) and 0066 (image fc198d7).

## Context
The phone image and its ready-made phones live only on the project's R2
bucket, in a folder layout the app (and forks' mirror scripts) rely on:
`aosp/<version>/manifest.json`, the images, `web/disk.json`,
`snapshots/<key>.snap|.json|.jit`, `apps/demo/snapshots/…` with alias info
files under `apps/<app>/snapshots/`, and the GPL/LGPL sources under
`sources/`. Some ready-made phones were also attached to ad-hoc
prereleases, one per snapshot (`snapshot-…-<key>`), which says nothing
about which image or Vetro they belong to, and leaves out the sources that
must accompany the binaries wherever they are distributed. The site has no
page that lists what can be downloaded: the landing page sends people to
GitHub's releases list for Vetro Connect.

GitHub release assets are flat (no folders) and at most 2 GiB each; the
largest file, `super.img`, is 1.44 GiB.

## Decision
1. **One release per image, tag `image-<short>`** (`image-fc198d7`, the
   commit that built it, which is also the tag's target), titled "Vetro phone
   image <short> (AOSP 15 for ARMv8.0) with ready-made phones". Not a
   prerelease, never marked latest (Vetro Connect's release stays "latest").
   It carries the image, every ready-made phone made for it, the sources
   archive, `phones.json` and `SHA256SUMS`. No more per-snapshot releases.
2. **Revisions.** A release is never edited after it is published. If the
   set of phones changes for the same image (a phone added, or remade for a
   new Vetro build), the next release is `image-<short>-r2`, `-r3`, …
   (`revision` in the definition file): complete again, never a diff. The
   older revision stays for the Vetro builds its phones fit.
3. **Asset names** (flat, unique, self-explanatory):
   - image files keep their names (`boot.img`, `super.img`,
     `manifest.json`, …); `web/x` becomes `web-x`; the build's own
     `SHA256SUMS` becomes `image-SHA256SUMS` (the release has its own);
   - a ready-made phone is `ready-<profile>-<N>core[-<variant>]-<key8>` +
     `.snap`, `.json` (its info file), `.jit` (one core only); `profile`
     is the `profile=` id, `variant` names what it holds besides the home
     screen (`demo`: the shared demo phone, whose machine key equals the
     plain light phone's), and the key's first 8 hex digits keep names
     unique across revisions. The alias info files of a shared phone are
     `<name>.<app>.json`;
   - the GPL/LGPL sources are one plain ustar archive,
     `gpl-sources-<short>.tar` (members under `sources/`, the bucket's
     paths, fixed owner/mode/time so it is the same bytes on every host;
     no compression: its members are `.tar.xz` already).
4. **`phones.json` is the release's index**: every asset with its kind,
   size, sha256 and its path(s) in the image's folder on the bucket (the
   sources archive with its members, from the manifest), every phone (profile,
   cores, key, what it is, size, sha256, saved at, the links that start it),
   and the verification. With `SHA256SUMS` it is all a mirror needs:
   `tools/release/fetch-image.mjs --tag <tag>` lays a release out exactly
   like the bucket, every file checked.
5. **Trust chain.** The manifest names the images and the sources; the
   phones' key names the disk map's sha256 (`parts.disk`), which names
   `disk-head.bin`'s; an info file names its snapshot's sha256 and pieces.
   The manifest, the info files and the JIT hints have no outside sha256:
   the release records theirs, as downloaded.
6. **Verified before release.** `tools/release/check-phones.mjs` restores
   every phone from the release's own files (laid out by `fetch-image.mjs`,
   served locally, `?manifest=`) in headless Chrome with WebGL2, with its
   profile and cores: the restore must use the phone's key, adb must answer,
   Settings must come to the front, frames must be drawn, no GL error; on the
   demo phone both apps must be installed and running. The result (date,
   Vetro commit, Chrome, per phone) goes into `phones.json` and the notes;
   `image-release.mjs` refuses to publish without a full pass.
7. **The Downloads page** (`web/site/downloads/`) is rendered from
   `web/site/downloads/data.json`, committed: its `connect` section is
   written by `tools/release/connect-data.mjs` after a Connect release, its
   `image` section by `image-release.mjs --site-data`. The page never calls
   GitHub's API; the GitHub release is the primary link, the bucket the
   mirror. Until a release is published its links 404, which is why the
   site's test checks that the page renders from the data, not that the
   remote files exist.
8. Publishing stays a manual, reviewed step: the tool prints (and with
   `--dry-run` only prints) the `gh release create` command.

## Consequences
- Anyone can mirror the phone from GitHub with the same layout as the
  bucket, and the sources sit next to the binaries in both places.
- A release costs ~6.5 GiB of assets (seven phones of ~0.7 GiB); GitHub
  does not limit a release's total size.
- When Vetro's snapshot format or machine configuration changes, the
  phones of the published revision no longer restore on the new build (the
  page cold boots, as with the bucket): a new revision is due, with the
  phones remade for that build.
- The Downloads page shows the newest Connect release, a release
  candidate included, with the last stable one named next to it.
