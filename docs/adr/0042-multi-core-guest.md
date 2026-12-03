# ADR 0042 — Multi-core guest: deterministic cores in turns, parallel cores in Workers

- Status: accepted (M4, 2026-10-02); amended 2026-12-03 (guest time with
  the cores in parallel, the clock's cache line: see "Amendment"), and again
  2026-12-03 (the core count in Chrome on 8 threads, cores in turns, the
  user's path from multi-core snapshots). Carries out the three steps of ADR 0038
  ("the recommendation for the big lever"). Extends ADR 0002 (threads), 0013,
  0024, 0036 (JIT), 0019 (record & replay), 0028 (Android in the browser).
  Measurements: `docs/progress/M4.md` (2026-10-02).

## Context
ADR 0038 measured QEMU on our Android image: 1.74x with 2 vCPUs and 2.76x with
4 under MTTCG, nothing with `-smp 2 thread=single`. The owner wants at least 4
cores in the browser, chosen automatically from the host, with record & replay
staying deterministic. The constraints are the project's: fidelity checked
against QEMU, determinism as the default, standard browser mechanisms
(WASM threads, SharedArrayBuffer, Atomics, Workers), measured costs.

## Decision

### Step 1 — threads build and isolation
- `tools/wasm-threads.sh` builds `vetro_wasm_threads.wasm` from the same
  sources: `+atomics,+bulk-memory,+mutable-globals`, `-Z build-std`
  (pinned nightly, ADR 0002), memory imported as a shared
  `WebAssembly.Memory` (32 MiB initial, 4 GiB maximum), TLS and stack exports
  for the core Workers. The ordinary build stays and is the default:
  `vetro_threads()` tells them apart.
- `web/node/vetro.mjs` creates the shared memory when the module imports
  one; JIT modules import a shared memory too (`MemoryImport::shared_max`).
  `TextDecoder` cannot read a SharedArrayBuffer view in Chrome: copies.
- Isolation: COOP/COEP from our server (`tools/web-serve.mjs`), and
  `coi-serviceworker` 0.1.7 (MIT, vendored unmodified) where the host cannot
  send headers (Pages). It registers only when the page asks for threads
  (`?threads=1` or `cpus` other than 1), so the default page is unchanged.
  Its scope is `app/` (it is served from `web/app/`), and Chrome refuses a
  Worker script that arrives without COEP under an isolated page: every
  Worker the app starts must have its script in `app/`. The core Workers
  start from `web/app/core-worker.mjs`, which only imports
  `../node/core-worker.mjs` (from `node/` directly they hung the machine on
  Pages: ERR_BLOCKED_BY_RESPONSE, coep-frame-resource-needs-coep-header).
- Cost of the threads build with one core: guest kernel boot, JIT in V8, Mac:
  1754 against 1746 ms (5 interleaved runs, noise). Android in Node on the VM:
  same instructions in every phase.

### Step 2 — the SMP machine, deterministic
- `MachineConfig::cpus` (1..=16). One core keeps every byte of today's
  machine: device tree, snapshot sections, configuration hash (the prebuilt
  snapshots keep their keys), record log.
- Platform: GICv3 with one redistributor per core (`Gic::with_cpus`, banked
  SGIs/PPIs, SPI routing by IROUTER, ICC_SGI1R_EL1 with target list, RS and
  IRM, GICR_TYPER Last), one generic timer per core, the device tree with
  `cpu@N`, phandles and QEMU's `cpu-map`. PSCI CPU_ON / AFFINITY_INFO /
  CPU_OFF with QEMU 10's return codes.
- Scheduling: the cores run in turns of `QUANTUM` = 2^16 clock steps on the
  machine's thread; the running core lives in `Machine` (CPU, interpreter,
  pending WFI), the others are parked and swapped in. The clock is the sum of
  every core's instructions; CNTPCT is `clock / n`, so guest time advances as
  with one core. WFE and YIELD end the turn (`SysEvent::Yield`; the JIT
  leaves them to the interpreter when `set_yields`), WFI skips to the end of
  the turn, `Idle` only when every core waits with no deadline. One MMU/TLB
  (TLBI broadcast is the same TLB) and one JIT cache shared by the cores.
- Snapshot: `SMP ` section, `TMRS`, the GIC's extra per-core state; record
  log `HEAD` with an optional core count; the CPU hash covers every core.
- Oracle: the guest kernel booted with 2 cores gives QEMU 10's
  `-smp 2 -accel tcg,thread=single` boot log (`qemu-boot-smp2.log`); the JIT
  gives the same instruction count and log as the interpreter (native and
  V8); the kselftest suite with `VETRO_KSELFTEST_CPUS=2` has QEMU's outcomes;
  record and replay with 2 cores are identical.

### Step 3 — parallel cores (opt-in)
- `Machine::start_parallel` hands cores 1..n to host threads (one Worker per
  core in the browser, `worker_threads` in Node; `web/node/core-worker.mjs`
  instantiates the module on the same memory with its own stack, TLS and
  `JitEngine`). Core 0 stays in `Machine::run`, which also serves inputs,
  devices and the network. `stop_parallel` brings the cores back into turns:
  snapshots and recordings are always taken deterministic.
- Shared state: guest RAM (`Ram` with a `&self` API, atomic code-watch
  bitmap, aligned accesses up to 8 bytes atomic), the board (devices, GIC,
  timers) behind one mutex (`BoardCell`, debug re-entrance check). Each core
  has a slot: cached IRQ line, kick counter, abort flag (also zeroes the JIT's
  run limit), sleep condvar, inbox of TLBI and code-watch requests with
  acknowledgements.
- Memory model: AArch64 is weaker than WASM's sequentially consistent atomics,
  so making the guest's ordering points atomic is enough. Interpreter steps
  end with a fence; the JIT (`set_parallel`) turns DMB/DSB/ISB into
  `atomic.fence`, LDAR/STLR into atomic accesses, exclusive loads add a fence,
  STXR is an `i64.atomic.rmw.cmpxchg` against the monitor's value (value
  compare, like QEMU), STXP of 16 bytes goes to the interpreter (under the
  board lock).
