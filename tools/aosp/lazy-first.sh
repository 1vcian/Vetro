#!/bin/sh
# The visitor's first action (ADR 0084's measure: a tap on Settings 1 s after
# the phone shows, to Settings' window; tools/aosp/first-action.sh) on the
# light phone, 4 cores, through tools/aosp/shaped-serve.mjs at MBIT Mbit/s
# (0: unshaped), for page variants given as NAME=QUERY, ROUNDS rounds with
# the variants interleaved:
#
#   tools/aosp/lazy-first.sh OUT MBIT ROUNDS NAME=QUERY...
#   e.g. eager= lazy='&lazy=1' lazy-coreslate='&lazy=1&coresfirst=0'
#
# OUT/<name>/r<k>/ holds each visit (first-action.sh's layout); the summary
# per variant (first-action-summary.mjs) and the lazy restore's numbers
# (lazy-summary.mjs) are printed at the end. A shaped line is a `timing` job.
set -u
cd "$(dirname "$0")/../.."
out=${1:?usage: lazy-first.sh OUT MBIT ROUNDS NAME=QUERY...}
mbit=$2
rounds=$3
shift 3
img=${VETRO_LAZY_IMG:-$HOME/lazy-img}
v=${VETRO_IMAGE_VERSION:-android-15.0.0_r36-BP1A.250505.005.D1-fc198d7}
port=${VETRO_RUN_PORT:-8080}
mkdir -p "$out"
rtt=20
[ "$mbit" = 0 ] && rtt=0
node tools/aosp/shaped-serve.mjs --port "$port" --image "$img" --mbit "$mbit" --rtt "$rtt" > "$out/server.log" 2>&1 &
server=$!
trap 'kill $server 2>/dev/null' EXIT
sleep 1
base="http://127.0.0.1:$port"
export VETRO_APP_URL="$base/app/?os=android&gpu=webgl&manifest=$base/img/aosp/$v/manifest.json"
fails=0
r=1
while [ "$r" -le "$rounds" ]; do
  for spec in "$@"; do
    name=${spec%%=*}
    q=${spec#*=}
    FIRST_QUERY="&profile=light&cpus=4$q" FIRST_DELAYS=1 tools/aosp/first-action.sh "$out/$name/r$r" 1 settings > "$out/$name-r$r.log" 2>&1
    rc=$?
    [ "$rc" = 0 ] || fails=$((fails + 1))
    echo "$(date -u +%T) run first action $name round $r exit $rc"
  done
  r=$((r + 1))
done
for spec in "$@"; do
  name=${spec%%=*}
  echo "== $name"
  # One folder per variant in first-action-summary.mjs's layout (r<k>-settings-1).
  view=$out/view-$name
  rm -rf "$view"
  mkdir -p "$view"
  for d in "$out/$name"/r*; do k=${d##*/r}; ln -s "$d/r1-settings-1" "$view/r$k-settings-1"; done
  node tools/aosp/first-action-summary.mjs "$view"
  node tools/aosp/lazy-summary.mjs "$view"/r*-settings-1 2>/dev/null
done
if [ "$fails" = 0 ]; then echo "VERDICT lazy-first: PASS (every visit ran)"; else echo "VERDICT lazy-first: FAIL ($fails visits)"; fi
[ "$fails" = 0 ]
