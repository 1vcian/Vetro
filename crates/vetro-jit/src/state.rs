//! `JitState`: the CPU state in the linear memory shared with the
//! translated blocks (docs/specs/jit.md).

use vetro_cpu::Cpu;
use vetro_cpu::state::Monitor;
use vetro_cpu::sys::{id, sctlr};

/// State read and written by the translated blocks. The layout is part of the ABI:
/// the offsets are those of [`off`] and of the spec.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct JitState {
    pub x: [u64; 31],
    pub sp: u64,
    pub pc: u64,
    /// Instructions executed (the same clock as the interpreter).
    pub steps: u64,
    /// Flags N, Z, C, V in bits 31:28, like `Cpu::nzcv`.
    pub nzcv: u32,
    /// 0 on block entry (the host clears it), [`crate::FAULT`] after
    /// a failed `ld`/`st`, [`crate::STOP`] after an `st` to watched code.
    pub exit_detail: u32,
    /// Exception level (0 in user mode).
    pub el: u32,
    /// Chaining context (system mode): a jump cache entry
    /// is valid only if it has this same value.
    pub ctx: u32,
    /// Maximum steps of the chained run: the dispatcher does not enter a
    /// block that could exceed them.
    pub limit: u64,
    // System mode: registers that the blocks read or write with
    // MRS/MSR, and the exclusive monitor (LDXR/STXR).
    pub tpidr_el0: u64,
    pub tpidrro_el0: u64,
    pub tpidr_el1: u64,
    /// SP_EL0 when it is not the SP in use (EL1 with SPSel = 1).
    pub sp_el0: u64,
    /// TCR_EL1 (read-only for the blocks).
    pub tcr: u64,
    /// DCZID_EL0 for the current level (read-only).
    pub dczid: u64,
    pub mon_addr: u64,
    /// Monitor value (128 bits: low and high).
    pub mon_lo: u64,
    pub mon_hi: u64,
    /// 1 if the monitor is active.
    pub mon_valid: u32,
    /// Bytes of the exclusive access that activated it.
    pub mon_bytes: u32,
    /// Base entry block of the called region (written by the
    /// caller: the dispatcher from the jump cache, or the host).
    pub entry: u32,
    /// PSTATE.DAIF (bits 9:6, like `SysState::daif`).
    pub daif: u32,
    /// ELR_EL1 and SPSR_EL1 (MRS/MSR at EL1), ESR_EL1 and FAR_EL1 (MRS only).
    pub elr_el1: u64,
    pub spsr_el1: u64,
    pub esr_el1: u64,
    pub far_el1: u64,
    /// 1 if `v` holds the SIMD/FP registers of the `Cpu` (the host copies them
    /// at the first region that uses them, `env.vsync`, and copies them back at the end).
    pub v_valid: u32,
    /// Lazy flags (ADR 0024): if `fk` is not 0, NZCV is that of
    /// an instruction of kind `fk` with operands `fa`, `fb` and result `fr`
    /// ([`lazy_nzcv`]), otherwise it is `nzcv`.
    pub fk: u32,
    /// FPCR (read by the regions) and FPSR (cumulative flags, written by the
    /// regions and by `env.simd`), like `Cpu::fpcr`/`Cpu::fpsr` (ADR 0026).
    pub fpcr: u32,
    pub fpsr: u32,
    /// V0..V31 (128 bits: low and high half), valid if `v_valid`.
    pub v: [[u64; 2]; 32],
    pub fa: u64,
    pub fb: u64,
    pub fr: u64,
    /// System mode (ADR 0026): machine instructions at the start
    /// of the dispatcher run (written by the host before every run):
    /// the CNTPCT of an instruction is `counter(time_base + steps + index)`.
    pub time_base: u64,
    /// CNTVOFF: CNTVCT = CNTPCT - `cntvoff`.
    pub cntvoff: u64,
    /// 1 if `time_base` and `cntvoff` are valid for this run; otherwise
    /// MRS CNTPCT/CNTVCT exits and the interpreter does it.
    pub time_ok: u32,
    /// System mode (ADR 0041): 1 if the EL0 software TLB was filled under the
    /// current table bases, so LDTR/STTR at EL1 (EL0 permissions) may use it
    /// (written by the host before every dispatcher run).
    pub utlb: u32,
    /// System mode (M4): TTBR0_EL1, TTBR1_EL1 and CONTEXTIDR_EL1 (MRS/MSR at
    /// EL1; an MSR of a TTBR ends the run with YIELD, the host resyncs the
    /// regime).
    pub ttbr0: u64,
    pub ttbr1: u64,
    pub contextidr: u64,
    /// Region calls made by the dispatcher (counted only by a dispatcher
    /// built for measurements, [`crate::translate::dispatcher_with`]).
    pub dispatches: u64,
}

