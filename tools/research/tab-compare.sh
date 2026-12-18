#!/bin/bash
# Runs tab-compare.mjs for one site: a first visit, then a later visit on the
# same Chrome profile, under the shared lock of the Mac's one phone, with a
# hard limit of 30 minutes, the profile deleted at the end.
#
#   tools/research/tab-compare.sh SITE RUN_DIR [tab-compare.mjs options...]
#
# VETRO_PHONE_LOCK: the lock script (acquire NAME / release NAME); none: no lock.
set -u
site=$1; out=$2; shift 2
here=$(cd "$(dirname "$0")" && pwd)
profile="$out/profile"
name=${LOCK_NAME:-tab-compare}
mkdir -p "$out"
cleanup() {
  pkill -9 -f -- "--user-data-dir=$profile" 2>/dev/null
  sleep 1
  rm -rf "$profile"
  [ -n "${VETRO_PHONE_LOCK:-}" ] && bash "$VETRO_PHONE_LOCK" release "$name"
}
if [ -n "${VETRO_PHONE_LOCK:-}" ]; then bash "$VETRO_PHONE_LOCK" acquire "$name" 30 || exit 3; fi
trap cleanup EXIT
"$here/../with-limit.sh" 30 bash -c '
  node "$0/tab-compare.mjs" --site "$1" --profile "$2" --out "$3" --visit first "${@:4}" &&
  sleep 5 &&
  node "$0/tab-compare.mjs" --site "$1" --profile "$2" --out "$3" --visit later "${@:4}"
' "$here" "$site" "$profile" "$out" "$@"
