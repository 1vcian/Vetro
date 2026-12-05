#!/bin/sh
# Checks every ready-made phone of a release definition from the bucket's
# CURRENT files (ADR 0073, 0074), as one job of the build VM's queue:
# image-release.mjs --dry-run downloads and verifies them, fetch-image.mjs
# lays them out like the bucket (hard links), check-phones.mjs restores each
# phone in Chrome from that copy. One results file for --verification.
#
#   tools/remote/vm-run.sh --weight 2 functional OWNER 110 -- \
#     tools/release/verify-release.sh tools/release/image-<short>-r<N>.json out/verification.json "NOTE"
#
# Servers on the job's ports ($VETRO_RUN_PORT and the next), everything else
# under $VETRO_RUN_TMP; the release wasm builds are made first.
set -eu
def=${1:?release definition}
out=${2:?results file}
note=${3:-}
tmp=${VETRO_RUN_TMP:?run it through tools/remote/vm-run.sh}
port=${VETRO_RUN_PORT:?run it through tools/remote/vm-run.sh}
cd "$(dirname "$0")/../.."
. "$HOME/.cargo/env" 2>/dev/null || true
cargo build --release --target wasm32-unknown-unknown -p vetro-wasm
tools/wasm-threads.sh
node tools/release/image-release.mjs --def "$def" --out "$tmp/stage" --dry-run
node tools/release/fetch-image.mjs --from "$tmp/stage/assets" --out "$tmp/mirror" --link
mkdir -p "$(dirname "$out")"
export TMPDIR="$tmp"
export VETRO_CHROME="${VETRO_CHROME:-$(command -v google-chrome)}"
# The worktree on the VM has no .git: the commit comes from the submitter.
commit=${VETRO_COMMIT:-$(git rev-parse --short HEAD 2>/dev/null || echo unknown)}
set -- --assets "$tmp/stage/assets" --mirror "$tmp/mirror" --port "$port" --plain-port "$((port + 1))" \
  --out "$out" --shots "$(dirname "$out")/shots" --minutes 20 --commit "$commit"
[ -z "$note" ] || set -- "$@" --note "$note"
node tools/release/check-phones.mjs "$@"
