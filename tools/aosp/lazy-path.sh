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
# trace of first use in measurements-first.json, `lazy.trace`) | lazy-main
# (`?lazygive=main&lazycheck=module`: the arrived pieces checked by the
# module and given by the machine's Worker, as before 2026-12-05) |
# lazy-bgfail (`?lazybgfail=300`: the background download fails part-way) |
# lazy-coreslate (`?coresfirst=0`: the guest cores online after the setup
# check, the order before ADR 0084).
# PORT: VETRO_LAZY_PORT, else the job's VETRO_RUN_PORT, else 8080.
# IMAGE: a directory in the bucket's layout (aosp/<version>/...), with the
# side files (snapshots/<key>.lazy) for the lazy modes.
# On the build VM: inside a tools/remote/vm-run.sh job (a `timing` job for a
# time or a shaped line).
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
  lazy-main) extra='&lazy=1&lazygive=main&lazycheck=module' ;;
  lazy-bgfail) extra='&lazy=1&lazybgfail=300' ;;
  lazy-coreslate) extra='&lazy=1&coresfirst=0' ;;
  *) echo "unknown mode $mode" >&2; exit 2 ;;
esac
port=${VETRO_LAZY_PORT:-${VETRO_RUN_PORT:-8080}}
mkdir -p "$out"
node tools/aosp/shaped-serve.mjs --port "$port" --image "$image" --mbit "$mbit" --rtt "$rtt" --log "$out/requests.jsonl" > "$out/server.log" 2>&1 &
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
# VETRO_LAZY_PROFILE: the device profile (light by default).
# VETRO_EXTRA: more of the address (`&cpus=2`, ...). VETRO_LAZY_FULL=1: the
# whole live path (a catalog app installed and opened, --minutes), not --short.
# The whole path: the app catalog from the VM's mirror (the Apps panel, a
# catalog app's install). The short path's timed runs have none.
catalog=
[ -n "${VETRO_LAZY_FULL:-}" ] && [ -n "${VETRO_MIRROR:-}" ] && catalog="&catalog=$VETRO_MIRROR/catalog/v1.json"
url="http://127.0.0.1:$port/app/?os=android&profile=${VETRO_LAZY_PROFILE:-light}&gpu=webgl&manifest=http://127.0.0.1:$port/img/aosp/$version/manifest.json$catalog$extra${VETRO_EXTRA:-}"
short=--short
[ -n "${VETRO_LAZY_FULL:-}" ] && short=
# shellcheck disable=SC2086
node tools/aosp/live-path.mjs --url "$url" --profile "$profile" --out "$out" --visit "${VETRO_VISIT:-first}" --webgl $short "$@"
