# ADR 0104 — The renderer's memory over an hour: parked cores are posted no JIT modules

- Status: accepted (M4, 2026-12-19, branch `jit/renderer-memory`). Follows
  ADR 0102 (the 8 GiB data limit of Chrome's renderer on Linux), 0068 (JIT
  code shared by the cores), 0074 (the 4-core phone with cores parked) and
  0041 (the code budget and eviction). No change to vetro-wasm, to
  vetro-machine or to any interface in `docs/specs/`.

## Context

ADR 0102 took two-core runs on a 4-thread host from 13 crashes in 22 to 0 in
5 on a path of about twenty minutes, with the renderer's `VmData` at
6.5-7.1 GiB, 1-1.5 GiB under Chrome's `RLIMIT_DATA` of 8 GiB. Nobody had
looked at a longer session. A visitor who keeps the phone open for an hour
is an ordinary visitor.

## How it was measured

On GitHub's hosted runners (Linux, 4 threads, 16 GB; the only place without
the build VM), `tools/aosp/live-path.mjs` gained:

- `--loop`: after the path, until `--minutes`, cycles of ordinary use: the
  app drawer and Home, Settings and Home, the catalog app opened (every third
  cycle force-stopped first: a cold start) and Home, every sixth cycle a
  second catalog app (flowit) uninstalled, installed again and opened, then a
  minute idle with two taps. One entry per cycle (`cycles`).
- `--gc-at-end`: VmData, a collection asked of the page's heaps through
  DevTools, VmData again (a measurement only).
- With `--host-threads`, every 5 s the renderer's private writable
  anonymous mappings by kind (`host-threads.mjs`): `code` (rwxp, V8's wasm
  and JS code spaces), `rw>=256M` (the wasm memory: guest RAM and
  vetro-wasm's heap), `rw16-256M`, `rw1-16M`, `rw<1M`; the largest mappings;
  and every minute V8's JS heaps per isolate (`Runtime.getHeapUsage`). The
  page's renderer is the largest one (Chrome keeps spare renderers of
  ~0.8 GiB each, with 512 MiB of `code` reserved and nothing in it).
- The JIT engines' own counters (`JitEngine.memory()`, in
  `vetroState.stats.jitMemory`, core 0's engine then each core Worker's from
  its pongs): modules live and the bytes they count, adopted modules and
  their whole size, modules released (dropped or reset) and how many of them
  V8 has collected (a `FinalizationRegistry`), modules received from the
  other engines and still held, and how many of those were collected.
- `tools/aosp/live-summary.mjs <json> memory`: the curve every 10 minutes,
  the slope over the last 30 minutes, the engines at the end and the cycles'
  action times (first half, second half).

80 minutes per job, `--webgl`, the prebuilt snapshot, Chrome with its
sandbox. Runs: `android-run/jitmem-1` (CI run 50501857791), `-2`
(50506807021), `-3` (see below).

## Baseline and stop criterion (written before any change)

