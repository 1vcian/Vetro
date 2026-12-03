# ADR 0063 — The JIT's compilation cost on the user's path in Chrome

- Status: accepted (M10, 2026-12-01). Background compilation (ADR 0038)
  re-measured in Chrome: no gain beyond the spread; removed on 2026-12-02
  (`?jitbg=1` and its code).
  The JIT's hot region starts kept next to a saved snapshot and seeded at
  restore: taken, on by default (`?jithot=0` turns it off). Wasm code
  caching for the JIT's modules: not available in Chrome for modules a page
  makes itself (measured). Follows ADR 0038, 0041 and 0062.

## Context
ADR 0062 found the machine's Worker 93–100% busy in Chrome on the user's
path, with about 6% of it in V8's lazy compilation of the JIT's regions on
their first call, 1.5% in `new WebAssembly.Module`, and 2–8% in Liftoff code
before TurboFan tiers it up. Every visit compiles 12.5–16.6 thousand modules
(120–160 MB of WebAssembly), the second visit too: a restore starts with an
empty JIT, and every block is interpreted 256 times (`JIT_THRESHOLD`) before
it is translated. The question was whether the compilation can be moved off
the machine's thread, made smaller, or reused across a restore.

## How it was measured
Build VM (8 vCPUs), Chrome 154 headless, the app served from the branch on
port 8080 (the published prebuilt snapshot from R2 allows that origin),
`tools/aosp/live-path.mjs` (`--minutes 6`): a first visit (fresh profile:
download and restore of the prebuilt snapshot, adb, the drawer, Settings,
Home, Minesweeper installed from the catalog and opened, Home) and a second
visit with the same profile (restore of the visitor's own "app installed"
snapshot, the same path; the app is already installed). The metrics are the
actions' times and a guest-bound one: "busy MIPS", the guest instructions per
wall second over the 5 s samples where the JIT ran more than half of the
instructions (the others are idle time the clock skips). Guest-visible
execution was checked separately (below).

## 1. Background compilation (ADR 0038, `?jitbg=1`): not taken
The variants compiled in the same build, the order alternated per round
(5+5, first and second visits). One fix went in first: the compiler Worker
created a 2^18-entry scratch table for every module it warmed (1.8 ms each in
V8, more than compiling a small module); it now keeps one.

| Metric (s) | sync | `?jitbg=1` |
|---|---|---|
| first visit: busy MIPS | 34.6/34.4/32.2/35.6/34.9 (34.3) | 33.9/34.9/35.6/34.1/34.2 (34.5) |
| first visit: drawer + Settings + Home + app open + Home 2 | 52.1/53.2/61.4/53.6/47.5 (53.5) | 50.2/49.3/48.3/52.5/52.0 (50.4) |
| first visit: install | 44.2/42.1/43.6/41.9/43.2 (43.0) | 44.6/42.1/42.1/45.0/44.0 (43.6) |
| second visit: busy MIPS | 26.2/26.2/30.4/27.6/27.8 (27.6) | 27.3/27.7/29.1/26.3/28.2 (27.7) |
| second visit: the five actions | 50.1/54.8/52.9/51.7/51.9 (52.3) | 51.2/50.4/50.1/53.3/49.1 (50.8) |
| second visit: app open | 8.7/10.3/10.1/8.7/9.1 (9.4) | 9.2/10.4/10.9/9.8/9.3 (9.9) |

The Worker took the compilation (12.7 thousand modules, about 16 s of its
time; 0.7 s of instantiation left on the machine's thread instead of 5 s of
`new WebAssembly.Module`), but the busy MIPS did not move: the regions wait
in the interpreter while their module is in the Worker (the interpreted share
of busy steps went from 4.8% to 6.1%), which costs what the compilation
saved. The means of the actions are 3% better, inside the spread. It stays
behind the flag, as ADR 0038 left it.

## 2. Wasm code caching: not available for the JIT's modules
V8 caches TurboFan code for modules of 128 kB or more compiled with
`WebAssembly.compileStreaming`, keyed by the response's URL. A probe in
Chrome 154 (a 1.3 MB module of 400 functions, heated until tiered up, Chrome
restarted on the same profile, the first call of every function timed): from
an HTTP response, 12 ms before and 0.7 ms after (cached TurboFan code); from
a `Response` put into Cache Storage and read with `caches.match`, and from
the same served by a Service Worker, 12 ms every time (no code cache). The
JIT's modules are made by the page, so they could only be cached by a server
round trip; and `WebAssembly.Module` can no longer be stored in IndexedDB.
Not pursued.

## 3. The hot region starts, seeded at restore: taken
What a restore loses is not only the compiled code but the knowledge of
which code is hot: the first minutes interpret each hot block 256 times,
then compile it. The JIT now hands that knowledge out and takes it back:

- `SysJit::hot_starts` lists the lookup keys (`pc`, region parameters) of
  the region starts compiled and still alive (the keys of `Cache::compiled`;
  the regions' inner entries are left out: seeded, each would become a region
  start of its own). `SysJit::seed_hot` puts each key one entry short of the
  threshold, so its next lookup translates it.
- vetro-wasm ABI 20: `vetro_jit_hot` (9 bytes per key) and `vetro_jit_seed`;
  `Machine.jitHot()` / `jitSeed(bytes)`.
- The page's Worker writes the list to `<key>.jit` next to the snapshot in
  OPFS whenever it saves one (`SnapshotStore.saveJitHot`, removed with the
  snapshot), and seeds it right after a restore. About 43 thousand keys
  (390 KB) after the first visit's path.
