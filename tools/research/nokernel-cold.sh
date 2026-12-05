#!/bin/sh
# Research (docs/research/no-emulated-kernel.md): cold boots with the kernel
# and user counters on, one core and four cores in turns, side by side,
# inside a vm-run.sh job wrapped in tools/remote/with-app.sh.
set -u
NK=${NK:-$HOME/nokernel-out/${VETRO_RUN_ID:-run}}; mkdir -p "$NK"
# The restored phone's kernel symbols (for the CPU profiles' r1_<pc> regions).
node tools/aosp/live-path.mjs --url "$VETRO_APP_URL&cpus=1" --webgl --probe tools/research/kallsyms.txt --probe-only \
  --profile "$VETRO_RUN_TMP/chrome-ks" --out "$NK"/ks > "$NK"/ks.log 2>&1
echo "kallsyms probe exit $?"
node tools/aosp/kstats-cold.mjs --url "$VETRO_APP_URL&cpus=1" --webgl --minutes "${MIN:-55}" --after 60 \
  --profile "$VETRO_RUN_TMP/chrome-k1" --out "$NK"/cold-c1.json > "$NK"/cold-c1.log 2>&1 &
a=$!
node tools/aosp/kstats-cold.mjs --url "$VETRO_APP_URL&cpus=4&cputurns=1" --webgl --minutes "${MIN:-55}" --after 60 \
  --profile "$VETRO_RUN_TMP/chrome-k4" --out "$NK"/cold-c4t.json > "$NK"/cold-c4t.log 2>&1 &
b=$!
wait $a; ea=$?
wait $b; eb=$?
echo "cold c1 exit $ea, cold c4t exit $eb"
tail -n 20 "$NK"/cold-c1.log "$NK"/cold-c4t.log
