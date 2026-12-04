# JIT to WASM: ABI and interfaces (ADR 0012, ADR 0013, ADR 0024, ADR 0026, ADR 0036, ADR 0041, ADR 0045, ADR 0049, ADR 0068)

## Regions
The unit of translation is the **region** (ADR 0024): the basic blocks of a
4 KiB page reachable from an entry `pc` through direct branches (taken and
not taken, backwards too), at most `MAX_REGION` = 64 instructions. A
basic block ends with a branch (conditional too), an SVC, before
an untranslated instruction, the start of another block, the end of the
page, or after `MAX_BLOCK` = 64 instructions. Branches between blocks of the
region stay inside the function; every other branch (indirect, off-page, out
of the region) is an exit with `NEXT`.

Every basic block with at least one executed instruction is an **entry** of
the region (index < 64): the caller of the function writes the index into
`JitState::entry`. A `pc` that is a basic block of an already compiled region
uses that region instead of translating another one.

## Generated modules
A module contains one or more regions. It imports `env.mem` (the linear memory
with `JitState`) and the **runtime** functions `rt.<name>` (table below)
that its regions use, in order of first use (ADR 0041; before, all the fixed
ones 0..43 came first).
It exports `b<N>: (state: i32) -> i32` for each region `N`; with
`SysJitConfig::names` (measurements) the `name` section also names region
`N` `r<el>_<pc>` (hex), so a V8 CPU profile shows the guest code. The result:

| Code | Meaning |
|---|---|
| 0 `NEXT` | region finished, `pc` is the next instruction |
| 1 `FAULT` | an access failed (or, in system mode, the interpreter must do it: MMIO, unaligned SP, unaligned exclusive, Q straddling a page...): `pc` and `steps` are those of the instruction, the registers as after the preceding instructions; the host keeps the details |
| 2 `STOP` | stop after the current instruction (write to watched code): `pc` is the next one |
| 3 `SVC` | the region ends with SVC: `pc` points to the instruction (the host executes it with the interpreter). BRK and HVC close the block *before* themselves with `NEXT` |
| 4 `YIELD` | (system mode) MSR DAIF/DAIFClr unmasked interrupts: `pc` is the next instruction, the host rechecks interrupts before continuing. After MSR TTBR0/TTBR1 the region also writes `exit_detail` = 3: the host follows the new regime (contexts, TLB groups) and goes on within the same run (ADR 0041) |
| 5 `CHAIN` | (dispatcher only, ADR 0049) bits 31:8 are those of the jump cache word of the next region, in another module: the region already wrote `pc`, `steps` and `entry` after the dispatcher's own checks, and the dispatcher calls table entry `(code >> 8) & (TABLE_SIZE - 1)` at once. Never returned to the host |

**Chaining** (ADR 0049). A module compiled for table entries `base..base +
n` (`translate::module_chained`) defines its own table 0 with its regions
(an active element segment). At a `NEXT` exit, after writing back the
registers, `pc` and `steps`, a region does what the dispatcher would do next:
the jump cache entry for `pc` and `ctx` (either way), `steps` + the entry's
maximum steps <= `limit` (read from `JitState`), then `entry` = `w >> 26`; if
the slot is in `base..base + n` it goes on with `return_call_indirect` to
that region of its own table (`area::CHAINS` counts these with
`SysJitConfig::names`), otherwise it returns `CHAIN`. On a jump cache miss or
beyond the limit it returns `NEXT` as before. The checks are exactly the
dispatcher's, so what runs and the instruction count do not change.

Every basic block, before starting, checks that `steps + block steps
<= limit`, otherwise it exits with `NEXT` at its start: the instruction count
stays exact even in loops inside the region.

### The runtime (`translate::runtime`)
A module compiled once per engine (`Engine::runtime`): it imports
`env.mem`, `env.ld`, `env.st`, `env.vsync`, `env.simd` and exports:

