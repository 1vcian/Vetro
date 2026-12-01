# ADR 0059 — Data pages and decoded words for plain steps: measured, not taken

- Status: rejected (M10, 2026-12-01). Follows ADR 0057 ("Not done, and why").

## Context
ADR 0057 left the plain steps' data accesses on the full path
(`SysMem::access`, `MmuBus::translate`, `Phys::read`/`write`, `Ram::read`)
and `decode` at every step, and suggested a per-page cache for data like the
code page's. A profile of main (7bb13e8) with
`android-perf.mjs --profile=light --threshold=256` (build VM, Node 22, 179.8
s) gave the interpreter's functions about 17% of the CPU: `run_cpu` 6.3% (the
plain steps inlined), `execute` 2.9%, `decode` 2.6%, `MmuBus::translate`
1.4%, `SysMem::access` 1.2% (reads 0.7, writes 0.5), `Ram::write_watched` 0.7%,
`read_uint`/`write_uint` 0.6%, `step_system` 0.6%, `Ram::touch` 0.4%.

`Ram::read` (3.9%) is not mainly the interpreter's data, as ADR 0057
assumed: by caller, 2.1 s of its 6.9 s are the JIT's slow loads
(`vetro_jit_ld` → `SysHost::ld` → `SysPhys::ram_read`), 1.5 s the JIT's table
walks (`walk_tables` through `RamOnly`), 1.4 s the interpreter's data loads,
1.2 s the whole steps' fetch, 0.5 s the interpreter's walks. A build with the
parts of `run_cpu` out of line put the plain step's own work (fetch from the
code page, counters) at 2.6%, `exec_plain` 1.8%, the per-block parts
(`jit_budget`, the clock and lines check, `set_time`) at about 0.3% each.

## What was tried
On branch `jit/plain-data` (commits kept, then reverted):
1. **Data pages.** `SysBus::read_cached`/`write_cached` (default: never);
   `SysMem::read`/`write` try them first for an access of a power of two up
   to 16 bytes, aligned to its size (so in one page, no alignment fault),
   little-endian. In plain steps a `PlainBus` wraps `MmuBus`: every successful
   data translation with the CPU's own privilege records its page (16
   direct-mapped slots: virtual page, RAM offset, `Mmu::stamp`, read/write
   allowed) if all 4 KiB are RAM; a later access is served from RAM while the
   stamp is unchanged and the translation registers and EL are those of the
   recording (checked when plain steps start). Stores go through
   `Ram::write_at` (the deferred save's trap, the bytes, the watched code
   pages); LDTR/STTR, STXR (`cmpxchg`), DC ZVA and unaligned or crossing
   accesses keep the full path; a device page is never recorded.
2. **Decoded words.** `PlainInsn::decode(raw)` and `Cpu::exec_plain_insn`;
   4096 direct-mapped entries by PC holding the word and its decoding, used
   when the word fetched is the same (decoding is a pure function of the word:
   nothing to invalidate).
3. **One loop per plain run** (`Machine::plain_run`): the bus, `Phys` and the
   counters set up once per run instead of once per instruction.

Unit tests (red without each guard, all tried): a TLBI that makes the page
read-only, then a plain store faults (stamp); an EL1-recorded page read at
EL0 faults (context); exclusives with a store in between; an unaligned load
with SCTLR_EL1.A faults; stores to a page the JIT watches mark it written;
device pages never recorded; a word rewritten at the same PC decoded again.

## Measured (build VM, Node 22, interleaved with main; wall s)

Guest instructions, interpreted and plain steps identical in every phase of
all 28 runs (am start -W: 145.4 M interpreted, 126.8 M plain).

Decisions 1 and 2 (6 runs per side):

| Phase | main | branch |
|---|---|---|
| adb ready | 24.7/24.3/25.3/24.1/24.1/25.8 (24.7) | 24.2/23.3/23.9/23.6/25.7/25.5 (24.4) |
| pm install | 22.3/22.0/23.1/22.2/21.9/23.3 (22.5) | 21.8/21.3/21.5/21.4/22.1/24.5 (22.1) |
| am start -W | 67.0/65.7/70.3/65.7/68.1/69.6 (67.7) | 65.9/67.1/63.7/64.3/69.8/68.2 (66.5) |
| focused | 12.0/11.8/12.5/12.3/12.6/12.6 (12.3) | 12.3/11.9/12.1/12.6/13.0/11.9 (12.3) |
| app idle 20 s | 36.3/35.5/35.3/34.8/37.2/35.9 (35.8) | 34.6/34.3/34.9/34.4/35.2/35.5 (34.8) |
| total (all phases) | 171.7/169.0/176.2/168.4/173.5/177.0 (172.6) | 168.3/167.5/165.5/165.5/175.4/175.9 (169.7) |

Decisions 1, 2 and 3 (8 runs per side):

| Phase | main | branch |
|---|---|---|
| adb ready | 24.3/24.1/24.3/24.1/27.5/24.1/23.5/24.5 (24.6) | 23.8/23.3/23.7/23.6/24.2/24.7/23.9/24.7 (24.0) |
| pm install | 22.4/22.0/22.1/23.3/23.6/21.5/22.6/22.5 (22.5) | 21.3/21.4/22.2/22.1/22.1/21.9/21.1/22.6 (21.8) |
| am start -W | 66.6/67.4/68.5/66.2/68.8/66.3/65.4/68.9 (67.3) | 64.6/66.5/67.3/67.8/67.4/65.9/67.3/67.6 (66.8) |
| focused | 12.1/12.1/12.6/12.4/12.4/12.3/12.4/12.2 (12.3) | 11.9/12.3/13.0/13.5/12.4/12.0/12.9/12.5 (12.6) |
| app idle 20 s | 35.7/33.9/35.1/34.8/35.9/34.8/34.6/36.6 (35.2) | 34.3/34.6/37.2/41.7/35.6/34.0/35.4/35.6 (36.0) |
| total (all phases) | 170.9/169.0/172.4/170.6/179.0/168.8/168.1/174.5 (171.7) | 165.2/167.4/172.8/178.5/171.0/168.2/169.8/172.6 (170.7) |

−1.7% and −0.6% of the mean total, both well inside the spread (main's runs
span 168.1–179.0 s, the branch's 165.2–178.5 s). In the branch's profile the
interpreter's functions went from about 17% to about 15.6% (`decode` 2.6 →
1.3%, `MmuBus::translate` 1.4 → 0.8%, `SysMem::access` 1.2% → inlined into
`read_uint`/`write_uint` 1.2%, `run_cpu` 6.3 → 7.1% with the loop inlined):
about 1.5 points, which is what a wall-clock A/B of this size cannot resolve.

## Decision
Not taken: the code is reverted on the branch (its commits stay in the
branch's history for whoever measures with a finer tool). After ADR 0057 the
interpreter is about a sixth of the CPU and spread over many small functions;
no single shortcut in it is worth more than a point or two.

## What the profile points to instead
- The JIT's slow loads: `SysHost::ld` + `vetro_jit_ld` + `rt.ld_slow` + their
  `Ram::read` ≈ 2.5% (11.5 M `hostLds` in `adb ready` alone): why these
  loads miss the software TLB or leave it.
- The JIT's software TLB fills: `translate_fill`/`walk_tables` through
  `RamOnly` and their `Ram::read` ≈ 2.5%.
- `Cache::lookup` (4.4%) and the hash maps around it (1.9%), and
  `SysJitDyn::run` (3.5%): the dispatcher's per-run cost (ADR 0056).
