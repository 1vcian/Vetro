#!/bin/sh
# One snapshot for every core count (ADR 0074, proposed): the user's path
# (tools/aosp/live-path.mjs) from a published ready-made `light` snapshot of
# 1, 2 or 4 cores, with the 4-core machine's extra cores parked or brought
# back with Linux CPU hotplug through the page's adb before the path.
#
#   tools/aosp/hotplug-path.sh VARIANT OUTDIR [live-path options...]
#
# VARIANT:
#   1c            the 1-core snapshot (cpus=1)
#   2c, 4c        the 2- and 4-core snapshots, cores in parallel
#   4c-turns      the 4-core snapshot in turns, every core on
#   4c-turns-1on  the 4-core snapshot in turns on one thread (cputurns=1, as
#                 a page without cross-origin isolation), cores 1-3 parked
#   4c-par-1on    the 4-core snapshot in parallel, cores 1-3 parked
#   4c-par-2on    the 4-core snapshot in parallel, cores 1-3 parked, then 1 back
#   4c-par-4on    the 4-core snapshot in parallel, cores 1-3 parked, then back
#   4c-turns-4on  the 4-core snapshot in turns, cores 1-3 parked, then back
#   hp-1, hp-2, hp-4  the page's own step (`?hotplug=1`): the 4-core machine,
#                 1 (in turns), 2 or 4 cores brought online by the page after
#                 adb; the setup only shows the online cores
#
# Every variant first stops Settings and presses Home (the snapshots were
# made in different states), then waits 10 s; the JIT hint is off for all
# (only the 1-core snapshot publishes one). Needs the app server on port
# 8080 (R2's CORS: `node tools/web-serve.mjs --port 8080`), Chrome
# (VETRO_CHROME) and the manifest in VETRO_MANIFEST (default: image fc198d7).
set -eu
cd "$(dirname "$0")/../.."
variant=$1
out=$2
shift 2
manifest=${VETRO_MANIFEST:-https://pub-06e88fdd7f374fffb06844d60083f2ae.r2.dev/aosp/android-15.0.0_r36-BP1A.250505.005.D1-fc198d7/manifest.json}
cpu=/sys/devices/system/cpu
# The page's adb shell is uid shell: CPU hotplug needs root (`su 0`, userdebug).
off="su 0 sh -c 'for c in 1 2 3; do echo 0 > $cpu/cpu\$c/online; done' 2>&1"
on1="su 0 sh -c 'echo 1 > $cpu/cpu1/online' 2>&1"
on3="su 0 sh -c 'for c in 1 2 3; do echo 1 > $cpu/cpu\$c/online; done' 2>&1"
home='am force-stop com.android.settings; input keyevent KEYCODE_HOME'
show="cat $cpu/online"
case $variant in
  1c) cpus=1 extra= setup="$home; $show" ;;
  2c) cpus=2 extra= setup="$home; $show" ;;
  4c) cpus=4 extra= setup="$home; $show" ;;
  4c-turns) cpus=4 extra='&cputurns=1' setup="$home; $show" ;;
  4c-turns-1on) cpus=4 extra='&cputurns=1' setup="$home; $off; $show" ;;
  4c-par-1on) cpus=4 extra= setup="$home; $off; $show" ;;
  4c-par-2on) cpus=4 extra= setup="$home; $off; $on1; $show" ;;
  4c-par-4on) cpus=4 extra= setup="$home; $off; $on3; $show" ;;
  4c-turns-4on) cpus=4 extra='&cputurns=1' setup="$home; $off; $on3; $show" ;;
  hp-1) cpus=1 extra='&hotplug=1' setup="$home; $show" ;;
  hp-2) cpus=2 extra='&hotplug=1' setup="$home; $show" ;;
  hp-4) cpus=4 extra='&hotplug=1' setup="$home; $show" ;;
  *) echo "unknown variant $variant" >&2; exit 2 ;;
esac
url="http://127.0.0.1:8080/app/?os=android&profile=light&gpu=webgl&jithint=0&cpus=$cpus$extra&manifest=$manifest"
profile=$(mktemp -d "${TMPDIR:-/tmp}/hotplug-chrome-XXXXXX")
rmdir "$profile"
trap 'rm -rf "$profile"' EXIT
mkdir -p "$out"
node tools/aosp/live-path.mjs --url "$url" --profile "$profile" --out "$out" --visit first --minutes 1 --webgl \
  --setup "$setup" --setup-settle 10 "$@"