| Function | Type | Meaning |
|---|---|---|
| `save` | `(state, pc0: i64, steps: i64, packed: i32)` | `pc = pc0 + (packed & 0xfff)`, `steps = steps + (packed >> 12)` in `JitState` |
| `ld_slow`, `st_slow` | `(state, va, size, [value,] pc0, steps, packed) -> (value, fault)` / `-> outcome` | `save`, then `env.ld`/`env.st` |
| `nzcv` | `(k, a, b, r, old) -> i32` | NZCV from the lazy flags (`state::lazy_nzcv`) |
| `ld<el>_<n>`, `st<el>_<n>` | as above, without `size` | software TLB of the EL for aligned accesses, then the one for unaligned accesses, then the host |
| `ldp<el>_<n>`, `stp<el>_<n>`, `ldp_slow`, `stp_slow` | pairs at `va` and `va + n` | the second access is not done if the first fails; a pair load returns nothing if either fails |
| `ldq<el>`, `stq<el>`, `ldq_slow`, `stq_slow` | Q accesses (16 bytes) as two of 8 | straddling a page: `FAULT` without writing anything; aligned to 8 but not to 16 (system mode): halves with `SIZE_PART_OF_MISALIGNED` |
| `ldu<el>`, `stu<el>` | 8-byte half of a Q not aligned to 16 | unaligned TLB, then the host |
| `finish` | `(state, code, pc, steps) -> code` | end of a region with a code other than `NEXT` |
| `vsync` | `(state)` | if `v_valid` = 0, `env.vsync(state)` |
| `simd` | `(state, word: i32, x: i64, nzcv: i32) -> i64` | `env.simd` (ADR 0026) |
| `fp<k>` | `(state, word)` (`-> i32` NZCV for FCMP, `-> i64` for FCVT to an integer; SCVTF/UCVTF: `(state, word, x: i64)`) | FP fast path of the instruction `word` (table in `translate::fp`): writes the result if it is certainly equal to the interpreter's (FPCR.RMode to nearest; with FPCR.FZ no denormal input or tiny result; DN and AHP matter only for NaNs and half precision; no NaN, no overflows; IXC raised by the function where it knows exactly that the result is inexact, otherwise already 1 or an exact result), otherwise `env.simd`. Half-precision conversions (FCVTL/FCVTN (2), FCVT S/H) need AHP = 0 (ADR 0045) |
| `cr<k>` | on values (table in `translate::crypto`): `(d: v128, n: v128) -> v128` AESE/AESD/SHA256SU0/SHA1SU1, `(n: v128) -> v128` AESMC/AESIMC, `(x, y, w: v128) -> v128` SHA256H/SHA256H2/SHA256SU1, `(x: v128, y: i32, w: v128) -> v128` SHA1C/SHA1P/SHA1M, `(a: i64, b: i64) -> (i64, i64)` 64-bit PMULL | the cryptographic extension (ADR 0041), bit for bit the interpreter's; the region loads and stores the V registers. Internal (not imported): the S-boxes and the 32-bit carry-less product |
| `ldt_<n>`, `stt_<n>` | as `ld<el>_<n>`/`st<el>_<n>` | LDTR/STTR at EL1 (ADR 0041): the EL0 software TLB if `JitState::utlb` = 1, otherwise the host with `SIZE_UNPRIV` |

The slow paths save the instruction's `pc` and `steps` before calling
the host (the spec wants them saved during `ld`/`st`): for `FAULT` the region
exits without rewriting them.

### Host imports
| Import | Type | Meaning |
|---|---|---|
| `env.ld` | `(state: i32, va: i64, size: i32) -> i64` | read of 1/2/4/8 bytes, zero-extended; on a fault it writes 1 to `exit_detail` and returns 0 |
| `env.st` | `(state: i32, va: i64, size: i32, value: i64) -> i32` | write; 0, or 1 if the region must stop: `exit_detail` = 1 for a fault, 2 for a write to a page with blocks (STOP). `size` = 64 (system mode) is DC ZVA: zeroes the 64 bytes aligned to `va` |
| `env.vsync` | `(state: i32)` | copies V0..V31 of the `Cpu` into `JitState::v` and sets `v_valid` = 1 |
| `env.simd` | `(state: i32, word: i32, x: i64, nzcv: i32) -> i64` | executes with the interpreter the memory-less SIMD/FP instruction `word` on the V, FPCR, FPSR of `JitState` (`v_valid` = 1); `x` is the general register read, `nzcv` the flags (FCCMP, FCSEL); returns the general register written or NZCV (bits 31:28), otherwise 0 (`vetro_jit::helper`) |

