#!/bin/sh
# The lazy restore's runs on the build VM (ADR 0078), inside
# tools/remote/vm-run.sh jobs. Results go to ~/lazy-out/<name> (outside the
# synced worktree, which a submit wipes).
#
#   tools/aosp/lazy-vm.sh prepare             # wasm builds, V8 test, side file, order, side file with order
#   tools/aosp/lazy-vm.sh matrix NAME RUNS     # RUNS: "MODE:MBIT ..." one after the other (timing jobs)
#   tools/aosp/lazy-vm.sh correct NAME         # 4 cores, every piece on demand, installs, save, second visit
#   tools/aosp/lazy-vm.sh network NAME MBIT    # lazy-check.mjs reload, drop, cut on a shaped line
#
# The phone: the light one the live site serves (KEY), 4 cores online.
set -u
cd "$(dirname "$0")/../.."
KEY=${VETRO_LAZY_KEY:-562c41b8c47383f2a1069c3d245fe107}
IMG=$HOME/lazy-img
OUTROOT=$HOME/lazy-out
cmd=$1
shift
say() { echo "$(date -u +%T) $*"; }

case $cmd in
prepare)
  # The side files of the published phones (light, phone-light, default; the
  # demo folder gets phone-light's), each with the order of first use of a
  # session of its own profile; copies and SHA256SUMS in ~/lazy-out/side/.
  out=$OUTROOT/prepare
  mkdir -p "$out" "$OUTROOT/side"
  set -e
  cargo build --release --target wasm32-unknown-unknown -p vetro-wasm
  tools/wasm-threads.sh
  set +e
  node tests/web/lazy.mjs; say "VERDICT lazy.mjs exit $?"
  set -e
  tools/aosp/lazy-img.sh "$IMG" "$KEY" 354c1bc2163ea00b6a880ed736975308 ac296c854b0cf556be45913cfb8577a8
  set +e
  specs=
  for pk in light:$KEY phone-light:354c1bc2163ea00b6a880ed736975308 default:ac296c854b0cf556be45913cfb8577a8; do
    prof=${pk%%:*}
    key=${pk#*:}
    # Every piece on demand, 4 cores, the short path and some more minutes.
    rm -rf "$out/order-$prof"
    VETRO_LAZY_PROFILE=$prof VETRO_EXTRA='&cpus=4' tools/aosp/lazy-path.sh lazy-nobg 0 "$IMG" "$out/order-$prof" --hold 300 > "$out/order-$prof.log" 2>&1
    say "VERDICT order session $prof exit $?"
    node tools/aosp/lazy-summary.mjs --touched "$out/order-$prof" --order "$out/order-$prof.txt"
    n=$(wc -l < "$out/order-$prof.txt")
    if [ "$n" -gt 100 ]; then specs="$specs $key:$out/order-$prof.txt"; else say "VERDICT order $prof: only $n pieces, no order used"; specs="$specs $key"; fi
  done
  set -e
  # shellcheck disable=SC2086
  tools/aosp/lazy-img.sh "$IMG" $specs
  v=$(ls "$IMG/aosp")
  rm -rf "$OUTROOT/side"
  mkdir -p "$OUTROOT/side/snapshots" "$OUTROOT/side/apps/demo/snapshots"
  cp "$IMG/aosp/$v/snapshots/"*.lazy "$OUTROOT/side/snapshots/"
  cp "$IMG/aosp/$v/apps/demo/snapshots/"*.lazy "$OUTROOT/side/apps/demo/snapshots/" 2>/dev/null || true
  (cd "$OUTROOT/side" && find . -name '*.lazy' | sort | xargs sha256sum > SHA256SUMS && ls -l snapshots apps/demo/snapshots && cat SHA256SUMS)
  ;;
matrix)
  name=$1
  shift
  out=$OUTROOT/$name
  mkdir -p "$out"
  i=0
  for spec in $*; do
    i=$((i + 1))
    mode=${spec%%:*}
    mbit=${spec#*:}
    tag=$(printf '%02d-%s-%s' "$i" "$mode" "$mbit")
    say "start $tag"
    VETRO_EXTRA='&cpus=4' tools/aosp/lazy-path.sh "$mode" "$mbit" "$IMG" "$out/$tag" > "$out/$tag.log" 2>&1
    say "VERDICT $tag exit $?"
  done
  node tools/aosp/lazy-summary.mjs "$out"/[0-9]*-*[0-9] | tee "$out/summary.txt"
  ;;
correct)
  # 4 cores online. For each pace: an eager first visit (the reference
  # install time), then a lazy first visit with every piece on demand (no
  # background download: everything the whole live path, a catalog app's
  # install and the save after it touch arrives while the phone runs), then
  # the second visit of that profile (the phone saved in the browser).
  name=$1
  out=$OUTROOT/$name
  mkdir -p "$out"
  fails=0
  for pace in 1 0.1; do
    VETRO_LAZY_FULL=1 VETRO_EXTRA="&cpus=4&pace=$pace" tools/aosp/lazy-path.sh eager 0 "$IMG" "$out/eager-$pace" --minutes 7 > "$out/eager-$pace.log" 2>&1
    say "run eager first visit pace=$pace exit $?"
    prof=$VETRO_RUN_TMP/chrome-$pace
    VETRO_LAZY_FULL=1 VETRO_PROFILE=$prof VETRO_EXTRA="&cpus=4&pace=$pace" tools/aosp/lazy-path.sh lazy-nobg 0 "$IMG" "$out/lazy-$pace" --minutes 7 > "$out/lazy-$pace.first.log" 2>&1
    say "run lazy first visit pace=$pace exit $?"
    VETRO_LAZY_FULL=1 VETRO_PROFILE=$prof VETRO_VISIT=second VETRO_EXTRA="&cpus=4&pace=$pace" tools/aosp/lazy-path.sh lazy 0 "$IMG" "$out/lazy-$pace" --minutes 4 > "$out/lazy-$pace.second.log" 2>&1
    say "run lazy second visit pace=$pace exit $?"
    rm -rf "$prof"
    # The install within 1.3 times the eager one's at pace 0.1 (how the
    # install freeze with several cores showed, short of a full stall).
    factor=0
    [ "$pace" = 0.1 ] && factor=1.3
    node tools/aosp/lazy-verdict.mjs "$out/lazy-$pace" --eager "$out/eager-$pace" --install-factor "$factor" > "$out/lazy-$pace.verdict" 2>&1
    cat "$out/lazy-$pace.verdict"
    grep -q 'VERDICT .*: PASS' "$out/lazy-$pace.verdict" || fails=$((fails + 1))
  done
  # A save after a background download that failed part-way (pace 1): the
  # install's save must still leave a whole phone for the second visit.
  prof=$VETRO_RUN_TMP/chrome-bgfail
  VETRO_LAZY_FULL=1 VETRO_PROFILE=$prof VETRO_EXTRA="&cpus=4" tools/aosp/lazy-path.sh lazy-bgfail 0 "$IMG" "$out/lazy-bgfail" --minutes 7 > "$out/lazy-bgfail.first.log" 2>&1
  say "run lazy first visit, download failed part-way, exit $?"
  VETRO_LAZY_FULL=1 VETRO_PROFILE=$prof VETRO_VISIT=second VETRO_EXTRA="&cpus=4" tools/aosp/lazy-path.sh lazy 0 "$IMG" "$out/lazy-bgfail" --minutes 4 > "$out/lazy-bgfail.second.log" 2>&1
  say "run lazy second visit after the failed download exit $?"
  rm -rf "$prof"
  node tools/aosp/lazy-verdict.mjs "$out/lazy-bgfail" --eager "$out/eager-1" --expect-failed > "$out/lazy-bgfail.verdict" 2>&1
  cat "$out/lazy-bgfail.verdict"
  grep -q 'VERDICT .*: PASS' "$out/lazy-bgfail.verdict" || fails=$((fails + 1))
  if [ "$fails" = 0 ]; then say "VERDICT correct: PASS"; exit 0; else say "VERDICT correct: FAIL ($fails of 3 cases)"; exit 1; fi
  ;;
