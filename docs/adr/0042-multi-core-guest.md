# ADR 0042 — Multi-core guest: deterministic cores in turns, parallel cores in Workers

- Status: accepted (M4, 2026-10-02); amended 2026-12-03 (guest time with
  the cores in parallel, the clock's cache line: see "Amendment"; then the
  review's fixes and a core Worker that dies: "Amendment, second part"). Carries out the three steps of ADR 0038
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
  behind one made before on another core), or once 256 of its steps are
  pending (corrected in the second part: the text said "or at the end of a
  stretch", which the code never did). The clock and each slot are on 128-byte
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

## Amendment (2026-12-03, second part): the review's fixes, a core Worker that dies

A review of the first part found these; each fix has a test that is red
without it (`crates/vetro-machine/src/machine/parallel.rs`, `machine.rs`,
`tests/web/litmus.mjs`).

- **The JIT's one-for-one steps get their share within 256 steps.** The
  regions add the steps before a counter read to the clock one for one; the
  waiting cores' share of them was added only once 256 *interpreter* steps
  were pending, so in a clock-reading loop it waited for the end of the
  core's whole run (guest time 1:1, then a jump of up to `(n-1)` times the
  run). Now a core flushes once `pending + unscaled` (steps not yet in the
  clock plus steps without their share) reaches 256; the clock stays
  monotonic (a flush only adds), and the waiting cores whose deadline the
  one-for-one steps reached are woken at that flush. A JIT run is still at
  most one slice (2^15 steps): within it the clock moves one for one.
  (The first part said "or at the end of a stretch": the code never did
  that, and does not need to with this bound.)
- **Core 0 waiting in WFI at the host is idle.** `wait` returns to the host
  every ~4 ms, at the end of the quantum, for the network or a device
  (`Later`, `Idle`), and gave its idle count back each time: for the share,
  core 0 counted as running all the time the host spent outside `run`, and a
  busy core 1 counted one for one. Core 0 now stays counted as waiting (with
  its `wait_until`) until it is woken, taken back, or returns `Blocked` (a
  disk waiting for the host: there time must not jump).
- **Core 0's quantum and the network's deadline in its own steps.** They are
  distances on the clock, and each of core 0's steps adds `cores / running`
  to it: converted like the JIT's budget (`core_steps`), so a quantum no
  longer overshoots by up to `cores / running`.
- **Far deadlines saturate.** `steps_for(c)` overflowed for a counter value
  beyond that of `u64::MAX` steps (a guest may set CNTP_CVAL to anything):
  a panic in debug, a loop without end in release (the host's thread hung),
  in every mode. It returns `u64::MAX` there; the JIT's budget is computed
  in 128 bits.
- **The last steps reach the clock** when a core powers off (CPU_OFF) or a
  run returns on a power-off or reset.

**A core Worker that dies after `ready`** (a trap or exception in its core,
an `error` or `messageerror` event, an exit without its report) froze the
machine silently: its slot stayed on, a core broadcasting a TLBI waited for
it forever (core 0 too, which then never returned to the page), core 0's
runs slowed to one step per 4 ms, and taking the cores back dropped its JIT
on core 0's thread (`JsModule::drop` on the wrong JS engine, where its
module indices are other modules). Decision: **the machine stops with a
clear error**, rather than going on in turns: the core stopped at an unknown
point, possibly inside a region with half its effects done or holding a lock
the cores share (the board, the JIT code registry), so resuming could
corrupt the guest silently. How:

- `core-worker.mjs` calls `vetro_core_fail` on a trap or exception (atomics
  only, safe after a trap): the core is marked lost (`Cores::lost`) and the
  cores are asked to stop, so no core waits for it (`wait_acks` gives up on
  a stop) and core 0's run returns.
- `Machine.run` (JS) then throws `core N stopped: …` (from
  `vetro_parallel_lost`, or from the Worker's `error` event, which also asks
  the cores to stop); it keeps throwing. The page shows it as the machine's
  error. `stopParallel` still takes the cores back; a JIT that its thread
  did not drop is leaked (`stop_parallel` forgets it), never dropped on
  another engine.
- `startParallel` gives up on a Worker that does not answer `ready` within
  `readyMs` (60 s): it is terminated and the cores are back in turns.
- Not covered: a core that dies holding the board's lock (core 0 then
  blocks at its next device access) or killed with no chance to run
  `vetro_core_fail` while core 0 waits for it in a TLBI.

Measured (build VM, 8 vCPUs, Node 22, the M3 guest kernel, `tools/smp-bench.mjs`;
origin/main 8532c71 against this change, interleaved, the VM shared under a
lock): guest seconds per wall second, one job (`pace1`) and as many jobs as
cores (`paceK`). Without host time between runs the averages do not change
(one core: sha256 6.6, shell loop 1.3; two cores: 4.7/4.4 and 1.18/1.17;
four: 5.1/4.6 and 1.10/1.06, within the noise): fixes 1 and 3 only change
when the share is added, not how much. With the host's thread out of `run`
for 4 ms after each quantum (`--host-ms 4`, as the page's loop does with its
own work), where core 0 waits at the host while another core works (fix 2),
two runs each, before → after:

| | shell loop, one job | shell loop, all jobs | sha256, one job |
|---|---|---|---|
| 2 cores | 0.90, 0.89 → 1.20, 1.18 | 0.66, 0.66 → 0.66, 0.88 | 0.93, 2.68 → 0.92, 0.91 |
| 4 cores | 0.78, 0.77 → 0.84, 1.14 | 0.55, 0.57 → 0.57, 0.57 | 2.51, 2.56 → 3.09, 3.10 |

The one-job rows depend on the core the guest puts the job on (on core 0,
the host's pauses stop it whatever the share; sha256 with two cores landed
there in three of four runs). The one-core pace of the same loop on this
host is 1.3: with core 0 waiting at the host, the guest's time with one
busy core now runs at 0.65-0.92 of that pace instead of 0.59-0.69.
