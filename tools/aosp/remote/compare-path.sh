#!/bin/bash
# On the build VM, as one TIMING job (alone on the VM): the user's path on the
# published image's light phone (the VM's mirror) against a staged image's
# (stage-image.sh, make-phone.sh), interleaved, each visit in a fresh Chrome
# profile (a first visit: the ready-made phone restored), one core online.
#
#   tools/remote/vm-run.sh timing OWNER 120 -- tools/remote/with-app.sh --build \
#     tools/aosp/remote/compare-path.sh NEW_VERSION OUTDIR [ROUNDS]
#
# OUTDIR under HOME gets <round>-<old|new>/ (live-path.mjs's measurements and
# screenshots) and .log files. live-path.mjs runs with --ready-ends (the
# drawer and Settings end conditions of web/first-action).
set -u
new=${1:?NEW_VERSION}
out="$HOME/${2:?OUTDIR under HOME}"
rounds=${3:-2}
port=${VETRO_RUN_PORT:?run it through tools/remote/vm-run.sh}
[ -n "${VETRO_APP_URL:-}" ] || { echo "inside tools/remote/with-app.sh" >&2; exit 2; }
cd "$(dirname "$0")/../../.."
export VETRO_CHROME="${VETRO_CHROME:-$(command -v google-chrome)}"
stage="$HOME/image-out/stage"
mkdir -p "$out" "$stage/.mirror"
node tools/remote/mirror-serve.mjs --root "$stage" --port $((port + 50)) --host 127.0.0.1 > "$out/stage-serve.log" 2>&1 &
srv=$!
trap 'kill $srv 2>/dev/null || true' EXIT
newM="http://127.0.0.1:$((port + 50))/aosp/$new/manifest.json"
for _ in $(seq 1 50); do curl -fsS -o /dev/null "$newM" && break; sleep 0.2; done
oldUrl="$VETRO_APP_URL&profile=light&cpus=1"
newUrl="$(echo "$VETRO_APP_URL" | sed "s|manifest=[^&]*|manifest=$newM|")&profile=light&cpus=1"
echo "old: $oldUrl"
echo "new: $newUrl"
fails=0
for r in $(seq 1 "$rounds"); do
  for which in old new; do
    url=$oldUrl
    [ $which = new ] && url=$newUrl
    echo "=== $(date -u +%T) round $r $which"
    node tools/aosp/live-path.mjs --url "$url" --webgl --minutes 6 --ready-ends \
      --profile "$VETRO_RUN_TMP/chrome-$r-$which" --out "$out/$r-$which" > "$out/$r-$which.log" 2>&1
    code=$?
    echo "round $r $which: live-path exit $code"
    [ $code = 0 ] || fails=$((fails + 1))
    tail -n 12 "$out/$r-$which.log"
    rm -rf "$VETRO_RUN_TMP/chrome-$r-$which"
  done
done
echo "visits failed: $fails"
exit $(( fails > 0 ))
