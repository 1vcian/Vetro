# ADR 0061 — The dispatcher's round trips: measured, changes not taken

- Status: record (M10, 2026-12-01): the changes were measured and are not
  taken. Their code is kept under the tag `archive/jit-dispatcher` (commits
  1c235bb..27c83a0, reverted by 3bfda3c; the branch was deleted on
  2026-12-02). Follows ADR 0041, 0049,
  0056 and 0060.

## Context
After ADR 0060 the V8 profile of `android-perf.mjs --profile=light
--threshold=256` (build VM, Node 22 = V8 12.4) put `Cache::lookup` at about
4.5% self and `SysJit::run` at about 3.4%. It also showed about 79 M region
calls per `am start -W`, at about 25 instructions each. The question was
which dispatcher round trips cost the time and which can go.

### Counters (base c1f7cc7, one run with `--names`; `am start -W`, 2704 M instructions)

| What | Count |
|---|---|
| `NEXT` exits of the regions | 101 M: RET 33.9 M, BL out of the page 22.7 M, in the page 17.7 M, BR 10.8 M, other out 10.0 M, BLR 5.9 M |
| of which chained within a module (tail call) | 26.5 M |
| of which `CHAIN` (next region in another module, called by the dispatcher) | 66.0 M |
| of which jump cache misses (`env.resolve`) | 8.5 M: 3.8 M find a ready region, 4.7 M are cold code |
| `SysJit::run` calls | 17.8 M: 16.6 M end `Cold`; 6.3 M dispatcher runs |
| lookups | 21.6 M: 14.0 M answered by the cold front, the rest in the block map |
| jump cache installs over the same `pc` in another context | 0.70 M |
| jump cache installs pushing another `pc` out | 3.47 M |
| jump cache entries emptied by TLBIs by VA (1 GiB around the address) | 0.28 M, none in the very page of a TLBI'd address |
| code invalidations (each a new epoch) | 256 |

`CHAIN` exists only where V8 gives each importing instance its own copy of
the block table (V8 12, Node 22, ADR 0049). Chrome (V8 13 and later) uses
tail calls for all 92 M chained exits.

### Where the time is
The V8 CPU profile charges 9.9% of the whole run to the dispatcher function
(`wasm-function[1]`, `b0` of the dispatcher module). `perf record` (Linux,
`node --perf-basic-prof`, 40 s inside `am start -W`) gives it only 3.1% of
the main thread, so the V8 profile charges `b0` time that is not its own.
Main thread by category in `perf`:

| Category | Share |
|---|---|
| region code | 35% |
| interpreter and MMU | 20% |
| `Cache::lookup` and hash maps | 10.8% (0.8% of it the context map of `Cache::ctx`) |
| `Machine::run_cpu` | 7.2% |
| `SysJit::run`, dispatch, `JitState` | 5% |
| `rt.*` | 4.2% |
| dispatcher `b0` | 3.1% |

A micro-benchmark (Node 22 and Node 26, transfers between functions of
different instances, each doing a little work) gives about 7.5 ns per
transfer through a dispatcher loop and `call_indirect`, about 10.5 ns per
`return_call_indirect` within one module, and about 7 ns per tail call to an
imported trampoline. A `CHAIN` round trip therefore costs no more than a tail
call: the 66 M per `am start` are well under 1 s of 89 s of CPU, and no
cheaper path exists.

## What was tried
1. **Code writes empty only their pages' jump cache entries.** Before, a
   write to a code page started a new epoch for every context. The host
   kept the physical page of every jump cache entry it wrote (moved with the
   entry to the second way) and emptied only the entries of written pages.
   Resolves that found a region went from 3.78 M to 3.57 M.
2. **The context number memoised.** `Cache::ctx` hashed (EL, TTBR0 base,
   TTBR1 base) at every entry from the host; the change kept the last key
   and its number, cleared together with the map.
3. **Cold entries without a run** (`SysJit::enter_cold`, called by the
   machine before `set_time`/`run`). When `pc`'s key is in the cold front
   below the threshold, the entry is counted exactly as `run` would count it,
   and the block is interpreted as after `run` returned `Cold`. A key in the
   front has no variant, so no jump cache entry can name it. What a run
   updates first (code pages, table bases, the clock) does not change what it
   does with that key. A TLBI, a change of SCTLR/TCR/MAIR or an abort flag
   takes the whole run. In `am start -W` this covered 10.6 M of the
   16.7 M cold runs.

