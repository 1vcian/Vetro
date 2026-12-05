#!/bin/sh
# Research (docs/research/no-emulated-kernel.md): the user's path with the
# kernel and user counters and their host time by EL, one core, and four
# cores online in turns (every core counted), no CPU profiles. Results in
# ~/nokernel-out/<job id> on the VM.
set -u
NK=${NK:-$HOME/nokernel-out/${VETRO_RUN_ID:-run}}; mkdir -p "$NK"
common="--webgl --minutes 8 --scroll 4"
node tools/aosp/live-path.mjs --url "$VETRO_APP_URL&cpus=1&kstats=1" $common \
  --profile "$VETRO_RUN_TMP/chrome-t1" --out "$NK"/t1 > "$NK"/t1.log 2>&1 &
a=$!
node tools/aosp/live-path.mjs --url "$VETRO_APP_URL&cpus=4&cputurns=1&kstats=1" $common \
  --setup "su 0 sh -c 'for c in 1 2 3; do echo 1 > /sys/devices/system/cpu/cpu\$c/online; done; cat /sys/devices/system/cpu/online'" --setup-settle 10 \
  --profile "$VETRO_RUN_TMP/chrome-t4" --out "$NK"/t4 > "$NK"/t4.log 2>&1 &
b=$!
wait $a; ea=$?
wait $b; eb=$?
echo "t1 exit $ea, t4 exit $eb; results in $NK"
grep -E 'setup|error' "$NK"/t1.log "$NK"/t4.log | head
