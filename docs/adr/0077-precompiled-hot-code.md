# ADR 0077 — Precompiled hot code: the ready-made phone's hot regions shipped already translated

- Status: proposed (M4, 2026-12-04). Behind `?jitaot=1` / `?jitaot=URL`,
  off by default; nothing published. Measured: 35% fewer modules compiled,
  Settings faster on a first visit, the path as a whole and second visits
  within the spread; Chrome 154 did not reuse its code cache. Not worth
  publishing as it is (below). Follows ADR 0063 and 0064 (the JIT
  hint), 0068 (JIT code shared by the cores), 0049 (chaining through the
  shared table). Part 2 (typed function references for chaining): measured,
  not taken. Measurements below and in `docs/progress/M4.md`.

## Context

The slowest minutes for a visitor are the first ones after a ready-made
phone is restored: nothing is compiled. The JIT hint (ADR 0063, 0064) says
*which* regions to translate early; every region is still translated by
vetro-wasm, packed into a module of 16, compiled by V8 (`new
WebAssembly.Module`), compiled again lazily by Liftoff at its first call,
run as Liftoff code until V8 tiers it up to TurboFan on a background
thread. The page never used `WebAssembly.compileStreaming`, so Chrome's
WebAssembly code cache was never in play for JIT output.

### Where the first minutes go (measured before building)

Build VM (8 vCPUs), Chrome 154.0.8037.57 (V8 15.4.80.11) headless, WebGL2
on SwiftShader, the published 1-core `light` phone of image fc198d7 from
R2 (`?cpus=1&hotplug=0`), **offline** (`?net=offline`: no gateway, so ADR
0075's background burst is out), its published hint on (50,610 starts),
`tools/aosp/live-path.mjs --visit first --minutes 6 --webgl` from a fresh
profile, under `perf record -a -g -F 299` with `--perf-basic-prof` and
`--trace-wasm-compilation-times` (digest `tools/aosp/perf-chrome.mjs`:
native frames attributed to the nearest named frame, as in ADR 0062). One run; the shares, not the action
times (perf slows them), are the result:

| Share of the machine's Worker | whole visit (7.5 min) | 30–120 s after Start |
|---|---|---|
| TurboFan code: JIT regions | 35.9% | 21–38% |
| TurboFan code: vetro-wasm | 33.5% | 30–34% |
| Liftoff code: JIT regions (before tier-up) | 8.6% | 12–14% |
| V8's lazy compilation of regions (Liftoff, on the Worker) | 7.2% | 8–16% |
| our translation (`translate::*`, inclusive) | 4.8% | 4.4–6.4% |
| `JitEngine`: `new WebAssembly.Module`, instances, table | 2.2% | 2.0–5.1% |
| the interpreter (inclusive) | 8.5% | 8–10% |

V8's own numbers in that run: 10,007 region modules, 85,643 functions
compiled lazily by Liftoff in 13.4 s of pure compile time, 162 MB of
WebAssembly, 537 MB of Liftoff code; TurboFan's tier-up ran on Chrome's
thread pool (0.3 of a core, other cores of the 8-thread host). Compilation
never stops along the path: 700–1,400 modules more every 30 s while an
action runs.

So what a precompiled module can remove is ~23% of the Worker over the
visit and 26–41% in its first two minutes; of that, our translation and the
module creation (~7%) go away by themselves, the lazy compilation and the
Liftoff code (~16%) only if V8 takes TurboFan code from a cache.

## Decision (prototype)

**One module of hot regions, made by the phone maker, taken by the JIT
instead of translating.** A cache of translations, never a different
translation:

- `vetro_jit::aot` (new): `SysJit::aot_build(variants)` rebuilds every
  region the JIT holds from its key and signature (the words it was
  compiled from: a region is a function of `pc`, target and signature) for
  each `(yields, parallel)` asked, and emits ONE region module
  (`module_chained` with `Chaining::Shared`, no names: the code does not
  depend on where it is placed) with a custom section `vetro-aot`: format
  version, the **translator's fingerprint** (a hash of `vetro-jit`'s and
  `vetro-cpu`'s sources, `build.rs`), then per region its settings tag (the
  ADR 0068 tag: memory import, names, yields, parallel), `pc`, region
  parameters and words.