Baseline, run 50501857791 (VmData of the page's renderer, MiB):

| minutes | one core | two cores (2 of 4 online), a | b | four cores online |
|---|---|---|---|---|
| 0 | 3363 | 3392 | 3297 | 3218 |
| 10 | 4777 | 6244 | 5873 | 5633 |
| 20 | 5184 | 6409 | 6358 | 5215 |
| 30 | 5493 | 8018 | 7323 | 5617 |
| 40 | 5463 | crashed at 34 min | crashed at 37.5 min | 5730 |
| 60 | 5502 | | | 6086 |
| 80 | 5464 | | | 6192 |
| max | 5670 | 8191 | 8191 | 6210 |
| slope, last 30 min | -2.1 MiB/min | | | -4.1 MiB/min |

Two cores crashed again in run 50506807021 (19.9 and 41.3 min): **4 crashes
in 4 runs**, each with `VmData` at 8191 MiB, `Inspector.targetCrashed`, the
page silent for good. One core and four cores level off.

Target (the owner's proposal, kept): after 60 minutes on two cores the
renderer's `VmData` shows no upward trend over the last 30 minutes (slope
within ±5 MiB/min, the noise of one core) and its maximum is at least 2 GiB
under 8 GiB (≤ 6144 MiB); one core no worse than the baseline; the live
path's action times no worse than the baseline's on the same push. Stop when
that holds in at least two runs and the speed figures agree.

## What each GiB is

Two cores, run 50501857791 job a, at 30 minutes (8018 MiB, 4 minutes before
the crash), against one core at 80 minutes (5464 MiB):

| kind | two cores, 30 min | one core, 80 min | what it is |
|---|---|---|---|
| wasm memory (`rw>=256M`) | 2681 | 3173 | one mapping: guest RAM and vetro-wasm's heap (`stats.memory`); grows to a high-water mark and stays |
| code (`rwxp`) | 2499 | 814 | V8's code spaces; 512 MiB of it is reserved by every renderer, idle ones included; the rest is wasm code, live and dead |
| `rw1-16M` | 2192 | 879 | allocator memory (1-16 MiB mappings, ~1100 of them): grows with the number of wasm modules alive at once and does not go down after they are freed |
| `rw16-256M` | 616 | 580 | V8's heap reservations, the allocator's larger spans |
| `rw<1M` | 29 | 17 | |
| JS heaps (all isolates) | 35 | 46 | |

The JIT's own budget (bytes of live modules it counts) was 89 MiB and its
counters showed few modules released but not collected on the running
engines (core 0: 0-1400; with two cores 1-3 % of those released). The
growth was elsewhere: the two parked cores' engines never answered a single
ping (their counters stayed null for the whole run), and every 16-20
minutes, when the page saved a snapshot and the core Workers were stopped and
started again, `code` fell at once (2428 → 639 MiB at 18 min in job a):
what held that code was the core Workers, not the collector.

## Cause

A parked core's Worker never returns to its event loop. `ParCore::run`
(vetro-machine), for a core that is off and not core 0, waits for a
`CPU_ON` 20 ms at a time and `continue`s: `vetro_core_run` does not return,
so the Worker's `await turn()` never runs and no message to it is read. ADR
0068 connected every pair of engines, parked ones included, and every module
a running core compiled was posted to them. A posted `WebAssembly.Module`
keeps its code alive until the receiver drops it; unread, it stays in the
port's queue until the Worker ends. With two cores online the two running
engines published about 44 000 modules in the first 30 minutes (job a:
27 800 received by core 1 from core 0, 15 850 compiled by core 1); each
parked Worker kept all of them. Four cores online have no parked core, and one core has no
core Workers: neither grows.

## Decision

The JIT engines of parked cores are connected to nobody: `startParallel`
connects only the engines of the cores that run (`sharePairs(engines,
running)`, `web/node/vetro.mjs`; `running` is what ADR 0102 already passes,
the cores the page brings online). A core brought online later than the
start compiles its own code until the next start (each save restarts the
cores). `?jittune=peers-all` restores the old pairs for measurements;
`?jittune=adopt-whole` (an adopted module counts whole once its publisher
drops it) stays a measurement knob, not adopted (below).

Not changed: the parked core's wait in vetro-machine. Returning from it to
the Worker's event loop would also let the parked Workers answer pings and
run V8's tasks; it is a change to the cores' run loop, outside this unit,
and with nothing posted to them nothing piles up there.

## Evidence

Run 50506807021 (with `--jit-count`, which names core 0's regions only, so
no core adopted another's modules in it: the sharing itself was off on both
sides of the comparison):

| two cores | crashes | VmData max | at 60 min | at 80 min | slope, last 30 min | code at 80 | `rw1-16M` at 80 |
|---|---|---|---|---|---|---|---|
| before (a, b) | 2 of 2 (41.3, 19.9 min) | 8191 | | | | | |
| parked posted nothing (a) | 0 | 6150 | 5726 | 5972 | -0.8 MiB/min | 1142 | 1215 |
| parked posted nothing (b) | 0 | 6031 | 5618 | 5707 | +2.3 MiB/min | 985 | 1135 |
| and adopt-whole | 0 | 6113 | 5599 | 6019 | +3.1 MiB/min | 1286 | 1127 |

Action times (medians over the cycles, second half; before = the crashed
runs' cycles up to the crash): drawer 1.5 / 1.3 s against 1.5-1.2 s,
Settings 6.6 / 5.7 s against 7.3-5.7 s, warm app 4.5 / 4.3 s against
5.5 s, cold app 5.4 / 4.8 s against 11.8-5.2 s; flowit installed in
9.7-16.9 s against 10.7-14.3 s. No worse.

Run 50515743995, the same without `--jit-count` (the cores adopt each
other's modules: core 1 adopted 1 900-3 400, core 0 ~100-600), the same
push for both sides:

| two cores | crash | VmData max | at 30 | at 60 | at 80 min | slope, last 30 min | code at 80 | `rw1-16M` at 80 |
|---|---|---|---|---|---|---|---|---|
| before (a) | no | 7410 | 6154 | 7039 | 6505 | +3.1 MiB/min | 1187 | 1640 |
| before (b) | at 35.0 min | 8191 | 8191 | | | | | |
| parked posted nothing (a) | no | 6504 | 5172 | 5563 | 6366 | +22.6 MiB/min | 1328 | 1123 |
| parked posted nothing (b) | no | 6108 | 5298 | 5757 | 5776 | +1.6 MiB/min | 989 | 1139 |
| and adopt-whole | no | 5984 | 5612 | 5657 | 5647 | -0.5 MiB/min | 856 | 1078 |
| one core (unchanged) | no | 5598 | 5446 | 5397 | 5420 | +0.7 MiB/min | 875 | 945 |

The one run that survived without the fix still climbed (`rw1-16M` 1.0 →
1.6 GiB, max 7.4 GiB, 0.8 GiB under the limit); with the fix `rw1-16M`
stays at 1.1 GiB and what moves is `code`, a sawtooth of 0.6-1.3 GiB as
dead modules wait for a collection (job a's last sample is on a tooth:
+22.6 MiB/min over 30 minutes, 5563 → 6366 between 60 and 80 minutes and
5868 three minutes later).

The live path's figures, same push (before a / b against fixed a / b):
Settings opened 11.8 / 13.9 s against 14.6 / 9.9 s, the app opened 10.4 /
8.3 s against 7.3 / 5.7 s, minesweeper installed 15.8 / 11.0 s against
10.9 / 9.5 s, install MIPS 562 / 497 against 516 / 439, JIT compile
51 s (83 min, a) against 46 / 59 s; the cycles' medians (second half)
Settings 6.6 / 5.7 s against 6.0 / 5.9 s, warm app 5.5 / 4.7 s against
3.7 / 3.8 s, cold app 5.6 / 6.2 s against 4.3 / 4.3 s. Within the runners'
spread, if anything faster. `adopt-whole` (one run): the lowest maximum,
but the slowest figures of the push (install 16.5 s, 350 MIPS, compile
76 s): one run on one runner proves neither, and it is not taken.

Run 50525249021 (`android-run/jitmem-4`), the fix as the default on the
branch's own commit (e7bf117, no knob), 80 minutes, no `--jit-count`:

| | VmData max | at 30 | at 60 | at 80 min | slope, last 30 min |
|---|---|---|---|---|---|
| two cores, a | 6206 | 5916 | 6007 | 5888 | -1.7 MiB/min |
| two cores, b | 5948 | 5703 | 5522 | 5859 | +2.8 MiB/min |
| two cores, c | 6075 | 5452 | 5693 | 5784 | 0.0 MiB/min |
| two cores, d | 6022 | 5691 | 5505 | 5936 | +4.5 MiB/min |
| four cores online | 6269 | 5487 | 5694 | 6047 | +4.3 MiB/min |
| one core | 5599 | 5423 | 5557 | 5512 | -0.4 MiB/min |

Path figures (a-d): drawer 2.8 / 1.6 / 1.5 / 2.2 s, Settings 14.8 / 12.3 /
10.9 / 15.5 s, the app 11.3 / 8.0 / 6.3 / 8.4 s, installed in 13.4 / 10.3 /
8.9 / 12.6 s at 578 / 451 / 438 / 545 MIPS, JIT compile 42-68 s over 83
minutes: the same range as the runs before the fix.

## Result against the target

- **Crashes, two cores, 80 minutes: 0 in 10 runs with the fix (runs
  50506807021, 50515743995, 50525249021), against 5 in 6 without it**
  (runs 50501857791, 50506807021, 50515743995; the one that lived peaked at
  7.4 GiB). With 5/6 before, ten clean runs in a row by chance is below
  one in a million.
- **Flat**: the slope over the last 30 minutes is between -1.7 and +4.5
  MiB/min in 9 of the 10, +22.6 in one whose last sample sits on a tooth of
  the code sawtooth; nothing climbs the way the `rw1-16M` part did.
- **2 GiB under the limit: 7 of 10.** The maximum was 5948-6113 MiB in
  seven runs, 6150, 6206 and 6504 MiB in three (1.69-2.0 GiB under).
  The excess is the `code` sawtooth: modules core 0 dropped wait for its
  Worker's collector, 0.6-1.3 GiB of `code` from one minute to the next
  (the `FinalizationRegistry` counters: up to ~6 000 modules released and
  not yet collected on core 0). That is the next lever (fewer, larger
  modules; or a smaller budget for core 0 with the cores in parallel); it
  costs speed to pull and was not pulled here.
- One core and four cores online: unchanged (max 5.6 and 6.3 GiB, flat).


Test: `only the JIT engines of the cores that run share modules; a parked
core is posted nothing (ADR 0104)` (`tests/web/unit.mjs`, red with every
pair connected); `a JIT engine counts what it holds and what it let go`
(the counters and `adoptWhole`).

## What is not known

- Chrome on Windows and macOS: no `RLIMIT_DATA` of 8 GiB there, other
  limits; not measured (not on the owner's Mac: a renderer of 6 GiB would
  take it down).
- Hosts with more threads: on 6-7 threads the page itself chooses two cores
  online of four (ADR 0042), exactly the case that crashed; on 8 and more
  four cores run and nothing is parked. Measured only on 4-thread runners
  with `?cpus=`.
- The `rw1-16M` part (0.9-1.2 GiB without parked cores, 2.2 GiB with them)
  is inferred to be the allocator's memory for modules' metadata from how it
  moves; not attributed by a heap profile.
- Sessions longer than 80 minutes; the wasm memory's high-water mark grows
  in steps (2247 → 3173 MiB on one core over 30 minutes) and is bounded by
  4 GiB.

## Amendment (2026-12-20): what the wasm memory's growth was

ADR 0107 read this ADR's run 50525249021 (the live path's 5 s timeline of
`stats.memory`): the wasm memory's growth in these 80-minute sessions (2247
to 2684-3066 MiB) came in steps at the starts of the deferred saves ("app
installed": 237 and 1085 s in the one-core job, 251 and 1053 s in two-a),
from the reservation `vetro_snapshot_bg_begin` makes (the disk's written
clusters copied, the GPU's contents twice), kept as the module's high-water
mark; not from the disk, whose written clusters stayed under 100 MiB.
