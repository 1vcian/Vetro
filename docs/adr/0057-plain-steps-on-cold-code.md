# ADR 0057 — Plain steps on cold code

- Status: accepted (M10, 2026-12-01). Follows ADR 0056 ("What remains").

## Context
With the app's hot threshold (256) the interpreter runs about 5% of
Android's instructions (code below the threshold, ADR 0056), yet its
functions took about 23% of the CPU in a Node profile of
`android-perf.mjs --profile=light --threshold=256`: about 130 ns per
instruction. A cold run (`Next::Cold`) interprets one basic block, up to the
next branch, page change or event, and every one of its instructions was a
whole step of `Machine::run_cpu`: the counter computed and written to the
board under its lock, the interrupt and virtio flags and the timer deadline
checked, hooks and the JIT profile looked at, then `Cpu::step_system`: the
interrupt check, a fetch through `MmuBus::translate` (recent cache, TLB) and
`Ram::read`, decode, the system instructions' match, the common interpreter.

## Decision
1. **Plain steps.** After a whole step of a cold run that touched no device
   (`Phys::mmio`), no timer or GIC register (`Env::touched`) and left
   PSTATE.DAIF as it was, with no hooks armed and no JIT profile, the run
   goes on with *plain steps* up to the instruction before the next timer
   deadline (`Machine::plain_limit`, the first count at which a whole step
   would find it crossed) or the end of the quantum. A plain step
   (`Cpu::exec_plain`) executes the next instruction only if it is plain:
   not one of the instructions `exec_system` handles (system registers,
   PSTATE, TLBI/AT, cache maintenance, DC ZVA, WFI/WFE/YIELD, HVC/SMC, ERET),
   no FP trap, PSTATE.IL clear, aligned PC, fetched from RAM; otherwise
   nothing is done and the instruction gets a whole step. It skips everything
   a whole step checks, because nothing it checks can have changed: the
   interrupt lines and the devices change only through a device or a
   timer/GIC register access (a plain step that accesses a device ends the
   plain steps; system registers are not plain), the masks only through
   system instructions and exceptions, the timer only at its deadline. The
   counter on the board (`Board::cntpct`) is not written for plain steps:
   only devices and system register accesses read it, and the next whole
   step, or the end of `run_cpu` (`Machine::set_clock_at`), writes the value
   a whole step would have left. A plain step that takes an exception or
   leaves the straight line ends the cold run as before.
2. **The run's code page.** A plain step fetches through `CodePage`: the
   virtual page, the offset of its physical page in RAM and the MMU's stamp
   for it (`Mmu::stamp`, the generation of the TLB slot that translates it).
   While the PC stays in that page and the stamp is unchanged, the word is
   read straight from RAM (`Ram::word`), without `translate` and
   `Ram::read`: the translation registers and the EL cannot change in plain
   steps, and the page is dropped at every whole step, so the full path would
   give the same physical address. A data access that refills the slot (the
   guest may have changed the tables without a TLBI) changes the stamp and
   the next fetch goes through the full path again. The bytes are read
   every time: code written meanwhile is what runs.
3. Interfaces (additive): `SysBus::read_phys_ram` and
   `PhysMemory::read_ram` (a read only where it has no side effects; default
   none), `Cpu::step_plain`/`plain_fetch_pa`/`exec_plain`, `Mmu::stamp`; a
   fetch from a device is never made by a plain step, so it is never made
   twice. `Perf::interp_plain` (and `interpPlain` in `vetro_perf`) counts the
   plain steps.

### Measured (build VM, shared, Node 22, interleaved; wall s, guest instructions identical in every phase)

`android-perf.mjs --profile=light --threshold=256`, three builds run in
turn: the base (`jit/lookup-misses`, ADR 0056), decision 1 alone ("plain"),
decisions 1 and 2 ("fetch", this ADR).