`size` with the `SIZE_PART_OF_MISALIGNED` bit (0x80): half of a 16-byte
access not aligned to 16; the host treats it as unaligned (SCTLR_EL1.A,
Device memory), as the interpreter treats the whole access. `size` with the
`SIZE_UNPRIV` bit (0x100, system mode, from `rt.ldt_<n>`/`rt.stt_<n>`):
LDTR/STTR at EL1, checked with the permissions of EL0; after a success the
host enters the page in the EL0 tables if `utlb` holds (ADR 0041), never in
the EL1 ones.

### The dispatcher (system mode)
A separate module imports `env.mem`, `env.tbl` (a `funcref` table of
`TABLE_SIZE` = 2¹⁸ entries) and `env.resolve: (state: i32) -> i32`, and exports
`b0: (state: i32) -> i32`. In a loop: it looks up `pc` in the jump cache
(`area::JC`, index `(pc >> 2) & 8191`); if the entry belongs to another `pc` or
another `ctx` it calls `env.resolve` (1 = the host wrote the entry, 0 = return
with `NEXT`); if `steps + maximum steps of the entry > limit` it returns with
`NEXT`; otherwise it writes the entry into `JitState::entry` and calls the region
(`call_indirect` on the table entry) and continues as long as the region
returns `NEXT`; after `CHAIN` it calls the region named by the code without
a lookup (ADR 0049; with `count` it also increments `area::CHAIN_CALLS`). It
returns the exit code of the last region.

Regions do not import the table: the engine puts them there
(`Engine::place`). V8 gives every instance that imports a table its own
dispatch table as large as that table (still so in Node 22: 5 MiB per
instance for 2¹⁸ entries, measured for ADR 0041).

**Table chunks and eviction** (ADR 0041). A module takes a chunk of `batch`
table entries. The host marks a module when it looks up one of its regions
(`env.resolve`, the start of a run); every 1024 modules the marks are cleared
with a new epoch (so every region entered is looked up again). When the
engine refuses a module (code budget, instances) or the table is full, the
modules not marked since then are evicted (the older half if all were): their
regions leave the cache and the jump cache loses its contexts; a chunk is
reused once nothing refers to its module. `Engine::reset` remains the last
resort. Dropping an engine module frees it: the engine may clear its table
entries.

## `JitState`
A `#[repr(C)]` struct in `vetro_jit::state`, at a 16-byte aligned address
chosen by the host (`state` is the absolute address in the `env.mem` memory):