/// `exit_detail` of a YIELD after MSR TTBR0/TTBR1 (ADR 0041): the host
/// follows the new regime within the run (a YIELD after unmasking leaves it 0).
pub const DETAIL_REGIME: u32 = 3;

/// `exit_detail` of a STOP after an `ISB` that found code written by another
/// core since the last drain (`area::CODE_DIRTY`, ADR 0093).
pub const DETAIL_ISB: u32 = 4;

/// Field offsets (bytes from the start of the structure).
pub mod off {
    pub const X: u32 = 0;
    pub const SP: u32 = 248;
    pub const PC: u32 = 256;
    pub const STEPS: u32 = 264;
    pub const NZCV: u32 = 272;
    pub const EXIT_DETAIL: u32 = 276;
    pub const EL: u32 = 280;
    pub const CTX: u32 = 284;
    pub const LIMIT: u32 = 288;
    pub const TPIDR_EL0: u32 = 296;
    pub const TPIDRRO_EL0: u32 = 304;
    pub const TPIDR_EL1: u32 = 312;
    pub const SP_EL0: u32 = 320;
    pub const TCR: u32 = 328;
    pub const DCZID: u32 = 336;
    pub const MON_ADDR: u32 = 344;
    pub const MON_LO: u32 = 352;
    pub const MON_HI: u32 = 360;
    pub const MON_VALID: u32 = 368;
    pub const MON_BYTES: u32 = 372;
    pub const ENTRY: u32 = 376;
    pub const DAIF: u32 = 380;
    pub const ELR_EL1: u32 = 384;
    pub const SPSR_EL1: u32 = 392;
    pub const ESR_EL1: u32 = 400;
    pub const FAR_EL1: u32 = 408;
    pub const V_VALID: u32 = 416;
    pub const FK: u32 = 420;
    pub const FPCR: u32 = 424;
    pub const FPSR: u32 = 428;
    /// V0..V31, 16 bytes each (low half then high).
    pub const V: u32 = 432;
    pub const FA: u32 = 944;
    pub const FB: u32 = 952;
    pub const FR: u32 = 960;
    pub const TIME_BASE: u32 = 968;
    pub const CNTVOFF: u32 = 976;
    pub const TIME_OK: u32 = 984;
    pub const UTLB: u32 = 988;
    pub const TTBR0: u32 = 992;
    pub const TTBR1: u32 = 1000;
    pub const CONTEXTIDR: u32 = 1008;
    pub const DISPATCHES: u32 = 1016;
    /// Total size.
    pub const SIZE: usize = 1024;
}

/// JIT area in system mode, starting at `JitState` (offsets from
/// its start): the dispatcher's jump cache and the blocks' software TLB.
pub mod area {
    /// Jump cache: 16-byte entries `{pc: u64, ctx: u32, w: u32}` with
    /// `w = slot << 8 | maximum steps of the block`, index `(pc >> 2) & (JC_ENTRIES - 1)`.
    pub const JC: u32 = 1024;
    /// Entries of the jump cache (a power of two): 32768, 512 KiB a core
    /// (ADR 0082: on the user path 8192 entries had 8.2 M evictions and
    /// 12.9 M host lookups, 32768 4.5 M and 9.8 M, 65536 3.8 M and 9.8 M).
    /// Measurement builds may set it with `VETRO_JC_ENTRIES` at compile time.
    pub const JC_ENTRIES: u32 = jc_entries();

