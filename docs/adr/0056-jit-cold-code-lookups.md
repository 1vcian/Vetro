# ADR 0056 — JIT lookups on cold code: what the misses are, a cold front

- Status: accepted (M10, 2026-12-01). Extends ADR 0041 and 0049.

## Context
Opening Settings in Chrome (`live-path.mjs --jit-count`) ran at 22 guest
MIPS, with 3.7 M resolves and 2.2 M jump cache probes in 30 s, and a Worker
profile with `Cache::lookup` at 9.4%, the dispatcher at 9.6% and the
interpreter's functions (`Ram::read`, `step_system`, `run_cpu`,
`MmuBus::translate`, `execute`, `decode`) at about 23%. The question was
why there are millions of jump cache misses and so much interpreter time.

New counters (`SysJitStats`, additive in `vetro_jit_stats`; `interp_cold` in
`vetro_perf`) answer it. `android-perf.mjs --profile=light --threshold=256`
(the app's threshold, `web/app/worker.mjs`; the script's default 64 is the
benchmarks') on the build VM, Node 22; phase `am start -W`, 2704 M
instructions:

| What | Count |
|---|---|
| interpreted | 143.3 M (5.3%), 142.8 M of them on cold code |
| `SysJit::run` calls | 17.8 M: 16.6 M end `Cold` (8.6 instructions interpreted each), 0.5 M `One` |
| resolves | 8.5 M: 3.8 M find a region, 4.7 M are cold code reached from a region |
| lookups by `run` | 17.8 M: 16.1 M below the threshold, 0.43 M new, 0.13 M waiting for compilation, 0.37 M `One` |
| jump cache installs that push out another `pc` | 3.5 M; same `pc`, another context (another process): 0.7 M |

So the misses are mostly not jump cache misses of hot code: they are the
entries into code below the hot threshold (256), which the interpreter runs
one basic block at a time, with a `SysJit::run`, a lookup in a block map of
hundreds of thousands of entries, and often a resolve before it, for every
block. A Node CPU profile of the whole run: regions 32%, dispatcher 8.5%,
`Cache::lookup` 5.8% (its hash probe alone 5.0%, measured with the probe
out of line), the interpreter's functions about 23%, `SysJit::run` 3.1%.
The interpreter costs about 150 ns per instruction there, mostly cache misses
on code and data that are cold by definition.

## Decision
1. **A missed resolve hands its lookup to the run.** The dispatcher's
   resolve now counts like the lookup of `SysJit::run` (`count` is gone: every
   lookup counts) and leaves its outcome in `Cache::missed`; the dispatcher
   returns at once, and the run takes the outcome instead of probing the
   jump cache and looking up again (4.7 M lookups less per `am start`). A run
   that ends on its budget right after such a resolve counts that entry once
   more at the next run: deterministic, it only moves a block's compilation
   by one entry.
2. **A cold front** (`Cache::front`): 16 K direct-mapped slots of
   `(key, count)` (384 KiB) hold the counts of recently entered cold code
   (no variant, below the threshold). A key is in the front or in the map,
   never both: a new key goes to the front, the one it replaces goes to the
   map with its count, a cold map entry with nothing else comes back to the
   front when entered, a key reaching the threshold or getting a region
   (`record`) moves to the map with its count, and the front is emptied
   wherever the map loses its cold entries (eviction, reset, forgotten
   blocks). The counts are exactly the map's: the same blocks compile at the
   same entries (`blocks` and `jit_steps` per phase identical to main). 87% of
   the cold lookups are answered by the front (14.0 M of 16.1 M).

### Measured (build VM, shared, Node 22, interleaved; wall s, same guest instructions)

| Phase | main (4 runs) | this ADR (3 runs) |
|---|---|---|
| adb ready | 25.5/25.8/26.3/26.4 | 26.1/25.8/26.4 |
| pm install | 23.8/24.0/24.9/24.5 | 24.6/25.3/23.7 |
| am start -W | 72.4/69.9/76.3/75.6 | 74.0/72.3/71.4 |
| focused | 13.0/12.8/14.6/13.8 | 13.5/13.0/12.6 |
| app idle 20 s | 36.5/36.1/39.1/37.7 | 37.2/35.8/35.7 |
| total | 181.6/179.1/191.9/189.2 (185.5) | 186.0/182.5/180.2 (182.9) |

`Cache::lookup` goes from 5.8–6.4% to 4.0% of the profile (plus 1.0% of map
inserts for the keys the front pushes out): about 1.5% of the CPU, the
−1.4% of the means, within the VM's run-to-run spread (±4% per run here). A
small, safe gain; the cold path's cost is elsewhere (below).

## Not done, and why (measured)
- **A larger jump cache** (65536 entries instead of 8192, with per-range
  tracking so a TLBI by VA does not scan it): resolve hits 3.8 M → 3.0 M per
  `am start`, wall unchanged (185.1/178.8 total). The jump cache is not
  where the time goes; same `pc` in another process (0.7 M) would need the
  context in the index, in every chain tail.
- **Smaller map entries** (the hot part boxed, 32-byte buckets): no gain,
  slightly slower (187.0/183.6): the hot lookups pay a pointer chase.
- **Another hot threshold** (with this ADR's build): 64 interprets half as
  much (68.8 M in `am start`) but compiles twice the wasm and evicts more
  (`app idle` 46 s against 36.6); 128 in between (214.9/184.0 total); 256
  stays best in Node (186.8/190.7), as the app found in Chrome (`worker.mjs`).

## What remains
The interpreter on cold code (~23% of the CPU for 5% of the instructions)
and the dispatcher (8.5%). Next candidates: a cheaper interpreter step for
cold blocks (`Machine::run_cpu` re-checks the clock, the IRQ line and the
profile flag at every step: 4.4% self), and fewer region calls through the
dispatcher (79 M per `am start`, 25 instructions each).

## Verification
- `sys::tests::the_cold_front_counts_like_the_map`: keys sharing a front slot
  and a region recorded while its key is in the front; every lookup gives
  what a plain count gives. Red if a pushed-out key loses its count, or if
  `record` forgets the front's count (both tried).
- `vetro-jit`, `vetro-jit-native` (sys parity, TLBI, eviction, background
  compilation), `VETRO_JIT=1` `vetro-linux-tests` and the kernel boot test on
  the build VM.