| Offset | Field | Type |
|---|---|---|
| 0 | `x[0..31]` | 31 × u64 |
| 248 | `sp` | u64 |
| 256 | `pc` | u64 |
| 264 | `steps` | u64: instructions executed, updated as in the interpreter |
| 272 | `nzcv` | u32, bits 31:28 like `Cpu::nzcv` (valid if `fk` = 0) |
| 276 | `exit_detail` | u32: 0 on entry (the host clears it), 1 fault, 2 STOP, 3 YIELD after MSR TTBR0/TTBR1 (ADR 0041) |
| 280 | `el` | u32, exception level (0 in user mode) |
| 284 | `ctx` | u32: jump cache context (system mode) |
| 288 | `limit` | u64: maximum steps of the run |
| 296 | `tpidr_el0` | u64 |
| 304 | `tpidrro_el0` | u64 |
| 312 | `tpidr_el1` | u64 |
| 320 | `sp_el0` | u64: SP_EL0 when it is not the SP in use (EL1, SPSel = 1) |
| 328 | `tcr` | u64: TCR_EL1 (read-only) |
| 336 | `dczid` | u64: DCZID_EL0 for the current EL (read-only) |
| 344 | `mon_addr` | u64: exclusive monitor, address |
| 352 | `mon_lo`, `mon_hi` | 2 × u64: value read (128 bits) |
| 368 | `mon_valid` | u32: 1 if the monitor is active |
| 372 | `mon_bytes` | u32: bytes of the exclusive access |
| 376 | `entry` | u32: entry basic block of the called region |
| 380 | `daif` | u32: PSTATE.DAIF (bits 9:6) |
| 384 | `elr_el1`, `spsr_el1` | 2 × u64 (MRS/MSR at EL1) |
| 400 | `esr_el1`, `far_el1` | 2 × u64 (MRS only, at EL1) |
| 416 | `v_valid` | u32: 1 if `v` holds the `Cpu` registers |
| 420 | `fk` | u32: kind of lazy flags (0 = NZCV in `nzcv`) |
| 424 | `fpcr` | u32: FPCR (regions read it) |
| 428 | `fpsr` | u32: FPSR (cumulative flags: regions and `env.simd` write them) |
| 432 | `v[0..32]` | 32 × 16 bytes: V0..V31 (low half, then high) |
| 944 | `fa`, `fb`, `fr` | 3 × u64: operands and result of the lazy flags |
| 968 | `time_base` | u64: (system mode) machine instructions at the start of the run: the CNTPCT of an instruction is `counter(time_base + steps + index)` |
| 976 | `cntvoff` | u64: CNTVCT = CNTPCT - `cntvoff` |
| 984 | `time_ok` | u32: 1 if `time_base` and `cntvoff` are valid for the run (otherwise MRS of the counter exits) |
| 988 | `utlb` | u32: (system mode, ADR 0041) 1 if the EL0 software TLB groups were filled under the current table bases: LDTR/STTR at EL1 may use and fill them (written by the host before every dispatcher run) |
| 992 | `ttbr0`, `ttbr1`, `contextidr` | 3 × u64: (system mode) TTBR0_EL1, TTBR1_EL1, CONTEXTIDR_EL1 (MRS/MSR at EL1; an MSR of a TTBR exits with `YIELD`) |
| 1016 | — | padding up to 1024 |

The fields from 284 on (except `ctx`, `limit`, the monitor, `entry`,
`v_valid`, `fk`, `fpcr`, `fpsr`, `v`, `fa`, `fb`, `fr`, also used in
user mode) serve system mode. Before a run the host
copies the `Cpu` fields into `JitState` (`from_cpu`, `from_cpu_sys`:
`v_valid` = 0 and `fk` = 0, the V registers are not copied), and afterwards copies them
back (`to_cpu`, `to_cpu_sys`: V only if `v_valid`, NZCV computed from the
lazy flags with `state::lazy_nzcv`, FPSR and the monitor). For chained regions
the copy in `JitState` stays valid.

**Lazy flags.** An instruction that writes NZCV (ADDS/SUBS/CMP/CMN, ANDS/TST)
leaves the kind in `fk` (1 add 64, 2 subtract 64, 3 add 32, 4
subtract 32, 5 logical 64, 6 logical 32), the operands in `fa`, `fb` and the
result in `fr` (truncated to 32 bits for the 32-bit kinds). Conditional branches
and CSEL/CCMP with flags of a kind known within the basic block compute the condition
from the operands; otherwise `rt.nzcv`. Regions pass the lazy flags on to the
next one as they are.

### System mode area (`vetro_jit::state::area`)
Offsets from the start of `JitState`:

