# Phone image releases (ADR 0073)

How a phone image and its ready-made phones become a GitHub release, how a
release is mirrored back into the bucket's layout, and how the Downloads
page learns what to list. Tools in `tools/release/`, tests in
`tests/web/unit.mjs` (naming, plan, notes, archive) and
`tests/web/pages.mjs` (the page).

## The definition

`tools/release/image-<short>.json`: the image version, the revision, and the
phones: `key`, bucket `folder` (`snapshots` or `apps/<folder>/snapshots`),
`jit` (a `.jit` is published), `variant` (`demo`), `aliases` (the folders
holding a copy of the info file with `base`). Profile and cores come from
each info file (`measures`), checked against it; `parked` (the cores parked
before the save, ADR 0074) from `measures.park`: such a phone is every core
count's, its start link names no `cpus`, and `check-phones.mjs` checks it
four times (4, 2 and 1 cores online, and embedded without cross-origin
isolation), `verified.runs` keeping each run; it passes when all do.

## Making a release

```sh
S=/path/to/staging
node tools/release/image-release.mjs --out $S --dry-run          # download, verify, name, notes
node tools/release/fetch-image.mjs --from $S/assets --link --out $S-mirror
node tools/release/check-phones.mjs --assets $S/assets --mirror $S-mirror \
     --out $S/check.json --shots $S/shots                            # on the build VM
node tools/release/image-release.mjs --out $S --dry-run \
     --verification $S/check.json --site-data web/site/downloads/data.json
cat $S/gh-command.txt                                                # review, then run it
```

`image-release.mjs` reads the bucket over public HTTP (no credentials),
downloads every file into `$S/assets/` with its size and sha256 checked
(reruns keep verified files, interrupted downloads resume), builds the
sources archive, writes `phones.json`, `SHA256SUMS`, `$S/notes.md` and
`$S/gh-command.txt`. Without `--dry-run` it runs that command, and only if
every phone passed. `check-phones.mjs` needs this checkout's wasm builds
(`vetro_wasm.wasm` and the threads build) and Chrome; on the build VM run
it under `flock ~/vm-measure.lock`. Commit the updated `data.json` with the
release.

A new set of phones for the same image is a new revision: bump `revision`
in the definition (`image-<short>-r2`) and make a complete release again.

## Assets

| Asset | From the bucket (image folder) | sha256 checked against |
|---|---|---|
| `manifest.json` | `manifest.json` | recorded (the root) |
| `boot.img`, `vendor_boot.img`, `init_boot.img`, `super.img`, `userdata.img`, `build-info.txt` | same name | `manifest.json` |
| `image-SHA256SUMS` | `SHA256SUMS` | `manifest.json` |
| `web-disk.json` | `web/disk.json` | the phones' key (`parts.disk.sha256`) |
| `web-disk-head.bin` | `web/disk-head.bin` | `web/disk.json` |
| `gpl-sources-<short>.tar` | every `sources/…` file of the manifest | each member: `manifest.json` |
| `ready-<profile>-<N>core[-<variant>]-<key8>.snap` | `<folder>/<key>.snap` | its info file |
| `….json` | `<folder>/<key>.json` | recorded |
| `….jit` (1 core) | `<folder>/<key>.jit` | size from the info file (`measures.jitHint.bytes`), sha256 recorded |
| `….<app>.json` | `apps/<app>/snapshots/<key>.json` | recorded |
| `phones.json` | (the index) | `SHA256SUMS` |
| `SHA256SUMS` | (every asset above) | — |

The sources archive is ustar: 512-byte headers with mode 0644, owner 0,
time 0, long paths through the prefix field, the data padded to 512 bytes,
two zero blocks at the end (`tools/release/lib.mjs`, `writeTar`/`tarEntries`;
any `tar` reads it).

## `phones.json`

```json
{ "format": "vetro-image-release", "version": 1, "tag": "image-fc198d7", "revision": 1, "title": "…",
  "image": { "version": "android-15.0.0_r36-…-fc198d7", "short": "fc198d7", "builtBy": "fc198d7", "buildId": "…", "manifestTag": "…", "bucket": "https://…/aosp/<version>/" },
  "assets": [ { "name": "super.img", "kind": "image", "paths": ["super.img"], "size": 0, "sha256": "…" },
              { "name": "gpl-sources-fc198d7.tar", "kind": "sources", "paths": [], "extract": "sources/", "members": [ { "path": "sources/README", "size": 0, "sha256": "…" } ] } ],
  "phones": [ { "id": "light-1core", "name": "ready-light-1core-273917ce", "profile": "light", "profileName": "…", "cores": 1, "parked": 0, "variant": null,
                "apps": [], "key": "…", "width": 960, "height": 600, "what": "…", "bucketPath": "snapshots/<key>", "size": 0, "sha256": "…",
                "savedAt": "…", "config": "…", "snapshotFormat": 4, "url": "https://1vcian.me/Vetro/app/",
                "assets": { "snap": "….snap", "info": "….json", "jit": "….jit", "aliases": [ { "app": "flowit", "asset": "…", "path": "…" } ] },
                "verified": { "pass": true, "readySecs": 0, "settingsSecs": 0, "frames": 0, "glErrors": 0, "…": "…" } } ],
  "verification": { "date": "…", "vetroCommit": "…", "chrome": "…", "host": "…", "source": "…", "passed": true } }
```

## Mirroring a release

`node tools/release/fetch-image.mjs --tag image-fc198d7 --out mirror/`
downloads `SHA256SUMS`, `phones.json` (checked against it) and every asset
from `https://github.com/1vcian/Vetro/releases/download/<tag>/<name>` (no
API, no credentials), checks each one, and writes
`mirror/aosp/<version>/…` exactly as on the bucket, the sources unpacked
into `sources/` with every member checked against the manifest. `--from DIR`
takes the assets from a directory instead (`--link`: hard links). Serve
`mirror/` with Range requests and CORS and open
`app/?manifest=<URL>/aosp/<version>/manifest.json`.

## The Downloads page's data

`web/site/downloads/data.json`, committed, read by
`web/site/downloads/index.html` (no other request):

- `connect`: `tag`, `version`, `title`, `prerelease`, `date`, `release`,
  `sums` (the `SHA256SUMS.txt` URL), `files` (`name`, `os`
  windows/macos/linux, `arch` x64/arm64, `size`, `sha256` from GitHub's
  asset digest, `url`), `stable` (`version`, `release` of the last stable
  release, when the current one is a release candidate). Written by
  `node tools/release/connect-data.mjs --write web/site/downloads/data.json`
  after a Connect release (newest `connect-v*` by default, `--tag` for
  another).
- `image`: `tag`, `title`, `release`, `version`, `short`, `sums`, `index`,
  `bucket`, `files` and each phone's `snap`/`info`/`jit` (`name`, `size`,
  `sha256`, `url` on GitHub, `mirror` on the bucket), each phone's profile,
  cores, what it is, the link that starts it and its verification;
  `sources`. Written by `image-release.mjs --site-data`.
