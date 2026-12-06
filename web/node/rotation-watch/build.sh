#!/bin/sh
# Builds the guest's rotation watcher (ADR 0081) into ../rotation-watch.mjs.
# Runs on the AOSP build machine: javac against the image's framework classes
# (hidden APIs: IWindowManager, IRotationWatcher), then d8. The dex is small
# (about 2 KiB) and goes into the module as base64, with its SHA-256.
#
#   AOSP=~/aosp web/node/rotation-watch/build.sh
#
# CLASS=RotationTurn builds the default source's watcher (ROTATION_TURN_DEX_*
# in the module); CLASS=RotationShown OUT=FILE a probe (not shipped), its dex
# as base64 in FILE; OUT=FILE with any class writes FILE instead of the module.
set -eu
class=${CLASS:-RotationWatch}
here=$(cd "$(dirname "$0")" && pwd)
aosp=${AOSP:-$HOME/aosp}
jdk=$aosp/prebuilts/jdk/jdk21/linux-x86/bin
framework=$aosp/out/soong/.intermediates/frameworks/base/framework-minus-apex/android_common/combined/framework.jar
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
"$jdk/javac" --release 11 -cp "$framework" -d "$tmp/classes" "$here/$class.java"
"$jdk/java" -cp "$aosp/prebuilts/r8/r8.jar" com.android.tools.r8.D8 --release --min-api 35 --output "$tmp" "$tmp"/classes/*.class
b64=$(base64 -w0 "$tmp/classes.dex")
case $class in RotationWatch|RotationTurn) module=1 ;; *) module= ;; esac
if [ -n "${OUT:-}" ] || [ -z "$module" ]; then
  printf '%s' "$b64" > "${OUT:?OUT=FILE for CLASS=$class}"
  echo "$class: $(wc -c < "$tmp/classes.dex") bytes in $OUT"
  exit 0
fi
sha=$(sha256sum "$tmp/classes.dex" | cut -d' ' -f1)
out=$here/../rotation-watch.mjs
name=ROTATION_DEX
[ "$class" = RotationTurn ] && name=ROTATION_TURN_DEX
sed -e "s|^export const ${name}_B64 = .*|export const ${name}_B64 = '$b64';|" \
    -e "s|^export const ${name}_SHA256 = .*|export const ${name}_SHA256 = '$sha';|" "$out" > "$tmp/out.mjs"
cp "$tmp/out.mjs" "$out"
echo "$class: $(wc -c < "$tmp/classes.dex") bytes, sha256 $sha"