| Offset | Contents |
|---|---|
| 1024 | jump cache: 8192 entries of 16 bytes `{pc: u64, ctx: u32, w: u32}`, `w = entry << 26 \| slot << 8 \| maximum steps of the entry` |
| 132096 | software TLB for aligned accesses: 4 tables (EL0 read, EL0 write, EL1 read, EL1 write) of 512 entries of 16 bytes `{tag: u64, addend: u64}`, index `(va >> 12) & 511` |
| 164864 | TLB for unaligned accesses: 4 tables as above (`area::tlb_u`) |
| 197632 | `TIME_DIV`, `TIME_FLUSHED`: `TIME_DIV` is what the clock (`time_base` + the run's steps) is divided by before the counter is computed, in every region that reads CNTPCT or CNTVCT: cores (in turns the cores that are on, ADR 0074) × guest CPU speed (ADR 0042, ADR 0051; the host writes it before every dispatcher run with `time_ok` 1 or 2). `TIME_FLUSHED`: the cores in parallel (ADR 0042) |
| 197648 | `CHAINS`, `CHAIN_CALLS`: u64 counters of tail calls between regions and of `CHAIN` returns (ADR 0049, only with `SysJitConfig::names`) |
| 197664 | `EXITS`: 8 u64 slots, the `NEXT` exits of the regions by kind (`translate::Exit`: in the page, call out, out, RET, BR, BLR, step limit; ADR 0049, only with `SysJitConfig::names`) |

An aligned access of `n` bytes at `va` uses the entry if `tag == va & (!0xfff
| (n - 1))`; an unaligned one uses the unaligned TLB if `tag == va &
!0xfff` and it does not spill into the next page. The address in the engine's
memory is `(va + addend) mod 2³²`. `tag = 0x800` is an empty entry. An
entry of the unaligned TLB exists only after a successful unaligned access
(Normal memory, SCTLR_EL1.A = 0). Total area: 197728 bytes.

`ctx` = context number << 7 | region parameters (EL, TBI0, TBI1, SPSel,
FP and, at EL0, CNTKCTL_EL1.EL0PCTEN/EL0VCTEN): a jump cache entry is valid
only for the same parameters. The context number (ADR 0036) is one per
(EL, TTBR0 base, TTBR1 base) since the last new epoch (SCTLR/TCR/MAIR
changed, a TLBI other than by VA, a code invalidation); it stays the same
when the regime comes back to the same table bases, so entries survive the
TTBR0 switches of every kernel entry and exit. A TLBI by VA removes only the
jump cache and software TLB entries within the 1 GiB around the address
(`Tlb::invalidations_since`). The software TLB entries are grouped per (EL,
half of the address space) with the table base they were filled under; a
group is emptied when its base changes. In user mode (`JitCpu`, ADR 0026) the
same jump cache and the same dispatcher, with `ctx` = the context of the
address space, new at every invalidation of its pages.

## Traits
```rust
pub trait Engine {
    type Module;
    /// Installs the runtime module: its exports become the `rt.*`
    /// imports of the modules compiled afterwards (also after `reset`).
    fn runtime(&mut self, wasm: &[u8]) -> Result<(), String>;
    /// Compiles a WASM module generated by the translator.
    fn compile(&mut self, wasm: &[u8]) -> Result<Self::Module, String>;
    /// Runs region `index` of the module on the state at address
    /// `state` of the shared memory; `ld`/`st`/`resolve`/`vsync`
    /// call `host`.
    fn run(&mut self, m: &Self::Module, index: u32, state: u32, host: &mut dyn Host) -> u32;
    /// The shared memory (where `JitState` lives).
    fn memory(&mut self) -> &mut [u8];
    /// Puts `b0..b<count-1>` of the module into entries `base..` of `env.tbl`.
    fn place(&mut self, m: &Self::Module, count: u32, base: u32);
    /// Frees all modules (and the table; the runtime stays).
    fn reset(&mut self) {}
    /// At least `bytes` bytes in `memory()`. Default: checks.
    fn reserve(&mut self, bytes: usize);
    /// Address in `env.mem` of `len` host bytes from `p`, if the blocks can
    /// reach them (browser: always; wasmtime: if they are inside its memory).
    fn host_address(&mut self, p: *const u8, len: usize) -> Option<u32> { None }
    /// ADR 0049: regions chain through the shared `env.tbl`. Default false.
    fn shared_table(&mut self) -> bool { false }
    /// ADR 0068: publishes `m` to the other cores' engines under the
    /// process-wide `id`; true if published. Default false.
    fn share(&mut self, m: &Self::Module, id: u32) -> bool { false }
    /// ADR 0068: instantiates the module another core published under
    /// `id`, if it reached this engine. Default `None`.
    /// `regions`: the module's region count (an engine with a code budget
    /// counts 1/`regions` of its bytes).
    fn adopt(&mut self, id: u32, regions: u32) -> Option<Self::Module> { None }
    /// ADR 0077: regions `first..first + count` of the precompiled module
    /// the engine holds, as a module whose region `i` is `first + i`.
    /// Default `None`.
    fn aot_part(&mut self, first: u32, count: u32) -> Option<Self::Module> { None }
}

pub trait Host {
    fn ld(&mut self, mem: &mut [u8], va: u64, size: u32) -> Result<u64, ()>;
    /// Ok(true) = stop after this instruction.
    fn st(&mut self, mem: &mut [u8], va: u64, size: u32, value: u64) -> Result<bool, ()>;
    /// `env.resolve`: true if the host wrote the jump cache entry
    /// for the `pc` of `JitState`. Default false.
    fn resolve(&mut self, mem: &mut [u8]) -> bool { false }
    /// `env.vsync`: V0..V31 of the `Cpu` into the `JitState` at `state`.
    fn vsync(&mut self, mem: &mut [u8], state: u32);
}
```
`mem` is the engine's memory (`Engine::memory`): the host writes the software
TLB, the jump cache and the V registers into it.

### System mode (`vetro_jit::sys`)
```rust
pub trait SysPhys: PhysMemory {
    fn ram_read(&mut self, pa: u64, buf: &mut [u8]) -> bool;          // RAM only, no side effects
    fn ram_write(&mut self, pa: u64, data: &[u8]) -> Option<bool>;    // Some(true): watched page touched
    fn watch_code(&mut self, page: u64) -> bool;
    fn is_watched(&self, page: u64) -> bool;
    fn take_code_dirty(&mut self, out: &mut Vec<u64>);
    fn ram_region(&mut self) -> Option<(u64, *mut u8, usize)> { None }
    /// After watching a fresh page: false while other cores may still write
    /// it directly (ADR 0042); the JIT then leaves the block to the
    /// interpreter and reads it again later. Default true.
    fn watch_ready(&mut self, page: u64) -> bool { true }
}

impl<E: Engine> SysJit<E> {
    pub fn new(engine: E, cfg: SysJitConfig) -> Self;
    /// Translated regions only, at most `budget` steps.
    pub fn run(&mut self, cpu: &mut Cpu, mmu: &mut Mmu, phys: &mut dyn SysPhys, budget: u64) -> SysRun;
    /// The clock of the next `run` (MRS CNTPCT/CNTVCT in the regions).
    pub fn set_time(&mut self, c: Clock);
    /// ADR 0063: the lookup keys (`pc`, region parameters) of the regions
    /// compiled and still alive, sorted; their inner entries are not included.
    pub fn hot_starts(&self) -> Vec<(u64, u8)>;
    /// ADR 0063: these keys are translated at their next lookup instead of
    /// after the hot threshold. Only *when* code is compiled changes.
    pub fn seed_hot(&mut self, keys: &[(u64, u8)]);
}
pub struct Clock { pub steps: u64, pub cntvoff: u64 }
pub struct SysRun { pub steps: u64, pub next: Next }
pub enum Next { Jit, One, Cold }   // then: JIT, one interpreter step, interpreter up to the next branch
```
`SysJitConfig::names` names the region functions (above); lookups remember
the fetch translation per jump cache context and partial-TLBI generation
(ADR 0041), so a jump cache miss for a known region does not use the MMU.
The caller (`Machine::run`) does not call `run` when the interpreter
would take an interrupt, with PSTATE.IL or with an unaligned PC, and does not
grant more steps than those up to the next platform event. After
`YIELD`, `run` returns with `Next::Jit`: the caller rechecks interrupts.
`SysJitDyn` is the same as a trait object (for `Machine::set_jit`), with
`set_time`, the per-class profile (`profiling`, `profile_step`,
`profile`) and `hot_starts`/`seed_hot`.

Several cores (ADR 0042), settings of the whole JIT (a change forgets every
block): `set_yields(true)` (cores in turns) leaves WFE and YIELD to the
interpreter, which reports `SysEvent::Yield` and ends the core's turn;
`set_parallel(true)` (cores on host threads) makes DMB/DSB/ISB an
`atomic.fence`, LDAR/STLR atomic accesses on the inline path (a fence after
or around the host call), the exclusive loads followed by a fence and the
store-exclusives an `i64.atomic.rmw*.cmpxchg` against the monitor's value on
the software TLB's write entry (FAULT to the interpreter without it; STXP of
two doublewords always in the interpreter). `set_abort(flag)` and
`limit_addr()`: another core sets the flag and writes zero at the limit to end
the run at the next region boundary; `flush_writes()` forgets the write
entries of the software TLB (another core watched a page). `SysTarget` carries
`yields` and `parallel`. With several cores the machine gives no clock
(`set_time`): MRS CNTPCT/CNTVCT exits to the interpreter (the counter is that
of `steps / n`). Default threshold: 64 entries before translating. The machine
calls `set_time` before every `run`.