- TLB maintenance: TLBI of the Inner Shareable domain is broadcast and waited
  for (each core flushes at its next safe point); code watches likewise
  (`SysPhys::watch_ready`: a block is not translated while another core may
  still write the page directly).
- Time: one shared clock, each core adds its steps (atomic add, also inside
  JIT regions for CNTPCT reads: `time_ok` 2); when every core is idle the
  clock jumps to the next deadline, never past the host quantum of core 0.
- Replay is refused while the cores are parallel; the app stops them before
  recording, replaying or saving.
- Litmus tests (`crates/vetro-machine/tests/litmus.rs` on wasmtime,
  `tests/web/litmus.mjs` in V8): SB+dmbs, MP+dmbs, MP+rel+acq never show the
  forbidden outcome; the exclusive counter loses no increment. Each is red
  when its fence or the cmpxchg is removed.

### The web app
`autoCpus(navigator.hardwareConcurrency)` (rule changed 2026-12-03, see the
amendment: now 4 with at least 8 logical cores, 2 with at least 4, else 1;
originally): 4 with at least 6 logical cores, 2
with 3–5, 1 below. Selector 1/2/4/auto; **1 stays the default** until the
parallel mode is proven on Android. Without cross-origin isolation the app
falls back to 1. Record & replay forces one deterministic turn order (the
parallel cores are stopped). Devices are serviced by whichever core touches
them, under the board's lock; the accelerated graphics (ADR 0037, the
default since ADR 0047) call WebGL on the app's Worker, which a core Worker
cannot reach, so with `gpu=webgl` the cores stay in turns. (Superseded by
ADR 0069: the GPU is serviced by core 0 on the app's Worker, the other cores
leave it to it, and the cores run in parallel with `gpu=webgl` too.)

## Maintenance burden
- Step 1: 1/5 (a build script, a vendored file, the loader).
- Step 2: 3/5 (the multi-core GIC and timers; the turn scheduler; one more
  snapshot section). Checked by QEMU on every boot test.
- Step 3: 4/5. Concurrency bugs do not reproduce; the litmus tests and the
  parallel boot test are the only net. Kept opt-in for that reason.

## Consequences
- vetro-wasm exports for several cores (`docs/specs/wasm.md`); platform,
  snapshot, replay and JIT specs updated.
- `prebuilt-snapshot.mjs --cpus N [--parallel]`, `android-perf.mjs --cpus N
  [--parallel]`, `boot.mjs --cpus N [--parallel]`, `vetro-cli --smp=N`.
- Prebuilt snapshots exist per core count (the core count is part of the key).

## Amendment (2026-12-03): guest time and the clock with the cores in parallel

Measured with `tools/smp-bench.mjs` on hosted runners (the M3 guest kernel,
`CONFIG_NR_CPUS=2`, so a machine with four cores runs two; workflow
`smp-bench.yml`, runs 47026900359 before and 47026900407 after). Two causes,
two changes:

- **The clock's cache line.** Every interpreted instruction did an atomic
  add on the shared clock, and the stop flags, the horizon and the cores'
  slots shared cache lines with it: every core wrote the line every core
  reads on every step. Now an interpreter step adds nothing; its steps go to
  the clock at a timer or GIC register access (so a counter read is never
  behind one made before on another core), at the next flush after 256
  steps, or at the end of a stretch. The clock and each slot are on 128-byte
  lines of their own. Two jobs on two parallel cores with the interpreter:
  1.06–1.76x the work of one job in the same time before, 1.96–2.0x after.
- **Guest time at the pace of the running cores.** CNTPCT is the counter of
  `clock / cores` and the clock was the sum of the steps of the cores that
  run: with one busy core of four, guest time ran at a quarter of the
  one-core pace, and every timer, animation and timeout took four times the
  wall time. A running core now adds its steps times `cores / running`
  (cores on and not in WFI, at least one): with every core busy nothing
  changes; with one busy, time advances as on a one-core machine. Guest
  seconds per wall second, one shell loop, four cores (two of them on): 0.41
  and 1.01 before, 3.8 and 3.9 after (one core: 4.2). The cores in turns
  (deterministic) are unchanged; so are snapshots and replay.