- `AotIndex::parse` refuses another translator's module whole.
  `SysJit::set_aot` gives it to a JIT (only with chaining through the shared
  table); `install` and `compile_pending` look a region up after the shared
  code of ADR 0068, by (tag, `pc`, parameters, words) — the words read from
  guest memory when the region becomes hot, exactly as for a region it
  compiles — and take it with `Engine::aot_part(first, count)`: parts of
  `batch` regions, one table chunk each, recorded as compiled code.
  Invalidation, watches, eviction and the budget treat it as such.
- The machine gives the index to every JIT it makes (core 0's, and every
  parallel core's through `Core`), so a module made with one core in turns
  is also taken by cores that come online later; the module itself goes to
  the parallel cores' engines over the ADR 0068 ports (`{ aot }` on
  `connect`).
- JS (`JitEngine.setAot`, `aot`): the module is instantiated once per block
  table; a part only names its functions. vetro-wasm ABI 24: import
  `vetro_jit.aot`, exports `vetro_jit_aot`, `vetro_jit_aot_build`; counters
  `aotParts`, `aotRegions` (and `published`, `adoptedModules`, `adopted`,
  which were not exported) at the end of `vetro_jit_stats`.
- The page: `?jitaot=1` fetches `snapshots/<key>.aot.wasm` next to the
  ready-made phone (`?jitaot=URL` a test file) with
  `WebAssembly.compileStreaming` as soon as the phone is known (during the
  download on a first visit), and gives it to the machine when it has
  arrived; it never blocks the start. `vetroState.stats.jitAot`.
- The maker: `?jitaotsave=1` saves `<key>.aot.wasm` next to every snapshot
  in OPFS (one core: the `one` variant; several: `turns` and `parallel`),
  and `tools/aosp/prebuilt-chrome.mjs --aot` writes it to `<out>` (with
  `--hint-only` too, for a phone already published).

## Chrome's code cache, measured

A probe page (`tools/wasm-cache-probe/run.mjs`) served modules of 60, 800 and 12,000 functions (37 kB,
0.5 MB, 7.5 MB) with `no-cache` + ETag (304 on revalidation) or
`max-age=3600`, compiled them with `compileStreaming` in a dedicated Worker
or on the page's thread, heated them past V8's tier-up (verified with
`%IsTurboFanFunction` in Node: 200 calls each), waited 11 s, closed Chrome
and opened the same profile twice more, with V8's compile trace on:

- Chrome 154 writes the cache only when TurboFan code passes the hard
  threshold (1 MB, `--wasm-caching-hard-threshold`) or after a quiet 2 s
  that a following compile event notices: the 0.5 MB module wrote nothing,
  the 7.5 MB one 26–34 MB in `Code Cache/wasm`, from a Worker as from the
  page; a `Response` from Cache Storage or built from bytes, nothing.
- **A later visit did not use it**: V8's trace shows all 12,000 functions
  compiled again by Liftoff on the second and third visits, the first calls
  as slow as on the first visit, with revalidation (304) and with
  `max-age` alike, Worker and page. Compiled flags: `--wasm-lazy-compilation`
  on, `--wasm-compilation-hints` off (Chrome 154's defaults, printed with
  `--print-flag-values`).
- **Desktop Chrome on macOS, the same result** (2026-12-04, Apple M2 Pro,
  Chrome 158.0.8127.108, the 7.5 MB module in a dedicated Worker, one
  persistent profile for visits 1–3 in a scratch directory, V8's compile
  trace): in a normal window and headless, served `no-cache` with 304 and
  served as GitHub Pages serves the site (`max-age=600`, ETag, 304), visit 1
  compiled the 12,000 functions with Liftoff then TurboFan and Chrome wrote
  32.6–33.3 MB in `Code Cache/wasm`; visits 2 and 3 compiled all 12,000
  again with Liftoff, their first calls as slow as visit 1's (215–262 ms
  against 223–257 ms). So the VM result was not headless mode, Linux,
  Chrome 154 or a lost profile (the probe always kept one profile across
  the three visits; the only differences from Pages are none for the
  `-pages` variant, which has its caching headers, and the origin:
  `http://127.0.0.1` instead of HTTPS). ADR 0063's 12 → 0.7 ms was not
  reproduced with V8's own trace; the trace, not a timing, is what says
  whether code was compiled.
