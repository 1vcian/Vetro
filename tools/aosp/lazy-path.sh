#!/bin/sh
# A first visit of the app, eager or lazy restore (ADR 0078), through one
# shaped line: the app, the image and the ready-made phone served by
# tools/aosp/shaped-serve.mjs on port 8080 at MBIT Mbit/s (0: unshaped) with
# 20 ms per request, then tools/aosp/live-path.mjs --short in a fresh Chrome
# profile (headless, WebGL2).
#
#   tools/aosp/lazy-path.sh MODE MBIT IMAGE OUTDIR [live-path options...]
#
# MODE: eager | lazy | lazy-nobg (`?lazybg=0`: no background download; the
# trace of first use in measurements-first.json, `lazy.trace`).
# IMAGE: a directory in the bucket's layout (aosp/<version>/...), with the
# side files (snapshots/<key>.lazy) for the lazy modes.
# Hold ~/vm-measure.lock around it on the build VM: it takes port 8080.
set -eu
cd "$(dirname "$0")/../.."
mode=$1
mbit=$2
image=$3
out=$4
shift 4
version=${VETRO_IMAGE_VERSION:-android-15.0.0_r36-BP1A.250505.005.D1-fc198d7}
rtt=20
[ "$mbit" = 0 ] && rtt=0
case $mode in
  eager) extra= ;;
  lazy) extra='&lazy=1' ;;
  lazy-nobg) extra='&lazy=1&lazybg=0' ;;
  *) echo "unknown mode $mode" >&2; exit 2 ;;
esac
mkdir -p "$out"
node tools/aosp/shaped-serve.mjs --port 8080 --image "$image" --mbit "$mbit" --rtt "$rtt" --log "$out/requests.jsonl" > "$out/server.log" 2>&1 &
server=$!
# VETRO_PROFILE: a Chrome profile kept for a second visit (VETRO_VISIT=second).
if [ -n "${VETRO_PROFILE:-}" ]; then
  profile=$VETRO_PROFILE
  trap 'kill $server 2>/dev/null' EXIT
else
  profile=$(mktemp -d "${TMPDIR:-/tmp}/lazy-chrome-XXXXXX")
  rmdir "$profile"
  trap 'kill $server 2>/dev/null; rm -rf "$profile"' EXIT
fi
sleep 1
# VETRO_EXTRA: more of the address (`&cpus=2`, ...).
url="http://127.0.0.1:8080/app/?os=android&profile=light&gpu=webgl&manifest=http://127.0.0.1:8080/img/aosp/$version/manifest.json$extra${VETRO_EXTRA:-}"
node tools/aosp/live-path.mjs --url "$url" --profile "$profile" --out "$out" --visit "${VETRO_VISIT:-first}" --webgl --short "$@"
