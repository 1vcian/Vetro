#!/bin/sh
# Runs of tools/aosp/lazy-path.sh one after the other on the build VM, each
# holding ~/vm-measure.lock (released between runs) with a hard timeout.
#
#   tools/aosp/lazy-batch.sh RUNS OUTROOT
#
# RUNS: a file of lines "TAG MODE MBIT IMAGE [live-path options...]"; each
# run's output goes to OUTROOT/TAG (skipped if it already has measurements).
set -u
cd "$(dirname "$0")/../.."
runs=$1
root=$2
mkdir -p "$root"
while read -r tag mode mbit image rest; do
  case $tag in ''|'#'*) continue ;; esac
  out=$root/$tag
  [ -f "$out/measurements-first.json" ] && continue
  mkdir -p "$out"
  # Eager at 20 Mbit/s: ~5 min of download, then the path.
  echo "$(date -u +%T) $tag: start" >> "$root/batch.log"
  # shellcheck disable=SC2086
  flock "$HOME/vm-measure.lock" timeout -k 30 1800 tools/aosp/lazy-path.sh "$mode" "$mbit" "$image" "$out" $rest < /dev/null > "$out/run.log" 2>&1
  echo "$(date -u +%T) $tag: exit $?" >> "$root/batch.log"
done < "$runs"
