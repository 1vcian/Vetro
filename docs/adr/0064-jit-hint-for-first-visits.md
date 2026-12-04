# ADR 0064 — The JIT hint for first visits, published with the prebuilt snapshot

- Status: accepted (M10, 2026-12-02). The mechanism is in place and the
  makers produce the hint. Off by default at first (no gain beyond the
  spread on hosted runners); on by default since 2026-12-03 with image
  fc198d7, whose snapshots publish one (the build VM's 3 + 3 first visits:
  busy MIPS +10%, Settings -3.4 s, a ~290 KB file); `?jithint=0` turns it
  off.
  Follows ADR 0063.

## Context
ADR 0063 keeps the JIT's hot region starts (`Machine.jitHot()`, 9 bytes
each) as `<key>.jit` next to every snapshot the page saves in OPFS, and seeds
them after a restore: second visits got the five actions of the user's path
from 56.1 to 51.0 s (mean of 5 rounds). A first visit restores the published
prebuilt snapshot (ADR 0031), which carries no hint. The question was whether
a hint published next to it gives first visits the same start.

## What was built
- `web/node/prebuilt.mjs`: `prebuiltJitUrl` (`snapshots/<key>.jit` next to
  the snapshot), `fetchJitHint` (null on any error, 404, empty, more than
  `JIT_HINT_MAX` = 8 MiB declared or read, a length that is not a multiple
  of 9; never throws) and `jitHintForRestore` (the local hint first; for a
  prebuilt snapshot without one, the published hint, kept in OPFS so later
  restores do not ask again).
- The Worker fetches it while the snapshot downloads and seeds it at
  restore, only with `?jithint=1` (or `?jithint=URL`, a test file;
  `?jithot=0` still turns every hint off). `vetroState.stats.jitHint.from`
  says `local` or `prebuilt`.
- The makers write `<key>.jit` with the `.snap` and `.json`:
  `prebuilt-chrome.mjs` reads the one the page saved with the snapshot,
  `prebuilt-snapshot.mjs` takes `m.jitHot()` at the snapshot. The
  android-snapshot job attaches it to the prerelease. `upload-snapshot.sh`
  publishes it (if present) before the `.json`, `no-cache`, with the usual
  sha256 metadata; an older snapshot without it keeps working.
- For a snapshot already published: `prebuilt-chrome.mjs --hint-only`
  restores it in Chrome, runs settle and the warm-up (no compaction), saves,
  and writes `<key>.jit` and the published `<key>.json` as it is on R2;
  `VETRO_HINT_ONLY=1 upload-snapshot.sh <dir>/<key>.json` uploads only the
  `.jit`, after checking that R2's `.json` has the same sha256.
- The snapshot's key and format are unchanged: the hint is not part of
  either.
- `tools/aosp/live-summary.mjs brief`: one line per visit for comparisons.

## How it was measured
GitHub hosted runners (ubuntu-24.04, Chrome with WebGL2 on SwiftShader), run
46803177413 on branch `android-run/prebuilt-hint`: two jobs, each first
made the hint of the published light snapshot (key `1779b7ba…`) with
`prebuilt-chrome.mjs --hint-only --warm --settle=600` (about 7.5 min, 32.3
and 32.5 thousand region starts, 291–293 KB), served it locally, then ran
`live-path.mjs --visit first --minutes 6` from a fresh profile three times
with `?jithint=<local file>` and three times without, interleaved, the order
alternated per round and per job. The five actions are the drawer,
Settings, Home, the app opened and Home 2 (press to settled).

| Metric | no hint | hint |
|---|---|---|
| the five actions (s) | 30.0/31.3/26.2/23.2/32.7/30.3 (29.0) | 31.6/30.8/26.1/31.9/28.6/28.2 (29.5) |
| install (s) | 24.8/23.8/22.7/25.4/23.8/24.2 (24.1) | 24.8/24.6/22.3/25.0/24.0/23.6 (24.1) |
| busy MIPS | 49.4/49.8/53.6/55.4/54.3/52.6 (52.5) | 49.6/50.8/53.3/52.2/51.8/52.4 (51.7) |
| adb after Start (s) | 29.5/28.7/28.5/28.3/27.8/28.9 (28.6) | 28.7/27.7/28.1/28.9/29.9/28.9 (28.7) |
| JIT modules (thousands) | 12.8/14.2/12.8/12.7/12.8/12.8 (13.0) | 12.4/12.5/11.8/11.5/12.1/12.6 (12.1) |

