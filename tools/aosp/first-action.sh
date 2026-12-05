#!/bin/sh
# The first action a visitor makes on the phone, right after it shows and
# 60 s later, in one job (M4): for each round and each action, two fresh
# visits (a fresh Chrome profile each: download and restore of the
# ready-made phone), the action at +0 s and at +60 s, alternating which goes
# first, then the comparison (tools/aosp/first-action-summary.mjs).
#
#   tools/aosp/first-action.sh OUT [ROUNDS] [ACTIONS] [EXTRA live-path args...]
#
# OUT: a directory outside the synced worktree (a submit's sync wipes out/);
# ROUNDS: default 1; ACTIONS: default "settings drawer app"; the page is
# $VETRO_APP_URL (tools/remote/with-app.sh) with $FIRST_QUERY (default
# "&profile=light&cpus=4") and $FIRST_DELAYS (default "1 60": the action at
# +1 s (the standard first-action instant: 0.0 s is not a human) and the warm comparison; `cores` = 1 s after the guest's cores are
# reported online). Each visit's log and measurements are in
# OUT/r<round>-<action>-<at>/, with trace.json (the disk blocks fetched over
# the whole visit) and trace-action.json (only until the action ended: the
# input of a small prefetch list, ADR 0084).
set -u
out=${1:?usage: first-action.sh OUT [ROUNDS] [ACTIONS] [args...]}
rounds=${2:-1}
actions=${3:-settings drawer app}
[ $# -ge 3 ] && shift 3 || shift $#
query=${FIRST_QUERY:-&profile=light&cpus=4}
delays=${FIRST_DELAYS:-1 60}
rdelays=$(for d in $delays; do echo "$d"; done | awk '{ a[NR] = $0 } END { for (i = NR; i > 0; i--) printf "%s ", a[i] }')
url="${VETRO_APP_URL:?not inside tools/remote/with-app.sh}$query"
tmp=${VETRO_RUN_TMP:-${TMPDIR:-/tmp}}
mkdir -p "$out"
fails=0
r=1
while [ "$r" -le "$rounds" ]; do
  for action in $actions; do
    # Alternate the order per round, so neither delay always runs first.
    if [ $((r % 2)) -eq 1 ]; then order=$delays; else order=$rdelays; fi
    for at in $order; do
      dir="$out/r$r-$action-$at"
      mkdir -p "$dir"
      rm -rf "$tmp/chrome-first"
      echo "first-action: round $r, $action at +$at s"
      node tools/aosp/live-path.mjs --url "$url" --webgl --visit first --profile "$tmp/chrome-first" --out "$dir" \
        --first-action "$action" --first-at "$at" --trace "$dir/trace.json" "$@" > "$dir/run.log" 2>&1
      rc=$?
      if [ "$rc" -ne 0 ]; then
        fails=$((fails + 1))
        echo "first-action: round $r, $action at +$at s FAILED (exit $rc):"
        tail -n 5 "$dir/run.log"
      fi
      grep -E 'first action|open |installed in|adb ready' "$dir/run.log" | sed 's/^/  /'
    done
  done
  r=$((r + 1))
done
rm -rf "$tmp/chrome-first"
node tools/aosp/first-action-summary.mjs "$out" | tee "$out/summary.txt"
echo "first-action: $fails visit(s) failed"
[ "$fails" -eq 0 ]
