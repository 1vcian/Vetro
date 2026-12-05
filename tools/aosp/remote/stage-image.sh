#!/bin/bash
# On the build VM, as one job of the queue (functional), after job-build.sh:
# lays an image out exactly as the bucket will hold it, ready for the owner's
# upload and for the phones to be made from it (served by
# tools/remote/mirror-serve.mjs):
#
#   STAGE/aosp/<version>/{boot,vendor_boot,init_boot,super,userdata}.img,
#     build-info.txt, SHA256SUMS, manifest.json, web/disk.json,
#     web/disk-head.bin, sources/...
#
#   tools/remote/vm-run.sh functional OWNER 60 -- tools/aosp/remote/stage-image.sh \
#     image-out/<rev> image-out/stage <previous version's sources dir>
#
# - the disk (tools/aosp/remote/disk-layout.sh, the build's host simg2img) and
#   its map (tools/aosp/web-disk.mjs --aosp, verified byte for byte), then
#   disk.img is deleted;
# - the GPL/LGPL sources: the previous image's (same prebuilt kernel, same
#   tree projects: checked against the new build-info.txt's kernel line and
#   the tree's pinned manifest) with vetro-patches/ replaced by this
#   checkout's guest/aosp/patches and the README and SHA256SUMS redone;
# - manifest.json as tools/aosp/upload.sh writes it (base_url on the public
#   bucket; R2_PUBLIC_URL is not read from any credentials file).
set -euo pipefail
build="$HOME/${1:?build dir under HOME (job-build.sh OUTDIR)}"
stage="$HOME/${2:?stage dir under HOME}"
prev_src="${3:?the sources dir of the previous image}"
public="${VETRO_R2_PUBLIC:-https://pub-06e88fdd7f374fffb06844d60083f2ae.r2.dev}"
src="$(cd "$(dirname "$0")/../../.." && pwd)"
tree="$HOME/${VETRO_AOSP_TREE:-aosp}"
info="$build/out/build-info.txt"
tag="$(sed -n 's/^manifest_tag=//p' "$info")"
bid="$(sed -n 's/^build_id=//p' "$info")"
rev="$(sed -n 's/^vetro_rev=//p' "$info")"
case "$rev" in ""|sconosciuta|*-dirty) echo "build-info.txt has vetro_rev=$rev: not publishable" >&2; exit 1 ;; esac
version="$tag-$bid-$rev"
dst="$stage/aosp/$version"
echo "version: $version"
(cd "$build/out" && sha256sum -c --quiet SHA256SUMS)

# The disk and its map.
# Appended, not prepended: AOSP host tools include an sgdisk that lacks -a.
export PATH="$PATH:$tree/out/host/linux-x86/bin"
command -v simg2img >/dev/null || { echo "simg2img missing ($tree/out/host/linux-x86/bin)" >&2; exit 1; }
(cd "$build" && sh "$src/tools/aosp/remote/disk-layout.sh" | tail -n 8)
node "$src/tools/aosp/web-disk.mjs" --aosp="$build"
rm -f "$build/disk.img"

# The sources.
grep -q "$(sed -n 's/^kernel=Linux version \([^ ]*\) .*/\1/p' "$info")" "$prev_src/README" || { echo "the kernel differs from the previous image's sources" >&2; exit 1; }
rm -rf "$build/sources"
cp -a "$prev_src" "$build/sources"
(cd "$tree" && PATH="$HOME/bin:$PATH" repo manifest -r -o "$build/pinned.xml" 2>/dev/null)
cmp -s "$build/pinned.xml" "$build/sources/aosp/manifest-pinned.xml" || { echo "the tree's pinned manifest differs from the previous sources'" >&2; exit 1; }
rm -f "$build/pinned.xml"
rm -rf "$build/sources/aosp/vetro-patches"
mkdir -p "$build/sources/aosp/vetro-patches"
cp -R "$src/guest/aosp/patches/." "$build/sources/aosp/vetro-patches/"
(cd "$build/sources" && find . -type f ! -name SHA256SUMS | sed 's|^\./||' | LC_ALL=C sort | xargs sha256sum > SHA256SUMS)

# The bucket's layout.
rm -rf "$dst"
mkdir -p "$dst/web"
files="boot.img vendor_boot.img init_boot.img super.img userdata.img build-info.txt SHA256SUMS"
for f in $files; do ln "$build/out/$f" "$dst/$f"; done
ln "$build/out/web/disk.json" "$dst/web/disk.json"
ln "$build/out/web/disk-head.bin" "$dst/web/disk-head.bin"
cp -al "$build/sources" "$dst/sources"
src_list="$(cd "$build/sources" && find . -type f | sed 's|^\./||' | LC_ALL=C sort)"
{
  printf '{\n  "version": "%s",\n  "base_url": "%s/aosp/%s",\n  "files": [\n' "$version" "$public" "$version"
  first=1
  for f in $files $(for s in $src_list; do echo "sources/$s"; done); do
    [ $first = 1 ] || printf ',\n'
    first=0
    printf '    {"path": "%s", "size": %s, "sha256": "%s"}' "$f" "$(stat -c %s "$dst/$f")" "$(sha256sum "$dst/$f" | cut -d' ' -f1)"
  done
  printf '\n  ]\n}\n'
} > "$dst/manifest.json"
echo "staged: $dst"
(cd "$dst" && find . -type f | LC_ALL=C sort | while read -r f; do printf '%s %s %s\n' "$(stat -c %s "$f")" "$(sha256sum "$f" | cut -d' ' -f1)" "$f"; done) > "$stage/$version.files"
awk '{ n += $1 } END { printf "total %d bytes in %d files\n", n, NR }' "$stage/$version.files"
