#!/bin/sh
# The running cost of the screen-rotation source (ADR 0081, "The default"):
# tests/web/rotation-probe.mjs with tests/web/rotation-cost.json on the light
# phone, once per variant (rotate=0, the default, rotate=watch), one after
# the other in one job; then the guest CPU each variant spent in the 5
# minutes with five rotations (tools/aosp/rotation-cost-summary.mjs).
#
#   tools/aosp/rotation-cost.sh OUT [VARIANTS]
#
# Inside tools/remote/with-app.sh (VETRO_APP_URL). OUT: a directory outside
# the synced worktree. VARIANTS: default "off default watch".
set -u
out=${1:?usage: rotation-cost.sh OUT [VARIANTS]}
variants=${2:-off default watch}
tmp=${VETRO_RUN_TMP:-${TMPDIR:-/tmp}}
mkdir -p "$out"
fails=0
for v in $variants; do
  case $v in
    off) q='&rotate=0' ;;
    default) q='' ;;
    *) q="&rotate=$v" ;;
  esac
  node -e 'const f = require("fs"); const d = JSON.parse(f.readFileSync("tests/web/rotation-cost.json", "utf8")); d.query += process.argv[1]; f.writeFileSync(process.argv[2], JSON.stringify(d));' "$q" "$tmp/rotation-cost-$v.json"
  echo "rotation-cost: $v (query profile=light$q)"
  node tests/web/rotation-probe.mjs "$tmp/rotation-cost-$v.json" "$out/$v" > "$out/$v.log" 2>&1
  rc=$?
  [ "$rc" -eq 0 ] || { fails=$((fails + 1)); echo "rotation-cost: $v FAILED (exit $rc)"; tail -n 5 "$out/$v.log"; }
done
node tools/aosp/rotation-cost-summary.mjs "$out" $variants | tee "$out/summary.txt"
echo "rotation-cost: $fails variant(s) failed"
[ "$fails" -eq 0 ]
