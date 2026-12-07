#!/bin/sh
# A directory in the bucket's layout for lazy-restore runs (ADR 0078) on the
# build VM: the mirror's image and ready-made phones linked (nothing copied,
# the mirror is not touched), plus the side files made here, as the owner
# would publish them next to the phones:
#
#   tools/aosp/lazy-img.sh OUT KEY[:ORDER] [KEY[:ORDER]...]
#
# OUT/aosp/<version>/ links every entry of the mirror's
# aosp/<version>/ except `snapshots/` and `apps/demo/snapshots/`, which are
# real directories linking each file; OUT/aosp/<version>/snapshots/<KEY>.lazy
# (and apps/demo/snapshots/<KEY>.lazy when the demo folder has that phone) is
# made from the mirror's <KEY>.snap by vetro-snapshot's lazy-index example,
# with ORDER (pieces in the order of first use, one per line) if given.
# Serve OUT with tools/aosp/shaped-serve.mjs --image OUT.
set -eu
cd "$(dirname "$0")/../.."
out=$1
shift
mirror=${VETRO_MIRROR_DIR:-$HOME/vetro-mirror}
version=${VETRO_IMAGE_VERSION:-android-15.0.0_r36-BP1A.250505.005.D1-fc198d7}
src=$mirror/aosp/$version
[ -f "$src/manifest.json" ] || { echo "lazy-img.sh: no $src/manifest.json" >&2; exit 2; }
dst=$out/aosp/$version
mkdir -p "$dst"
for e in "$src"/* "$src"/.[!.]*; do
  [ -e "$e" ] || continue
  n=$(basename "$e")
  case $n in snapshots|apps|.mirror) continue ;; esac
  ln -sfn "$e" "$dst/$n"
done
# Real folders of links: the side files go next to the phones.
link_dir() {
  mkdir -p "$2"
  for f in "$1"/*; do
    [ -f "$f" ] && ln -sfn "$f" "$2/$(basename "$f")"
  done
}
link_dir "$src/snapshots" "$dst/snapshots"
if [ -d "$src/apps" ]; then
  mkdir -p "$dst/apps"
  for a in "$src/apps"/*; do
    n=$(basename "$a")
    if [ "$n" = demo ]; then link_dir "$a/snapshots" "$dst/apps/demo/snapshots"; else ln -sfn "$a" "$dst/apps/$n"; fi
  done
fi
cargo build -q --release -p vetro-snapshot --example lazy-index
for spec in "$@"; do
  key=${spec%%:*}
  order=
  [ "$spec" != "$key" ] && order=${spec#*:}
  # Next to each copy of the phone: the image's snapshots/ and the demo's folder.
  made=
  for d in snapshots apps/demo/snapshots; do
    [ -f "$src/$d/$key.snap" ] || continue
    if [ -z "$made" ]; then
      # shellcheck disable=SC2086
      target/release/examples/lazy-index "$src/$d/$key.snap" "$dst/$d/$key.lazy" $order
      made=$dst/$d/$key.lazy
    else
      cp "$made" "$dst/$d/$key.lazy"
    fi
    target/release/examples/lazy-index --check "$src/$d/$key.snap" "$dst/$d/$key.lazy"
    ls -l "$dst/$d/$key.lazy"
  done
  [ -n "$made" ] || { echo "lazy-img.sh: no $key.snap in $src/snapshots or $src/apps/demo/snapshots" >&2; exit 1; }
done
