# ADR 0042 — Multi-core guest: deterministic cores in turns, parallel cores in Workers

- Status: accepted (M4, 2026-10-02); amended 2026-12-03 (guest time with
  the cores in parallel, the clock's cache line: see "Amendment"; the
  review's fixes and a core Worker that dies: "Amendment, second part"), and again
  2026-12-03 (the core count in Chrome on 8 threads, cores in turns, the
  user's path from multi-core snapshots), and 2026-12-04 (one 4-core
  Android machine with cores parked, the clock in turns: ADR 0074), and
  2026-12-04 (embedded phones isolated with Document-Isolation-Policy, the
  service worker no longer unmodified: ADR 0076), and 2026-12-06 (`auto`
  runs one core below 6 host threads: "Amendment (2026-12-06)"). Carries out the three steps of ADR 0038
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
  `coi-serviceworker` 0.1.7 (MIT, vendored; unmodified until ADR 0076, which
  adds Document-Isolation-Policy for pages loaded in a frame) where the host cannot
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
`autoCpus(navigator.hardwareConcurrency)` (rule changed 2026-12-06, see the
last amendment: now 4 with at least 8 logical cores, 2 with 6 or 7, else 1;
2026-12-03: 4 from 8, 2 from 4; originally): 4 with at least 6 logical cores, 2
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

## Amendment (2026-12-04): one 4-core Android machine, cores parked with CPU hotplug (ADR 0074)

- **The Android machine always has 4 cores**, whatever the host; the page
  brings online as many as it runs in parallel (`cpus`, default `auto`)
  after adb connects and leaves the others parked with Linux CPU hotplug
  (PSCI CPU_OFF), one where the page is not isolated. `cpus=auto` is the
  form's default. The core count is no longer a choice of the snapshot key
  for Android ("Prebuilt snapshots exist per core count" above no longer
  holds for it).
- **Guest time in turns is shared by the cores that are on**: `clock /
  cores` above counted every core, off ones included; with one core on of
  four, guest time ran at a quarter of the one-core pace. CPU_ON and
  CPU_OFF re-base the clock as a change of speed does (ADR 0051); with every
  core on nothing changes. In parallel the rule of the first amendment
  holds (all cores, steps scaled by `cores / running`); a switch between
  the two re-bases the clock so the counter neither jumps nor goes back.
- **Core 0's JIT across switches**: the hot region starts are kept and
  seeded again after the mode change (the hint was empty after any
  parallel stretch), and back in turns its abort flag is a fresh one (it
  stayed raised: no JIT in turns after the first parallel stretch).

## Amendment (2026-12-04, second part): the other cores wait for the host at the horizon

- **What froze the phone.** With the cores in parallel only core 0 was
  paced to the real clock: the page's loop rests while the guest is ahead
  of it (`AHEAD_MS`), and core 0 runs only inside `Machine::run`. Cores
  1..n added their instructions to the shared clock with no limit; the
  horizon (the end of the host's quantum) capped only the all-idle time
  jumps. On a host whose cores run faster than the guest speed (speed 1 is
  100 million instructions per second per core; the JIT on an Apple M-series
  core is faster), busy cores (an app install: dex2oat, `pm`) pushed guest
  time ahead of the real clock; core 0 stayed out of the guest waiting for
  the real clock to catch up, and the cores that needed core 0 (the
  acknowledgement of a broadcast TLBI, a guest IPI) spun without moving the
  clock. adb, the screen and the stats stopped; once the real clock caught
  up, core 0 ran a quantum and the busy cores pushed time further ahead
  (a phone on the Mac: 297 s, then 1366 s ahead). The old real 2-core
  machine has the same flaw, less often (one other core can push time
  ahead); the hotplug of ADR 0074 is not involved. Measurements in
  `docs/progress/M4.md`: on the build VM with `?pace=0.1`, before the fix
  the install froze in 2 of 4 runs with the 4-core phone (2 and 4 cores
  online) and the old 2-core machine froze in 1 of 2; after it, 12 of 12
  installs (5 with 4 cores, 5 with 2, one with 1, one on the old machine).
- **The rule.** A core other than 0 that reaches the horizon waits for the
  host's next quantum (`Cores::set_horizon` wakes it, without a kick: a kick
  would end the JIT runs of the cores that are still running); its stretches
  are cut at the horizon like core 0's. It wakes for requests (a TLBI to
  apply), a kick, a stop, and looks again every 20 ms. Guest time therefore
  never runs more than a quantum past the host, in parallel as in turns
  (ADR 0039), and when the host is away (resting for the real clock, waiting
  for a disk block, saving) the whole guest waits, as in turns. A held core
  does not count as waiting in WFI (the all-idle jumps stop at the horizon
  anyway). Test: `parallel::tests::other_cores_wait_for_the_host_at_the_horizon`.
