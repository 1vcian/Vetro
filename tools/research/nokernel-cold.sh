#!/bin/sh
# Research (docs/research/no-emulated-kernel.md): cold boots with the kernel
# and user counters on, one core and four cores in turns, side by side,
# inside a vm-run.sh job wrapped in tools/remote/with-app.sh.
set -u
mkdir -p out/nokernel
# The restored phone's kernel symbols (for the CPU profiles' r1_<pc> regions).
node tools/aosp/live-path.mjs --url "$VETRO_APP_URL&cpus=1" --webgl --probe tools/research/kallsyms.txt --probe-only \
  --profile "$VETRO_RUN_TMP/chrome-ks" --out out/nokernel/ks > out/nokernel/ks.log 2>&1
echo "kallsyms probe exit $?"
node tools/aosp/kstats-cold.mjs --url "$VETRO_APP_URL&cpus=1" --webgl --minutes "${MIN:-55}" --after 60 \
  --profile "$VETRO_RUN_TMP/chrome-k1" --out out/nokernel/cold-c1.json > out/nokernel/cold-c1.log 2>&1 &
a=$!
node tools/aosp/kstats-cold.mjs --url "$VETRO_APP_URL&cpus=4&cputurns=1" --webgl --minutes "${MIN:-55}" --after 60 \
  --profile "$VETRO_RUN_TMP/chrome-k4" --out out/nokernel/cold-c4t.json > out/nokernel/cold-c4t.log 2>&1 &
b=$!
wait $a; ea=$?
wait $b; eb=$?
echo "cold c1 exit $ea, cold c4t exit $eb"
tail -n 20 out/nokernel/cold-c1.log out/nokernel/cold-c4t.log
