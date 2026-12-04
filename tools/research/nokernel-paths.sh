#!/bin/sh
# Research (docs/research/no-emulated-kernel.md): the user's path with the
# kernel and user counters on (?kstats=1), one core and four cores in turns
# (every core counted), side by side, inside a vm-run.sh job wrapped in
# tools/remote/with-app.sh. Results in out/nokernel/.
set -u
mkdir -p out/nokernel
common="--webgl --minutes 10 --scroll 4 --cpu-profile-actions 20 --cpu-profile-ready 30"
node tools/aosp/live-path.mjs --url "$VETRO_APP_URL&cpus=1&kstats=1&jitcount=1" $common \
  --profile "$VETRO_RUN_TMP/chrome-c1" --out out/nokernel/c1 > out/nokernel/c1.log 2>&1 &
a=$!
node tools/aosp/live-path.mjs --url "$VETRO_APP_URL&cpus=4&cputurns=1&kstats=1&jitcount=1" $common \
  --profile "$VETRO_RUN_TMP/chrome-c4" --out out/nokernel/c4t > out/nokernel/c4t.log 2>&1 &
b=$!
wait $a; ea=$?
wait $b; eb=$?
echo "c1 exit $ea, c4t exit $eb"
tail -n 40 out/nokernel/c1.log out/nokernel/c4t.log