network)
  name=$1
  mbit=$2
  out=$OUTROOT/$name
  mkdir -p "$out"
  port=${VETRO_RUN_PORT:-8080}
  version=android-15.0.0_r36-BP1A.250505.005.D1-fc198d7
  fails=0
  for sc in reload drop cut; do
    node tools/aosp/shaped-serve.mjs --port "$port" --image "$IMG" --mbit "$mbit" --rtt 20 > "$out/$sc.server.log" 2>&1 &
    server=$!
    sleep 1
    url="http://127.0.0.1:$port/app/?os=android&profile=light&gpu=webgl&cpus=4&lazy=1&manifest=http://127.0.0.1:$port/img/aosp/$version/manifest.json"
    node tools/aosp/lazy-check.mjs --url "$url" --ctl "http://127.0.0.1:$port" --profile "$VETRO_RUN_TMP/chrome-$sc" --out "$out/$sc" --scenario "$sc" --webgl > "$out/$sc.log" 2>&1
    st=$?
    [ "$st" = 0 ] || fails=$((fails + 1))
    say "run network $sc exit $st $(grep '^VERDICT' "$out/$sc.log")"
    kill $server 2>/dev/null
    wait $server 2>/dev/null
    rm -rf "$VETRO_RUN_TMP/chrome-$sc"
  done
  if [ "$fails" = 0 ]; then say "VERDICT network: PASS"; exit 0; else say "VERDICT network: FAIL ($fails of 3)"; exit 1; fi
  ;;
*) echo "unknown command $cmd" >&2; exit 2 ;;
esac