- So the precompiled module gives no TurboFan code across visits here; its
  gain is the translation and module creation it skips, and the regions it
  makes available at once.

Chrome's compilation hints (ask for the optimizing tier ahead of time):
`--wasm-compilation-hints` is off by default in Chrome 154 (V8 15.4), so a
page cannot use them.

Fewer, larger modules alone (no precompiled code): the kernel boot in Node
26.4 with 16/64/256 regions per module: 1.38–1.41 / 1.35–1.37 / 1.35–1.37 s
(3 runs each), within the spread.

## Measured

### Kernel boot in Node (Mac)

`web/node/boot.mjs --jit` in Node 26.4 (V8 14.6), Apple M2 Pro, 5 rounds
interleaved; the module made by `--jit-aot-out` at the end of a boot
(6,522 regions, 12.8 MB, built in 115 ms), the hint by `--jit-hot-out`:

| | plain | hint | precompiled | both |
|---|---|---|---|---|
| run (s) | 1.42–1.54 | 1.24–1.29 | 1.26–1.29 | 1.09–1.12 |
| modules compiled | 870 | 633 | 19 | 37 |

Every run: 284,786,912 instructions and a byte-identical log.

### The user's path in Chrome

Build VM, Chrome 154 headless, WebGL2 on SwiftShader, the published 1-core
`light` phone of fc198d7 (`?cpus=1&hotplug=0`), **offline**, its published
hint on in every visit. The module: `prebuilt-chrome.mjs --hint-only --aot
--cpus=1 --query='hotplug=0&net=offline' --warm --settle=600` (restore,
settle, the warm-up, save): 45,063 region starts, **86,387,411 bytes**
(10.8 MB with gzip -6), built in the page in 6.8 s, served by the local app
server (`no-cache`, 304 on revalidation) as `?jitaot=/aot-test/phone.aot.wasm`.
Three rounds in the order base, aot, aot, base, base, aot; each a first visit
from a fresh Chrome profile, then the second visit on that profile
(`live-path.mjs --minutes 6 --webgl`); the five actions are the drawer,
Settings, Home, the app opened and Home 2, press to settled:

| | base: runs (median) | precompiled: runs (median) |
|---|---|---|
| first visit: the five actions (s) | 90.0/65.5/70.7 (70.7) | 64.0/66.4/70.0 (66.4) |
| of which Settings | 25.7/12.2/16.5 (16.5) | 11.9/11.6/11.8 (11.8) |
| install (s) | 36.7/21.9/20.9 (21.9) | 22.5/23.7/22.5 (22.5) |
| busy MIPS | 18.9/24.6/23.5 (23.5) | 24.4/24.0/25.5 (24.4) |
| JIT modules compiled | 16,235/18,032/16,115 | 10,623/11,094/10,583 |
| regions taken from the module | – | 44,993/54,906/44,245 |
| second visit: the five actions (s) | –/53.8/50.5 | 56.1/54.1/51.5 |
| second visit: JIT modules compiled | 11,128/12,398/11,382 | 7,760/7,673/7,873 |

