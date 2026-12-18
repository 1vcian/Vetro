#!/bin/sh
# Builds the guest TLS client of the out-of-band HTTPS decryption test
# (ADR 0092): a static, stripped arm64 binary (musl, OpenSSL from Alpine's
# openssl-libs-static) in target/tls-client. Same arm64 Alpine container as
# tools/guest-bins (native on arm64 runners and on Apple Silicon).
# Usage: tools/analysis/tls-client/build.sh
set -eu
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
IMAGE="${VETRO_GUEST_IMAGE:-vetro-guest-bins:latest}"
OUT="$ROOT/target/tls-client"
mkdir -p "$OUT"
docker build -q -t "$IMAGE" "$ROOT/tools/guest-bins" >/dev/null
docker run --rm --platform linux/arm64 -v "$ROOT:/src" -w /src "$IMAGE" sh -euc '
  apk add --no-cache openssl-dev openssl-libs-static >/dev/null
  out=/src/target/tls-client
  gcc -static -O2 -Wall -Werror -o "$out/vetro-tls-client" \
    tools/analysis/tls-client/vetro-tls-client.c -lssl -lcrypto
  strip "$out/vetro-tls-client"
  apk list --installed 2>/dev/null | grep -E "^(musl|openssl|gcc)-[0-9]" > "$out/VERSIONS"
'
ls -l "$OUT"
