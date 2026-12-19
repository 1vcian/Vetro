# ADR 0103 — The guest CPU speed with the cores in parallel: a brief pause of the cores, the same rule

- Status: proposed (M4, 2026-12-19, branch `smp/speed-in-parallel`).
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

To be filled in with the runs.
