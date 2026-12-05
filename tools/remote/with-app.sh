#!/bin/sh
# Inside a vm-run.sh job: serves this checkout's app on the job's own port
# and runs COMMAND with the page's address in $VETRO_APP_URL, the phone's
# image, ready-made phones and app catalog read from the VM's mirror of the
# bucket (tools/remote/README.md). The server is stopped afterwards.
#
#   tools/remote/with-app.sh [--build] [--threads] [--bucket] COMMAND...
#
#   VETRO_APP_URL = http://127.0.0.1:$VETRO_RUN_PORT/app/?os=android&manifest=<mirror>&catalog=<mirror>
#
# Append your own options to it (`"$VETRO_APP_URL&cpus=1"`). --build first
# builds the release wasm (cargo, vetro-wasm), --threads the threads build
# too (tools/wasm-threads.sh, needed for more than one core). --bucket: the
# real bucket instead of the mirror (only on port 8080, so only in a timing
# job: runs that measure the download say so).
set -eu

build= threads= bucket=
while [ $# -gt 0 ]; do
  case $1 in
    --build) build=1; shift ;;
    --threads) threads=1; shift ;;
    --bucket) bucket=1; shift ;;
    *) break ;;
  esac
done
[ $# -gt 0 ] || { echo "usage: tools/remote/with-app.sh [--build] [--threads] [--bucket] COMMAND..." >&2; exit 2; }
port=${VETRO_RUN_PORT:?not in a vm-run.sh job (no VETRO_RUN_PORT)}

if [ -n "$build" ]; then
  cargo build --release --target wasm32-unknown-unknown -p vetro-wasm
fi
if [ -n "$threads" ]; then
  tools/wasm-threads.sh
fi
[ -f target/wasm32-unknown-unknown/release/vetro_wasm.wasm ] || {
  echo "with-app.sh: no target/wasm32-unknown-unknown/release/vetro_wasm.wasm in $(pwd): add --build" >&2
  exit 2
}

if [ -n "$bucket" ]; then
  [ "$port" = 8080 ] || { echo "with-app.sh: --bucket needs port 8080 (the bucket's CORS): only a timing job has it" >&2; exit 2; }
  query=
else
  [ -n "${VETRO_MIRROR_QUERY:-}" ] || { echo "with-app.sh: the mirror is not synced (tools/remote/vm-run.sh mirror sync)" >&2; exit 2; }
  curl -fsS -o /dev/null "$VETRO_MIRROR/__mirror/status" || { echo "with-app.sh: the mirror server $VETRO_MIRROR does not answer" >&2; exit 2; }
  query="&$VETRO_MIRROR_QUERY"
fi

node tools/web-serve.mjs --port "$port" --host 127.0.0.1 > "${VETRO_RUN_TMP:-/tmp}/web-serve.log" 2>&1 &
server=$!
trap 'kill $server 2>/dev/null || true' EXIT INT TERM
for _ in $(seq 1 50); do
  curl -fsS -o /dev/null "http://127.0.0.1:$port/app/" 2>/dev/null && break
  sleep 0.2
done
curl -fsS -o /dev/null "http://127.0.0.1:$port/app/" || { echo "with-app.sh: the app server on port $port did not start:" >&2; cat "${VETRO_RUN_TMP:-/tmp}/web-serve.log" >&2; exit 1; }
export VETRO_APP_URL="http://127.0.0.1:$port/app/?os=android$query"
echo "with-app.sh: $VETRO_APP_URL"
"$@"
