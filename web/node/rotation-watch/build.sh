#!/bin/sh
# Builds the guest's rotation watcher (ADR 0081) into ../rotation-watch.mjs.
# Runs on the AOSP build machine: javac against the image's framework classes
# (hidden APIs: IWindowManager, IRotationWatcher), then d8. The dex is small
# (about 2 KiB) and goes into the module as base64, with its SHA-256.
#
#   AOSP=~/aosp web/node/rotation-watch/build.sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
aosp=${AOSP:-$HOME/aosp}
jdk=$aosp/prebuilts/jdk/jdk21/linux-x86/bin
framework=$aosp/out/soong/.intermediates/frameworks/base/framework-minus-apex/android_common/combined/framework.jar
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
"$jdk/javac" --release 11 -cp "$framework" -d "$tmp/classes" "$here/RotationWatch.java"
"$jdk/java" -cp "$aosp/prebuilts/r8/r8.jar" com.android.tools.r8.D8 --release --min-api 35 --output "$tmp" "$tmp"/classes/*.class
b64=$(base64 -w0 "$tmp/classes.dex")
sha=$(sha256sum "$tmp/classes.dex" | cut -d' ' -f1)
out=$here/../rotation-watch.mjs
sed -e "s|^export const ROTATION_DEX_B64 = .*|export const ROTATION_DEX_B64 = '$b64';|" \
    -e "s|^export const ROTATION_DEX_SHA256 = .*|export const ROTATION_DEX_SHA256 = '$sha';|" "$out" > "$tmp/out.mjs"
cp "$tmp/out.mjs" "$out"
echo "rotation watcher: $(wc -c < "$tmp/classes.dex") bytes, sha256 $sha"
