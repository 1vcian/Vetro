#!/bin/sh
# The first seconds after a restore with the screen-rotation source on (the
# default) and off (rotate=0), in one job (ADR 0081, "The default"): per
# round and variant, tools/aosp/first-action.sh with Settings opened 1 s
# after the phone shows (its standard instant) and the restored phone left alone (`none`, its
# "busy until"), the variants' order alternating per round; then
# tools/aosp/first-action-summary.mjs over the variants, and when the
# rotation source started in each visit.
#
#   tools/aosp/rotation-first.sh OUT [ROUNDS] [QUERY]
#
# Inside tools/remote/with-app.sh --threads (VETRO_APP_URL), a timing job.
# OUT: outside the synced worktree. QUERY: default "&profile=light&cpus=4"
# (first-action.sh's own default).
set -u
out=${1:?usage: rotation-first.sh OUT [ROUNDS] [QUERY]}
rounds=${2:-2}
query=${3:-&profile=light&cpus=4}
mkdir -p "$out"
fails=0
r=1
while [ "$r" -le "$rounds" ]; do
  if [ $((r % 2)) -eq 1 ]; then order='default off'; else order='off default'; fi
  for v in $order; do
    if [ "$v" = off ]; then q='&rotate=0'; else q=''; fi
    echo "rotation-first: round $r, $v"
    FIRST_QUERY="$query$q" FIRST_DELAYS=1 sh tools/aosp/first-action.sh "$out/$v-$r" 1 "settings none" --first-none 100 || fails=$((fails + 1))
  done
  r=$((r + 1))
done
node tools/aosp/first-action-summary.mjs "$out" | tee "$out/summary.txt"
# When the rotation source started (seconds after the phone showed, and why) and its first line.
node -e '
const fs = require("fs"), path = require("path");
for (const d of fs.readdirSync(process.argv[1]).sort()) for (const v of fs.statSync(path.join(process.argv[1], d)).isDirectory() ? fs.readdirSync(path.join(process.argv[1], d)).sort() : []) {
  const f = path.join(process.argv[1], d, v, "measurements-first.json");
  if (!fs.existsSync(f)) continue;
  const m = JSON.parse(fs.readFileSync(f, "utf8")).first ?? {};
  console.log(`${d}/${v}: rotation source started ${JSON.stringify(m.rotateStarted ?? null)}, first line ${JSON.stringify(m.rotateRunning ?? null)}, adb ready ${m.adbReady?.fromShownS ?? "-"} s`);
}' "$out" | tee "$out/rotation-start.txt"
echo "rotation-first: $fails variant run(s) failed"
[ "$fails" -eq 0 ]