Every hint visit seeded the hint (`from: prebuilt`). The hint compiles 7%
fewer modules; nothing the user sees moves: the actions' means differ by
0.5 s against a spread of 9 s, the round-by-round differences go both ways
(+1.6, −0.5, −0.1, +8.7, −4.1, −2.1 s), install, busy MIPS and adb are
equal. On the second visits of ADR 0063 the hint came from the visitor's
own longer session (43 thousand starts, the path itself) and the restore
started from that same state; here it comes from a restore and the warm-up,
and the first visit's own path heats its regions within seconds on a
hosted runner (busy MIPS ~52 against ~34 on the build VM).

## On the build VM (2026-12-03)
The slower machine ADR 0063 asked about: the build VM (GCP, 8 vCPUs, Chrome
with WebGL2 on SwiftShader, busy MIPS ~25 against ~52 on the runners), this
branch merged with main (bf846ca, vetro-wasm ABI 21). The hint of the
published light snapshot made there with `prebuilt-chrome.mjs --hint-only
--warm --settle=600` (7.3 min; 32,525 starts, 292,725 bytes, as on the
runners), served by the local app server; `live-path.mjs --visit first
--minutes 6 --webgl` from a fresh profile, 3 visits with
`?jithint=/jit-hint.jit` and 3 without, in the order hint-none, none-hint,
hint-none. Every hint visit seeded it (`from: prebuilt`).

| Metric (s unless noted) | no hint: runs (median) | hint: runs (median) |
|---|---|---|
| the five actions | 71.1/76.9/83.6 (76.9) | 73.1/78.3/73.4 (73.4) |
| of which Settings | 14.0/16.6/15.9 (15.9) | 12.5/11.4/12.7 (12.5) |
| install | 64.1/62.3/61.0 (62.3) | 61.2/60.8/57.8 (60.8) |
| busy MIPS | 21.8/24.5/24.8 (24.5) | 26.0/26.9/26.9 (26.9) |
| JIT modules | 14,162/13,853/14,051 | 12,419/12,810/12,687 |
| ready after Start | 36.3/27.3/22.4 | 22.3/22.3/22.3 |
| adb after Start | 56.3/39.7/34.1 | 34.0/33.4/33.4 |

On the slower machine the hint shows up, a little: every hint visit has
higher busy MIPS (+10% median), fewer modules (−10%), a faster Settings
(−3.4 s median, all three pairs) and a slightly faster install (−1.5 s,
all three pairs). The five actions' sum moves −3.5 s median, inside a
spread of 12.5 s, and the per-round differences go both ways (+2.0, +1.4,
−10.2 s): the drawer, Home and the app open do not change. Ready and adb
are not the hint's doing: the hint is seeded after the restore, and the one
no-hint visit without a slow start (round 3, 22.4 s) matches the hint
visits.

## Decision
Keep the mechanism and have the makers produce the hint (cheap, and the
files exist when a later measurement wants them), but do not fetch it by
default: a first visit asks R2 for nothing new. Turning it on is
`jitPrebuiltHint`'s default in `web/app/main.mjs` and an upload with
`VETRO_HINT_ONLY=1`.

## What remains
- ~~A measurement on a slower machine~~: done on the build VM (above), a
  small consistent gain in busy MIPS, Settings and install, none beyond
  the spread in the five actions' sum.
- Turning it on: `jitPrebuiltHint`'s default and one `VETRO_HINT_ONLY=1`
  upload per published snapshot (~290 KB each, owner's go-ahead).
- A hint from the maker's longer session (the full live path after the
  warm-up) instead of the warm-up alone.

## Amendment (2026-12-04): the hint with several cores (ADR 0074)

With the cores in parallel the page saved no hint (0 bytes): leaving
parallel mode to save changed core 0's JIT's mode, which forgot every
block, and a hint seeded at the restore was likewise forgotten when the
cores went parallel. Core 0's hot starts are now kept across the switch and
seeded again after it: measured, a 135–149 KB hint saved with the cores in
parallel and all of it seeded at the next restore. The ready-made phones
are made with cores 1–3 parked, so their hint is core 0's whole session.
