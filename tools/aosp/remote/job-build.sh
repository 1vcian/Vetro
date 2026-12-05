#!/bin/bash
# On the build VM, as ONE job of the queue (tools/remote/vm-run.sh timing ...):
# the whole image build from the job's synced worktree, without touching the
# tree outside the queue and without writing into ~/vetro-aosp (the published
# image's pack and other builds' leftovers live there).
#
#   tools/remote/vm-run.sh timing OWNER 240 -- tools/aosp/remote/job-build.sh REV OUTDIR
#
#   REV     the Vetro commit the image is built from (sync.sh's rev: the last
#           commit of guest/aosp, tools/aosp, vetro-files.c); the worktree on
#           the VM has no .git, so the submitter gives it
#   OUTDIR  under $HOME: the work folder (patches, status, log) and the pack
#           (OUTDIR/out: boot, vendor_boot, init_boot, super, userdata,
#           build-info.txt, SHA256SUMS, props/)
#
# Steps: the same copies as tools/aosp/sync.sh (device/vetro, vendor/vetro
# without the microG prebuilts, vetro-files.c), prepare.sh (patches skipped
# when already applied, microG checked), build.sh (incremental `m droid` in
# the existing out/), pack.sh into OUTDIR/out.
set -euo pipefail
rev=${1:?REV}
outdir=${2:?OUTDIR under HOME}
case "$outdir" in /*|*..*) echo "OUTDIR is relative to HOME, without .." >&2; exit 2 ;; esac
src="$(cd "$(dirname "$0")/../../.." && pwd)"
tree="$HOME/${VETRO_AOSP_TREE:-aosp}"
work="$HOME/$outdir/work"
mkdir -p "$work"
g="$src/guest/aosp"
rsync -a --delete --exclude '/vetro_arm64/vetro-files/vetro-files.c' "$g/device/vetro/" "$tree/device/vetro/"
rsync -a "$src/guest/kernel/initramfs/vetro-files.c" "$tree/device/vetro/vetro_arm64/vetro-files/vetro-files.c"
rsync -a --delete --exclude '/microg/prebuilt/' "$g/vendor/vetro/" "$tree/vendor/vetro/"
rsync -a --delete "$g/patches/" "$work/patches/"
rsync -a --delete "$src/tools/aosp/remote/" "$work/remote/"
echo "$rev" > "$work/sync.rev"
export VETRO_AOSP_WORK="$outdir/work"
sh "$work/remote/prepare.sh"
bash "$work/remote/build.sh" || { echo "build failed: $(cat "$work/build.status")"; grep -n -m 20 -E 'FAILED:|error:' "$work/build.log" | tail -n 20; exit 1; }
grep -E '^=== ' "$work/build.log" | tail -n 6
VETRO_PACK_OUT="$HOME/$outdir/out" bash "$work/remote/pack.sh"
cat "$HOME/$outdir/out/SHA256SUMS"
# The files daemon in the packed image is the one compiled from this
# checkout's source: the tree's source equals the checkout's, and the binary
# inside super.img's vendor partition equals the build's fresh compile.
p="$tree/out/target/product/${VETRO_AOSP_PRODUCT:-vetro_arm64}"
cmp "$src/guest/kernel/initramfs/vetro-files.c" "$tree/device/vetro/vetro_arm64/vetro-files/vetro-files.c"
x="$(mktemp -d "${TMPDIR:-/tmp}/vetro-files-check.XXXXXX")"
PATH="$tree/out/host/linux-x86/bin:$PATH"
if [ "$(od -An -tx4 -N4 "$HOME/$outdir/out/super.img" | tr -d ' ')" = ed26ff3a ]; then simg2img "$HOME/$outdir/out/super.img" "$x/super.raw"
else cp --sparse=always "$HOME/$outdir/out/super.img" "$x/super.raw"; fi
lpunpack -p vendor_a "$x/super.raw" "$x" >/dev/null
rm -f "$x/super.raw"
fsck.erofs --extract="$x/vendor" "$x/vendor_a.img" >/dev/null
built="$(sha256sum "$p/vendor/bin/vetro-files" | cut -d' ' -f1)"
packed="$(sha256sum "$x/vendor/bin/vetro-files" | cut -d' ' -f1)"
rm -rf "$x"
echo "vetro-files: source $(sha256sum "$src/guest/kernel/initramfs/vetro-files.c" | cut -d' ' -f1), built $built, in super.img $packed"
[ "$built" = "$packed" ] || { echo "the packed vetro-files is not the fresh compile" >&2; exit 1; }
echo "image built: $(cat "$work/build.status"), Vetro $rev"
