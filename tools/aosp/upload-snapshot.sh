#!/bin/sh
# Publishes a prebuilt Android snapshot (ADR 0031), made by
# tools/aosp/prebuilt-snapshot.mjs, next to its image version on R2:
#   aosp/<version>/snapshots/<key>.snap   the snapshot
#   aosp/<version>/snapshots/<key>.jit    optional, if the file is there: the
#                                         JIT hint seeded at restore (ADR 0064)
#   aosp/<version>/snapshots/<key>.json   its info (key, parts, size, sha256,
#                                         chunk hashes, metadata), uploaded
#                                         last: the app looks for this file
# <version> is the image version in the info file (parts.android). The key
# already says which vetro-wasm snapshot format and machine configuration it
# is for, so snapshots for several vetro-wasm versions can live side by side.
# An object already there with the same sha256 is not uploaded again; a
# different one under the same key is an error unless VETRO_REPLACE=1.
# Before uploading, the snapshot's size and sha256 are checked against the
# info file.
# A catalog app's own snapshot (prebuilt-chrome.mjs --app, ADR 0052) goes
# under aosp/<version>/apps/<id>/snapshots/ with VETRO_SNAPSHOT_APP=<id>.
# A shared snapshot of several apps (prebuilt-chrome.mjs --app=A,B, meta.apps;
# ADR 0052, amendment of 2026-12-03) goes under apps/<folder>/snapshots/ with
# VETRO_SNAPSHOT_APP=<folder> (not one of its apps, e.g. demo), and each app
# gets a copy of the info file under apps/<app>/snapshots/ that points at the
# shared folder (web/node/prebuilt.mjs, sharedPrebuiltInfos), uploaded last.
# VETRO_HINT_ONLY=1: only the .jit, next to a snapshot already published
# (prebuilt-chrome.mjs --hint-only writes it with the published .json, whose
# sha256 must be R2's); no .snap needed.
# Usage: tools/aosp/upload-snapshot.sh [DIR/<key>.json]
#   (default: the only *.json in target/aosp/prebuilt)
# Credentials in ~/.config/vetro/r2.env, never printed.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
env_file="${VETRO_R2_ENV:-$HOME/.config/vetro/r2.env}"
info="${1:-}"
if [ -z "$info" ]; then
  set -- "$root"/target/aosp/prebuilt/*.json
  [ "$#" = 1 ] && [ -f "$1" ] || { echo "give the info file: $0 target/aosp/prebuilt/<key>.json" >&2; exit 1; }
  info="$1"
fi
snap="${info%.json}.snap"
jit="${info%.json}.jit"
hint_only="${VETRO_HINT_ONLY:-0}"
[ "$hint_only" = 1 ] || [ -f "$snap" ] || { echo "missing $snap" >&2; exit 1; }
if [ -f "$jit" ]; then
  # Region starts of 9 bytes, at most 8 MiB (the app's JIT_HINT_MAX).
  jsize="$(wc -c < "$jit" | tr -d ' ')"
  { [ "$jsize" -gt 0 ] && [ "$jsize" -le 8388608 ] && [ $((jsize % 9)) = 0 ]; } || { echo "$jit: not a JIT hint ($jsize bytes)" >&2; exit 1; }
elif [ "$hint_only" = 1 ]; then
  echo "missing $jit" >&2; exit 1
fi
field() { node -e "const i = JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')); console.log($1)" "$info"; }
key="$(field i.key)"
version="$(field i.parts.android)"
size="$(field i.size)"
sha="$(field i.sha256)"
[ "$(basename "$info" .json)" = "$key" ] || { echo "the file name is not the key $key" >&2; exit 1; }
if [ "$hint_only" != 1 ]; then
  [ "$(wc -c < "$snap" | tr -d ' ')" = "$size" ] || { echo "$snap: size differs from the info file" >&2; exit 1; }
  [ "$(shasum -a 256 "$snap" | cut -d' ' -f1)" = "$sha" ] || { echo "$snap: sha256 differs from the info file" >&2; exit 1; }
fi
# shellcheck disable=SC1090
. "$env_file"
export AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" AWS_DEFAULT_REGION=auto
unset R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY
s3() { aws --endpoint-url "$R2_ENDPOINT" "$@"; }
prefix="aosp/$version"
# The image version must be published (the snapshot needs its disk and images).
s3 s3api head-object --bucket "$R2_BUCKET" --key "$prefix/web/disk.json" > /dev/null \
  || { echo "ERROR: $prefix/web/disk.json is not on R2" >&2; exit 1; }
put() {
  file="$1" obj="$2" type="$3" cache="$4"
  fsha="$(shasum -a 256 "$file" | cut -d' ' -f1)"
  have="$(s3 s3api head-object --bucket "$R2_BUCKET" --key "$obj" --query 'Metadata.sha256' --output text 2>/dev/null || true)"
  if [ "$have" = "$fsha" ]; then
    echo "already present: $obj"
    return
  fi
  if [ -n "$have" ] && [ "$have" != None ] && [ "${VETRO_REPLACE:-0}" != 1 ]; then
    echo "ERROR: $obj exists with a different sha256 ($have); VETRO_REPLACE=1 to replace it" >&2
    exit 1
  fi
  s3 s3 cp --only-show-errors --metadata "sha256=$fsha" --content-type "$type" --cache-control "$cache" "$file" "s3://$R2_BUCKET/$obj"
  echo "uploaded: $obj"
}
# A catalog app's own snapshot (ADR 0052): under apps/<id>/ next to the image.
app="${VETRO_SNAPSHOT_APP:-}"
if [ -n "$app" ]; then
  echo "$app" | grep -Eq '^[a-z0-9][a-z0-9-]{0,39}$' || { echo "VETRO_SNAPSHOT_APP: not a catalog id: $app" >&2; exit 1; }
  shared="$(field "Array.isArray(i.meta.apps) ? 1 : ''")"
  if [ -n "$shared" ]; then
    aliases="$(mktemp -d)"
    trap 'rm -rf "$aliases"' EXIT
    node --input-type=module -e "
      import { readFileSync, writeFileSync } from 'node:fs';
      import { sharedPrebuiltInfos } from '$root/web/node/prebuilt.mjs';
      const [info, folder, out] = process.argv.slice(1);
      for (const a of sharedPrebuiltInfos(JSON.parse(readFileSync(info, 'utf8')), folder)) writeFileSync(out + '/' + a.app + '.json', JSON.stringify(a.info, null, 1) + '\\n');
    " "$info" "$app" "$aliases" || { echo "$info cannot be shared under apps/$app/" >&2; exit 1; }
  else
    [ "$(field "i.meta.app ?? ''")" = "$app" ] || { echo "$info is not a snapshot of $app (meta.app)" >&2; exit 1; }
  fi
  dir="$prefix/apps/$app/snapshots"
else
  [ -z "$(field "i.meta.app ?? ''")" ] || { echo "$info is an app's snapshot: set VETRO_SNAPSHOT_APP" >&2; exit 1; }
  dir="$prefix/snapshots"
fi
if [ "$hint_only" = 1 ]; then
  # Only next to the very snapshot it was made from.
  have="$(s3 s3api head-object --bucket "$R2_BUCKET" --key "$dir/$key.json" --query 'Metadata.sha256' --output text 2>/dev/null || true)"
  [ "$have" = "$(shasum -a 256 "$info" | cut -d' ' -f1)" ] || { echo "ERROR: $dir/$key.json on R2 is not $info (sha256 $have)" >&2; exit 1; }
  put "$jit" "$dir/$key.jit" application/octet-stream "no-cache"
  echo "$R2_PUBLIC_URL/$dir/$key.jit"
  exit 0
fi
put "$snap" "$dir/$key.snap" application/octet-stream "public, max-age=3600"
# The hint before the info file: a visitor who finds the snapshot finds it too.
[ -f "$jit" ] && put "$jit" "$dir/$key.jit" application/octet-stream "no-cache"
put "$info" "$dir/$key.json" application/json "no-cache"
echo "$R2_PUBLIC_URL/$dir/$key.json"
# A shared snapshot: each app's folder finds it (after the shared files).
if [ -n "${aliases:-}" ]; then
  for f in "$aliases"/*.json; do
    one="$(basename "$f" .json)"
    put "$f" "$prefix/apps/$one/snapshots/$key.json" application/json "no-cache"
    echo "$R2_PUBLIC_URL/$prefix/apps/$one/snapshots/$key.json"
  done
fi