- **The cost, measured** (build VM, pace 1, the published 4-core phone,
  origin/main 1d6ee81 against it with the fix): the five actions of the
  user path (drawer, Settings, Home, the catalog install, opening the app)
  with 2 cores online, three interleaved runs each: 73.2 s on average
  (71.8–75.4) before, 82.7 s (78.8–86.5) after, +13%; the install itself
  about the same (27–32 s). A cold boot with 4 cores, one run each: before,
  the boot finished at about 790 s (guest time 180 s); after, still in
  system_server at 840 s (guest time 140 s at 790 s). Cores 1..n now stop at
  every host quantum (3 ms of wall time or a million clock steps, reached
  after about 250 thousand steps of each core with four running) and wait
  whenever core 0 is out of `Machine::run`: the page's slice bookkeeping
  (frames, adb, stats), its real-time rest and, above all, a wait for a disk
  block (`Stop::Blocked`, frequent in a cold boot). The fix ships as it is:
  the phone with 2 or 4 cores and the fix is still faster than with one,
  and it does not freeze.
- **Follow-up (the cost):** each with its own proof that the lead over the
  host stays bounded: (1) a bounded slack past the horizon (10–20 ms of
  guest time) before a core waits; (2) the horizon set per page slice
  (12 ms) instead of per quantum; (3) the other cores go on, up to that
  slack, while core 0 waits for a disk block.
- **`?pace=`**, a measurement knob: guest seconds per real second (default
  1). Below 1 a slow host is paced like a fast one, which reproduced the
  freeze on the build VM.

## Amendment (2026-12-05): the cost of the horizon, measured, and the slack past it

