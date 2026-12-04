#!/bin/sh
# Smoke test of the build VM's queue and mirror with real phones
# (tools/remote/README.md). Run from a worktree on the Mac when the VM is free
# (it takes the VM for about 30 minutes):
#
#   tests/remote/vm-smoke.sh [build|alone|pair|turnstile|all]
#
#   build      the release wasm and its threads build on the VM (a functional job)
#   alone      one light phone with one core online, alone (a timing job): what one run uses
#   pair       two functional light-phone runs at once, each on its own port, both through the mirror
#   turnstile  a functional run, then a timing run (4 cores online) queued behind it, then a
#              functional run queued behind the timing one: the timing run must wait for the
#              first and the last must wait for the timing run
#
# Every phone run is tools/aosp/live-path.mjs (the owner's path: taps, drawer,
# Settings, a catalog app installed and opened) with Chrome given a dead proxy
# (--proxy-server=http://127.0.0.1:9): nothing but 127.0.0.1 is reachable, so
# a run that passes read nothing from the bucket. The VM's CPU and memory are
# sampled every 5 s (per run: Chrome's processes by profile, Pss) into
# ~/vm-run/smoke/samples-<step>.jsonl; results in ~/vm-run/smoke/<owner>/.
set -eu
here=$(cd "$(dirname "$0")/../.." && pwd)
R="$here/tools/remote/vm-run.sh --dir $here"
. "$here/tools/remote/common.sh"
vm_connect "$here"
step=${1:-all}

run_cmd() { # CPUS MINUTES
  echo "tools/remote/with-app.sh sh -c 'VETRO_CHROME_ARGS=--proxy-server=http://127.0.0.1:9 node tools/aosp/live-path.mjs --url \"\$VETRO_APP_URL&cpus=$1\" --webgl --minutes $2 --profile \"\$VETRO_RUN_TMP/chrome\" --out \"\$HOME/vm-run/smoke/\$VETRO_RUN_OWNER\"'"
}
sampler() { # NAME SECONDS
  $ssh_ "$host" "mkdir -p ~/vm-run/smoke && rm -f ~/vm-run/smoke/samples-$1.jsonl && (nohup nice -n 19 python3 ~/vetro-test/$(basename "$here")/tests/remote/vm-sample.py record ~/vm-run/smoke/samples-$1.jsonl $2 >/dev/null 2>&1 &) && echo sampling $1"
}
report() { # NAME
  $ssh_ "$host" "pkill -f 'vm-sampl[e].py record .*/samples-$1.jsonl' ; python3 ~/vetro-test/$(basename "$here")/tests/remote/vm-sample.py report ~/vm-run/smoke/samples-$1.jsonl"
}

if [ "$step" = build ] || [ "$step" = all ]; then
  $R --no-artifacts functional vmrun-build 60 -- sh -c 'cargo build --release --target wasm32-unknown-unknown -p vetro-wasm && tools/wasm-threads.sh'
fi

if [ "$step" = alone ] || [ "$step" = all ]; then
  sampler alone 900
  eval "$R --no-sync timing vmrun-alone 25 -- $(run_cmd 1 3)"
  report alone
fi

if [ "$step" = pair ] || [ "$step" = all ]; then
  sampler pair 1200
  a=$(eval "$R --no-sync --detach functional vmrun-a 25 -- $(run_cmd 1 3)")
  b=$(eval "$R --no-sync --detach functional vmrun-b 25 -- $(run_cmd 1 3)")
  sleep 20
  $R status
  ra=0; rb=0
  $R follow "$a" > /dev/null || ra=$?
  $R follow "$b" > /dev/null || rb=$?
  $ssh_ "$host" "tail -n 4 ~/vm-run/done/$a/log ~/vm-run/done/$b/log"
  echo "pair: $a exit $ra, $b exit $rb"
  report pair
  [ "$ra" = 0 ] && [ "$rb" = 0 ]
fi

if [ "$step" = turnstile ] || [ "$step" = all ]; then
  sampler turnstile 1800
  f1=$(eval "$R --no-sync --detach functional vmrun-f1 25 -- $(run_cmd 1 2)")
  sleep 5
  t=$(eval "$R --no-sync --detach timing vmrun-t 30 -- $(run_cmd 4 3)")
  sleep 5
  f2=$(eval "$R --no-sync --detach functional vmrun-f2 25 -- sh -c 'echo started; date'")
  sleep 10
  $R status
  r1=0; rt=0; r2=0
  $R follow "$f1" > /dev/null || r1=$?
  $R follow "$t" > /dev/null || rt=$?
  $R follow "$f2" > /dev/null || r2=$?
  $ssh_ "$host" "grep -h -E 'queued|started after|exit' ~/vm-run/done/$f1/log ~/vm-run/done/$t/log ~/vm-run/done/$f2/log"
  echo "turnstile: $f1 exit $r1, $t exit $rt, $f2 exit $r2"
  report turnstile
  [ "$r1" = 0 ] && [ "$rt" = 0 ] && [ "$r2" = 0 ]
fi
