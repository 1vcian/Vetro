# ADR 0102 — Two cores on a 4-thread host: the renderer's 8 GiB data limit, and the guest speed fixed at 1 in parallel

- Status: accepted (M4, 2026-12-19, branch `smp/two-core-host-stall`).
  No change to vetro-wasm, to any interface in `docs/specs/` or to what the
  guest computes. Follows ADR 0042 (its 2026-12-06 amendment: one core below
  6 host threads), 0051 (the guest CPU speed), 0068 (JIT code shared by the
  cores), 0074 (the 4-core phone with cores parked) and 0094 (where the two
  sightings were written down).

## Context

On 2026-12-18 (CI runs 50342176885 and 50348108460, branches
`android-run/cihealth-*`), `tools/aosp/live-path.mjs` with `&cpus=2` on
GitHub's hosted runners (4 hardware threads, 16 GB) saw two things nobody
looked at: late in the run the page stopped answering every DevTools
evaluation, in every two-core job and never with one core; and a
single-threaded guest command took 2.9 times longer in wall time than with
one core, with four times the instructions counted. Many visitors have
4-thread machines.

The page already gives a 4-thread host one core (`autoCpus`, ADR 0042,
2026-12-06); two cores there come only from `?cpus=2`. But the 4-core phone
of ADR 0074 runs with cores parked on every multi-core page (2 online of 4
on 6–7 threads), so whatever goes wrong with parked cores also goes wrong
there.

## How it was measured

`tools/aosp/live-path.mjs` gained three measuring options (this branch):

- `--host-threads` (`tools/aosp/host-threads.mjs`): every 5 s, from Linux
  `/proc`, the CPU share of each of Chrome's threads (by process type and
  name), the host's busy share, available memory, each Chrome process's
  resident size, and for the renderer its memory mappings by permission,
  `VmData` and its limits; the page's main-thread lateness (a 100 ms timer)
  and each evaluation's round trip; Chrome's log (`first-chrome-stderr.txt`
  with `VETRO_CHROME_ARGS=--enable-logging=stderr`); crash events; and when
  the page stops answering for 30 s, a probe of its Workers and of where the
  main thread is (`hangs`).
- `--cpu-bench N`: after the path, a guest shell loop of N iterations (pure
  CPU, one thread), then two at once, each twice.

Runs: branches `android-run/twocore-1` to `-9` (nightly.yml's `live-path`
job, variants listed per push), CI runs 50465285725 (run 2), 50466984191
(3), 50470648443 (4), 50474170183 (5), 50477764343 (6), 50481266195 (7),
50484437288 (8), 50488558558 (9, the fix). Runners: Intel Xeon 6975P-C, 4
threads, 15 GiB, 2 GiB swap, `vm.max_map_count` 262144.

## What was found

### 1. The stall is the renderer crashing: Chrome's 8 GiB RLIMIT_DATA, reached by the JIT's wasm code

- The page stops answering at once, mid-run, and every thread of the
  renderer goes to 0% CPU (main thread, the machine's Worker, the core
  Workers); minutes later `Inspector.targetCrashed` (run 3, 5, 6, 7, 8).
  The hang probe: neither the main thread nor the machine's Worker answers
  a trivial eval or a `Debugger.pause` (run 5: 3 of 3 hangs). Not
  starvation: the host was 10–30% busy at the time.
- Chrome's log at the moment of the hang, in 7 of the 11 hangs whose log
  was kept (runs 5, 6, 8; the other 4 logged nothing at all, two of them
  measured at the limit below): `V8 process OOM (Make wasm code space
  executable; detail: region size: 20480 … 114688)`. In V8 (`src/wasm/wasm-code-manager.cc`,
  `TryAllocate`) every new code space is made read-write-executable whole
  as soon as it is reserved; this `mprotect` failed.
- The renderer's limits (`/proc/<pid>/limits`): `Max data size 8589934592`
  — Chrome's Linux sandbox sets RLIMIT_DATA to 8 GiB for renderers, and a
  private writable mapping past it fails with ENOMEM. `VmData` at each hang:
  8188–8192 MiB (run 7: 2 of 2; run 8: 2 of 2). With `--no-sandbox` (no
  limit) the same path goes to 8.2–8.6 GiB and nothing crashes (0 of 4,
  runs 7 and 8). Not the mapping count: 23 000–35 000 mappings at the hangs,
  and raising `vm.max_map_count` to 1 048 576 still crashed (run 6, 2 of 3).
- What fills it (run 8, renderer mappings by permission at the end or at
  the hang):

  | | one core | two cores (crash) |
  |---|---|---|
  | `VmData` | 5.1 GiB | 8.19 GiB |
  | wasm code (`rwxp`) | 0.96 GiB, 5 500 mappings | 2.6 GiB, 10 300–10 700 |
  | heaps and guest RAM (`rw-p`) | 4.1 GiB | 5.5 GiB |
  | modules compiled by core 0's engine (whole run) | 29 200 | 50 600 (run 8, no sandbox) |

