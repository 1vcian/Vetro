# ADR 0103 — The guest CPU speed with the cores in parallel: a brief pause of the cores, the same rule

- Status: accepted (M4, 2026-12-19, branch `smp/speed-in-parallel`);
  amended the same evening after the first merge into dev (see
  "Amendment (2026-12-19, evening)").
  Follows ADR 0051 (the guest CPU speed), 0042 (the clock of several
  cores and its amendments), 0074 (the 4-core phone with cores parked) and
  0102 (section 2: the speed fixed at 1 in parallel). Interfaces:
  `docs/specs/platform.md` ("Timer"), `docs/specs/wasm.md`
  (`vetro_speed_set`).

## Context

The machine's time is its instruction count; ADR 0051 made the number of
instructions in a nominal step a setting (`speed` k), and the page raises
it by itself when the host runs more than 100 M instructions per second.
That adjustment never ran with the cores in parallel: the machine refused a
change of speed there (`Machine::set_speed`), and the page goes parallel
right after the restore. Every multi-core page therefore ran at speed 1, and
each guest core was held at about 100 MIPS of guest time however fast the
host is. ADR 0102 measured it on hosted runners (4 threads): a
single-threaded guest loop took 51–93 s on two cores against 34–38 s on one
core with the automatic speed; two cores at `&speed=4` took 31–72 s for one
thread and beat one core for two. The page gives two or more cores to every
host with 6 threads or more (`autoCpus`), which is most desktop visitors.

## Measurement first, and when this unit stops

