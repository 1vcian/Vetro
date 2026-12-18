#!/bin/sh
# Publishes the prefetch list of a prebuilt Android snapshot (ADR 0044, made
# by tools/aosp/prefetch-list.mjs) next to the snapshot on R2:
#   aosp/<version>/snapshots/<key>.blocks.json
# The snapshot's info file must already be there (same key). The list can be
# replaced when a better one is made (it only orders downloads the app would
# make anyway): no-cache, replaced without VETRO_REPLACE.
# The info file must then say so: stamp it (tools/aosp/stamp-prefetch.mjs
# true DIR/<key>.json) and upload it again (VETRO_REPLACE=1
# tools/aosp/upload-snapshot.sh, same snapshot); until then the page, told
# `"prefetch": false`, does not ask for the list.
# A phone of an app or of the demo (ADR 0052) lives in its own folder:
# VETRO_PREFETCH_FOLDER=apps/<id>/snapshots (default `snapshots`), e.g. the
# demo phone's list of ADR 0090 with VETRO_PREFETCH_FOLDER=apps/demo/snapshots.
# Usage: VETRO_AOSP_VERSION=<version> tools/aosp/upload-prefetch.sh DIR/<key>.blocks.json
# Credentials in ~/.config/vetro/r2.env, never printed.
set -eu
env_file="${VETRO_R2_ENV:-$HOME/.config/vetro/r2.env}"
list="${1:?usage: VETRO_AOSP_VERSION=<version> $0 DIR/<key>.blocks.json}"
[ -n "${VETRO_AOSP_VERSION:-}" ] || { echo "VETRO_AOSP_VERSION is needed" >&2; exit 1; }
key="$(basename "$list" .blocks.json)"
[ "$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')).key)" "$list")" = "$key" ] \
  || { echo "$list: the key inside is not $key" >&2; exit 1; }
# shellcheck disable=SC1090
. "$env_file"
export AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" AWS_DEFAULT_REGION=auto
unset R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY
s3() { aws --endpoint-url "$R2_ENDPOINT" "$@"; }
folder="${VETRO_PREFETCH_FOLDER:-snapshots}"
printf '%s' "$folder" | grep -Eq '^(snapshots|apps/[a-z0-9_-]+/snapshots)$' \
  || { echo "VETRO_PREFETCH_FOLDER: snapshots or apps/<id>/snapshots, not $folder" >&2; exit 1; }
prefix="aosp/$VETRO_AOSP_VERSION/$folder"
s3 s3api head-object --bucket "$R2_BUCKET" --key "$prefix/$key.json" > /dev/null \
  || { echo "ERROR: $prefix/$key.json is not on R2" >&2; exit 1; }
sha="$(shasum -a 256 "$list" | cut -d' ' -f1)"
s3 s3 cp --only-show-errors --metadata "sha256=$sha" --content-type application/json --cache-control no-cache "$list" "s3://$R2_BUCKET/$prefix/$key.blocks.json"
echo "uploaded: $R2_PUBLIC_URL/$prefix/$key.blocks.json"
echo "next: node tools/aosp/stamp-prefetch.mjs true <dir>/$key.json, then upload that info file again (VETRO_REPLACE=1 upload-snapshot.sh)"