    const fn jc_entries() -> u32 {
        let Some(s) = option_env!("VETRO_JC_ENTRIES") else { return 32768 };
        let b = s.as_bytes();
        let mut n = 0u32;
        let mut i = 0;
        while i < b.len() {
            assert!(b[i].is_ascii_digit(), "VETRO_JC_ENTRIES: not a number");
            n = n * 10 + (b[i] - b'0') as u32;
            i += 1;
        }
        assert!(n.is_power_of_two() && n >= 1024, "VETRO_JC_ENTRIES: a power of two from 1024");
        n
    }
    /// Software TLB: 4 tables (EL0 read, EL0 write, EL1 read,
    /// EL1 write) of `TLB_ENTRIES` 16-byte entries `{tag: u64, addend:
    /// u64}`, index [`tlb_slot`]. `tag` is the virtual
    /// page (VA with the low 12 bits cleared); the address in the engine's
    /// memory is `va + addend` (truncated to 32 bits).
    pub const TLB: u32 = JC + JC_ENTRIES * 16;
    pub const TLB_ENTRIES: u32 = 2048;
    pub const TLB_SIZE: u32 = TLB_ENTRIES * 16;
    /// Tables: aligned ([`tlb`]), unaligned ([`tlb_u`]), second way of the
    /// aligned ones ([`tlb2`]), 4 each.
    pub const TLB_TABLES: u32 = 12;
    /// Tag that matches no access (bit 11 set).
    pub const TLB_INVALID: u64 = 0x800;
    /// The clock of several cores (ADR 0042): u64 divisor (the counter is
    /// that of `instructions / div`; written by the host before every
    /// dispatcher run with `time_ok` 1 or 2) ...
    pub const TIME_DIV: u32 = TLB + TLB_TABLES * TLB_SIZE;
    /// ... and, with `time_ok` 2 (cores in parallel, `time_base` = the address
    /// of the shared clock), the steps of this dispatcher run the regions
    /// already added to the shared clock (u64, zeroed by the host).
    pub const TIME_FLUSHED: u32 = TIME_DIV + 8;
    /// Tail calls between the regions of a module (u64, ADR 0049), counted
    /// only with `SysJitConfig::names` (measurements).
    pub const CHAINS: u32 = TIME_FLUSHED + 8;
    /// Regions that returned `CHAIN` to the dispatcher (u64, ADR 0049), with
    /// `SysJitConfig::names`.
    pub const CHAIN_CALLS: u32 = CHAINS + 8;
    /// `NEXT` exits of the regions by kind (`translate::Exit`, u64 each, ADR
    /// 0049), with `SysJitConfig::names`.
    pub const EXITS: u32 = CHAIN_CALLS + 8;
    /// Cores in parallel (ADR 0093): non-zero when another core (or a
    /// device) wrote a page whose code this core has translated since its
    /// last drain (u32, set by the writer through `Ram::set_code_flag`'s
    /// address, cleared by the host before it drains). A translated `ISB`
    /// reads it and leaves the run if it is set.
    pub const CODE_DIRTY: u32 = EXITS + 8 * 8;
    /// `ISB`s executed by the regions of cores in parallel (u64, zeroed by
    /// the host after every run).
    pub const ISBS: u32 = CODE_DIRTY + 8;
    /// Total bytes of the area: the software TLB tables, the clock of several
    /// cores, the chain and exit counters, the code flag and the ISB count.
    pub const SIZE: u32 = ISBS + 8;

    /// Slot of `va` in every software TLB table: `(va >> 12) & (TLB_ENTRIES -
    /// 1)`. (Folding higher bits in took fewer conflicts but grew every
    /// inline access by two instructions; the second way, [`tlb2`], does
    /// better, ADR 0060.)
    pub const fn tlb_slot(va: u64) -> usize {
        ((va >> 12) & (TLB_ENTRIES as u64 - 1)) as usize
    }

