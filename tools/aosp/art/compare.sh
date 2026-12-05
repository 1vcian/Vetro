#!/bin/sh
# Before/after of ART's ahead-of-time compilation on a ready-made phone (M5):
# inside a vm-run.sh timing job, wrapped in tools/remote/with-app.sh.
#
#   sh tools/aosp/art/compare.sh OUT REPS CORES...
#
# 1. Two phones made from the published light phone (restored with 4 cores
#    online), each saved into its own kept Chrome profile under
#    target/art/phone-<variant>: `base` (settle, cores 1-3 parked, settle,
#    compaction, save) and `speed` (the same with $ART_COMPILE run first:
#    by default `cmd package compile -m speed -f` of every package).
#    A phone already made (its profile exists) is reused.
# 2. REPS rounds; in each, for every core count and both variants in turn
#    (interleaved), a copy of the phone's profile and one live path from it
#    (tools/aosp/live-path.mjs --visit second): the drawer, Settings from the
#    drawer, Home, Minesweeper installed and opened, Home, then its warm and
#    cold start. The guest's /proc/stat before and after the path (--probe,
#    --after) gives its busy CPU.
set -eu
out=${1:?OUT}; reps=${2:?REPS}; shift 2
[ $# -gt 0 ] || { echo "usage: compare.sh OUT REPS CORES..." >&2; exit 2; }
: "${VETRO_APP_URL:?inside with-app.sh}"
mkdir -p "$out" target/art
compile=${ART_COMPILE:-cmd package compile -m speed -f -a}
minutes=${ART_MINUTES:-3}

for v in base speed; do
  [ -d "target/art/phone-$v" ] && { echo "compare: phone $v already made"; continue; }
  steps=$out/make-$v.steps
  {
    echo 'sleep 60'
    [ "$v" = speed ] && echo "run compile $compile"
    echo "root echo 0 > /sys/devices/system/cpu/cpu1/online; echo 0 > /sys/devices/system/cpu/cpu2/online; echo 0 > /sys/devices/system/cpu/cpu3/online; cat /sys/devices/system/cpu/online"
    echo 'sleep 60'
    echo 'root free -m; df -k /data | tail -n 1'
    echo 'compact'
    echo 'save'
  } > "$steps"
  node tools/aosp/art-probe.mjs --url "$VETRO_APP_URL&cpus=4" --profile "target/art/phone-$v.tmp" --out "$out" --tag "make-$v" --steps "@$steps"
  mv "target/art/phone-$v.tmp" "target/art/phone-$v"
  du -sh "target/art/phone-$v"
done

printf 'head -n 1 /proc/stat\n' > "$out/stat.cmd"
r=1
while [ "$r" -le "$reps" ]; do
  for c in "$@"; do
    for v in base speed; do
      run=$out/lp-$v-c$c-r$r
      p=$VETRO_RUN_TMP/profile-$v
      rm -rf "$p"
      cp -a "target/art/phone-$v" "$p"
      node tools/aosp/live-path.mjs --url "$VETRO_APP_URL&cpus=$c" --webgl --visit second --profile "$p" \
        --minutes "$minutes" --out "$run" --probe "$out/stat.cmd" --after "$out/stat.cmd" || echo "compare: $run failed"
      rm -rf "$p"
    done
  done
  r=$((r + 1))
done
node tools/aosp/art/summary.mjs "$out"/lp-*/ || true
