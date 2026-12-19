#!/bin/bash
# Eager against lazy restore (ADR 0078, 0105) on one shaped line, for a
# hosted runner (no build VM, no mirror): the app, the image and the
# ready-made phones served by tools/aosp/shaped-serve.mjs at MBIT Mbit/s
# (0: unshaped) with 20 ms before every response, one token bucket for the
# page and all its Workers; the image mirrored from the bucket into
# $VETRO_LAZY_IMG first (the big files with curl, anything else the page asks
# for on its first request, --fallback). Variants interleaved, ROUNDS rounds,
# a fresh Chrome profile per visit:
#
#   tools/aosp/lazy-runner.sh OUT MBIT ROUNDS PAGE:ACTION NAME=QUERY...
#   e.g. tools/aosp/lazy-runner.sh out 50 3 demo:app eager= lazy='&lazy=1'
#
# PAGE: tablet (/app/, the default profile), phone (&profile=phone-light),
# demo (/app/?embed=1&demo=1, what Vetro Live frames), app (&app=minesweeper:
# an app's phone, the demo's snapshot). ACTION: path (live-path.mjs --short:
# three taps, the drawer, Settings, Home), first (live-path.mjs
# --first-action settings --first-at 2: the drawer swiped 2 s after the phone
# shows, then Settings), app (first-half-minute.mjs: Minesweeper opened 3 s
# after the phone shows through the embed API, then Flowit, Home and the
# drawer). OUT/<name>-r<k>.json (or OUT/<name>-r<k>/ for live-path) per
# visit; tools/aosp/lazy-runner-summary.mjs OUT prints the table. ACTION
# curve: tools/aosp/lazy-curve.mjs (the demand curve, with `&lazybg=0`),
# summed up against the side file by lazy-curve-summary.mjs.
set -u
cd "$(dirname "$0")/../.."
out=${1:?usage: lazy-runner.sh OUT MBIT ROUNDS PAGE:ACTION NAME=QUERY...}
mbit=$2
rounds=$3
kind=$4
shift 4
page=${kind%%:*}
action=${kind#*:}
v=${VETRO_IMAGE_VERSION:-android-15.0.0_r36-BP1A.250505.005.D1-160cb2d}
img=${VETRO_LAZY_IMG:-${RUNNER_TEMP:-/tmp}/lazy-img}
port=${VETRO_RUN_PORT:-8080}
cdn=https://cdn.1vcian.me/
mkdir -p "$out" "$img/aosp/$v"
out=$(cd "$out" && pwd)

# The big files once (curl, retried); the small ones on demand (--fallback).
mirror() {
  local f=$img/aosp/$v/$1
  [ -s "$f" ] && return 0
  mkdir -p "$(dirname "$f")"
  curl -fsS --retry 5 --retry-all-errors -o "$f.part" "${cdn}aosp/$v/$1" && mv "$f.part" "$f"
}
for f in manifest.json web/disk.json web/disk-head.bin super.img userdata.img; do mirror "$f" || exit 2; done
case $page in
  tablet) keys=snapshots/7d11bd86292c75a1667c5062cd80648a ;;
  phone) keys=snapshots/4fb6b9a2c85dc2cefd4b15e50f1ee653 ;;
  demo | app) keys=apps/demo/snapshots/4fb6b9a2c85dc2cefd4b15e50f1ee653 ;;
  *) echo "unknown page $page" >&2; exit 2 ;;
esac
for k in $keys; do for e in json snap lazy; do mirror "$k.$e" || exit 2; done; done
[ "$page" = app ] && { mirror apps/minesweeper/snapshots/4fb6b9a2c85dc2cefd4b15e50f1ee653.json || exit 2; }

# VETRO_LAZY_FINE=1: the side file made here with one page per piece
# (vetro-snapshot's lazy-index, VETRO_LAZY_PIECE=1) and served instead of
# the published one, in a tree of links to the mirror (the curve's pages).
if [ "${VETRO_LAZY_FINE:-0}" = 1 ]; then
  fine=${img}-fine
  rm -rf "$fine"
  mkdir -p "$fine"
  cp -rs "$img/aosp" "$fine/aosp"
  cargo build -q --release -p vetro-snapshot --example lazy-index
  for k in $keys; do
    rm -f "$fine/aosp/$v/$k.lazy"
    VETRO_LAZY_PIECE=1 target/release/examples/lazy-index "$img/aosp/$v/$k.snap" "$fine/aosp/$v/$k.lazy" || exit 2
  done
  img=$fine