    /// Offset of the table for level `el` and the access kind.
    pub const fn tlb(el: u8, write: bool) -> u32 {
        TLB + (el as u32 * 2 + write as u32) * TLB_SIZE
    }

    /// The second way of [`tlb`] (ADR 0060): the entry a fill pushed out of
    /// the slot, looked at by the runtime's paths (`rt.ld<el>_<n>`, ...)
    /// after a miss in [`tlb`]; same index and format.
    pub const fn tlb2(el: u8, write: bool) -> u32 {
        TLB + (8 + el as u32 * 2 + write as u32) * TLB_SIZE
    }

    /// Like [`tlb`], for unaligned accesses within a page (ADR
    /// 0024): an entry exists only for pages in which an unaligned access has
    /// succeeded (Normal memory, SCTLR_EL1.A at 0). Hit if `tag == va &
    /// !0xfff` and the access does not cross into the next page.
    pub const fn tlb_u(el: u8, write: bool) -> u32 {
        TLB + (4 + el as u32 * 2 + write as u32) * TLB_SIZE
    }
}

impl JitState {
    pub fn from_cpu(cpu: &Cpu) -> Self {
        let (mon_valid, mon_bytes, mon_addr, mon_lo, mon_hi) = match cpu.monitor {
            Some(m) => (1, m.bytes, m.addr, m.value as u64, (m.value >> 64) as u64),
            None => (0, 0, 0, 0, 0),
        };
        JitState {
            x: cpu.x,
            sp: cpu.sp,
            pc: cpu.pc,
            nzcv: cpu.nzcv,
            fpcr: cpu.fpcr,
            fpsr: cpu.fpsr,
            mon_addr,
            mon_lo,
            mon_hi,
            mon_valid,
            mon_bytes,
            ..Default::default()
        }
    }

    /// Copies back into the `Cpu` the fields that the blocks can change (the
    /// SIMD/FP registers only if `v_valid`).
    pub fn to_cpu(&self, cpu: &mut Cpu) {
        cpu.x = self.x;
        cpu.sp = self.sp;
        cpu.pc = self.pc;
        cpu.fpsr = self.fpsr;
        cpu.monitor = (self.mon_valid != 0).then_some(Monitor {
            addr: self.mon_addr,
            bytes: self.mon_bytes,
            value: self.mon_lo as u128 | (self.mon_hi as u128) << 64,
        });
        cpu.nzcv = lazy_nzcv(self.fk, self.fa, self.fb, self.fr, self.nzcv);
        if self.v_valid != 0 {
            for (d, s) in cpu.v.iter_mut().zip(&self.v) {
                *d = s[0] as u128 | (s[1] as u128) << 64;
            }
        }
    }

    /// Like [`from_cpu`](Self::from_cpu), with the system-mode fields.
    pub fn from_cpu_sys(cpu: &Cpu) -> Self {
        let s = &cpu.sys;
        let dzp = s.el == 0 && s.sctlr_el1 & sctlr::DZE == 0;
        JitState {
            el: s.el as u32,
            tpidr_el0: cpu.tpidr_el0,
            tpidrro_el0: cpu.tpidrro_el0,
            tpidr_el1: s.tpidr_el1,
            sp_el0: s.sp_el[0],
            tcr: s.tcr_el1,
            dczid: id::DCZID_BS | (dzp as u64) << 4,
            daif: s.daif,
            elr_el1: s.elr_el1,
            spsr_el1: s.spsr_el1,
            esr_el1: s.esr_el1,
            far_el1: s.far_el1,
            ttbr0: s.ttbr0_el1,
            ttbr1: s.ttbr1_el1,
            contextidr: s.contextidr_el1,
            ..Self::from_cpu(cpu)
        }
    }

