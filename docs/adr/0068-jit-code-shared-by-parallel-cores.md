# ADR 0068 — JIT code shared by the cores in parallel

- Status: proposed (M4, 2026-12-03); measurements below. Follows ADR 0042
  (its 2026-12-03 amendment named this as the next lever), 0041 and 0049.

## Context
With the guest's cores in parallel (ADR 0042) each core runs in a Worker of
its own with its own JIT and its own JS engine: a Worker's `WebAssembly`
objects belong to it. On Android's cold boot each core's engine compiled
about 290,000 modules, as many as one core alone, and V8 optimized all of
them on background threads: with four cores on a four-thread host, compile
time per core went from about 75 s (two cores) to 250–300 s, and four cores
reached the home screen later than one. The cores mostly run the same code
(the kernel, and libraries every Android process maps at the same address
after the zygote fork).

A module cannot be shared as it is generated: each core groups the regions
that become hot on it into modules of `batch` (16), in its own order, so two
cores never produce the same module bytes. What can be shared is the
compiled `WebAssembly.Module`: it can be posted to another Worker
(structured clone; V8 shares the compiled code, and its tier-up, between the
Workers of an agent cluster), and instantiating it there costs far less than
compiling it.

## Decision
A registry of published regions, common to the cores' JITs
(`vetro_jit::CodeShare`, one per parallel run, `Arc` in shared memory), and
two engine operations (`Engine::share`, `Engine::adopt`; vetro-wasm imports
`vetro_jit.share` and `vetro_jit.adopt`, ABI 22):

- **Publish.** Every module a core's JIT compiles gets a process-wide id
  (a static counter) and is posted by its engine to every other core's
  engine; its regions are recorded in the registry by (JIT settings, `pc`,
  region parameters, instructions) → (id, index in the module, regions in
  the module).
- **Adopt.** When a region is about to be translated (`install`) or compiled
  (`compile_pending`, for the regions that waited in the batch), the JIT
  looks it up; if another core published it and that module reached this
  engine, the engine instantiates it (no compilation), the JIT places all
  its regions in a free chunk of its own table and records this one. Later
  regions of the same module reuse that instance.
- **Withdraw.** When the publishing JIT drops the module (eviction, reset)
  its regions leave the registry and its engine posts `{ forget: id }`;
  instances other cores already made stay theirs until they evict them.
- **Only with chaining through the shared table** (`Engine::shared_table`,
  ADR 0049: V8 13 and later, wasmtime). A module with its own table names the
  table entries of the core that compiled it.

Why it does not change what runs: a region's code is a function of its key,
its instructions and the JIT's settings (memory import, function names,
yields, parallel), and the registry matches on all of them — a region is
taken only where this core would have generated the same bytes. The
adopting core goes through the same steps as for its own code before
looking up the registry: it read the instructions, watched the page and
waited for `watch_ready` (ADR 0042); invalidation, code watches and TLBI
broadcasts act on its own cache exactly as for code it compiled, and the
regions reach this core's state only through the `state` argument and this
core's jump cache and table.

Plumbing: `Machine.startParallel` (web/node/vetro.mjs) connects every pair
of engines (the machine's, which runs core 0, and each core Worker's) with a
`MessageChannel` (`JitEngine.connect`); `shareJit: false` keeps every core's
code its own. Messages arrive when a Worker returns to its event loop (every
50 ms, ADR 0042); `tools/aosp/prebuilt-snapshot.mjs` now gives core 0's
thread a turn every 50 ms too (`--no-jit-share` for the comparison). The
native engine (wasmtime) uses one wasmtime engine per process and a map of
published modules, so the native parallel tests (litmus, the parallel boot
test) run with the sharing.

Adopted modules count against the adopting engine's code budget like
compiled ones (the budget stands for live code and the process's limits are
per process; counting them is the conservative choice).

## Tests
- `a_second_core_reuses_the_modules_of_the_first`
  (`crates/vetro-jit-native/tests/sys_parity.rs`): two JITs on wasmtime with
  one registry run the same random programs (self-modifying code, faults,
  TLB maintenance); both match the interpreter, the second compiles 3
  modules where the first compiled 202 and adopts 285 regions; red without
  the adoption; with own tables nothing is shared.
- `JIT engines of parallel cores share their modules` (`tests/web/unit.mjs`):
  two `JitEngine`s over a `MessageChannel`: the module is posted, adopted
  without compiling, runs, and is withdrawn when the publisher drops it.
- `crates/vetro-jit/src/share.rs`: the registry's keys and withdrawal.

## Measurements
Pending (workflow `smp-android.yml`, Node 24, shared against per core).