- Why two cores compile twice as many modules: `Machine.startParallel`
  split the JIT's code budget (96 MiB, ADR 0041) by every core Worker plus
  core 0's engine — four engines for the 4-core phone — although with two
  cores online two of them are parked and compile nothing. Each running
  engine had 24 MiB: core 0's engine evicted 184 times (10 on one core),
  compiled 50 600 modules (29 200) and spent 29 s compiling (7 s). Each
  module is a code space of its own, made executable whole (its jump tables
  make even a small module cost tens of KiB), and an evicted module's code is
  freed only when its Worker's garbage collector runs; a Worker's JS heap
  is ~17 MB, so that is rare. The churn is what fills the 8 GiB.
- Rate before the fix, two cores, speed 1, the path plus the CPU bench (or
  the guest-side grep of 2026-12-18): **13 crashes in 22 runs** (runs 3–8:
  2/2, 0/3, 3/6, 4/6, 2/3, 2/2). No crash in 4 runs without the bench (run
  2), in 4 runs at speed 4, in 4 without the sandbox, or in any one-core run.

### 2. The 2.9x: the guest speed stays 1 with the cores in parallel

ADR 0051's automatic speed does not run in parallel (the machine refuses a
change there), and the page goes parallel right after the restore, so a
multi-core page runs at speed 1 for the whole session: 100 M instructions
per guest second per core. With guest time held to real time, one running
core can do at most ~100 MIPS however fast the host is; one core in turns
reaches speed 2–4 on the same runner. The clock counts each step of the
only running core `cores / running` = 4 times (ADR 0074), which is the
"four times the instructions". The CPU bench (wall seconds, 300 000
iterations; one thread twice, then two threads twice):

| | one thread | two threads | runs |
|---|---|---|---|
| one core, automatic speed | 34–38 | 63–87 | 3, 4 |
| one core, `&speed=1` | 95, 96 | 191–193 | 3 |
| two cores (speed 1) | 51–93 | 72–105 | 3, 4, 5 |
| two cores, `&speed=4` | 31–72 | 30–69 | 3, 4 |

One core at speed 1 runs exactly 100 MIPS (the cap), and two cores at
speed 1 are as slow for one thread; two cores at speed 4 match one core
for one thread and beat it for two (30–41 s against 63 s in run 4).
`?speed=N` itself was ignored on multi-core pages (applied after the cores
went parallel): it is now applied before (`web/app/worker.mjs`), which is
what made the `&speed=4` rows possible.

### 3. The page's main thread is not starved

Main-thread lateness (100 ms timer) over whole runs, until a crash:
p90 14–34 ms, at most 83–258 ms, the same with one and two cores; host
busy p90 0.45–0.61. The core Workers sleep when parked (≤1% each) and the
two running ones took 45–95% of a thread each during the bench. Nothing
in the page spins: the one spin left (`ParCore::wait_acks`, a no-op
`yield_now` on wasm) was never seen holding a thread.

## Decision

1. **The JIT's code budget is split by the engines that run**:
   `engineBudget(total, running)` (`web/node/jit-engine.mjs`),
   `Machine.startParallel({ running })`, and the page passes the cores it
   brings online (`cfg.onlineCores`) for the 4-core phone. Two cores online:
   48 MiB each instead of 24. The parked Workers' engines get the same share
   and use none of it while parked. With four cores online nothing changes.
2. **The automatic choice stays as it is** (`autoCpus`: one core below 6
   host threads). The crash was the JIT budget, not the thread count; two
   cores on a 4-thread host are slower than one for single-threaded work
   until finding 2 is fixed, so `?cpus=2` there stays a measurement option.
3. **Finding 2 is recorded, not fixed here.** A speed change in parallel
   needs either the cores stopped (`stopParallel` drops every core's JIT)
   or a stop-the-world change of the shared clock's rate in vetro-machine;
   both are their own unit, with the bench above as its measurement.

## Evidence for the fix

CI run 50488558558 (`android-run/twocore-9`), the same path and bench,
sandbox on:

| | crashes | `VmData` max | wasm code | modules (core 0) | compile (core 0) |
|---|---|---|---|---|---|
| two cores, before (runs 3–8) | 13 of 22 | 8.19 GiB at the crash | 2.6 GiB | 50 600 | 29 s |
| two cores, fix | **0 of 5** | 6.5–7.1 GiB | 1.6–1.9 GiB | 21 100–25 000 | 6–15 s |
| four cores online, fix (= before) | 0 of 1 | 6.2 GiB | 1.3 GiB | 24 400 | 9 s |
| one core | 0 of 1 | 5.1 GiB | 1.0 GiB | 28 900 | 12 s |

With a crash rate of 13/22 before, five clean runs in a row happen by
chance with probability ~1%. Test: `the JIT code budget is split by the
cores that run` (`tests/web/unit.mjs`).

## Consequences and limits

- The margin is 1–1.5 GiB under Chrome's limit, on a path of ~20 minutes.
  A longer session with sustained new code, or four running cores on an
  8-thread Linux host (each engine 24 MiB, unchanged: not measured beyond
  one run here), may still approach it. The next lever is the module count
  (each module a code space): larger batches, or freeing dropped modules'
  code sooner.
- Only Chrome on Linux has the 8 GiB RLIMIT_DATA; Chrome on Windows and
  macOS limits renderers differently and was not measured.
- `live-path.mjs --host-threads` and `--cpu-bench` stay for the next
  measurement; the nightly job does not use them by default.