    /// Like [`to_cpu`](Self::to_cpu), with the system-mode fields
    /// that the blocks can change. SP_EL0 goes back into the `Cpu` only if it is
    /// not the SP in use (which is `sp`).
    pub fn to_cpu_sys(&self, cpu: &mut Cpu) {
        self.to_cpu(cpu);
        cpu.tpidr_el0 = self.tpidr_el0;
        cpu.tpidrro_el0 = self.tpidrro_el0;
        cpu.sys.tpidr_el1 = self.tpidr_el1;
        cpu.sys.daif = self.daif;
        cpu.sys.elr_el1 = self.elr_el1;
        cpu.sys.spsr_el1 = self.spsr_el1;
        cpu.sys.ttbr0_el1 = self.ttbr0;
        cpu.sys.ttbr1_el1 = self.ttbr1;
        cpu.sys.contextidr_el1 = self.contextidr;
        if cpu.sys.el == 1 && cpu.sys.spsel {
            cpu.sys.sp_el[0] = self.sp_el0;
        }
    }

    /// Writes the structure into `mem` starting at `at` (little-endian, like
    /// WASM memory).
    pub fn store(&self, mem: &mut [u8], at: usize) {
        let m = &mut mem[at..at + off::SIZE];
        if cfg!(target_endian = "little") {
            // SAFETY: `JitState` is `repr(C)` with no implicit padding (the
            // fields cover all SIZE bytes, see `layout_matches_spec`):
            // every byte is initialised.
            let raw = unsafe { core::slice::from_raw_parts((self as *const Self).cast::<u8>(), off::SIZE) };
            m.copy_from_slice(raw);
            return;
        }
        let mut w = |o: usize, b: &[u8]| m[o..o + b.len()].copy_from_slice(b);
        for (i, v) in self.x.iter().enumerate() {
            w(i * 8, &v.to_le_bytes());
        }
        w(248, &self.sp.to_le_bytes());
        w(256, &self.pc.to_le_bytes());
        w(264, &self.steps.to_le_bytes());
        w(272, &self.nzcv.to_le_bytes());
        w(276, &self.exit_detail.to_le_bytes());
        w(280, &self.el.to_le_bytes());
        w(284, &self.ctx.to_le_bytes());
        w(288, &self.limit.to_le_bytes());
        let q = [
            self.tpidr_el0,
            self.tpidrro_el0,
            self.tpidr_el1,
            self.sp_el0,
            self.tcr,
            self.dczid,
            self.mon_addr,
            self.mon_lo,
            self.mon_hi,
        ];
        for (i, v) in q.iter().enumerate() {
            w(296 + 8 * i, &v.to_le_bytes());
        }
        w(368, &self.mon_valid.to_le_bytes());
        w(372, &self.mon_bytes.to_le_bytes());
        w(376, &self.entry.to_le_bytes());
        w(380, &self.daif.to_le_bytes());
        for (i, v) in [self.elr_el1, self.spsr_el1, self.esr_el1, self.far_el1].iter().enumerate() {
            w(384 + 8 * i, &v.to_le_bytes());
        }
        w(416, &self.v_valid.to_le_bytes());
        w(420, &self.fk.to_le_bytes());
        w(424, &self.fpcr.to_le_bytes());
        w(428, &self.fpsr.to_le_bytes());
        w(944, &self.fa.to_le_bytes());
        w(952, &self.fb.to_le_bytes());
        w(960, &self.fr.to_le_bytes());
        w(968, &self.time_base.to_le_bytes());
        w(976, &self.cntvoff.to_le_bytes());
        w(984, &self.time_ok.to_le_bytes());
        w(988, &self.utlb.to_le_bytes());
        w(992, &self.ttbr0.to_le_bytes());
        w(1000, &self.ttbr1.to_le_bytes());
        w(1008, &self.contextidr.to_le_bytes());
        w(1016, &self.dispatches.to_le_bytes());
        for (i, r) in self.v.iter().enumerate() {
            w(432 + 16 * i, &r[0].to_le_bytes());
            w(440 + 16 * i, &r[1].to_le_bytes());
        }
    }

