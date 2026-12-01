# ADR 0062 — Where the time goes in Chrome on the user's path

- Status: accepted as a record (M10, 2026-12-01). The profile is the
  result; the one change tried for it (a warm-up Worker) was measured and is
  not taken: its code is in the history (e8e445a, reverted by 3a57ae2).
  Follows ADR 0038 (background JIT compilation), 0057, 0059, 0060 and 0061
  (all measured in Node 22).

## Context
ADRs 0056–0061 measured the JIT and the interpreter in Node 22
(`tools/aosp/android-perf.mjs`). Users run Chrome, and ADR 0061 found that
V8 in Chrome behaves differently from Node 22's V8 12 (tail calls for every
chain). The question was where the time goes in Chrome on the path a visitor
takes: the prebuilt snapshot downloaded and restored, adb ready, a catalog
app installed and opened, taps, the WebView page, and whether a
Chrome-specific cost (the page's main thread, `postMessage` copies, the
WebGL executor, `Atomics.wait`, WebAssembly compilation and tiering, the
collector) is worth fixing.

## How it was measured
Build VM (8 vCPUs, no GPU), Chrome 154 headless started as the tests start
it (`--disable-gpu`); the page still got WebGL2 (Chrome's SwiftShader) and
ran the default `gpu=webgl` path, the app served from the
checkout on port 8080, the prebuilt snapshot from R2.
`tools/aosp/live-path.mjs --visit first` (fresh profile: download, restore,
adb, three home taps, the app drawer, Settings, Home, Minesweeper installed
from the catalog and opened, Home, idle taps) under
`perf record -a -g -F 299`, with Chrome started with
`VETRO_CHROME_ARGS="--no-sandbox --js-flags=--perf-basic-prof"` (new in
`tests/web/chrome.mjs`): V8 writes `/tmp/perf-<pid>.map` for its JS and
WebAssembly code, so every sample of JIT code is named (`-liftoff` or
`-turbofan` tells the tier); Chrome's own binary is stripped, so its samples
are attributed through the nearest named frame of the call chain.

## Where the time goes (one run, 390 s, base ab44a14)
CPU by thread (perf samples outside the idle loop, 299 Hz):

| Thread | CPU s | Share |
|---|---|---|
| the machine's Worker | 267 | 67% |
| the renderer's thread pool (V8's background TurboFan tier-up of the JIT's modules, the collector's helpers) | 72 | 18% |
| the snapshot saver Worker (ADR 0046, the "app installed" snapshot) | 9 | 2.2% |
| the page's main thread | 10.5 | 2.6% |
| GPU process (Chrome's SwiftShader for the WebGL executor, 187 frames) | ~8 | 2% |
| browser process, IO threads, the test's Node | ~10 | 2.5% |

The machine's Worker is 93–100% busy in every 10 s window of every action
(the drawer, Settings, the install, the app's opening): the guest is
CPU-bound on that one thread, and nothing else in Chrome comes close. The
main thread (frames, stats, the canvas), `postMessage`, the WebGL executor
and the collector are each a few percent of a core on other threads; none of
them delays the Worker on an 8-core host.

The Worker itself:

| What | Share of the Worker |
|---|---|
| WebAssembly at TurboFan tier (vetro-wasm and the JIT's modules) | 72% |
| WebAssembly at Liftoff tier (mostly JIT regions not yet tiered up) | 8% |
| Chrome's binary (V8's runtime and builtins), of which: | 13.5% |
| — under the dispatcher (`wasm-function[1]`): lazy compilation of regions on their first call | 6.0% |
| — under `JitEngine.compile` (`new WebAssembly.Module`: decoding, validation) | 1.5% |
| — elsewhere (JS glue, snapshot hashing, the download) | 6% |
| kernel (page faults while restoring, the download) | 4.5% |

The 6% under the dispatcher was identified with a run where Chrome had
`--no-liftoff`: lazy compilation is then done by TurboFan, and the same
bucket grew to 30.5% of the Worker. V8 compiles WebAssembly lazily
(`--wasm-lazy-compilation`, on in Chrome 154 and in Node 22):
`new WebAssembly.Module` only validates, and each region is compiled by
Liftoff on the machine's thread the first time the dispatcher calls it.
The JIT made 16 642 modules (163 MB of WebAssembly) in this run.

The rest of the Worker's profile is the one ADRs 0059–0061 measured in
Node (`Cache::lookup` 5.7%, `Machine::run_cpu` 5.2%, `SysJit::run` 3.5%,
`Ram::read` 2.9%, the interpreter): not Chrome-specific.

Single-run probes with V8 flags (not something a page can set, only to size
the costs): `--wasm-tiering-budget=1000000` cut Liftoff from 8% to 2.1% of
the Worker but doubled the thread pool's tier-up work, with no faster
actions; `--no-liftoff` made the actions slower (lazy TurboFan compilation
on the Worker).

## The visitor's wait for adb
`tests/web/android-chrome.mjs` (prebuilt run) on base: the first start
from the published prebuilt snapshot is ready 19.3 s after the page opens,
adb 61.6 s after it. Of the 42 s in between, the page's adb setup took
33 s: `wake` 27.4 s (`svc`, `settings`, `input` and `wm`, each a process of
the guest) and `graphics` 5.5 s. The setup's mark in the guest (aec071c)
did not skip it: the published prebuilt snapshot was saved on 2026-10-02,
before the mark existed. The second start (from the visitor's own snapshot,
which has the mark) skips it: adb 8.0 s after the page opened, 3.5 s after
ready.

The prebuilt snapshots the owner republished on 2026-12-01 at 14:37 UTC
(same keys, made by `tools/aosp/prebuilt-chrome.mjs`, whose page runs the
setup and sets the mark before the final save) carry the mark: in the A/B
below adb is ready 8.5–9.5 s after the machine (15 s in one outlier),
against 35–42 s before. `tests/web/android-chrome.mjs` (prebuilt run) with
the republished snapshot, main and this branch, both exit 0: ready 18.0 /
18.1 s after the page opened, adb 27.0 / 27.0 s (setup skipped; 61.6 s with
the old snapshot), the test APK installed and opened in 51.4 / 51.7 s
(58.8 s before), taps after the second start 603 / 589 ms, the WebView page
drawn 111.5 / 117.7 s after its install started. Nothing more is needed in
the page. The Node tool
(`tools/aosp/prebuilt-snapshot.mjs`, SwiftShader path) ran the same
commands but never set the mark; it now takes the list from
`adbSetupCommands` (web/node/android.mjs), shared with the page's Worker,
sets `debug.vetro.setup` to its `setupMark` and checks it with `getprop`
(unit test: the page's and the tool's lists are the same).

## What was tried: a warm-up Worker (not taken)
The lazy compilation on the machine's thread looked like the one
Chrome-side cost a page can move. ADR 0038's background compilation does
move it, but leaves regions interpreted while their module is in the Worker
and makes the JIT's counters timing-dependent. The variant tried here kept
the synchronous JIT exactly (the module compiled and instantiated on the
machine's thread, ready at once) and also posted each module to a Worker
(`web/node/jit-compiler.mjs`, a `{ warm: module }` message) that
instantiated it against a scratch memory and called every region once, so
that V8 compiles them there into the NativeModule both threads share. The
guest's execution cannot change (the kernel boot in Node with
`--jit-warm`: same 284 786 912 instructions and log; 5 interleaved runs on
the Mac, 1.49–1.56 s → 1.38–1.44 s).

Chrome, interleaved, live-path first visits (`?jitwarm=1` against the same
build without it), 4 rounds with the republished snapshot (a first round
straddled the republication and was dropped); seconds:

| Metric | base | warm-up Worker |
|---|---|---|
| ready after Start | 29.0/18.5/23.9/19.3 (22.7) | 18.5/18.6/19.5/18.5 (18.8) |
| adb ready after Start | 38.5/27.0/39.0/28.2 (33.2) | 28.1/27.5/28.2/27.0 (27.7) |
| adb after ready | 9.5/8.5/15.0/8.9 (10.5) | 9.5/8.9/8.7/8.5 (8.9) |
| app drawer done | 1.8/1.1/1.0/2.0 (1.5) | 1.2/2.6/2.6/1.9 (2.1) |
| Settings shown | 27.5/9.6/11.9/12.7 (15.4) | 27.8/13.2/11.5/14.4 (16.7) |
| Home (key) | 9.6/9.0/17.2/21.0 (14.2) | 10.7/12.2/19.5/23.5 (16.5) |
| Minesweeper install | 42.2/42.1/46.8/43.4 (43.6) | 46.9/42.6/44.0/46.5 (45.0) |
| Minesweeper open | 15.5/12.3/13.2/13.7 (13.7) | 13.2/13.5/12.5/13.6 (13.2) |
| Home (key) 2 | 6.9/7.0/6.8/6.6 (6.8) | 5.1/7.0/5.2/7.2 (6.1) |

The base's slower "ready" and "adb" means come from two runs with a slow
download or restore (before any JIT code runs): the warm-up cannot affect
them. Every guest-bound metric is within the spread, the install and
Settings slightly worse on average. A profile of a warm-up run says why:
the bucket under the dispatcher was still 4.9% of the Worker (6.0% and 4.7%
in two base runs), with the warm-up Worker busy 14 s. A region is almost
always called right after its module is made (the JIT compiles a block
because it is about to run), so the machine's thread reaches it before the
Worker does and compiles it itself. Reverted.

## Decision
- No Chrome-specific change is taken: on the user's path Chrome spends its
  time where Node does, in the machine's Worker running the guest
  (the JIT's code and vetro-wasm at TurboFan tier, 72%). The main thread,
  frame transfers, the WebGL executor, the collector and the other workers
  are not on the critical path.
- The visitor's wait for adb after a prebuilt restore was the largest
  user-visible Chrome-path cost found (33 of 42 s); the republished
  snapshots remove it. The Node prebuilt tool now sets the mark too.
- `VETRO_CHROME_ARGS` stays in `tests/web/chrome.mjs` for future profiles.

## What remains
- Lazy compilation (about 5% of the Worker) and Liftoff code (2–8%) can
  only move off the machine's thread by compiling a module before its
  regions are needed, i.e. ADR 0038's background mode with its interpreter
  wait; a page cannot set V8's tiering flags.
- The JIT made 12.5–16.6 thousand modules (120–160 MB) per visit; fewer,
  larger compilations or reusing modules across a restore (code caching of
  the snapshot's hot regions) would cut both compilation costs.
- The rest is the JIT itself (`Cache::lookup`, `run_cpu`, the interpreter on
  cold code), as in ADRs 0059–0061.
