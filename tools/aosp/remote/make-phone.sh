#!/bin/bash
# On the build VM, as one job of the queue (functional, --weight 2: the phone
# is made with 4 cores online): one ready-made phone of a staged image
# (stage-image.sh), then its JIT hint from a visitor's session.
#
#   tools/remote/vm-run.sh --weight 2 functional OWNER 150 -- \
#     tools/aosp/remote/make-phone.sh VERSION PHONE
#
#   PHONE: light, default, phone-light, or demo (phone-light with Minesweeper
#   and Flowit, verify-compiled, ADR 0083)
#
# 1. prebuilt-chrome.mjs --cpus=4 --park --settle=600 --warm (ADR 0074), the
#    image from the stage served by mirror-serve.mjs, the catalog from the
#    VM's mirror, into ~/image-out/phones/PHONE/<key>.snap|.json|.jit;
# 2. every phone made so far laid into the stage (stage-phones.mjs, a
#    release definition written from the made phones:
#    ~/image-out/phones/def.json), so pages find them as on the bucket;
# 3. the hint from a visit: a fresh Chrome profile restores the phone as a
#    visitor would, live-path.mjs (the drawer, Settings, Minesweeper
#    installed and opened), and the hint the page saved in OPFS is read out
#    (hint-out.mjs). The maker's own hint is kept as <key>.jit.maker, the
#    session's as <key>.jit.session; <key>.jit stays the maker's until the
#    choice is made.
set -u
version=${1:?VERSION}
phone=${2:?PHONE}
port=${VETRO_RUN_PORT:?run it through tools/remote/vm-run.sh}
cd "$(dirname "$0")/../../.."
. "$HOME/.cargo/env" 2>/dev/null || true
export VETRO_CHROME="${VETRO_CHROME:-$(command -v google-chrome)}"
stage="$HOME/image-out/stage"
phones="$HOME/image-out/phones"
out="$phones/$phone"
case $phone in
  light|default|phone-light) args=(--profile="$phone"); profile=$phone; extra= ;;
  demo) args=(--profile=phone-light --app=minesweeper,flowit --verify-apps); profile=phone-light; extra='&demo=1' ;;
  *) echo "unknown phone $phone" >&2; exit 2 ;;
esac
set -e
cargo build --release --target wasm32-unknown-unknown -p vetro-wasm
tools/wasm-threads.sh
mkdir -p "$stage/.mirror" "$out"
node tools/remote/mirror-serve.mjs --root "$stage" --port $((port + 50)) --host 127.0.0.1 > "$VETRO_RUN_TMP/stage-serve.log" 2>&1 &
srv=$!
trap 'kill $srv $app 2>/dev/null || true' EXIT
app=
M="http://127.0.0.1:$((port + 50))/aosp/$version/manifest.json"
C="$VETRO_MIRROR/catalog/v1.json"
for _ in $(seq 1 50); do curl -fsS -o /dev/null "$M" && break; sleep 0.2; done

echo "=== $(date -u +%T) making $phone"
rm -rf "$out"; mkdir -p "$out"
node --max-old-space-size=8192 tools/aosp/prebuilt-chrome.mjs --manifest="$M" --catalog="$C" "${args[@]}" \
  --cpus=4 --park --settle=600 --warm --port=$((port + 1)) --out="$out"
key=$(basename "$(ls "$out"/*.json | head -n 1)" .json)
cp "$out/$key.jit" "$out/$key.jit.maker"
echo "=== $(date -u +%T) made $phone: $key"

# The release definition from the phones made so far, and the stage.
node -e '
const fs = require("fs"), path = require("path");
const [dir, version] = process.argv.slice(1);
const phones = [];
for (const p of ["light", "default", "phone-light", "demo"]) {
  const d = path.join(dir, p);
  if (!fs.existsSync(d)) continue;
  const j = fs.readdirSync(d).find((n) => /^[0-9a-f]{32}\.json$/.test(n));
  if (!j) continue;
  const key = j.slice(0, 32);
  phones.push(p === "demo"
    ? { key, folder: "apps/demo/snapshots", jit: true, variant: "demo", aliases: ["apps/minesweeper/snapshots", "apps/flowit/snapshots"] }
    : { key, folder: "snapshots", jit: true });
}
fs.writeFileSync(path.join(dir, "def.json"), JSON.stringify({ version, revision: 1, phones }, null, 2) + "\n");
' "$phones" "$version"
node tools/release/stage-phones.mjs --def "$phones/def.json" --mirror "$stage" \
  --phones "$(ls -d "$phones"/*/ | sed 's|/$||' | grep -v /check$ | paste -sd, -)" --out "$phones/check"

# A visitor's session, and its hint.
echo "=== $(date -u +%T) hint session on $phone"
node tools/web-serve.mjs --port $((port + 2)) --host 127.0.0.1 > "$VETRO_RUN_TMP/app-serve.log" 2>&1 &
app=$!
for _ in $(seq 1 50); do curl -fsS -o /dev/null "http://127.0.0.1:$((port + 2))/app/" && break; sleep 0.2; done
url="http://127.0.0.1:$((port + 2))/app/?os=android&manifest=$M&catalog=$C&profile=$profile$extra"
set +e
node tools/aosp/live-path.mjs --url "$url&cpus=1" --webgl --minutes 4 --jit-count \
  --profile "$VETRO_RUN_TMP/chrome-visit" --out "$out/visit" > "$out/visit.log" 2>&1
echo "live-path exit $?"
set -e
name="$key.jit"
[ "$phone" = demo ] && name="$key-demo.jit"
node tools/aosp/hint-out.mjs "$VETRO_RUN_TMP/chrome-visit" "$url" "$name" "$out/$key.jit.session"
ls -l "$out"
echo "=== $(date -u +%T) done $phone"