    /// Reads the structure from `mem` starting at `at`.
    pub fn load(mem: &[u8], at: usize) -> Self {
        let m = &mem[at..at + off::SIZE];
        let q = |o: usize| u64::from_le_bytes(m[o..o + 8].try_into().unwrap());
        let d = |o: usize| u32::from_le_bytes(m[o..o + 4].try_into().unwrap());
        let mut x = [0u64; 31];
        for (i, r) in x.iter_mut().enumerate() {
            *r = q(i * 8);
        }
        let mut v = [[0u64; 2]; 32];
        for (i, r) in v.iter_mut().enumerate() {
            *r = [q(432 + 16 * i), q(440 + 16 * i)];
        }
        JitState {
            x,
            sp: q(248),
            pc: q(256),
            steps: q(264),
            nzcv: d(272),
            exit_detail: d(276),
            el: d(280),
            ctx: d(284),
            limit: q(288),
            tpidr_el0: q(296),
            tpidrro_el0: q(304),
            tpidr_el1: q(312),
            sp_el0: q(320),
            tcr: q(328),
            dczid: q(336),
            mon_addr: q(344),
            mon_lo: q(352),
            mon_hi: q(360),
            mon_valid: d(368),
            mon_bytes: d(372),
            entry: d(376),
            daif: d(380),
            elr_el1: q(384),
            spsr_el1: q(392),
            esr_el1: q(400),
            far_el1: q(408),
            v_valid: d(416),
            fk: d(420),
            fpcr: d(424),
            fpsr: d(428),
            v,
            fa: q(944),
            fb: q(952),
            fr: q(960),
            time_base: q(968),
            cntvoff: q(976),
            time_ok: d(984),
            utlb: d(988),
            ttbr0: q(992),
            ttbr1: q(1000),
            contextidr: q(1008),
            dispatches: q(1016),
        }
    }
}

/// Lazy flag kinds (`JitState::fk`): addition, subtraction, logical, 64 or
/// 32 bits (operands and result truncated to 32 bits for the 32-bit ones).
pub mod fk {
    pub const ADD64: u32 = 1;
    pub const SUB64: u32 = 2;
    pub const ADD32: u32 = 3;
    pub const SUB32: u32 = 4;
    pub const LOGIC64: u32 = 5;
    pub const LOGIC32: u32 = 6;
}

/// NZCV (bits 31:28) of the lazy flags: like `AddWithCarry` (addition with carry 0,
/// subtraction as addition of the complement with carry 1) and like AND/BIC for
/// logical (C = V = 0); `old` if `k` = 0. It is the modules' `rt.nzcv` function.
pub fn lazy_nzcv(k: u32, a: u64, b: u64, r: u64, old: u32) -> u32 {
    if k == 0 {
        return old;
    }
    let sh = if matches!(k, fk::ADD32 | fk::SUB32 | fk::LOGIC32) { 31 } else { 63 };
    let n = (r >> sh & 1) as u32;
    let z = (r == 0) as u32;
    let (c, v) = match k {
        fk::ADD64 | fk::ADD32 => ((r < a) as u32, ((!(a ^ b) & (a ^ r)) >> sh & 1) as u32),
        fk::SUB64 | fk::SUB32 => ((a >= b) as u32, (((a ^ b) & (a ^ r)) >> sh & 1) as u32),
        _ => (0, 0),
    };
    n << 31 | z << 30 | c << 29 | v << 28
}

/// Copies the SIMD/FP registers of the `Cpu` into `JitState` (`v`, `v_valid` = 1):
/// the hosts' `env.vsync`.
pub fn vsync_in(mem: &mut [u8], at: usize, v: &[u128; 32]) {
    let base = at + off::V as usize;
    for (i, r) in v.iter().enumerate() {
        mem[base + 16 * i..base + 16 * i + 16].copy_from_slice(&r.to_le_bytes());
    }
    write_u32(mem, at, off::V_VALID, 1);
}

/// Reads a u64 field of `JitState` from `mem`.
#[inline]
pub fn read_u64(mem: &[u8], at: usize, field: u32) -> u64 {
    let o = at + field as usize;
    u64::from_le_bytes(mem[o..o + 8].try_into().unwrap())
}