- It is a hint, not state: not part of the snapshot format nor of its key
  (the published prebuilt snapshots are unchanged and carry no hint); a
  missing, stale or foreign file only changes *when* code is compiled. A
  seeded region is translated from the guest's memory at its first entry,
  exactly as one that reached the threshold.

Measured on second visits from one shared state: per round, one first visit
with the hint, its Chrome profile copied, then each variant's second visit
from an identical copy (the order rotated). This removes the largest
confound of the earlier runs: which snapshot the first visit saved (a save at
guest time ~1300 s or ~1400 s gives adb 15 s or 7.5 s after ready, for any
variant). Seconds, 5 rounds, round by round:

| Metric | sync (no hint) | hint | hint + `?jitbg=1` |
|---|---|---|---|
| adb after ready | 9.3/8.7/8.7/17.8/11.9 | 8.3/8.1/8.3/16.4/11.9 | 7.5/7.9/7.3/16.4/10.5 |
| Settings shown | 20.3/19.6/22.3/37.2/37.8 | 18.3/17.1/19.6/36.0/37.9 | 18.0/13.1/18.5/36.6/36.6 |
| Home | 13.5/15.3/13.1/13.4/14.1 (13.9) | 10.8/10.8/11.2/14.0/11.8 (11.7) | 10.5/13.4/11.1/14.6/14.0 (12.7) |
| app open | 9.4/8.1/9.4/9.5/8.7 (9.0) | 7.8/7.3/7.8/8.3/9.2 (8.1) | 7.8/8.0/7.1/7.2/8.3 (7.7) |
| Home 2 | 4.4/4.4/4.5/5.3/4.2 (4.6) | 3.9/3.8/4.3/4.2/3.9 (4.0) | 4.3/3.8/3.8/4.0/3.9 (3.9) |
| the five actions | 50.6/48.7/50.8/65.4/64.7 (56.1) | 43.2/41.4/45.3/62.4/62.8 (51.0) | 41.9/40.2/43.2/62.5/62.9 (50.1) |
| busy MIPS | 27.5/27.2/26.4/27.3/32.7 (28.2) | 32.0/30.6/30.8/29.8/29.7 (30.6) | 30.6/30.4/31.5/32.8/30.3 (31.1) |
| modules compiled (thousands) | 9.8/9.9/9.8/10.6/9.5 | 8.4/8.3/8.4/9.0/8.3 | 8.2/8.3/8.2/8.7/8.2 |

With the hint the five actions are faster in every round (−7.4, −7.3, −5.5,
−3.0, −1.9 s; in the three rounds from the fast state 41.4–45.3 s against
48.7–50.8 s, −13%), the app opens faster in 4 of 5 rounds (−10% on average),
Home 2 in all five, and the busy MIPS rise by 9% (all five above every sync
value except the sync outlier of round 5). Fewer modules are compiled (8.4 against
9.9 thousand): the seeded regions are compiled at once, in full batches,
instead of piecemeal while their blocks cross the threshold. Adding
`?jitbg=1` is within the spread of the hint alone and keeps the counters
timing-dependent; it is not taken.

The first visit has no hint (the prebuilt snapshot carries none) and only
writes it: in an earlier interleaved run (5+5, not from a shared state) the
first visit with the hint was within the spread of the one without (the five
actions 52.3 against 50.0 s, install 42.6 against 41.6 s, busy MIPS 34.6
against 35.9, every pair overlapping).

## What stays guaranteed
The guest-visible execution does not change: the JIT's contract (ADR 0013)
holds for every region whenever it is compiled, and seeding only moves the
moment a key answers `Translate` instead of `Cold`, which the parity suites
already cover with thresholds of 0, 1 and 2 (translated at the first entry).
- Guest kernel boot in Node, `web/node/boot.mjs --jit --jit-hot-in` with the
  hint of a previous boot: the same 284 786 912 instructions and a
  byte-identical log as without it (2 runs each; 1.32–1.43 s against
  1.63–1.65 s).
- `seeded_keys_are_hot_at_their_first_lookup` (vetro-jit): a seeded key
  translates at its first lookup, also when it was counting in the cold
  front or in the map; other keys still wait for the threshold. Red if the
  seed leaves the key in the front or sets it more than one short.
- Web unit test: the hint is stored next to its snapshot and removed with it.
- The hint is host knowledge: record & replay (ADR 0019) are unaffected
  (events are placed by instruction count), and a hint from another build or
  guest only costs compilations of code that is not hot.

## Consequences
- vetro-wasm ABI 20 (`vetro_jit_hot`, `vetro_jit_seed`), `docs/specs/wasm.md`;
  `SysJit::hot_starts`/`seed_hot` and `SysJitDyn`, `docs/specs/jit.md`.
- OPFS: `vetro-snapshots/<key>.jit` next to each saved snapshot.
- `?jithot=0` turns the hint off (measurements). `?jitbg=1` was kept at
  first; on 2026-12-02 background compilation was deleted (its Worker,
  `Engine::ready` and the import `vetro_jit.ready`, vetro-wasm ABI 21): two
  Chrome measurements without gain did not pay for its code.

## What remains
- The first visit: a hint published with the prebuilt snapshot (made by
  `tools/aosp/prebuilt-chrome.mjs` after its path) would give first visits
  the same start; it needs a new published file next to the snapshot (its key
  unchanged).
  Built and measured in ADR 0064: no gain beyond the spread on hosted
  runners, off by default (`?jithint=1`).
- The hint lists every region alive at the save (about 43 thousand); keeping
  only those entered recently (the eviction marks of ADR 0041) would compile
  less right after the restore.
- Liftoff before tier-up and lazy compilation remain on the machine's thread
  for every module; only fewer modules reduce them.