| Phase | base (8 runs) | plain (5 runs) | fetch (5 runs) |
|---|---|---|---|
| adb ready | 24.9/26.2/25.6/25.2/24.9/26.3/27.5/25.7 (25.8) | 24.0/25.9/27.5/24.3/24.3 (25.2) | 23.4/23.4/24.8/23.4/23.8 (23.8) |
| pm install | 24.1/24.4/23.6/23.4/23.2/24.7/25.0/23.7 (24.0) | 22.0/23.4/23.5/23.8/22.6 (23.1) | 21.4/21.4/23.3/21.8/22.8 (22.2) |
| am start -W | 74.8/72.1/71.3/71.9/70.8/72.8/73.9/71.1 (72.4) | 68.0/72.5/72.6/70.9/67.9 (70.4) | 66.0/66.6/70.3/66.2/68.6 (67.5) |
| focused | 13.0/12.9/13.7/12.9/13.3/13.4/12.9/12.8 (13.1) | 12.6/12.8/13.2/12.8/12.5 (12.8) | 11.6/11.8/12.7/12.3/12.3 (12.2) |
| app idle 20 s | 35.8/35.8/37.9/35.9/37.5/36.4/36.7/36.0 (36.5) | 38.6/35.3/37.6/36.0/37.1 (36.9) | 34.1/33.4/37.0/34.9/35.5 (35.0) |
| total (all phases) | 183.1/182.1/182.6/179.6/179.8/184.2/187.1/180.1 (182.3) | 174.8/180.0/185.0/178.4/174.2 (178.5) | 166.0/166.1/178.0/167.7/172.9 (170.1) |

Guest instructions, interpreted instructions, JIT steps and blocks are the
same in every phase of all 18 runs. Of the 143.3 M instructions interpreted
in `am start -W`, 124.9 M (87%) are plain steps.

Plain steps alone: −2.1% of the mean total, within the spread (the base runs
span 179.6–187.1 s). In the profile the interpreter's functions went from
about 24.5% to 21.5% of the CPU (`run_cpu` 4.8 → 3.5%, `irq_line` 1.3 →
0.3%), and the rest stayed: `Ram::read` 3.7%, `MmuBus::translate` 2.6%,
`decode` 2.5%, the common interpreter 3.1%. With the code page: −6.7% of the
mean total (`am start -W` −6.8%, `focused` −7%, `pm install` −7.5%), every
run of it below every base run (166.0–178.0 s against 179.6–187.1 s). Its
profile (180.8 s): the interpreter's functions about 18% (`run_cpu`, now with
the plain steps inlined, 6.1%; `Ram::read`, now data accesses only, 3.7%;
the common interpreter 2.9%; `decode` 2.6%; `MmuBus::translate` 2.6 →
1.3%), against about 24.5% for the base.

## Not done, and why
- **The same for data accesses.** Loads and stores of plain steps still go
  through `SysMem::access`, `MmuBus::translate` and `Phys::read`/`write`;
  the code page's result suggests their path costs as much per access. A
  per-page cache for data needs the permission and alignment checks of each
  access type, the watched code pages (`Ram::write_watched`) and devices:
  left for a measurement of its own.
- **A decoded-instruction cache** (cold blocks run up to 256 times): would
  need invalidation on code writes; `decode` is 2.5% of the profile.
- **Keeping the code page across whole steps** (the first instruction of the
  next block in the same page): it would need the translation registers and
  EL compared at every whole step; one fetch in 8.6.
- **Fewer per-block costs** (`steps_at` of the timer deadline computed in
  `jit_budget` and `plain_limit`, the board lock in `set_time`): what is
  left of `run_cpu` (3.5%) is mostly per block, not measured separately.

## Verification
- `machine::tests::plain_steps_on_cold_code_are_whole_steps`: a JIT that
  never has code (every block cold) against the plain interpreter, compared
  quantum after quantum (instructions, PC, registers, DAIF, EL, counter) and
  in the log of interrupted PCs: a timer interrupt pending when IRQs are
  unmasked (taken right after the MSR DAIFClr), an SGI raised by an MMIO
  write in the middle of a straight-line run (taken right after the store),
  timer interrupts landing inside runs, an instruction rewritten ahead in the
  same run. Red if plain steps ignore the timer deadline, the device access or
  the change of DAIF (each tried).
- `machine::tests::plain_steps_fetch_through_the_tlb`: with the MMU on, the
  guest remaps its code page without a TLBI and a load pushes the old
  translation out of its TLB slot; the next instruction comes from the new
  page with plain steps too. Red without the stamp check (tried).
- `debug_assert`s keep `is_system` in step with `exec_system`.
- On the build VM: `vetro-cpu`, `vetro-mmu`, `vetro-machine`, `vetro-jit`,
  `vetro-jit-native`; `VETRO_JIT=1 VETRO_REQUIRE_ORACLE=1` linux tests;
  `VETRO_JIT=1` kernel boot test (`--test vetro`); the boot tests. Four tests
  fail identically on the base branch (QEMU side: `isa-tests --test exclusive`
  unaligned LDXR/LDAR, `boot-tests --test android` and `--test qemu`).
