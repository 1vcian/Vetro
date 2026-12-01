# ADR 0060 — Why the JIT's accesses reached the host, and the fixes

- Status: accepted (M10, 2026-12-01). Extends ADR 0024 (software TLB),
  0036 (TLBI by VA) and 0041 (TLB groups).

## Context
ADR 0059's profile of `android-perf.mjs --profile=light --threshold=256`
(build VM, Node 22) put about 2.5% of the CPU in the JIT's slow loads
(`vetro_jit_ld` → `SysHost::ld` → `Ram::read`) and another 2.5% in the
software TLB fills (`translate_fill`/`walk_tables` through `RamOnly`), with
11.5 M host loads in `adb ready` alone. The question was why the regions'
accesses leave the software TLB.

New counters (`SysJitStats::ld_why`/`st_why` by `sys::Why`, `ld_el0`,
`st_el0`, `flushed_entries`, `flushed_base`; additive in `vetro_jit_stats`,
printed by `android-perf.mjs`) classify every access that reaches the host:
refused before translating (page crossing, SCTLR_EL1.A, big-endian), MMU
fault, MMIO, LDTR/STTR with the EL0 tables of other bases, RAM the engine
cannot reach, unaligned without an unaligned TLB entry, and for the rest
what the slot of the aligned table held: nothing (`Cold`), nothing after a
flush emptied this very page (`Flushed`), another page (`Conflict`), the
page that pushed this one out (`PingPong`), the same page with another top
byte (`Tbi`), or this page (`Present`); stores to watched code, to pages a
deferred snapshot traps, and DC ZVA apart. A per-slot shadow of the last tag
that left it (host side, measurements only) tells `Flushed`/`PingPong` from
`Cold`/`Conflict`.

### What they were (main, one run; `am start -W`, 2704 M instructions)

| Loads (48.6 M) | | Stores (10.1 M) | |
|---|---|---|---|
| unaligned | 36.1 M | DC ZVA | 6.7 M |
| ping-pong | 9.5 M | unaligned | 1.8 M |
| conflict | 1.2 M | ping-pong | 0.3 M |
| cold | 0.7 M | TBI alias | 0.3 M |
| LDTR (other bases) | 0.6 M | cold, flushed | 0.6 M |
| flushed, TBI alias | 0.5 M | | |

The whole run: 119 M host accesses and 102 M software TLB fills.

