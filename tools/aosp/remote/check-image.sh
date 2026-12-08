#!/bin/bash
# On the build VM, as one functional job (--weight 2): the checks of a staged
# image and its phones (stage-image.sh, make-phone.sh) before the upload.
#
#   tools/remote/vm-run.sh --weight 2 functional OWNER 150 -- tools/remote/with-app.sh --build --threads \
#     tools/aosp/remote/check-image.sh NEW_VERSION OUTDIR COMMIT
#
# 1. check-phones.mjs: every staged phone restored from its own files
#    (ADR 0073): the key, adb, Settings in front, frames, no GL error, the
#    demo phone's apps running;
# 2. tests/web/browser-navkeys.mjs: Android's own keys on the new image
#    (light: rotations 0 and 1; phone-light), and on the published image's
#    light phone, where they are expected to be missing (the test fails);
# 3. tests/web/browser-older-image.mjs: a phone saved on the published image
#    is kept when the new one is the default (ADR 0087).
# 4. tests/web/browser-settings-entries.mjs: a gate on the new image, a report on the old.
# CHECKS (default "phones navkeys older settings") picks which run, e.g.
# CHECKS="navkeys settings" to redo two of them; SETTINGS_RUNS picks the
# Settings runs (image:profile), SETTINGS_ONLY one entry by title (--only).
# Verdict lines: "CHECK <name>: PASS|FAIL (exit N)".
set -u
new=${1:?NEW_VERSION}
out="$HOME/${2:?OUTDIR under HOME}"
commit=${3:?COMMIT}
port=${VETRO_RUN_PORT:?run it through tools/remote/vm-run.sh}
[ -n "${VETRO_APP_URL:-}" ] || { echo "inside tools/remote/with-app.sh" >&2; exit 2; }
cd "$(dirname "$0")/../../.."
export VETRO_CHROME="${VETRO_CHROME:-$(command -v google-chrome)}" VETRO_REQUIRE_BROWSER=1
stage="${VETRO_STAGE_DIR:-$HOME/image-out/stage}"
phones="${VETRO_PHONES_DIR:-$HOME/image-out/phones}"
mkdir -p "$out" "$stage/.mirror"
node tools/remote/mirror-serve.mjs --root "$stage" --port $((port + 50)) --host 127.0.0.1 > "$out/stage-serve.log" 2>&1 &
srv=$!
trap 'kill $srv 2>/dev/null || true' EXIT
newM="http://127.0.0.1:$((port + 50))/aosp/$new/manifest.json"
for _ in $(seq 1 50); do curl -fsS -o /dev/null "$newM" && break; sleep 0.2; done
oldApp="$VETRO_APP_URL"
newApp="$(echo "$VETRO_APP_URL" | sed "s|manifest=[^&]*|manifest=$newM|")"
oldM="$(echo "$VETRO_APP_URL" | sed 's|.*manifest=\([^&]*\).*|\1|')"
fails=0
checks=" ${CHECKS:-phones navkeys older settings} "
want() { case $checks in *" $1 "*) return 0 ;; esac; return 1; }
verdict() {
  local name=$1 code=$2 want=${3:-0}
  if { [ "$want" = 0 ] && [ "$code" = 0 ]; } || { [ "$want" = fail ] && [ "$code" != 0 ]; }; then echo "CHECK $name: PASS (exit $code)"
  else echo "CHECK $name: FAIL (exit $code)"; fails=$((fails + 1)); fi
}

export TMPDIR="$VETRO_RUN_TMP"
if want phones; then
node tools/release/check-phones.mjs --assets "$phones/check/assets" --mirror "$stage" \
  --port $((port + 1)) --plain-port $((port + 2)) --out "$out/verification.json" --shots "$out/shots" \
  --minutes 20 --commit "$commit" > "$out/check-phones.log" 2>&1
verdict check-phones $?
tail -n 15 "$out/check-phones.log"
fi

if want navkeys; then
navAudio=""
[ "${VETRO_CHECK_AUDIO:-0}" = 1 ] && navAudio="&audio=1"
for p in ${NAVKEYS_PROFILES:-tablet-light phone-light}; do
  VETRO_APP_URL="${newApp}${navAudio}" VETRO_NAVKEYS_PROFILE=$p node tests/web/browser-navkeys.mjs --shots "$out/navkeys-new" > "$out/navkeys-new-$p.log" 2>&1
  verdict "navkeys new $p" $?
  tail -n 6 "$out/navkeys-new-$p.log"
done

fi

if want audio; then
VETRO_APP_URL="$newApp" VETRO_AUDIO_COLD=0 VETRO_AUDIO_PROFILE="${AUDIO_PROFILE:-tablet-light}" node tests/web/browser-audio.mjs > "$out/audio-new.log" 2>&1
verdict "audio new ${AUDIO_PROFILE:-tablet-light}" $?
tail -n 8 "$out/audio-new.log"
fi

if want older; then
VETRO_OLD_MANIFEST="$oldM" VETRO_NEW_MANIFEST="$newM" node tests/web/browser-older-image.mjs > "$out/older-image.log" 2>&1
verdict older-image $?
tail -n 12 "$out/older-image.log"

fi

if want settings; then
# 4. Each top-level Settings entry tapped in turn (every crash's FATAL
#    EXCEPTION block in the log and settings-*.json): a gate on the new
#    image, a report on the published one (fc198d7: "Connected devices").
# SETTINGS_RUNS (default "new:phone-light new:light old:phone-light old:light"): image:profile pairs.
for run in ${SETTINGS_RUNS:-new:phone-light new:light old:phone-light old:light}; do
  which=${run%%:*}
  p=${run#*:}
  app=$newApp
  [ $which = old ] && app=$oldApp
  if [ $which = new ] && [ "${VETRO_CHECK_AUDIO:-0}" = 1 ]; then app="${app}&audio=1"; fi
  {
    VETRO_APP_URL="$app" VETRO_SETTINGS_PROFILE=$p node tests/web/browser-settings-entries.mjs ${SETTINGS_ONLY:+--only "$SETTINGS_ONLY"} --out "$out/settings-$which-$p.json" > "$out/settings-$which-$p.log" 2>&1
    c=$?
    if [ $which = new ]; then verdict "settings entries new $p" $c; else echo "REPORT settings entries old $p (exit $c)"; fi
    grep -E "entries:|: (crash|opened|left Settings|anr|not on screen)|Settings entries:|^fixed:|^failure:" "$out/settings-$which-$p.log"
  }
done

fi

echo "checks failed: $fails"
exit $(( fails > 0 ))