Tests (each red without its guard, tried):
- `code_writes_empty_only_their_jump_cache_entries`;
- `cold_entries_without_a_run_count_like_runs`: 60 random programs give the
  same trace and the same lookup, front, block and step counts with and
  without `enter_cold`;
- the existing `self_modifying_code_drops_the_hot_variant` and
  `eviction_keeps_the_execution` caught a missing clear and a stale
  memoised context, respectively.

`vetro-jit`, `vetro-jit-native` and clippy were green.

### Measured (build VM, Node 22, interleaved, 8 runs per side; wall s; guest instructions per phase identical in all 16 runs)

| Phase | base (c1f7cc7) | 1 + 2 + 3 |
|---|---|---|
| adb ready | 24.5/22.9/24.1/25.1/27.0/23.6/24.1/22.6 (24.2) | 23.8/23.9/24.3/26.0/24.7/23.6/22.1/24.4 (24.1) |
| pm install | 22.3/21.2/22.3/23.2/22.6/22.0/22.2/20.8 (22.1) | 21.2/21.2/22.2/23.6/22.3/22.3/19.8/21.4 (21.8) |
| am start -W | 65.3/63.9/66.9/66.2/66.9/65.5/64.3/63.1 (65.3) | 60.9/64.5/67.8/68.2/66.6/65.4/58.8/62.0 (64.3) |
| focused | 12.3/12.5/12.9/13.5/12.8/12.3/12.6/11.6 (12.6) | 11.3/12.4/13.0/13.2/12.4/12.0/11.7/11.5 (12.2) |
| app idle 20 s | 35.2/37.2/38.3/38.9/38.0/35.2/35.6/35.9 (36.8) | 34.2/34.0/36.5/43.0/34.8/34.1/32.3/33.1 (35.3) |
| total | 169.3/166.9/174.3/177.3/177.7/168.5/168.7/163.3 (170.7) | 160.7/165.5/173.3/184.2/170.5/167.4/153.2/162.1 (167.1) |
| CPU s, total | mean 244.4 | mean 239.7 |

The mean total is −2.1% (median −1.5%) and every phase is lower on average.
The branch runs, however, span 153–184 s against 163–178 s for the base: the
gain is within the spread. Under the acceptance rule (a gain clearly beyond
the spread) the code was reverted.

## Not done, and why (measured)
- **The context in the jump cache index.** A salt from the context, kept in
  the `JitState` area, was XORed into the index by the dispatcher, the chain
  tails and the host. Same-`pc` installs in another context went from
  0.70 M to 0, but evictions of other `pc`s rose from 3.42 M to 3.95 M, and
  resolves that found a region did not drop (3.57 M → 3.63 M). The jump
  cache is simply full. With the context in the index, the processes' copies
  of a library compete with all other code instead of only with each other.
  It cost two more instructions per chain tail and gave nothing: reverted
  before the A/B.
- **A return-address predictor for RET.** It would only save the inline jump
  cache probe of 33.9 M RET exits (a few ns each, about 0.1 s per
  `am start`). On V8 12 the return would still go through `CHAIN` whenever
  the caller is in another module.
- **Fewer `CHAIN` round trips on V8 12.** The micro-benchmark shows no
  cheaper transfer, and Chrome never uses `CHAIN`.
- **Exact TLBI ranges for the jump cache.** TLBIs by VA empty only 0.28 M
  entries per `am start`.

## What remains
The dispatcher proper is about 3% of the main thread. The jump cache's
misses (3.6 M resolves that find a region) are mostly capacity. ADR 0056
measured that a 64 K-entry jump cache barely helps. The cold path's
per-block costs remain: `Cache::lookup` on the block map, `run_cpu`, the
whole step at the start of each cold block. Removing the run's own overhead
gained about 2% at most. Next candidates:
- a cheaper block map for the hot lookups (7 M per `am start`, about 200 ns
  each, mostly cache misses);
- the interpreter on cold code (20%).
