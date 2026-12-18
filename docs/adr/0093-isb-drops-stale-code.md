# ADR 0093 — An ISB drops the code another core rewrote

- Status: accepted (M4, 2026-12-18). Extends ADR 0042 (cores in parallel)
  and ADR 0013/0036 (the system JIT and its code invalidation).

## Context

With the cores in parallel (ADR 0042) every core has its own JIT. A page
that holds translated code is watched (`board::Ram`, one bit per page); a
write to it marks it dirty in every core's list, and each core drops the
translations of its dirty pages when its next JIT run starts (`SysJit::drain`,
also after a `STOP` exit). Inside one run nothing looks at the list: `ISB`
in translated code is only `atomic.fence` (ADR 0042).

The Arm architecture's guarantee for code modified by another core: after
the writer's `STR; DC CVAU; DSB ISH; IC IVAU; DSB ISH`, any core that
observes a later store of the writer and then performs a context
synchronization event fetches the new instructions. The guarantee point is
the executing core's own context synchronization event.

`crates/vetro-machine/tests/cross_core_code.rs` (2026-12-18) runs that
protocol. With the reader on the JIT, the reader ran its stale translation
after its `ISB` in 65, 94 and 126 of 2100 iterations in three of eight
configurations (Apple M2 Pro, debug); CI run 50326249355 failed the same way.
The interpreter, which fetches every instruction from RAM, passes. When the
writer translated the new code itself, its broadcast of the newly watched
page happened to kick the reader out of its run, which hid the bug.

## Decision

1. **`ISB` in translated code is the synchronization point.** With the cores
   in parallel, a translated `ISB` is the fence followed by an atomic load
   of a per-core flag, `CODE_DIRTY`, in the core's `JitState` area. If it is
   zero the region goes on: the cost of an `ISB` with nothing pending is one
   atomic load and a branch. If it is set, the region leaves the run with
   `STOP` at the next instruction, and the run drops the dirty pages'
   translations (`drain`) before it executes anything else.
2. **The writer raises the flag.** Every write that marks a watched page dirty
   for a core (`Ram::touch`, under that core's list lock) also stores 1 to
   that core's published flag address. A JIT publishes the address of its
   flag with its list (`Ram::set_code_flag`, as the step limit is published
   for kicks) and unpublishes it, under the same lock, before it is dropped:
   once unpublished no writer can still store to it.
3. **The reader clears it before it takes its list.** `drain` stores 0 to the
   flag first, then takes the list: a page added after the take finds the
   flag cleared and raises it again; a page added before is in the list.
   Spurious exits are possible, lost pages are not.
4. **No kick on writes.** A write to a watched page does not interrupt the
   other cores: a kick is asynchronous (it does not give the guarantee by
   itself), and a guest JIT writing next to live code would pay for it on
   every write. Without an `ISB` a core may still run old code, as the
   architecture allows; the next run start drops it as before.

### The other context synchronization events

The Arm ARM lists, besides `ISB`: taking an exception, returning from one
(`ERET`), and entry to or exit from Debug state (not emulated). For each,
what translated code does:

- **Taking an exception.** No exception is entered inside a region: a
  synchronous one leaves with `FAULT` or `SVC` (`SVC`, `HVC`, `SMC`, `BRK`,
  aborts, undefined instructions, FP traps; HVC/SMC/BRK are not translated at
  all), and the run ends (`Next::One`); interrupts are taken only between
  runs (`jit_budget` does not start a run with an interrupt pending and
  unmasked, a kick ends a run for a newly raised line, `MSR DAIFClr` exits
  with `YIELD`). The exception is then entered by the interpreter, which
  fetches from RAM, and the next JIT run starts with `drain`. Already safe.
- **Exception return (`ERET`).** Not translated (`kind_in`: unsupported): the
  block ends before it, the run ends with `Next::One`, the interpreter
  executes it, the next run starts with `drain`. Already safe.
- **Debug state.** Not emulated.
- **`MSR TTBR0/TTBR1` inside a run** (`Flow::Regime`) is not a context
  synchronization event; nothing changes.

### Scope

Only code for cores in parallel changes (`SysTarget::parallel`); with one
core or the cores in turns the translation of `ISB` is as before, so the
interpreter-JIT parity tests see the same code. The flag lives in the
`JitState` area (`area::CODE_DIRTY`), not in an interface of `docs/specs/`.

## Consequences

- `code_written_by_another_core_runs_after_isb` is green with every engine
  combination; the same protocol runs in V8 with Workers
  (`tests/web/cross-core-code.mjs`).
- An `ISB` leaves the run only when another core (or a device) wrote a page
  this core has translated since its last drain. The counts during a boot
  and an app start, and the effect on the boot job and the live path, are
  in `docs/progress/M4.md` (2026-12-18).
- A guest that relies on its own `ISB` alone now gets the new code; one
  that omits it still may run old code until its next run start, which the
  architecture allows.
- The store-exclusive stays a compare-and-exchange (ABA accepted, pinned
  down by `litmus.rs`); that is a separate decision.