/// Writes a u64 field of `JitState` into `mem`.
#[inline]
pub fn write_u64(mem: &mut [u8], at: usize, field: u32, v: u64) {
    let o = at + field as usize;
    mem[o..o + 8].copy_from_slice(&v.to_le_bytes());
}

/// Reads a u32 field of `JitState` from `mem`.
#[inline]
pub fn read_u32(mem: &[u8], at: usize, field: u32) -> u32 {
    let o = at + field as usize;
    u32::from_le_bytes(mem[o..o + 4].try_into().unwrap())
}

/// Writes a u32 field of `JitState` into `mem`.
#[inline]
pub fn write_u32(mem: &mut [u8], at: usize, field: u32, v: u32) {
    let o = at + field as usize;
    mem[o..o + 4].copy_from_slice(&v.to_le_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::mem::{align_of, offset_of, size_of};

    #[test]
    fn layout_matches_spec() {
        assert_eq!(offset_of!(JitState, x), off::X as usize);
        assert_eq!(offset_of!(JitState, sp), off::SP as usize);
        assert_eq!(offset_of!(JitState, pc), off::PC as usize);
        assert_eq!(offset_of!(JitState, steps), off::STEPS as usize);
        assert_eq!(offset_of!(JitState, nzcv), off::NZCV as usize);
        assert_eq!(offset_of!(JitState, exit_detail), off::EXIT_DETAIL as usize);
        assert_eq!(offset_of!(JitState, el), off::EL as usize);
        assert_eq!(offset_of!(JitState, ctx), off::CTX as usize);
        assert_eq!(offset_of!(JitState, limit), off::LIMIT as usize);
        assert_eq!(offset_of!(JitState, tpidr_el0), off::TPIDR_EL0 as usize);
        assert_eq!(offset_of!(JitState, tpidrro_el0), off::TPIDRRO_EL0 as usize);
        assert_eq!(offset_of!(JitState, tpidr_el1), off::TPIDR_EL1 as usize);
        assert_eq!(offset_of!(JitState, sp_el0), off::SP_EL0 as usize);
        assert_eq!(offset_of!(JitState, tcr), off::TCR as usize);
        assert_eq!(offset_of!(JitState, dczid), off::DCZID as usize);
        assert_eq!(offset_of!(JitState, mon_addr), off::MON_ADDR as usize);
        assert_eq!(offset_of!(JitState, mon_lo), off::MON_LO as usize);
        assert_eq!(offset_of!(JitState, mon_hi), off::MON_HI as usize);
        assert_eq!(offset_of!(JitState, mon_valid), off::MON_VALID as usize);
        assert_eq!(offset_of!(JitState, mon_bytes), off::MON_BYTES as usize);
        assert_eq!(offset_of!(JitState, entry), off::ENTRY as usize);
        assert_eq!(offset_of!(JitState, daif), off::DAIF as usize);
        assert_eq!(offset_of!(JitState, elr_el1), off::ELR_EL1 as usize);
        assert_eq!(offset_of!(JitState, spsr_el1), off::SPSR_EL1 as usize);
        assert_eq!(offset_of!(JitState, esr_el1), off::ESR_EL1 as usize);
        assert_eq!(offset_of!(JitState, far_el1), off::FAR_EL1 as usize);
        assert_eq!(offset_of!(JitState, v_valid), off::V_VALID as usize);
        assert_eq!(offset_of!(JitState, fk), off::FK as usize);
        assert_eq!(offset_of!(JitState, v), off::V as usize);
        assert_eq!(offset_of!(JitState, fa), off::FA as usize);
        assert_eq!(offset_of!(JitState, fb), off::FB as usize);
        assert_eq!(offset_of!(JitState, fr), off::FR as usize);
        assert_eq!(offset_of!(JitState, fpcr), off::FPCR as usize);
        assert_eq!(offset_of!(JitState, fpsr), off::FPSR as usize);
        assert_eq!(offset_of!(JitState, time_base), off::TIME_BASE as usize);
        assert_eq!(offset_of!(JitState, cntvoff), off::CNTVOFF as usize);
        assert_eq!(offset_of!(JitState, time_ok), off::TIME_OK as usize);
        // No implicit padding (`store` copies the bytes of the structure).
        assert_eq!(offset_of!(JitState, fpsr) + 4, off::V as usize);
        assert_eq!(offset_of!(JitState, ttbr0), off::TTBR0 as usize);
        assert_eq!(offset_of!(JitState, ttbr1), off::TTBR1 as usize);
        assert_eq!(offset_of!(JitState, contextidr), off::CONTEXTIDR as usize);
        assert_eq!(offset_of!(JitState, utlb), off::UTLB as usize);
        assert_eq!(offset_of!(JitState, dispatches), off::DISPATCHES as usize);
        assert_eq!(off::DISPATCHES as usize + 8, off::SIZE);
        assert!(off::SIZE <= super::area::JC as usize, "the system area follows JitState");
        assert_eq!(size_of::<JitState>(), off::SIZE);
        assert_eq!(align_of::<JitState>(), 16);
    }

    #[test]
    fn store_load_roundtrip_and_raw_layout() {
        let mut s = JitState::default();
        for (i, r) in s.x.iter_mut().enumerate() {
            *r = 0x1111_0000_0000_0000 * (i as u64 % 15) + i as u64;
        }
        s.sp = 0xdead_beef;
        s.pc = 0x40_1000;
        s.steps = 7;
        s.nzcv = 0x6000_0000;
        s.exit_detail = 1;
        s.el = 1;
        s.ctx = 0x1234_5679;
        s.limit = 99;
        s.tpidr_el0 = 1;
        s.tpidrro_el0 = 2;
        s.tpidr_el1 = 3;
        s.sp_el0 = 4;
        s.tcr = 5;
        s.dczid = 6;
        s.mon_addr = 7;
        s.mon_lo = 8;
        s.mon_hi = 9;
        s.mon_valid = 1;
        s.mon_bytes = 16;
        s.entry = 3;
        s.daif = 0x3c0;
        s.elr_el1 = 10;
        s.spsr_el1 = 11;
        s.esr_el1 = 12;
        s.far_el1 = 13;
        s.v_valid = 1;
        s.v[31] = [0x1122_3344_5566_7788, 0x99aa_bbcc_ddee_ff00];
        s.fk = 2;
        s.fa = 20;
        s.fb = 21;
        s.fr = 22;
        s.fpcr = 0x0300_0000;
        s.fpsr = 0x9f;
        s.time_base = 23;
        s.cntvoff = 24;
        s.time_ok = 1;
        let mut mem = vec![0xaau8; 16 + off::SIZE];
        s.store(&mut mem, 16);
        assert_eq!(JitState::load(&mem, 16), s);
        // The in-memory format matches the #[repr(C)] structure on a
        // little-endian host.
        let raw: [u8; off::SIZE] = unsafe { core::mem::transmute(s) };
        #[cfg(target_endian = "little")]
        assert_eq!(&mem[16..16 + off::SIZE], &raw[..]);
        assert_eq!(read_u64(&mem, 16, off::PC), 0x40_1000);
        assert_eq!(read_u32(&mem, 16, off::NZCV), 0x6000_0000);
    }

    #[test]
    fn cpu_roundtrip() {
        let mut cpu = Cpu::new();
        cpu.x[3] = 5;
        cpu.sp = 0x100;
        cpu.pc = 0x2000;
        cpu.nzcv = 0x8000_0000;
        cpu.tpidr_el0 = 9;
        cpu.fpcr = 0x0040_0000;
        cpu.fpsr = 0x11;
        let s = JitState::from_cpu(&cpu);
        let mut back = Cpu::new();
        back.tpidr_el0 = 9;
        back.fpcr = 0x0040_0000;
        s.to_cpu(&mut back);
        assert_eq!(back, cpu);
    }
}