- **Where the waiting goes** (build VM, branch `smp/horizon-slack`, host-time
  counters of the horizon waits by what core 0's thread was doing): on the
  user path cores 1..n waited 20–31% of their time during the actions with
  2 cores and 6–29% with 4, almost all of it while core 0 was executing guest
  code (2 cores: 71 of 80 s; 4 cores: 57 of 76 s), not in WFI (2–3 s), not
  servicing devices (under 1 s), little in TLBI acknowledgements (1–6 s) or
  disk waits (5 s); in a 4-core cold boot 13.9% (68% of it while core 0
  executed, 28% while it waited for a disk block). Core 0 runs a stretch of
  up to 32K steps planned as its share of the quantum and checks the
  horizon only between stretches; on the page it is the slow core (it takes
  the interrupts and the device exits), and the others wait for it.
- **Variants** (one build, 2 cores, pace 1, interleaved, two runs each; the
  five actions of the user path and the held share): today's rule 81.6 s,
  22%; core 0 kicked out of its stretch when another core reaches the
  horizon 72.7 s, 6.5%; a fixed 10 ms slack 70.5 s, 0%; both 72.9 s. The
  kick added nothing to the slack and was dropped.
- **A fixed slack starves core 0 under real-time pacing.** With
  `pace=0.1`, 4 cores, Flowit, interleaved (job 00049), today's rule
  installed in 27.2, 27.2, 26.2, 28.2, 26.3 s; the 10 ms slack in 28.1, 28.2,
  32.2, 70.3 and 281.0 s. In the slow run the guest was not frozen (its
  clock moved at exactly the pace), but the page's loop rested nearly all
  the time with the guest 5–14 ms ahead of the clock, core 0 ran 0.18 s in
  20 s, and every horizon wait of the others fell in the page's rest: when
  guest time is limited by the real clock (pace 0.1 on the VM, pace 1 on a
  host faster than the guest speed), the other cores spent the slack past
  each of core 0's short quanta, the guest got ahead, core 0 rested, and
  core 0, which carries adb, starved: the install's transfer crawled for
  minutes and an adb shell timed out. The original freeze, bounded.
- **A bounded rule, tested and not adopted.** The page set the slack before
  every quantum to no more than the guest's lag behind the real clock,
  `min(10 ms, max(0, -ahead))`, the full 10 ms without real-time pacing.
  Native tests held (the lead past the quantum within slack + 2 slices, red
  with an unbounded slack; with a host paced to a simulated real clock core
  0 ran 0.50 of the instructions with no slack and with the rule, 0.002 with
  the fixed 10 ms slack). The safety job on the VM (00057: 4 cores,
  `pace=0.1`, Flowit, 10 installs with the rule and 3 with today's rule,
  interleaved; pass = every install within 1.3 times today's median and
  core 0's share of wall time inside `Machine::run` during the transfer not
  below today's lowest) failed: no stall and every install within the time
  limit (29.1–31.2 s against 28.2–29.2 s), but core 0's share was 0.74–0.83
  against 0.82–0.83, below today's lowest in 9 of 10 runs: the rule still
  takes some of core 0's time. As agreed beforehand, this was the last
  variant: **today's rule stays** (cores 1..n wait at the horizon itself),
  with its cost (2 cores: 81.6 s against 73.2 s before the fix on the user
  path). The code of the variants and of the measurement is on branch
  `smp/horizon-slack` (commits 8c87c63 to 8b01916), not merged.

## Amendment (2026-12-06): one core below 6 host threads

- **Measured** on GitHub's 4-thread hosted runners (headless Chrome, WebGL
  drawn by SwiftShader, the same commit, `tools/aosp/live-path.mjs`, two
  runs each; nightly run 47601300546): the automatic choice of the
  2026-12-03 rule (2 guest cores on 4 host threads) against `&cpus=1`:

  | Step | 2 cores | 1 core |
  |---|---|---|
  | App drawer | 2.2, 2.4 s | 1.1, 1.1 s |
  | Settings | 12.5, 13.5 s | 8.9, 8.7 s |
  | Home key | 6.6, 7.2 s | 3.5, 4.0 s |
  | Minesweeper installed | 26.4, 27.5 s | 17.7, 16.7 s |
  | Minesweeper opened | 11.0, 17.0 s | 5.7, 6.3 s |
  | Warm start | 5.2, 6.8 s | 3.5, 4.1 s |
  | Cold start | 6.8, 8.0 s | 4.0, 4.6 s |
  | Late adb reads (`top -b -d 10 -n 2`) | timed out at 120 s (4 of 4) | 3.0-3.4 s |

  Two cores lost to one at every step. On the 8-thread build VM 4 cores
  work well (2026-12-06: first visit, install, second visit).
- **Rule** (`autoCpus`, now in `web/app/launch.mjs`): 8 or more host
  threads → 4 cores; 6 or 7 → 2; fewer than 6 → 1. A guest core needs a host
  thread of its own, and the page, the graphics and the browser need about
  two more: 8 → 4 is the proven case with two threads to spare, 6 → 2 keeps
  the same margin, 4 → 2 has none. `?cpus=N` still overrides it.
  `web/app/isolation.js` registers the isolation service worker for `auto`
  only from 6 threads, so a 4-thread host with `auto` runs exactly the
  measured `cpus=1` path (not isolated, no reload). Unit-tested for 1 to 16
  threads, the isolation decision against `autoCpus` for each.
- **Limits**: the runners draw WebGL in software, which takes host threads
  of its own; a real 4-thread laptop with a GPU is not measured and might
  do better with two cores. No 6- or 7-thread host was measured: that row
  is reasoned from the margin, not measured. The 2026-12-04 horizon rule
  (cores 1..n wait for core 0) is the same in both runs; whether an
  operation gains from more cores at all is the subject of the next study
  (branch `smp/cores-per-operation`).