### Android, and the automatic core count

Android's cold boot to the home screen in Node on hosted runners (4 host
threads; workflow `smp-android.yml`, `tools/aosp/prebuilt-snapshot.mjs`, wall
seconds to the home screen drawn):

| | 1 core | 2 cores in parallel | 4 cores in parallel |
|---|---|---|---|
| before the changes above (run 47043998202) | 1342, 1306, 1304 | 884, 994, 859 | 1304, 1885 (run 47021745820) |
| after (run 47043998568; 4 cores: 47037967888) | 1258, 1334, 1274 | 781, 896, 1013 | 1844, 2199 |
| after, V8's optimizing tier off (`--no-wasm-tier-up`) | 1635 | | 1346 |

The two changes are neutral here (boot is mostly busy cores); two cores
reach the home screen 1.3-1.7 times sooner than one, and four are slower
than one. With four, every core compiles its own JIT code (each engine about
290,000 modules on the way to the home screen, as many as one core alone)
and V8 optimizes all of it on background threads: the compile time per core
went from about 75 s with two cores to 250-300 s with four, and with the
optimizing tier off four cores were faster than with it. A guest core
therefore needs a host thread for itself and about one more for V8:
`autoCpus` gives half the logical cores, at most four. Sharing the JIT's
compiled code between the cores (one translation, instantiated per Worker)
is the next lever, not done.

## Amendment (2026-12-03): the core count in Chrome on 8 threads, and cores in turns

Measured on the build VM (8 host threads, 64 GB, no GPU: Chrome 154 headless
with WebGL2 on SwiftShader), image fc198d7, `gpu=webgl`, the JIT code shared
by the cores (ADR 0068) and the GPU on core 0's thread (ADR 0069); runs one
at a time, variants interleaved (`tools/aosp/prebuilt-chrome.mjs --probe`).
Cold boot, wall seconds from the page's start to the home screen detected:

| | 1 core | 2 cores in parallel | 4 cores in parallel | 2 cores in turns |
|---|---|---|---|---|
| to the home screen (s) | 1709, 1679 | 1097, 1003, 993 | 800, 816 | 1504, 1432 |
| guest seconds at the home screen | 463, 466 | 245, 241, 239 | 186, 183 | 248, 245 |
| Settings, `am start -W` TotalTime right after (s) | 15.2, 18.8 | 5.7, 6.9, 6.8 | 6.9, 4.7 | 5.5, 6.0 |

On this host 4 cores reach the home screen 2.1 times sooner than 1 and 1.28
times sooner than 2: with the JIT's code shared, four cores no longer lose
to two (the 4-thread runners of the first amendment did). `autoCpus` (half
the logical cores, at most four) stands.

Cores in turns (one thread, the build without threads: what a page without
cross-origin isolation, or a recording, runs; measured with a
measurement-only switch on branch `smp/core-count`, commit 263b87a, not on
main) boot 13% sooner than one core (Android's boot has parallel work and
two guest cores schedule it better), but after a restore each guest core
gets half of one thread. The same user path (`tools/aosp/live-path.mjs`:
taps, the app drawer, Settings, a catalog app installed and opened, Home),
Settings stopped and Home pressed first so both start alike, two runs each:

| from a snapshot of | 1 core | 2 cores in turns |
|---|---|---|
| guest seconds per wall second over the path | 0.33, 0.32 | 0.14, 0.14 |
| MIPS over the path | 33.0, 32.3 | 27.9, 27.0 |
| catalog app installed (s) | 37.6, 37.7 | 58.8, 71.8 |
| catalog app opened (s) | 21.7, 20.7 | 41.7, 43.3 |
| Settings from `am start` (s) | 71.6, 72.2 | 128.3, 41.2 |
| path length (wall s) | 571, 591 | 856, 816 |

So a two-core snapshot run in turns is about half as fast for what a user
does after the restore. Pages that cannot run the cores in parallel keep
starting one core (`chosenCpus` unchanged) and need one-core snapshots;
two-core snapshots are an addition for isolated pages, not a replacement.

The user's path from the ready-made snapshots, cores in parallel (same VM
and Chrome, the `light` profile restored from its snapshot for 1, 2 and 4
cores, served locally; 1 core with its JIT hint, 2 and 4 without;
`live-path.mjs` with Home pressed first: the app drawer, Settings, Home, a
catalog app opened, Home; two runs each, interleaved;
`docs/progress/M4.md`, 2026-12-03): the five actions took 76-118 s with
1 core, 46-49 s with 2 and 36-42 s with 4 (Settings 15.5-59.1 s, 11.0-11.9 s,
7.8-8.5 s). The 2-core and 4-core `light` snapshots and the 2-core
`phone-light` one are published on R2 next to the 1-core ones.
