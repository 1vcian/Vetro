#!/bin/sh
# Builds the guest's clipboard helper (ADR 0098) into ../clipboard.mjs.
# Needs only a JDK and the Android SDK (no AOSP tree: the helper reaches the
# hidden clipboard interface by reflection): javac against the SDK's
# android.jar, then d8. The dex is small (a few KiB) and goes into the module
# as base64, with its SHA-256.
#
#   ANDROID_HOME=~/Library/Android/sdk web/node/clipboard-helper/build.sh
#
# PLATFORM (android-35, the image's API level) and BUILD_TOOLS (the newest
# installed) choose the SDK parts.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
sdk=${ANDROID_HOME:-$HOME/Library/Android/sdk}
platform=${PLATFORM:-android-35}
bt=${BUILD_TOOLS:-$(ls "$sdk/build-tools" | sort -V | tail -1)}
jar=$sdk/platforms/$platform/android.jar
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
javac --release 11 -cp "$jar" -d "$tmp/classes" "$here/VetroClip.java"
"$sdk/build-tools/$bt/d8" --release --min-api 35 --lib "$jar" --output "$tmp" "$tmp"/classes/*.class
b64=$(base64 < "$tmp/classes.dex" | tr -d '\n')
if command -v sha256sum >/dev/null; then sha=$(sha256sum "$tmp/classes.dex" | cut -d' ' -f1); else sha=$(shasum -a 256 "$tmp/classes.dex" | cut -d' ' -f1); fi
out=$here/../clipboard.mjs
sed -e "s|^export const CLIP_DEX_B64 = .*|export const CLIP_DEX_B64 = '$b64';|" \
    -e "s|^export const CLIP_DEX_SHA256 = .*|export const CLIP_DEX_SHA256 = '$sha';|" "$out" > "$tmp/out.mjs"
cp "$tmp/out.mjs" "$out"
echo "VetroClip: $(wc -c < "$tmp/classes.dex" | tr -d ' ') bytes, sha256 $sha"
