#!/usr/bin/env bash
# Runs the libFuzzer targets of fuzz/ (ADR 0100) with the limits of the ADR:
# per input 30 s, per process 2 GiB of RSS, per allocation 1 GiB (a hostile
# length field must not take the runner down), inputs at most `max_len`.
#
#   tools/fuzz.sh [--time SECONDS] [--out DIR] [--jobs N] [target...]
#
# Default: every target, 60 s each, in target/fuzz-run, one fuzzing process
# per core (libFuzzer's fork mode: a crash does not end the run, every one is
# kept). Needs cargo-fuzz (`cargo install cargo-fuzz --locked`). The corpus
# grows in DIR/corpus/<target> (give the same DIR to continue a run); every
# crash, hang or out-of-memory lands in DIR/artifacts/<target>/; the last
# libFuzzer status line (executions, coverage) in DIR/<target>.stats.
# Exit status 1 if any target left an artifact.
#
# Not on the Mac beyond a few seconds (the Mac is shared): CI runs it,
# .github/workflows/fuzz.yml.
set -euo pipefail
cd "$(dirname "$0")/.."

time=60
out=target/fuzz-run
jobs=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)
targets=()
while [ $# -gt 0 ]; do
  case "$1" in
    --time) time=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    --jobs) jobs=$2; shift 2 ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) targets+=("$1"); shift ;;
  esac
done
[ ${#targets[@]} -gt 0 ] || targets=(snapshot net-stack virtio net-analysis)
mkdir -p "$out"
out=$(cd "$out" && pwd)

max_len() {
  case "$1" in
    snapshot) echo 262144 ;;
    *) echo 65536 ;;
  esac
}

# The seeds, written by the code that writes each format (crates/vetro-fuzz).
VETRO_FUZZ_SEEDS="$out/seeds" cargo test -q -p vetro-fuzz --test corpus seeds_run_clean >/dev/null

status=0
for t in "${targets[@]}"; do
  mkdir -p "$out/corpus/$t" "$out/artifacts/$t"
  echo "==> $t: ${time} s, ${jobs} processes"
  set +e
  cargo fuzz run --fuzz-dir fuzz "$t" "$out/corpus/$t" "$out/seeds/$t" -- \
    -max_total_time="$time" -fork="$jobs" -ignore_crashes=1 -ignore_timeouts=1 -ignore_ooms=1 \
    -timeout=30 -rss_limit_mb=2048 -malloc_limit_mb=1024 -max_len="$(max_len "$t")" \
    -artifact_prefix="$out/artifacts/$t/" -print_final_stats=1 >"$out/$t.log" 2>&1
  code=$?
  set -e
  grep -E '^#[0-9]+: cov:' "$out/$t.log" | tail -n 1 >"$out/$t.stats" || true
  echo "    $(cat "$out/$t.stats")"
  found=$(find "$out/artifacts/$t" -type f | wc -l | tr -d ' ')
  if [ "$found" != 0 ]; then
    echo "    $found artifacts in $out/artifacts/$t"
    # Fork mode keeps the children's reports out of the log: the first
    # three findings are run again alone, their stacks into the log.
    for f in $(find "$out/artifacts/$t" -type f | head -n 3); do
      echo "==> again: $f" >>"$out/$t.log"
      cargo fuzz run --fuzz-dir fuzz "$t" "$f" -- -runs=1 -rss_limit_mb=2048 -malloc_limit_mb=1024 >>"$out/$t.log" 2>&1 || true
    done
    status=1
  elif [ "$code" != 0 ]; then
    echo "    libFuzzer exited with $code and no artifact: see $out/$t.log"
    tail -n 30 "$out/$t.log"
    status=1
  fi
done
exit $status