1. **A bug in the unaligned TLB's fast path (ADR 0024, since M4).** The hit
   test was `(va & (n - 1)) & tag_hit & in_page`: the misalignment itself,
   not a boolean, ANDed with 0/1 values, so only odd offsets could hit. Every
   4-byte access at offset 2 and every 8-byte access at offset 2, 4 or 6
   (ART's 4-aligned 8-byte fields, UTF-16 strings, dex code) went to the host
   at every execution, and its fill pushed the aligned entry of the same slot
   out (the ping-pong that followed).
2. **DC ZVA was always a host call** (bionic's `memset`).
3. **Conflicts in a 512-entry direct-mapped table** (2 MiB of reach) indexed
   by the low bits of the page number: two pages alternating in one slot.

## Decision
1. **The fix**: `(va & (n - 1)) != 0`. Test
   `unaligned_tlb_serves_even_misalignments` (red before: 589 + 598 host
   accesses for 200 iterations).
2. **2048 entries per table** (8 MiB of reach instead of 2), index still
   the low bits of the page number (`area::tlb_slot`); the shared JIT memory
   is 1 MiB.
3. **A second way for the aligned tables** (`area::tlb2`): a fill that pushes
   a valid entry out moves it there (listed in the group of its own half);
   the runtime's paths (`rt.ld<el>_<n>`, `rt.st<el>_<n>`, the pairs) look at
   it after a miss in the first way, the inline path does not (its code is
   unchanged). It also keeps a tagged and an untagged pointer to the same page
   (TBI), which share a slot.
4. **DC ZVA in the regions**: a page in the unaligned write TLB is Normal
   memory (an unaligned access or a DC ZVA succeeded there), so a DC ZVA
   there is a `memory.fill` of 64 bytes; the host fills that entry after a DC
   ZVA that succeeded, if SCTLR_EL1.A is 0. Device pages (in the aligned
   write TLB after aligned stores) still fault.
5. **Flushes and range TLBIs by list.** TLBIs by VA (ADR 0036) checked all
   the tables' entries; they now check only the entries the TLB groups listed
   (a group that lost count is scanned, as before). A group lists each slot
   once (a bitmap per group; before, every fill was appended, duplicates
   included), so a list is bounded by the slots its group filled;
   `TlbGroup::MAX` is 4096. Range TLBIs skip the groups of the other half
   of the address space (no range there). `tlb_scanned` counts the entries
   looked at: `adb ready` 276 M with lists of every fill, 30.5 M now (main
   scanned 4096 entries per range TLBI: about 197 M).

## Measured
Counters (one run each; guest instructions per phase identical to main):

| | main | this ADR |
|---|---|---|
| host loads, whole run | 79.4 M | 4.9 M |
| host stores, whole run | 39.8 M | 2.4 M |
| software TLB fills, whole run | 102.3 M | 6.4 M |
| `am start -W`: host loads / stores | 48.6 M / 10.1 M | 2.7 M / 1.1 M |
| `am start -W`: wasm compiled | 79.6 MB | 81.1 MB |

What is left in `am start -W` (loads): LDTR with other bases 0.64 M, cold
0.70 M, flushed 0.60 M, conflict 0.47 M, unaligned 0.17 M (unaligned TLB
misses), TBI 0.06 M, ping-pong 0.05 M; stores: flushed 0.38 M, cold 0.25 M,
DC ZVA 0.10 M (first touch of a page), conflict 0.10 M.

CPU profile (Node 22, `--cpu-prof`, one run each): `vetro_jit_ld` + `vetro_jit_st`
inclusive 14.3 s (7.9%) → 3.9 s (2.2%), `translate_fill` 6.1 → 3.3 s,
`walk_tables` 3.7 → 2.0 s; the runtime's `rt.ld*`/`rt.st*` self time 1.9 →
5.0 s (the unaligned and second-way hits now happen there, with their cache
misses on the data).

Wall time (build VM, shared, Node 22, `android-perf.mjs --profile=light
--threshold=256`, interleaved with main, 8 runs per side, final code):

| Phase | main | this ADR |
|---|---|---|
| adb ready | 24.0/25.1/24.9/26.1/23.4/23.6/24.9/25.4 (24.7) | 23.4/23.2/22.9/28.3/23.1/22.3/26.6/21.8 (23.9) |
| pm install | 22.3/25.6/22.4/22.9/21.8/22.0/22.6/23.2 (22.9) | 22.3/21.1/22.2/23.2/21.8/21.0/23.6/20.7 (22.0) |
| am start -W | 66.1/74.4/69.5/67.5/67.8/66.3/70.3/71.3 (69.1) | 63.8/64.1/64.2/65.3/63.8/62.6/69.5/62.0 (64.4) |
| focused | 12.3/12.6/12.3/12.4/12.1/12.3/12.8/12.5 (12.4) | 12.2/12.2/12.1/12.0/11.9/12.1/12.3/11.7 (12.0) |
| app idle 20 s | 35.6/35.0/35.3/36.8/35.1/35.9/36.5/35.5 (35.7) | 34.0/34.3/35.6/34.7/33.9/34.7/35.2/33.1 (34.4) |
| total (all phases) | 169.6/183.7/174.0/175.4/169.5/169.3/177.1/178.1 (174.6) | 165.4/164.2/166.4/174.2/164.3/161.8/177.8/158.2 (166.5) |

−4.6% of the mean total, −6.8% in `am start -W` (7 of 8 runs below main's
fastest); every phase lower. Two earlier batches of the intermediate code,
also interleaved: 175.0 → 169.7 (6+6, the 512→2048 table with a folded index
and DC ZVA, no second way) and 174.9 → 183.1 (8+8, second way, lists still
with duplicates) — that one with two branch runs at 253.6 and 194.2 s under
a load of 2.2 on the VM (CPU time inflated as much as wall; same counters as
the others), medians 175.5 → 171.6.

## Not done, and why
- **A folded index** (`(va >> 12) ^ (va >> 23)`): tried before the second
  way (commit 8f2cd9d). It cut ping-pong misses by a third, but two more
  instructions in every inline access made 83 MiB of wasm instead of 77 (a
  slower compile, more evictions: 145.4 → 143.9 M interpreted in `am start`)
  and the second way without it misses less (2.7 M host loads against 3.9 M).
- **The tags of other processes** (`Flushed`, `Cold`: 1.3 M loads and 0.6 M
  stores in `am start`): an EL0 group is emptied at every change of TTBR0
  base; keeping entries per base would need the base in the tag or one TLB per
  process. Not tried.
- **LDTR/STTR at EL1 after a process switch** (`Unpriv`, 0.64 M loads in `am
  start`): the EL0 tables belong to the old base until the CPU runs at EL0.
  Not tried.
- **The MMU's own TLB** (512 entries, direct-mapped, same index): each host
  access that misses it walks the tables (`walk_tables` 1.1% now, 2.1% on
  main). Enlarging it changes the snapshot format and the interpreter;
  not tried.

## Verification
- `sys_parity`: `unaligned_tlb_serves_even_misalignments` (red with the old
  test), `dc_zva_inline_only_on_normal_pages` (red with the aligned TLB:
  Device page; red without the SCTLR_EL1.A check: unaligned store after DC
  ZVA), `second_tlb_way_keeps_both_pages_of_a_slot` (red without the second
  way: 392 + 396 host accesses), `tlbi_forgets_the_second_tlb_way` (red if
  the moved entry is not listed); the existing TLBI, TTBR0, LDTR/STTR and
  random parity tests (`tlbi_by_va_forgets_the_whole_block` red when the
  range TLBI skips the lists, tried).
- On the build VM (`tools/remote/test.sh`, QEMU 10): `VETRO_JIT=1
  VETRO_REQUIRE_ORACLE=1` `vetro-linux-tests`, `VETRO_JIT=1` boot test
  (`--test vetro`), all of `vetro-boot-tests`, `vetro-cpu`, `vetro-mmu`,
  `vetro-machine`, `vetro-jit`, `vetro-jit-native`; the full Android Chrome
  test (`tests/web/android-chrome.mjs`, prebuilt images) exits 0.
