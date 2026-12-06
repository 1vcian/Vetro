# ADR 0082 — What the JIT runs inline, and which guest routines are hot: neither is the lever

- Status: proposed (M4, 2026-12-05). A record of measurements and of two
  ideas not taken: more classes translated inline (B) and hot system
  routines run at host speed (D). It keeps a measurement mode (the JIT's
  base block counters) and a tool (`tools/aosp/hot-routines.py`), and
  states the fidelity rule any future host-speed routine must meet.
  Follows ADR 0026, 0041, 0045 (coverage and fast paths), 0062, 0063 and
  0077 (where the Worker's time goes).

## Context

Two hypotheses for a large speed-up:

- **B.** A meaningful share of the executed guest instructions is not
  translated to inline WebAssembly but goes through helper calls
  (`env.simd`, `rt.fp`, `rt.cr`) or the interpreter; translating the top
  classes inline (WebAssembly `simd128` for NEON, say) would multiply the
  speed of the code that uses them.
- **D.** A meaningful share of the executed instructions sits in a few
  routines with exact, well-known semantics (bionic's `memcpy` family, the
  allocator, zlib, BoringSSL, the kernel's `clear_page`/`copy_*_user`...),
  which the JIT's invisible hooks could run at host speed instead.

ADR 0077's breakdown of a visit was read as "69% of the Worker in optimized
translated code". That figure adds two different things: TurboFan code of
the JIT regions (35.9%) and TurboFan code of vetro-wasm itself (33.5%: the
machine, the MMU, the lookups, the interpreter's callers). The regions are
35.9% + 8.6% (Liftoff, before tier-up) ≈ 44%.

## The measurement mode

`SysJitConfig::profile` (`?jitprofile=1`, `android-perf.mjs --profile`,
`VETRO_JIT_PROFILE=1`) already counted the interpreter's instructions by
class and `env.simd`'s calls. It now also counts **every run of every
translated base block** (`vetro_jit::counts`): each base block of a compiled
region first adds 1 to a u64 of its own (`translate::module_counted`), one
counter per distinct base block (address, region parameters, words), so a
region compiled again after an eviction counts on the same one. The report
(`SysJit::path_report`, appended to `vetro_jit_profile`) gives:

- the instructions the regions executed by **path**: inline, memory access
  (the software TLB inline, `rt.ld*/st*` on a miss), `rt.nzcv`, `rt.fp`
  fast path, `rt.cr` crypto, `env.simd` (the interpreter through the host),
  "may exit to the interpreter" (`translate::path`, recorded by translating
  the block again with `translate::insn_paths`);
- the same by **class | path**;
- the hottest base blocks (`bb <runs> <steps> <el> <pc> <words>`), named
  offline by `tools/aosp/hot-routines.py`.

Nothing of the guest's execution changes: the counters live outside the
guest state, `JitState` and the area; counted code is never shared between
cores (ADR 0068). `counting_mode_changes_nothing_and_counts_the_regions`
(`vetro-jit-native/tests/sys_parity.rs`): 150 random system programs give
the interpreter's exceptions, registers and RAM; the counted total equals
the regions' steps plus less than a block for each block a fault, a store to
code or a YIELD left early (random programs fault often: +24% there; on
Android +0.7%); red with the counters removed from the regions.

`hot-routines.py` names a block **by its code bytes**, not its address: its
words are searched in the executable segments of every ELF file of the image
(the partitions and APEXes unpacked with `fsck.erofs --extract`) and in the
kernel's `Image`, at the same offset within a page as its pc; the symbols
come from `.symtab`, `.dynsym`, the MiniDebugInfo (`.gnu_debugdata`) and
kallsyms. A block found in exactly one place gives its file's load address;
the rest are placed by pc. With `--cpuprofile` it also digests V8 Worker CPU
profiles whose region functions are named `r<el>_<pc>` (`?jitcount=1`),
giving each sample to the nearest region on its stack: time per guest
function next to its instructions.

## Measured

Build VM (8 vCPUs), image fc198d7, the `light` phone from the VM's mirror,
one core (`?cpus=1`).

- **User path, counted**: Chrome 154 headless with WebGL2 (SwiftShader),
  `live-path.mjs --jit-profile` with a scroll of Settings (restore, three home taps, the
  drawer, Settings opened and its list scrolled three times (this branch's
  first `--scroll`; main's `--scroll N` replaced it at the merge), Home,
  Minesweeper installed and opened, Home, idle taps, a warm and a cold start
  of the app): 7.24 G instructions, of which the regions 6.93 G and the
  interpreter 306 M.
- **Cold boot, counted**: Node 22 (`android-perf.mjs --cold=120 --profile`),
  the first 120 guest seconds: 11.99 G instructions, regions 11.83 G,
  interpreter 160 M.
- **User path, timed by function**: a second Chrome run of the same path
  with `--jit-count --cpu-profile-actions 30` (named regions, no class
  profile): Worker CPU profiles of the first 30 s of the drawer, Settings,
  the first scroll, the install and the app's opening, 89.6 s busy.

### B: how the executed instructions run

| | user path | cold boot |
|---|---|---|
| regions: inline WebAssembly only | 62.0% | 66.1% |
| regions: memory access (inline TLB; runtime on a miss) | 32.5% | 31.4% |
| regions: inline + `rt.nzcv` | 0.40% | 0.78% |
| regions: `rt.cr` (AES, SHA, PMULL) | 0.49% | 0.43% |
| regions: `rt.fp` fast paths | 0.27% | 0.003% |
| regions: `env.simd` (interpreter through the host) | 0.02% | 0.00003% |
| interpreter: classes the JIT translates (cold code) | 4.22% | 1.32% |
| interpreter: classes it never translates | 0.04% | 0.01% |

(Shares of all executed instructions; region rows from the counted base
blocks, scaled to the regions' steps.) `env.simd`'s own calls, including the
`rt.fp` fallbacks: 2.2 M on the user path (0.03%), 3,182 in the cold boot.
The interpreter's never-translated classes are ERET, YIELD (with the cores in
turns), SYS (cache and TLB maintenance), MRS/MSR of the GIC and timer
registers, single-lane ST4, literal LDR of a vector register: 2.8 M on the
user path. NEON/SIMD as a whole, inline or not, is under 1% of the
instructions.

**So B has nothing to translate**: 99.2% of the regions' instructions (95%
of all) already run as inline WebAssembly, with the TLB check inline for
memory accesses; what runs elsewhere is the interpreter on *cold* code below the hot threshold,
which is a question of when to compile (ADR 0063, 0064, 0077), not of
coverage. The largest helper class, `rt.cr`, is 0.5%; translating it inline
would save a call per instruction on 0.5% of the instructions.

### D: which routines execute the most, and how much time they take

The 10,000 hottest base blocks (79% of the regions' instructions on the user
path, 87% in the cold boot), named; 0.3% of their instructions not found in
any file (ART's JIT code and anonymous code). Shares of the counted
instructions; "time" is the busy Worker time under the routine's regions in
the five CPU profiles (their own code and the runtime and host calls under
them):

User path, top functions:

| function | file | instructions | calls | time |
|---|---|---|---|---|
| `inflate_fast` | libz.so | 5.20% | 3,347 | 0.20% |
| `art::gc::collector::MarkCompact::MarkingPhase` | libart.so | 3.32% | – | 0.65% |
| `MarkCompact::VisitRoots` | libart.so | 1.70% | 243,134 | 0.20% |
| `art::dex::DexFileVerifier::CheckIntraStringDataItem` | libdexfile.so | 1.52% | 118,787 | 0.00% |
| `nterp_helper` | libart.so | 1.11% | – | 0.38% |
| `unmap_page_range` | kernel | 1.07% | 36,421 | 0.11% |
| scudo `Allocator::allocate` | libc.so | 0.94% | 407,101 | 0.29% |
| `MarkCompact::CompactPage` | libart.so | 0.85% | 5,121 | 0.11% |
| libjpeg `encode_mcu_gather` | libjpeg.so | 0.80% | 11,132 | 0.04% |
| `clear_page` | kernel | 0.73% | 151,821 | 0.17% |
| `NterpGetInstanceFieldOffset` | libart.so | 0.71% | 374,721 | 0.17% |
| `__memset_aarch64` | libc.so | 0.53% | 603,800 | 0.14% |
| `__arch_copy_from_user` | kernel | 0.50% | 149,452 | 0.20% |
| `__memcpy_aarch64_simd` | libc.so | 0.48% | 896,080 | 0.24% |

By family (user path; cold boot instructions in brackets):

| family | instructions | time |
|---|---|---|
| bionic `mem*`/`str*` | 1.63% [1.50%] | 0.51% |
| kernel `memcpy`/`memset`/`memmove`/`clear_page`/`copy_page`/`copy_*_user` | 2.46% [3.48%] | 0.87% |
| zlib | 5.84% [0.01%] | 0.23% |
| crypto (BoringSSL, kernel AES/SHA) | 0.93% [6.81%] | 0.32% |
| scudo allocator | 2.43% [1.36%] | 0.82% |
| ART GC (MarkCompact) | 10.05% [0] | 2.16% |
| ART nterp (the interpreter of uncompiled apps) | 6.00% [0] | 2.01% |
| dex verifier and dex file | 6.58% [0] | 0.02% |
| libjpeg, Skia, hwui | 3.56% [0] | 0.57% |
| selinux regexes (pcre2) | 0.11% [18.84%] | 0.14% |
| dynamic linker | 1.01% [3.86%] | 0.01% |

The cold boot's first two minutes are dominated by work the image chooses:
`pcre2_match`/`match`/`_pcre2_strlen` with libselinux's `regex_match` 18.8%
(file contexts matched at boot), RSA in apexd (`montMul`) and libcrypto
(`__bn_sqr8x_mont`) 8%+ (APEX signature checks), the kernel's
`LZ4_decompress_safe` 3.5%, the kernel's `vsnprintf`/`format_decode` 3.4%,
the dynamic linker's symbol lookups 2.4%.

Where the busy Worker's time went in those five windows (self time):
region code 37.9%; JIT module, dispatcher and runtime functions not named
(mostly V8's lazy compilation of regions, ADR 0077) 9.3%; the machine loop
(`Machine::run_cpu`) 5.5%; `Cache::lookup` 4.3%; `SysJit::run` 3.8%;
`new WebAssembly.Module` 2.3%; the interpreter (execute, decode, RAM and MMU
reads) about 8%; `rt.ld*` (software TLB misses) 2%.

### Instructions are not time

A tight guest loop is the cheapest code the JIT runs. The micro-benchmark
`bench_hot_loops_jit_against_host` (`sys_parity.rs`, ignored; wasmtime
(Cranelift), see "The micro-measurement" below) and the user path's figures
agree: Android averages 12–27 MIPS while the path's actions run, and a hot
copy loop runs at hundreds of MIPS in the same JIT. On the user path zlib's
`inflate_fast` was 5.2% of the instructions and 0.2% of the sampled time;
the classic memory routines (bionic and kernel) 4.1% of the instructions and
1.4% of the busy time. The time goes to code that is entered often and runs
briefly: region entries and exits, lookups, cold code in the interpreter,
compilation.

## Decision

1. **B: not taken.** No class of instruction is worth translating inline;
   coverage work is closed until a counted run shows a class above 1%.
2. **D: closed** (2026-12-05: at most 1.3–2.6% of the busy Worker, not worth building). The routines with exact, well-known semantics
   (bionic's `mem*`/`str*`, the kernel's copy and clear routines, zlib,
   BoringSSL, scudo) are about 12–14% of the instructions of the user path
   and about 2.7% of the busy Worker's time. Run at host speed, at most
   that 2.7% (≈2.5% with the remaining overhead) could be saved, less than
   the run-to-run spread of the path (ADR 0077: 65–90 s for the same five
   actions), at a high fidelity cost (below). The routines that do take
   time are ART's own (GC, nterp: 4.2% of the time), which have no simple
   semantics to replace.
3. **The counting mode and `hot-routines.py` stay**, as the way to check
   these numbers again (a new image, compiled apps, a new translator).
4. **The levers**, ranked by the same measurements: the transitions between
   regions and the host (lookups, `SysJit::run`, the machine loop: ~14% of
   the busy Worker), compilation (lazy Liftoff and module creation: ~12%,
   ADR 0077), cold code in the interpreter (~8% of the time for 4.2% of the
   instructions), and image-side work in the cold boot (selinux regexes,
   APEX signature checks).

## The fidelity rule for a host-speed routine

If D is ever taken, a replacement must be invisible to everything the
project guarantees. The rule proposed:

- **The guest executes its own code.** A replacement is an optimization of
  the translation of specific code, not a substitute for a function: it is
  chosen by the **code bytes** of a region (the words the JIT already keys
  regions by, ADR 0068/0077), never by a symbol or an address, so a patched,
  relocated, self-modified or different build of the routine is never
  replaced. QEMU stays the oracle: the replaced region must produce what the
  emulated region produces.
- **Architectural state exactly as emulated**: every register the routine
  writes (the clobbered temporaries x3–x17 and v0–v31 too, not only the
  calling convention's results), NZCV, FPSR, the exclusive monitor, SP, PC,
  and memory byte for byte. The practical form is *bulk iterations of a
  recognized loop*: the host does k whole iterations of the loop body at
  once and leaves the final iterations (and the routine's head and tail) to
  the normal translation, so the final registers come from the emulated
  code.
- **The instruction count is the clock.** The k iterations add exactly the
  steps they replace; k is bounded so that `steps` never passes the run's
  `limit` (the next platform event), so interrupts, timers and preemption
  arrive at the same instruction as when emulated, and record/replay
  (ADR 0019) stays exact.
- **Faults exactly as emulated**: the bulk covers only bytes whose pages
  have software TLB entries with the needed permission for both the source
  and the destination (Normal memory, not watched code: a store to code must
  STOP at the same instruction), no page crossing outside them, and no
  overlap that would change the result of the loop's own order (a forward
  copy with `dst - src` smaller than the bulk); anything else runs the
  emulated loop, which faults at the right instruction.
- **Parallel cores**: the bulk performs the same accesses at the same
  granularity as the loop (aligned 8- or 16-byte loads and stores, never a
  byte-wise `memory.copy` where the guest did single-copy-atomic accesses),
  or is off with `set_parallel`.
- **Snapshots** happen between runs, so never inside a bulk; nothing new to
  save.
- **Analysis**: the counters, stops (`set_stops`) and breakpoints see the
  same instructions: a region with a stop is never replaced, and the base
  block counters count the k iterations.
- **Tests**: interpreter/JIT parity on random inputs (alignments, lengths,
  overlaps, faulting pages, watched pages, step limits inside the bulk) and
  the differential set against QEMU, before any default.

## The micro-measurement

`bench_hot_loops_jit_against_host` times, after a compiling warm-up and a
parity check against the interpreter, bionic's copy loop shape (two LDP Q
and two STP Q per 64 bytes) over 4 KiB and a byte-at-a-time scan (strlen's
shape) through the JIT, against the host doing the same work.

Build VM, a timing job (alone), release build, wasmtime (Cranelift, not
V8), three runs:

| loop | JIT | host | host faster by |
|---|---|---|---|
| copy 4 KiB (20.8 M guest instructions) | 0.39–0.40 ns/byte, 318–323 MIPS | 0.016 ns/byte | 24–25× |
| byte scan of a 999-byte string (40.1 M) | 5.10–5.15 ns/byte, 390–393 MIPS | 0.564–0.576 ns/byte | 9× |

So a host implementation of `memcpy` would make the copy itself ~25×
faster, and of a byte scan ~9×. But these loops already run at 320–390 MIPS
through the JIT, 12–30 times the 12–27 MIPS Android averages on the user
path: their instructions are the cheapest the JIT runs, which is why 4.1% of
the instructions (the memory routines) were 1.4% of the time. Running them
at host speed would save at most ~1.3% of the busy Worker (1.4% × (1 −
1/25)); zlib, crypto and scudo added, at most ~2.6%.

## Ideas from similar projects (read 2026-12-05; nothing copied)

Read through GitHub's API and the web only, as data: copy/v86 (an x86 to
WebAssembly JIT in the browser; its LICENSE is BSD-2-Clause, checked; no code
taken), the QEMU WebAssembly TCG backend series (Kohei Tokunaga, v4,
"wasm: Add Wasm TCG backend based on wasm64"; GPL-2.0, ideas only), and the
WebAssembly compilation hints proposal. The bounds below come from this
ADR's runs: the second user path run (`--jit-count`) executed 7.05 G
instructions in the regions through 392 M region calls (41 M from the
dispatcher, 351 M chained), **18 instructions per region call**; exits by
kind: RET 32.8%, BL out of the page 23.4%, **in the page 21.8%**, other
page 9.0%, BR 8.1%, BLR 5.0%. Host loads and stores (software TLB misses):
10.1 M and 3.7 M, of which unaligned 0.8 M. All savings are **upper
bounds**.

| idea | v86 / qemu-wasm | Vetro now | upper bound of the saving | cost | cheapest experiment (counted, no timing job) |
|---|---|---|---|---|---|
| inline TLB check per access | v86 (`gen_safe_read`): one i32 entry per 4 KiB page of the whole 32-bit space (no tag), `entry & mask == TLB_VALID` folds valid, user and write permission and "has code"; a second test `addr & 0xfff <= 0x1000 - size` allows any unaligned access inside the page; address `(entry & !0xfff) ^ addr`. About 22 WebAssembly instructions for a 2–8 byte load, 18 for a byte | `tlb_hit`: a 64-bit tag compare that also checks alignment, then the addend: about 21 instructions; the table index is `state + ...` (two instructions v86 does not need: its table is at a constant address) | the check is already as short; the two instructions of `state` are ≈10% of the check, and memory accesses are 34% of the regions' instructions: under 1–2% of the busy Worker. Unaligned accesses in a page (v86's extra test) reach the host 0.8 M times out of ~2.4 G accesses: nothing | small (a constant table address: `state_addr` is fixed per JIT) | count the WebAssembly instructions per access in a unit test (`translate` of 100 LDRs) before and after; then V8's code size for the same module (`--print-wasm-code` instruction count), in Node on the Mac |
| compiled unit = a whole page | v86 compiles all known entry points of a page (up to 3 pages, 250 extra blocks) into one function, a `br_table` on the entry, loops inside; one function per module, at most 900 modules; no chaining: every exit goes back to the main loop | regions of at most 64 instructions in one page, 16 regions per module, chained with `return_call_indirect` | at most the 21.8% of region calls that exit to another place in the same page (they would become branches inside one function: no register write-back and reload, no jump cache check); the value of a transition is not measured yet | large (a new unit shape, bigger functions for V8's lazy compilation, the hint and precompiled formats change) | from the counted run, the WebAssembly instructions of the prologue and the shared tail (register loads, write-back, chain checks) against those of the bodies, weighted by the base blocks' runs: the share of executed WebAssembly that is transition. If it is under ~20%, a page unit saves under ~4% |
| much higher hotness threshold | v86: a page is compiled after 200,000 interpreted instructions in it; qemu-wasm: a translation block becomes a module after 1,500 runs (`INSTANTIATE_NUM`) and its instances are capped (browsers run out of memory), interpreting (TCI) until then | 64 entries of a region (ADR 0063/0064 hint compiles known-hot code early) | compilation costs ~23% of the Worker (Liftoff code 8.6%, lazy Liftoff compile 7.2%, our translation 4.8%, module creation 2.2%; ADR 0077); the interpreter costs ~8% for 4.2% of the instructions, so each point of instructions moved to it costs ~2% of the time: a higher threshold pays only if it removes compilation of code that runs few times | one number to change | `android-perf.mjs --threshold=64/256/1024/4096` in Node (deterministic, a functional job): interpreter steps, regions and WebAssembly bytes compiled per phase; the counted base block runs of this ADR also give, offline, which regions would never reach a threshold T and what they execute |
| asynchronous compilation | v86 compiles with `WebAssembly.instantiate(bytes)` (a promise), keeps interpreting, installs the function in its table when ready, one compilation at a time | `new WebAssembly.Module` on the machine's Worker (ADR 0038, 0077) | module creation 2.2% of the Worker; the lazy Liftoff compile (7.2%) also moves off the Worker only if V8 compiles an asynchronously compiled module eagerly, which its trace must show | medium (the regions arrive later: more interpreter meanwhile) | V8's `--trace-wasm-compilation-times` in Node: functions compiled lazily on the Worker with `new WebAssembly.Module` against `WebAssembly.compile` for the same modules (a count of functions, not a time) |
| WebAssembly compilation hints | – | – | none today: the proposal is at **phase 2** (WebAssembly/proposals README), and Chrome's `--wasm-compilation-hints` is off by default (ADR 0077: Chrome 154 and 158) | – | – |

qemu-wasm's other choices (one module per translation block, a global cap
on instances with eviction of the older half) are what Vetro already does
better: 16 regions per module and eviction by use (ADR 0041).

## The time outside the regions (2026-12-05)

The same `--jit-count` run's Worker CPU profiles, each sample given to the
first recognisable frame from its leaf, against the same 30 s window's own
JIT counters (Minesweeper opening: 29.0 s busy, 569 M region instructions,
16.7 M interpreted; the install and Settings windows within a few points):
region code 39%; the dispatcher and V8's lazy Liftoff compilation 10%; the
machine loop (`run_cpu`: clock and interrupt checks, `sync_irqs`) 10%; the
interpreter 9%; `SysJit::run` entry and exit (state copies, `set_time`,
`Engine::run`) 6%; our compilation 6%; jump cache misses resolved by the
host 5%; software TLB misses 4%; devices, GL, snapshot and JS glue 8%.

| cost | measured |
|---|---|
| one guest instruction in a region | 20 ns (31 M region calls, ~366 ns each with its 18 instructions) |
| one host round trip (`SysJit::run` call) | ~2.2 µs (2.15 M in the window) |
| one jump cache miss resolved by the host | ~0.69 µs (2.13 M) |
| one interpreted instruction | 155 ns; ~0.53 µs with the round trips it causes |
| one module compiled (16 regions: translation, `Module`, lazy Liftoff) | ~3.6 ms |

85% of the round trips (1.83 M of 2.15 M) are cold code: a lookup finds a
region below the hot threshold, the interpreter runs ~9 instructions to the
next branch and the JIT is entered again. YIELD after an unmasking MSR DAIF
is 23% (overlapping); faults and SVCs together about 1% (exception entry and
ERET are not a lever). The round trips' own host code is 21% of the busy
Worker, 30% with the interpreted instructions they exist for: the largest
bucket outside the regions, and the next speed work (a cheaper cold
excursion that stays inside `SysJit::run`, `jit/cold-trips`, and the
threshold sweep). Also measured, not built now: a check of a pending
interrupt inside the region after an unmasking MSR DAIF instead of the YIELD
exit (at most ~4–5% of the busy Worker; the interrupt must still be taken at
the same instruction as in the interpreter); a larger jump cache
(`jit/jump-cache`, at most ~3–4%). The chain overhead inside region code
(RET, BL across pages, in-page exits) cannot be separated from the region
code in these profiles: page units and return caches stay unbuilt until it
can.

### Follow-up measurements (2026-12-05)

All on the build VM, image fc198d7, the `light` phone, one core, Chrome with
`live-path.mjs --jit-count` (functional jobs: counts and profile shares, no
timings).

- **Threshold.** Cold boot in Node, 60 guest seconds: round trips 11.6 /
  21.0 / 42.4 / 89.2 M and modules 9,834 / 7,370 / 5,333 / 3,168 at
  thresholds 64 / 256 / 1024 / 4096; user path: 14.25 / 12.79 / 20.83 M
  trips at 64 / 256 / 1024. Raising the threshold multiplies the trips faster
  than it saves compilation: it stays 64.
- **Jump cache.** Evictions 8.22 / 4.51 / 3.80 M and host lookups 12.94 /
  9.84 / 9.82 M at 8192 / 32768 / 65536 entries: 32768 taken
  (`jit/jump-cache`).
- **The JIT hint.** A hint saved after a full session (40,029 starts against
  the published 25,857) removes about 20% of the cold trips, 40–45% in the
  first taps and the drawer, but about 1.7 M stay when Settings first opens:
  code that runs too few times to become hot.
- **Cold code inside the run** (`jit/cold-trips`, prototype). Plain steps
  inside `SysJit::run` up to the next branch instead of a round trip: round
  trips 14.9 M → 2.3 M (cold 13.1 M → 0.5 M), parity and CI green, but the
  time outside the regions did not fall (55.0% → 54.3% of the busy Worker,
  first version 51.4% → 55.6%). The machine loop's own share went
  (`run_cpu` 4–5% → 0.7%), and the excursions' own work stayed: the lookup
  that finds the code cold, the state copies to re-enter the dispatcher,
  decoding and executing each instruction. So most of the measured ~2.2 µs
  per round trip is the excursion's work, not the boundary: not taken.
  What remains for cold code is making it cheaper to run (the interpreter's
  decode and execute, ~9% of the busy Worker) or to compile.
  The two versions, so that nobody retries it from the old bound (branch
  `jit/cold-trips`, not merged; CI green for both):
  - v1 (288ca06): the plain steps with a copy of the whole `Cpu` before
    each step and a fetch translation per step. Round trips 14.77 M → 2.49 M
    (cold 12.81 M → 0.54 M); `run_cpu` self 5.1% → 0.7%, but `cold_steps`
    self 5.8% and `step_plain` 6.4% new: outside the regions 51.4% → 55.6%
    of the busy Worker.
  - v2 (4a5e5c9): the code page cached by TLB stamp and the copy only for
    instructions that can touch memory or fault. Round trips 14.88 M →
    2.27 M (cold 13.09 M → 0.53 M); outside the regions 55.0% → 54.3%.
  - Why: the ~2.2 µs per round trip measured above was mostly the
    excursion's own work, which stays inside the run: the lookup that
    finds the code cold, the `JitState` copies to enter the dispatcher
    again, decoding and executing each instruction. The boundary itself
    (the machine loop, `run_cpu`) was ~4–5%.

## Off by default (what this ADR adds to the code)

- The base block counters exist only with `SysJitConfig::profile`
  (`?jitprofile=1`, `--profile`, `VETRO_JIT_PROFILE=1`). Without it
  `SysJit::counts` is `None`, `compile_pending` passes no counters, and the
  translator emits exactly what it emitted before:
  `counting_off_emits_the_same_code` (`translate.rs`) checks that
  `module_chained` equals `module_counted` without counters and with zero
  addresses, that recording the paths does not change a function, and that
  real counters do change it; and 20,000 random regions in 5,000 modules
  hash the same (FNV over 34,292,880 bytes) with this branch's `vetro-jit`
  and with the one it branched from (4d0a1a5).
- Code sharing between cores (ADR 0068) is refused only when counting is
  on.
- The machine loop does nothing extra: `Machine::jit_path_report` runs only
  when asked (`vetro_jit_profile`, i.e. with the class profile on).
- The tools (`hot-routines.py`, the bench, `android-perf.mjs` writing the
  profile after a cold boot) run only when invoked.

## The first ~40 s after a restore (a bound for another agent)

Another agent saw the host run guest code at about a tenth of its later
speed for ~40 s after a restore, every core's Worker mostly in the
interpreter. These profiles do not cover that window (they start at the
drawer). In the windows they do cover, the interpreter's ~9% of the busy
Worker splits into: executing and memory access ~40%, decoding ~22%, the
fetch translation (`SysBus::translate` and the page walk) ~25%, the
per-step loop (`step_system`) ~10%. So:

- a **decoded-instruction cache** (per physical code page, valid while the
  TLB stamp holds) removes at most the decode and the fetch translation,
  ~45% of the interpreter's time: if the window is ~70% interpreter, at
  most ~30% of the window's Worker time;
- **cheaper compilation of code that runs a few dozen times** cannot be
  bounded from these profiles: it needs the window's own split between
  interpretation and compilation, and how many times its cold regions run.

The measurement that gives both, one functional job: `live-path.mjs
--jit-count --cpu-profile-ready 40` with one core, the Worker profile
digested by sample category (the classification used here) and by
interpreter function (decode, translate, execute), and the JIT counters of
the same 40 s from the timeline (interpreted steps, cold trips, regions
compiled, lookups of regions still cold).

## Consequences

- Speed work goes to the transitions, compilation and cold code (above),
  and the image's boot work goes to its owner (M5).
- With apps compiled (`android/compiled-apps`), nterp's 6% and the dex
  verifier's 6.6% of the user path's instructions mostly move into compiled
  code and to install time; the classic routines' share of what remains
  grows a little, but their time share stays small: the decision holds.
- Where the time goes in the first 40 s after a restore, per Worker (decode,
  execute, MMU, compilation, dispatch, translated code, waiting): the table
  in ADR 0084.

## Maintenance burden

1/5. The counters are a measurement mode (off by default, one branch per
compiled base block when on); the tool is a script.