(The first base round's second visit never opened the drawer: no sum.)

- The module is taken: 44–55 thousand regions a visit, 35% fewer modules
  compiled on first visits, 32–38% fewer on second ones.
- Settings on a first visit is faster in every run (11.6–11.9 s against
  12.2–25.7 s). The five actions' sum, the install, the busy MIPS and the
  second visits are within the spread: the round-by-round differences go
  both ways once the slow first base round is set aside.
- That is what the breakdown predicts without a reusable code cache: the
  module removes our translation and the module creation (~7% of the
  Worker), the lazy Liftoff compilation and the Liftoff code stay (V8
  compiles the precompiled regions lazily like any others), and a second
  visit compiles them all again.

## What stays guaranteed

- A region is taken only where this JIT would generate the same bytes:
  same translator (fingerprint), settings tag, key and words. Interpreter /
  JIT parity and the instruction count do not change (kernel boot above).
- `a_precompiled_module_is_taken_and_changes_nothing`
  (`crates/vetro-jit-native/tests/sys_parity.rs`): random programs
  (self-modifying code, faults, TLB maintenance) on a JIT given the module
  built from another run's regions: the same as the interpreter, 347
  regions taken, 2 modules compiled where the first run compiled 236; a
  module for the other `parallel` is never taken; the previous program's
  module (other words at the same addresses) changes nothing. With the
  words left out of the lookup the test no longer finishes (stale code).
- Unit tests: the manifest's round trip and refusals (`aot.rs`); the JS
  engine's parts, peers, reset and budget (`tests/web/unit.mjs`).

## How it composes with one phone for every core count (ADR 0074)

The phone is made with one core online in turns; visitors then run 1, 2 or
4 cores. The settings tag includes `yields` and `parallel`, so a module
made for one mode is not taken in another: the maker builds the `turns`
and `parallel` variants for a several-core machine (`?jitaotsave=1` with
`cpus > 1`), twice the size. The index is the machine's and every JIT gets
it, including cores brought online later, and the module reaches their
Workers on `connect`. A switch between turns and parallel forgets every
block (ADR 0074 Q5); precompiled regions are taken again after it, as
compiled ones would be re-translated. Limitation: a module built right
after a parallel stretch is empty (the switch forgot the blocks), like the
hint before ADR 0074's `keep_hot`.

## Part 2: typed function references for chaining (not taken)

Block chaining tail-calls through the shared table with
`return_call_indirect` (ADR 0049). Tried (commit 119db9c, reverted): the
block table typed `(ref null (func (param i32) (result i32)))`, created by
a one-table module, with `return_call_indirect` kept (V8 may skip the
signature check), or `table.get` + `return_call_ref`. `tools/guest-bench.mjs`
in Node 26.4, Apple M2 Pro, 5 rounds interleaved, MIPS:

| | funcref (now) | typed table, call_indirect | typed, call_ref |
|---|---|---|---|
| gzip | 891–946 | 921–940 | 878–895 |
| shell loop | 507–539 | 500–529 | 418–463 |
| FP awk | 729–750 | 737–758 | 664–674 |

Same instructions (`jitSteps` 5,003,205,605 in every run). A typed table is
within the spread; `call_ref` is 5–15% slower. Not measured in Chrome:
nothing in Node to keep.

## To make it the default

Not proposed. What it would take:

- Publish `<key>.aot.wasm` next to each ready-made phone: 86 MB (10.8 MB
  compressed) for the 1-core variant; the 4-core phone parked (ADR 0074)
  needs the `turns` and `parallel` variants, about twice that, and a new
  file whenever the translator changes (any change to `vetro-jit` or
  `vetro-cpu` changes the fingerprint and makes the published module
  unused).
- The maker step exists (`prebuilt-chrome.mjs --aot`); `upload-snapshot.sh`
  would publish the file like the `.jit`, and `?jitaot=1` would become the
  default in `web/app/main.mjs`.
- Before that, the part that would pay (~16% of the Worker: lazy Liftoff
  compilation and Liftoff code) needs V8 to keep TurboFan code across
  visits. Chrome 154 wrote its code cache and did not reuse it in our
  probe, and desktop Chrome 158 on macOS behaved the same (above). Until a
  Chrome reuses it, publishing the module does not pay. With reuse, a
  module of fewer, hotter regions (the ones that tiered up) would be
  smaller and worth publishing.

## Maintenance burden

2/5. One more source of regions next to the shared code, checked by the
same key; the fingerprint makes a stale module harmless. The format is
versioned.