Code shared by the cores in parallel (ADR 0068): `set_share(Some(share))`
with one `vetro_jit::CodeShare` (`Arc`) for every core's JIT, given by
`Machine::start_parallel` (core 0) and `Core::set_jit` (the others), taken
back by `stop_parallel`. Only with `shared_table()` (a module with its own
table names this core's table entries). Every module a JIT compiles is
published (`Engine::share`) and its regions recorded by (settings, `pc`,
region parameters, instructions); a region about to be translated or
compiled (`install`, `compile_pending`) that another core published is taken
from that module (`Engine::adopt`, placed in a free chunk of this core's
table) instead. A JIT that drops a published module withdraws its regions.
`SysJitStats`: `published`, `adopted_modules`, `adopted`.

Precompiled hot code (ADR 0077, proposed; `vetro_jit::aot`): one module of
regions an earlier run compiled (`SysJit::aot_build`, each region rebuilt
from its key and signature, with `Chaining::Shared` and no names), its keys
in the custom section `vetro-aot` (format version, the translator's
fingerprint, then per region: settings tag, `pc`, region parameters,
words). `SysJit::set_aot` gives a JIT the parsed `AotIndex`; after the
shared code, `install` and `compile_pending` look a region up there by
(settings tag, `pc`, region parameters, words) and take it with
`Engine::aot_part` in parts of `batch` regions (one table chunk each),
counted in `adopted`, `adopted_modules`, `aot_regions`, `aot_parts`.
Invalidation, watches and eviction treat it as compiled code. A module from
another translator (other fingerprint) is refused whole.

### User mode (`vetro_jit::JitCpu`)
Like system mode since ADR 0026: regions in the engine's table
(`Engine::place`, one module per region), the dispatcher and the jump cache
in the area after `JitState` (`Engine::reserve`). `Host::resolve` writes the
missing entries for the already compiled regions of the address space.

## Coverage
Translated:
- arithmetic and logic (immediate, register, extended, with carry, with flags),
  MOVZ/MOVN/MOVK, ADR/ADRP, bitfield, EXTR, CCMP/CCMN, CSEL and variants,
  RBIT/REV/CLZ/CLS, divisions and variable shifts, multiplications, CRC32;
- MRS/MSR NZCV; all branches;
- integer LDR/STR (immediate, pre/post, register, literal), LDP/STP/LDPSW,
  LDAR/STLR;
- SIMD (ADR 0024): LDR/STR of B/H/S/D/Q registers (immediate, pre/post,
  register), LDP/STP of S/D/Q, DUP (element and general), INS, UMOV/SMOV,
  immediate MOVI/MVNI/ORR/BIC (in system mode only with CPACR_EL1.FPEN
  allowing them at the EL);
- SIMD/FP (ADR 0026): every memory-less instruction (integer, FP,
  cryptographic): inline the exact forms of integer SIMD (including the
  saturating ones with QC) and FMOV/FABS/FNEG/FCSEL, common FP arithmetic
  with the `rt.fp<k>` fast paths, the others with `env.simd`; LD1/ST1 of 1-4
  registers, LD1R, single-lane LD1/ST1, LD2..LD4/ST2..ST4;
- LDXR/STXR and variants in user mode too (ADR 0026);
- system mode only: DC ZVA, MRS of CNTPCT_EL0/CNTVCT_EL0 (at EL0 if
  CNTKCTL_EL1 allows them; without a clock they exit),
  MRS/MSR of TPIDR_EL0, TPIDRRO_EL0 (MSR only at EL1), TPIDR_EL1 and SP_EL0
  (at EL1; SP_EL0 with SPSel = 1), MRS of TCR_EL1, DCZID_EL0, CurrentEL (at
  EL1); at EL1 also MRS/MSR of DAIF, ELR_EL1, SPSR_EL1, MRS of ESR_EL1 and
  FAR_EL1, MSR DAIFSet/DAIFClr.

- system mode (ADR 0036): LDTR/STTR (at EL1 through the host with the
  permissions of EL0), MRS FPCR/FPSR and MSR FPSR (FP enabled), at EL1 MRS
  TTBR0/TTBR1/CONTEXTIDR/MIDR, MSR CONTEXTIDR, MSR TTBR0/TTBR1 (exit with
  `YIELD` after the instruction).
- ADR 0041: the cryptographic extension (AESE, AESD, AESMC, AESIMC, SHA1C,
  SHA1P, SHA1M, SHA1H, SHA1SU0, SHA1SU1, SHA256H, SHA256H2, SHA256SU0,
  SHA256SU1) and 64-bit PMULL/PMULL2 without `env.simd` (`rt.cr<k>`); LDTR/STTR
  at EL1 through the EL0 software TLB.
- ADR 0045: single-lane LD2..LD4 and LD2R..LD4R; UQXTN(2) inline; more
  `rt.fp<k>` fast paths (half-precision FCVTL/FCVTN and FCVT S/H, vector
  FRINT*, scalar pairwise FADDP/FMAXP/FMINP/FMAXNMP/FMINNMP, FMAXV/FMINV/
  FMAXNMV/FMINNMV, scalar by-element FMUL/FMLA/FMLS, vector FCVTZS/FCVTZU
  with fraction bits).

Left to the interpreter: literal LDR of V registers, single-lane ST2..ST4,
the other system
registers (MSR FPCR included), SVC/BRK/HVC, ERET, and in system mode also
WFI and cache maintenance at EL0. Coverage grows only with parity tests.

## Implementation notes
- **Imported memory.** `env.mem` is declared according to the configuration
  (`MemoryImport`): in the browser with threads a shared memory
  (`shared`) is needed.
- **Code watching in user mode.** It lives in `UserMemory`:
  `space_id` distinguishes address spaces, `watch_code(page)` marks
  translated pages, `take_code_dirty()` returns those written by stores,
  `poke`, mmap, munmap, mprotect, mremap and stack growth.
  Details in `crates/vetro-jit/src/driver.rs`. Mappings are whole
  pages (like Linux): the two halves of a Q access in the same page have
  the same permissions.
- **Watching in system mode.** It lives in `vetro_machine::Ram` (bitmap
  per physical page): every physical write goes through there.
- **Common tail.** All exits of a region jump to a tail that
  writes back the registers written by the region (loaded on entry even if
  not read), the lazy flags, `pc`, `steps` and the code.
- **In the browser** the dispatcher is called from Rust as a function pointer
  in vetro-wasm's table (`docs/specs/wasm.md`).