The bench and the path are ADR 0102's own (`tools/aosp/live-path.mjs
--host-threads --cpu-bench 300000`, nightly.yml's `live-path` job on
temporary `android-run/parspeed-<n>` branches): a guest shell loop of
300 000 iterations, one thread twice, then two threads at once twice; the
path's actions (drawer, Settings, Home, a catalog install, the app opened);
`VmData` of the renderer from `--host-threads`. Variants, each twice in the
same push: one core automatic (the default on 4 threads), one core
`&speed=1`, two cores (`&cpus=2`, before: speed 1; after: automatic), two
cores `&speed=4`.

Target, written before the code:

1. On two cores, one guest thread no slower than one core with the
   automatic speed (median within 15%, the runners' spread), and two
   threads clearly faster than one core (median at most 0.8 times).
2. The path's actions on two cores not slower than at speed 1 before.
3. The renderer's `VmData` on two cores at most ADR 0102's 7.1 GiB plus
   0.3 GiB, and no renderer crash.

Give up (report "not worth it" with the numbers) if, with the speed seen
rising in parallel in the page's stats, target 1 is missed in two pushes,
or if `VmData` passes 7.4 GiB or the renderer crashes.

## Decision

### 1. A change of speed with the cores in parallel: a brief pause of the cores

`Machine::set_speed` (through `Machine::input(Input::Speed(k))`) is accepted
with the cores in parallel. It runs on core 0's thread, between two of core
0's runs, and:

1. raises `Cores::pause` and kicks every other core (out of its JIT run at
   the next block, out of a WFI or horizon wait);
2. waits until every other core is paused (`Slot::paused`) or outside
   `Core::run` (`Slot::inside` false: its thread is at its own event
   loop); a core paused has added its pending steps to the clock first;
3. re-bases the shared clock as ADR 0051 point 2 does in turns: with the
   rate `r1` = cores × old speed and `r2` = cores × new speed, the clock
   `C` becomes `C / r1 × r2` and the bias moves by the same amount, so the
   nominal steps (CNTPCT, CNTVCT, guest time) and the instruction count go
   on from their value; the counter is the same at the instruction of the
   change, and from there a nominal step takes `k` instructions per core;
4. converts what is stored as clock values: the horizon becomes the clock
   (no core runs past it until core 0's next quantum), the network and
   sound deadline (`Cores::net_deadline`, kept in counter ticks by core 0)
   and core 0's WFI wake-up (`wait_until`, if it waits at the host) are
   computed again from their counter values; the timers' deadlines are in
   counter ticks and need nothing;
5. publishes the new rate (`Cores::rate`), lowers the pause and wakes the
   cores; each reloads the rate before it touches the clock again. A core
   that enters `Core::run` reloads it there too.

What must be atomic is the pair (clock, rate): no core may read or add to
the clock with the old rate after the re-base, or with the new one before
it. The pause guarantees it: while it lasts no core runs, and the re-base
happens only once all are paused or outside. The ordering is a Dekker
pattern on two sequentially consistent flags: core 0 stores `pause` then
loads `inside`; a core stores `inside` then loads `pause`; a core that core
0 saw outside therefore sees the pause when it enters.

A core in WFI stays in WFI through the pause (no spurious wake-up): it
pauses inside its wait, and after it computes its wake-up again with the
new rate. A core that does not pause within about 50 ms (its thread inside
a long compilation, fetching a page of a lazy restore, or dead) makes the
change fail: the pause is lowered, nothing changed, `Input::Speed` answers
`Rejected`, and the page tries again a window later. The page counts the
changes made and refused, in turns and in parallel (`speedChanges` in its
stats).

**Cost.** A pause lasts until every running core reaches its next block
(a kick sets its JIT's limit to zero) or its next instruction: microseconds
to a few milliseconds. Nothing is dropped: the JITs, their code and the
hot-region hints stay. The page changes the speed at most once a second.

### 2. The rule that chooses the speed in parallel: the same one

The single-core rule (ADR 0051, `web/app/worker.mjs`) looks at the clock's
steps the host ran per millisecond the Worker spent in `Machine::run`, and
divides by the cores that share guest time. With the cores in parallel
those are the right quantities:

- the clock in parallel is the sum of every running core's steps times
  `cores / running` (ADR 0042, amended 2026-12-03), and the time skipped
  while every core waits is counted apart (`perf.wfi_steps`), so the
  steps run are the cores' real work, each weighted as guest time sees it;
- core 0's `run` lasts until the clock reaches the end of the quantum, and
  the other cores stop at that horizon (ADR 0042, 2026-12-04): the time in
  `run` is the time the cores needed to move the clock that far, whichever
  core moved it;
- `vetro_time_cores` is all the cores in parallel, the clock's divisor.

So one busy core of two whose host thread runs 300 M instructions per
second moves the clock 600 M per second, and `0.85 × 600 / (2 × 100)` =
2.55 gives speed 4, as on one core; two busy cores that share one host
thread move it 300 M per second and get speed 2. When the host cannot keep
up (fewer free host threads than running cores, the browser's own threads
busy), the steps per millisecond fall and the speed comes down after two
windows that agree, as in turns.

One condition is added, for every core count: **no raise while the guest
is behind real time by more than a factor of two** (guest time in the
window under half the wall time not spent waiting for the host, times the
page's pace). A higher speed makes each instruction worth less guest time,
so raising it puts a guest that lags further behind. When the host itself
is the limit the target is already below the speed and nothing changes;
the condition acts when the time in `run` overstates the host: with the
cores in parallel, the steps the other cores run while core 0 is out of
`run` (at most one quantum each time) are counted without their time; on
one core, a Worker busy outside `run` (frames, adb) for most of the window.

The rule is a pure function (`nextSpeed`, `web/app/speed.mjs`), the
Worker's loop calls it every second, as before.

### 3. What does not change

- **One core at speed 1** is instruction for instruction the machine it
  was: the code changed runs only with the cores in parallel
  (`Machine::set_speed`'s path in turns is the same function as before).
- **The speed stays an input.** Recording and replay need the cores in
  turns (ADR 0042), so a change made in parallel is never in a record log;
  the change is made the same way (`Machine::input`), and a recording
  started later begins from a machine whose speed and bias are in its
  snapshot (`CLK ` section, ADR 0051 point 4). Snapshots are taken in
  turns, as before.
- **Sound** paces on guest nanoseconds (`snd_deadline` in counter ticks):
  unchanged by a re-base.
- **The page's "guest against real time"** (ADR 0040, 0044) reads
  `vetro_guest_ns`, continuous across a change.
- **The periodic save** stops the cores first, as before.
- **The first action after a restore** (ADR 0084) runs on the cores the
  page brings online; the speed may now rise during it.

### 4. ABI

No new export and no signature change: `vetro_speed_set` is no longer
refused with the cores in parallel. An older module with the new page
answers "refused" there, which the page already handles (it keeps the
speed); an older page never asks in parallel. The ABI version stays 29.

## Alternatives

- **Stop the cores and start them again** (`stopParallel`,
  `startParallel`): every core Worker's JIT is dropped and rebuilt (ADR
  0102), seconds of compilation, at every change.
- **A fixed divisor in parallel and a weight per instruction** (the clock
  in units of `cores × 64`, each instruction adding `64 / k`): no re-base,
  but the JIT's regions add their steps to the shared clock one for one
  before a counter read; they would see time 64 / k times slower inside a
  region, or the regions would need a multiplier (a change to the code
  generator and to `jit.md`).
- **The clock and its rate in one atomic word**: every reader, the JIT's
  regions included, would have to unpack it.
- **A different rule for parallel** (per-core busy time from each Worker):
  core Workers have no clock inside `run` (the waits are in Rust), and the
  quantities above already measure the cores' work as guest time sees it.

## Verification

- `vetro-machine` (`parallel.rs`):
  `speed_changes_in_parallel_keep_the_counter` (the counter and the
  instruction count are exactly where they were, a nominal step then takes
  `cores × speed` clock steps, a core whose thread was outside `run` takes
  the new rate when it comes back);
  `speed_changes_with_the_cores_running_keep_time_monotonic` (two cores on
  threads read the counter all the time through 32 changes up and down: no
  read below the previous one, none ahead of the machine's counter at the
  end); `a_timer_deadline_is_kept_across_a_speed_change_in_parallel` (a
  core in WFI for its timer while the speed goes from 8 to 1: one wake-up,
  at its deadline and less than 0x800 ticks after);
  `a_core_that_does_not_pause_refuses_the_change` (nothing changes, the
  pause is lowered). All four are red before this ADR (the change was
  refused). With the wait for the pause removed (the re-base done while
  the cores run), the deadline test was red in 3 of 3 runs and the
  monotonic one in 2 of 4 (a race: it needs a read in the window).
- `tests/web/unit.mjs`: `nextSpeed` raises with the cores in parallel,
  never while the guest is behind by more than a factor of two, lowers
  after two windows that agree, and keeps the speed for an idle guest.
- The phone tests with several cores (`phone-tests/parspeed-<n>`): audio,
  taps, responsiveness, the tablet's nav keys, the save.

## Results

Hosted runners (4 threads), `nightly.yml`'s `live-path` job with
`--host-threads --cpu-bench 300000`, 2026-12-19. Three pushes: before
(`android-run/parspeed-1`, dev at c432c61, CI run 50501797621), after
(`parspeed-2`, the change with a one-second give-up, run 50502999856),
after on the final code (`parspeed-3`, d8f08b8, run 50505579760). Bench:
wall seconds of the guest loop, one thread twice | two threads at once
twice. Path: the five actions' settled times summed (drawer, Settings,
Home, the app opened, Home again; `live-summary.mjs brief`) and the
install. `VmData`: the renderer's maximum.

| Variant | Push | Bench one thread | Bench two threads | Five actions | Install | `VmData` |
|---|---|---|---|---|---|---|
| one core, automatic | 1 | 35, 35; 64, 62 | 72, 71; 131, 132 | 27.9; 38.5 s | 10.1; 14.8 s | 4.96 GiB |
| one core, `&speed=1` | 1 | 98, 95 | 191, 193 | 27.5 s | 9.3 s | 4.97 GiB |
| two cores, speed 1 (before) | 1 | 73, 92; 75, 92 | 97, 106; 97, 99 | 35.2; 40.1 s | 13.6; 15.0 s | 6.51; 6.15 GiB |
| two cores, `&speed=4` | 1 | 40, 37; 43, 43 | 39, 40; 42, 44 | drawer not settled | 11.3; 14.5 s | 5.96; 6.07 GiB |
| one core, automatic | 2 | 61, 61; 64, 60 | 137, 118; 141, 138 | 38.3; 39.9 s | 12.8; 14.1 s | 4.83; 5.02 GiB |
| **two cores, automatic** | 2 | **36, 43; 31, 32** | **39, 39; 33, 33** | 27.5; 31.6 s | 10.1; 11.2 s | 6.52; 6.48 GiB |
| two cores, `&speed=1` | 2 | 82, 92 | 98, 105 | 28.5 s | 11.6 s | 6.19 GiB |
| two cores, `&speed=4` | 2 | 68, 76 | 77, 74 | 34.6 s | 18.6 s | 6.02 GiB |
| one core, automatic | 3 | 41, 45; 65, 58 | 93, 96; 133, 128 | 35.6; 37.2 s | 11.5; 11.9 s | 4.97; 4.98 GiB |
| **two cores, automatic** | 3 | **38, 40; 46, 45** | **42, 42; 47, 51** | 28.1; 31.5 s | 11.5; 11.1 s | 6.29; 6.32 GiB |
| two cores, `&speed=1` | 3 | 93, 92 | 97, 99 | 26.2 s | 9.5 s | 6.55 GiB |
| two cores, `&speed=4` | 3 | 37, 38 | 39, 43 | 22.2 s | 10.5 s | 5.97 GiB |

Against the targets:

1. **One thread on two cores, no slower than one core automatic**: median
   34 s against 61 s (push 2) and 42.5 s against 51.5 s (push 3); before,
   two cores at speed 1 took 82.5 s against 48.5 s. **Two threads**: 36 s
   against 137 s and 45 s against 113 s (0.26 and 0.40 times). Met in both
   pushes.
2. **The path on two cores not slower than at speed 1**: 27.5 and 31.6 s
   against 28.5 s (push 2), 28.1 and 31.5 s against 26.2 s (push 3): the
   same within the runners' spread (the speed-1 runs themselves went from
   26.2 to 40.1 s across pushes). The path's actions did not get faster:
   they are mostly JIT compilation and waiting for the guest's own timers,
   not the clock's limit (ADR 0051 found the same on one core).
3. **Memory**: `VmData` at most 6.52 GiB with the automatic speed (6.15–6.55
   at speed 1 in the same pushes), under the 7.4 GiB bound; no renderer
   crash in the 4 two-core automatic runs (nor in the 8 other two-core
   runs of these pushes). Modules compiled by core 0's engine: 22 000–26 000
   against 20 900–24 300 at speed 1.

The speed seen in the stats: 4 (sometimes 2) during the bench with two
cores, 1 to 4 over the path. Changes made in parallel (push 3): 27 and 9
in the two runs, **none refused**; one core made 19 and 15 in turns. The
second push-3 run settled at 2 (46 s for one thread) where `&speed=4` on
another runner of the same push took 37 s: the rule is conservative there
(the steps it measures per millisecond in `run` covered speed 2), not wrong
(guest time then keeps up with real time).

## What is not verified

- Chrome on Windows and macOS, and real laptops with a GPU (the owner's
  Mac below is the one machine with 6 or more threads measured).
- Whether the adb stall of `fix-four-a` (amendment, point 4) is a rare
  failure of four cores on four host threads that predates this ADR: it
  happened once in 5 four-core automatic runs, never at `speed=1` (0 of 7),
  and the run it happened in made no change of speed.
- The phone tests named in the brief (`phone-tests/parspeed-1`, run
  50503186106) passed: `audio` and `audio-phone` with four cores (the
  machine's sound pacing in parallel, now with the speed changing),
  `taps`, `android-responsiveness`, `navkeys-tablet` and `android-save` on
  one core (auto on 4 threads, or `cpus=1`): they show the path in turns did
  not change, not the parallel one. `android-save`'s optional "server
  COOP/COEP" case timed out, as on dev's own run 50501091335.

## Amendment (2026-12-19, evening)

The unit was merged into dev (6c8566f), reverted (246c0b9) for two
failures, and reopened.

### 1. A host with 12 threads and four cores online

The coordinator's runs on the owner's Mac (12 threads, four cores online,
18:27–18:43, `live-path.mjs --visit first --minutes 3 --cpu-bench 300000`,
the live site at bc21c89 against this branch's merged build served
locally): the bench took 92.0 and 91.4 s for one thread at speed 1 against
29.8 and 30.0 s with the automatic speed (4); two threads 93.6 and 96.6 s
against 34.5 and 31.8 s; 8 changes in parallel, none refused; the path
unchanged (Settings 8.6 against 7.4 s, Minesweeper 3.3 against 3.5 s).

**A busy guest 0.75–0.87 of real time behind is the rule working as
designed** (ADR 0051): the speed is the power of two at or above 0.85 of
what the host runs, so while the guest is busy its clock allows at least
what the host can do and guest time runs at `host rate / (speed × 100 M)`
of real time, between about 0.43 and 1. The other choice, the power of two
below, would keep guest time at real time and leave the host waiting for
the clock: the 100 MIPS cap this ADR removes, at a higher level. Guest
timers, sleeps and timeouts stay exact in guest time; work driven by time
(animations, polling) takes up to `1 / 0.43` of its wall time while the
guest is busy, as on one core since ADR 0051. The new condition of
section 2 stops raises below 0.5.

### 2. The timer test measured the host's scheduling (CI run 50516188063)

`a_timer_deadline_is_kept_across_a_speed_change_in_parallel` failed once
on dev's `native` job ("woken 2312 ticks after its deadline", bound 0x800).
What the lateness was made of: after the change core 0 kept spinning in
quanta of 256 clock steps until core 1 wrote its result, and each quantum
moved the counter by 80 ticks; core 1 is kicked at the first flush past its
deadline, but its thread starts only when the host schedules it. 2312 ticks
is about 29 quanta between the kick and core 1's read, a scheduling delay
on a runner busy with the workspace's other tests. On the Mac, the test
instrumented to count them, under six busy loops: 20 runs, core 1 awake
within one quantum of its kick each time, 2–32 ticks late.

Now core 0 waits in WFI (no timer) instead of spinning, so with core 1
waiting too only the all-idle jump moves the clock, to core 1's wake-up,
and nothing moves it while core 1's thread waits to be scheduled; the bound
is 0x40 ticks. A wake-up kept in the old rate still fails it: with both
recomputations of the wake-up removed (below and in `wait`) the test fails
3 of 3 runs, 229 377 ticks late (about 7 × 0x8000). Under load on a hosted
runner (`trial/parspeed-stress-1`, run 50519942965: four busy loops on the
runner's four threads, the four speed tests together): **300 of 300
runs passed**; then the whole vetro-machine suite, whose tests run in
parallel with each other as in `cargo test --workspace`, **40 of 40**.

### 3. Two things found reading `parallel.rs`

- **A waiting core's wake-up after the pause.** Between core 0 lowering the
  pause and a waiting core recomputing its wake-up, that core's
  `wait_until` was a clock value in the old rate; when the speed goes down
  it is past the core's real deadline, and an all-idle jump by another
  core could take the clock there, at most to the horizon (which the
  re-base sets to the current clock, so the window opened only once core
  0's next quantum moved the horizon and only if that core's thread was
  still descheduled). The re-base now converts every waiting core's
  wake-up itself, while all are paused, from its timer deadline in counter
  ticks. Test: `the_re_base_converts_a_waiting_cores_wake_up` (red without
  the conversion: 839 840 against 104 980).
- **"Does not pause within 50 ms" on a busy host.** Measured: 0 refused of
  114 changes in parallel over the pushes on hosted runners (36 in push 3,
  54 with four cores and 24 with two in push 4) and 8 on the Mac. The page
  now records the time core 0's Worker spends in changes (`speedChanges.ms`,
  `maxMs`): in push 4, 11–26 ms in all per run of ~1000 s, at most 10.8 ms
  for one change. In case it does happen, the page **backs off**: after a
  refused change it waits 1, 2, 4… windows (at most 16, `speedBackoff`)
  before trying again, instead of paying up to 50 ms every second.

### 4. Four cores on a 4-thread runner (run 50516434978, `fix-four-a`)

The first `&cpus=4` run with the automatic speed stopped answering adb:
Settings not opened by the tap, `am start` timed out twice (guest 359.5 s in
360.0 s), the Home key still worked (3.3 s), then an `adb shell` got no
answer in 180 s. Its own data says what it was not: the speed stayed 1 for
the whole run and `speedChanges` is all zeros, so the page never asked for a
change and no pause ever happened; from about 150 s on the host was 4% busy
and every Worker under 5% of a thread, while guest time kept pace with real
time at "400 MIPS" of all-idle jumps: the guest was idle, waiting, and adb
was not answering. The code this ADR adds that runs without a change is two
atomic loads and two stores per `Core::run` and one load per interpreter
step.

**One push** (`android-run/parspeed-4`, run 50519945129, this branch at
302fa04), every job finished, no error or timeout in any:

| Variant | Bench one thread | Bench two threads | Five actions | Install | Changes (refused), time in them | `VmData` |
|---|---|---|---|---|---|---|
| four cores, automatic, a | 38, 44 | 40, 52 | 25.7 s | 13.6 s | 17 (0), 26 ms, max 10.8 | 5.96 GiB |
| four cores, automatic, b | 40, 43 | 41, 43 | 26.1 s | 14.4 s | 12 (0), 11 ms | 5.77 GiB |
| four cores, automatic, c | 38, 40 | 45, 43 | 27.4 s | 11.7 s | 14 (0), 15 ms | 5.51 GiB |
| four cores, automatic, d | 32, 31 | 30, 31 | 31.1 s | 11.4 s | 11 (0), 12 ms | 5.66 GiB |
| four cores, `&speed=1`, a–d | 70–91 | 78–95 | 44.3, 38.7, 29.8, 31.4 s | 22.4, 20.5, 15.5, 15.2 s | — | 5.69–6.08 GiB |
| two cores, automatic, a, b | 53, 53; 72, 65 | 56, 56; 74, 68 | 31.4, 44.1 s | 16.6, 16.6 s | 11, 13 (0) | 6.07, 6.50 GiB |

Four cores with the automatic speed were faster than at speed 1 on the
same push in every figure. With the other four-core automatic runs before
(`twocore-13`) that is 1 stall in 5 automatic runs, 0 in 4 at speed 1 here
and 0 in 3 at speed 1 before (runs 50498056615, 50498234763, 50500935090):
too few to tell a rare failure apart, and the one stall had no speed
change in it. It is recorded as an open item of four cores on four host
threads, not as this ADR's.

**The rule for a host that cannot give every running core a thread** is
the one of section 2: the steps the cores run per millisecond in `run` are
their sum, so cores that share host threads measure as slower and the
target falls; the `fix-four-a` run never measured past speed 1. Added here:
no raise is attempted more often than once a window, and after refused
changes the page backs off (point 3).
