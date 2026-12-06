#!/bin/sh
# The screen-rotation browser tests on the build VM, one after the other in
# one functional job (ADR 0081, "The default"): browser-rotation.mjs on
# phone-light with the log source, on light and phone-light with the default
# (no rotate= in the address), browser-rotation-pages.mjs (a host page that
# ignores vetro:screen, a phone saved turned and restored on a later visit)
# and browser-live.mjs. One verdict line per test in OUT/verdicts.
#
#   tools/remote/with-app.sh tools/aosp/rotation-tests.sh OUT [TESTS]
#
# TESTS: default "pl-log light-default pl-default pages live"; also navkeys-light and
# navkeys-pl (tests/web/browser-navkeys.mjs).
set -u
out=${1:?usage: rotation-tests.sh OUT [TESTS]}
tests=${2:-pl-log light-default pl-default pages live}
mkdir -p "$out"
: > "$out/verdicts"
export VETRO_REQUIRE_BROWSER=1
for t in $tests; do
  case $t in
    pl-log) VETRO_ROTATE_PROFILE=phone-light VETRO_ROTATE_SOURCE=log node tests/web/browser-rotation.mjs --shots "$out/$t" ;;
    light-default) VETRO_ROTATE_PROFILE=light node tests/web/browser-rotation.mjs --shots "$out/$t" ;;
    pl-default) VETRO_ROTATE_PROFILE=phone-light node tests/web/browser-rotation.mjs --shots "$out/$t" ;;
    pages) node tests/web/browser-rotation-pages.mjs --shots "$out/$t" ;;
    live) node tests/web/browser-live.mjs ;;
    navkeys-light) VETRO_NAVKEYS_PROFILE=light node tests/web/browser-navkeys.mjs --shots "$out/$t" ;;
    navkeys-pl) VETRO_NAVKEYS_PROFILE=phone-light node tests/web/browser-navkeys.mjs --shots "$out/$t" ;;
    *) echo "unknown test $t"; false ;;
  esac > "$out/$t.log" 2>&1
  echo "$t: exit $?" | tee -a "$out/verdicts"
done
! grep -qv ': exit 0$' "$out/verdicts"
