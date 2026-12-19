#!/bin/sh
# The published image's files in target/aosp, as tools/aosp/fetch.sh and
# mkdisk.sh leave the build's own: boot.img, vendor_boot.img, init_boot.img,
# super.img and userdata.img downloaded from the image's manifest (default:
# the app's DEFAULT_MANIFEST) into target/aosp/out, each checked against the
# manifest's sha256, then the GPT disk (target/aosp/disk.img) composed by
# tools/aosp/remote/disk-layout.sh. Read only: nothing is written to the
# bucket. For tests/web/android.mjs where the build's own files are not
# there (a hosted runner, ADR 0094). Linux with simg2img, sgdisk and
# mkfs.ext4 (Debian/Ubuntu: android-sdk-libsparse-utils, gdisk,
# e2fsprogs), about 1.7 GB to download and 6 GB of disk.
#
#   tools/aosp/published-disk.sh [MANIFEST_URL]
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
out="$root/target/aosp"
manifest="${1:-$(cd "$root" && node -e "import('./web/node/android.mjs').then((m) => console.log(m.DEFAULT_MANIFEST))")}"
mkdir -p "$out/out"
curl -fsS --retry 3 -o "$out/out/manifest.json" "$manifest"
base="$(dirname "$manifest")"
for f in boot.img vendor_boot.img init_boot.img super.img userdata.img; do
  want="$(node -e "const m = JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')); const x = m.files.find((y) => y.path === process.argv[2]); if (!x) process.exit(1); console.log(x.sha256)" "$out/out/manifest.json" "$f")" || { echo "ERROR: $f not in $manifest" >&2; exit 1; }
  if [ -f "$out/out/$f" ] && [ "$(sha256sum "$out/out/$f" | cut -d' ' -f1)" = "$want" ]; then
    echo "$f: already here"
    continue
  fi
  curl -fsS --retry 3 -o "$out/out/$f" "$base/$f"
  got="$(sha256sum "$out/out/$f" | cut -d' ' -f1)"
  [ "$got" = "$want" ] || { echo "ERROR: $f sha256 $got, the manifest says $want" >&2; exit 1; }
  echo "$f: $(stat -c %s "$out/out/$f") bytes, sha256 checked"
done
(cd "$out" && sh "$here/remote/disk-layout.sh")
ls -lhs "$out/disk.img"
