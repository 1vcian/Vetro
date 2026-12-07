#!/bin/sh
# Builds and uploads the compact gzipped F-Droid catalog index to R2
# (catalog/fdroid-index.json), using the same ~/.config/vetro/r2.env
# credentials as tools/aosp/upload.sh. Never prints credentials.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
env_file="${VETRO_R2_ENV:-$HOME/.config/vetro/r2.env}"
[ -f "$env_file" ] || { echo "missing $env_file (R2 credentials)" >&2; exit 1; }
set -a
# shellcheck disable=SC1090
. "$env_file"
set +a
export AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" AWS_DEFAULT_REGION=auto
unset R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY

out="$root/target/fdroid/fdroid-index.json"
python3 "$here/build-fdroid-index.py" --cache "$root/target/fdroid/index-v2.json" --out "$out"
aws --endpoint-url "$R2_ENDPOINT" s3 cp --only-show-errors \
  --content-type "application/json; charset=utf-8" \
  --content-encoding "gzip" \
  --cache-control "public, max-age=3600" \
  "$out.gz" "s3://$R2_BUCKET/catalog/fdroid-index.json"
echo "uploaded: ${R2_PUBLIC_URL:-https://pub-06e88fdd7f374fffb06844d60083f2ae.r2.dev}/catalog/fdroid-index.json"
