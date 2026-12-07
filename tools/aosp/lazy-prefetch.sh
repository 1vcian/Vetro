#!/bin/sh
# Where the disk prefetch list should start with a lazy restore (ADR 0078,
# ADR 0084): the first action (Settings at +1 s, tools/aosp/first-action.sh)
# on the light phone restored lazily, through tools/aosp/shaped-serve.mjs at
# MBIT Mbit/s (0: unshaped), three variants, ROUNDS visits each:
#   none     no list (`?prefetchlist=` a missing file)
#   ram      the small list, started once the RAM is complete (the default)
#   restore  the small list, started at once (`?prefetchat=restore`)
#
#   tools/aosp/lazy-prefetch.sh OUT MBIT [ROUNDS]
#
# The small list (tools/aosp/testdata/small-562c41b8.blocks.json: the restore's
# own reads, the drawer and Settings, ADR 0084) is served next to the image
# in the tree of tools/aosp/lazy-img.sh (~/lazy-img). A shaped line is a
# `timing` job; unshaped a `functional` one (weight 2: 4 cores).
set -u
cd "$(dirname "$0")/../.."
out=${1:?usage: lazy-prefetch.sh OUT MBIT [ROUNDS]}
mbit=${2:?MBIT}
rounds=${3:-3}
img=${VETRO_LAZY_IMG:-$HOME/lazy-img}
v=${VETRO_IMAGE_VERSION:-android-15.0.0_r36-BP1A.250505.005.D1-fc198d7}
port=${VETRO_RUN_PORT:-8080}
mkdir -p "$out"
cp tools/aosp/testdata/small-562c41b8.blocks.json "$img/aosp/$v/prefetch-small.blocks.json"
rtt=20
[ "$mbit" = 0 ] && rtt=0
node tools/aosp/shaped-serve.mjs --port "$port" --image "$img" --mbit "$mbit" --rtt "$rtt" --log "$out/requests.jsonl" > "$out/server.log" 2>&1 &
server=$!
trap 'kill $server 2>/dev/null' EXIT
sleep 1
base="http://127.0.0.1:$port"
export VETRO_APP_URL="$base/app/?os=android&gpu=webgl&lazy=1&manifest=$base/img/aosp/$v/manifest.json"
list="$base/img/aosp/$v/prefetch-small.blocks.json"
fails=0
for variant in none ram restore; do
  case $variant in
    none) q="&prefetchlist=$base/img/aosp/$v/no-such.blocks.json" ;;
    ram) q="&prefetchlist=$list" ;;
    restore) q="&prefetchlist=$list&prefetchat=restore" ;;
  esac
  FIRST_QUERY="&profile=light&cpus=4$q" FIRST_DELAYS=1 tools/aosp/first-action.sh "$out/$variant" "$rounds" settings > "$out/$variant.log" 2>&1
  rc=$?
  [ "$rc" = 0 ] || fails=$((fails + 1))
  echo "$(date -u +%T) run prefetch $variant exit $rc"
  cat "$out/$variant/summary.txt" 2>/dev/null
  node tools/aosp/lazy-summary.mjs "$out/$variant"/r*-settings-1 2>/dev/null | tail -n +1
done
if [ "$fails" = 0 ]; then echo "VERDICT lazy-prefetch $mbit Mbit/s: PASS (every visit ran)"; else echo "VERDICT lazy-prefetch $mbit Mbit/s: FAIL ($fails variants)"; fi
[ "$fails" = 0 ]