fi
# The side file the visits use, for the curve's summary.
for k in $keys; do cp "$img/aosp/$v/$k.lazy" "$out/side-$(basename "$k").lazy"; done
# VETRO_LAZY_LIMIT: seconds a first action may take (default 60 / 90).
limit=${VETRO_LAZY_LIMIT:-}
rtt=${VETRO_LAZY_RTT:-20}
[ "$mbit" = 0 ] && rtt=0
node tools/aosp/shaped-serve.mjs --port "$port" --image "$img" --fallback "$cdn" --mbit "$mbit" --rtt "$rtt" --log "$out/requests.jsonl" > "$out/server.log" 2>&1 &
server=$!
profile=
trap 'kill $server 2>/dev/null; [ -n "$profile" ] && rm -rf "$profile"' EXIT
for _ in $(seq 1 50); do curl -fsS -o /dev/null "http://127.0.0.1:$port/app/" && break; sleep 0.2; done
base="http://127.0.0.1:$port"
m="$base/img/aosp/$v/manifest.json"
case $page in
  tablet) url="$base/app/?os=android&gpu=webgl&manifest=$m" ;;
  phone) url="$base/app/?os=android&gpu=webgl&profile=phone-light&manifest=$m" ;;
  demo) url="$base/app/?embed=1&demo=1&gpu=webgl&manifest=$m" ;;
  app) url="$base/app/?os=android&gpu=webgl&profile=phone-light&app=minesweeper&manifest=$m" ;;
esac
# Settings' icon in the tablet's drawer (ADR 0090: the default spot closes it).
settings=
[ "$page" = tablet ] && settings="--settings 742,168"
echo "lazy-runner: $page:$action at ${mbit} Mbit/s, $rounds rounds, $(nproc 2>/dev/null) threads, $(date -u +%FT%TZ), $(git rev-parse --short HEAD)"
fails=0
for r in $(seq 1 "$rounds"); do
  for spec in "$@"; do
    name=${spec%%=*}
    q=${spec#*=}
    profile=$(mktemp -d "${RUNNER_TEMP:-/tmp}/lazy-chrome-XXXXXX")
    rmdir "$profile"
    t=$(date +%s)
    case $action in
      path) node tools/aosp/live-path.mjs --url "$url$q" --webgl --short --profile "$profile" --out "$out/$name-r$r" --deadline 40 > "$out/$name-r$r.log" 2>&1 ;;
      first) node tools/aosp/live-path.mjs --url "$url$q" --webgl --first-action settings --first-at 2 $settings ${limit:+--first-limit $limit} --profile "$profile" --out "$out/$name-r$r" --deadline 40 > "$out/$name-r$r.log" 2>&1 ;;
      curve) tools/with-limit.sh 60 node tools/aosp/lazy-curve.mjs --url "$url$q" --profile "$profile" --out "$out/$name-r$r.json" > "$out/$name-r$r.log" 2>&1
        node tools/aosp/lazy-curve-summary.mjs "$out"/side-*.lazy "$out/$name-r$r.json" | tee "$out/$name-r$r.summary.txt" ;;
      app) tools/with-limit.sh 40 node tools/aosp/first-half-minute.mjs --webgl ${limit:+--limit $limit} --url "$url$q" --steps minesweeper@3,flowit,home,drawer --tail 15 --profile "$profile" --out "$out/$name-r$r.json" > "$out/$name-r$r.log" 2>&1 ;;
      *) echo "unknown action $action" >&2; exit 2 ;;
    esac
    rc=$?
    [ "$rc" = 0 ] || fails=$((fails + 1))
    echo "$(date -u +%T) $page:$action $name round $r exit $rc ($(( $(date +%s) - t )) s)"
    rm -rf "$profile"
    profile=
  done
done
[ "$action" = curve ] || node tools/aosp/lazy-runner-summary.mjs "$out" || true
echo "lazy-runner: $fails visits failed"
exit 0
