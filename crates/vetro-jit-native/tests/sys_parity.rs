//! Interpreter-JIT parity in system mode (ADR 0013): random bare-metal
//! programs with the MMU on, run by `Cpu::step_system` and
//! by the machine loop with `SysJit` (translated blocks between one interpreter
//! step and the next, like `Machine::run`), from the same state.
//! Compared: the exceptions (and at which step they arrive), the final state
//! of the CPU (system registers and exclusive monitor included) and all of
//! RAM.
//!
//! In the JIT loop RAM lives inside wasmtime's memory, so the
//! blocks reach it through the software TLB (the fast path of
//! `ld`/`st`, the same as in the browser).
//!
//! The programs mix random instructions (filtered by the decoder) and
//! system instructions taken from a table (MRS/MSR, exclusives, DC ZVA,
//! CRC32, LDTR/STTR, SVC, TLBI...), with random registers; the data pages
//! have different permissions and attributes (unmapped, read-only, EL1 only,
//! Device), SCTLR_EL1.A/SA/SA0/DZE, TBI0 and SPSel are random, and some
//! of the programs start at EL0. Every exception goes to a handler that skips
//! the instruction (ELR += 4) and returns with ERET.
//!
//! `VETRO_JIT_SYS_PARITY_CASES` (default 400) and `VETRO_JIT_SYS_PARITY_SEED`.

use vetro_cpu::sys::{CpuEnv, SysEvent, sctlr};
use vetro_cpu::sysreg::EnvReg;
use vetro_cpu::{Cpu, Insn, SysConfig, decode};
use vetro_jit::translate::{Kind, SysTarget, kind_in};
use vetro_jit::{Engine, Host, Next, SysJit, SysJitConfig, SysPhys};
use vetro_jit_native::NativeEngine;
use vetro_mmu::{BusError, Mmu, MmuBus, PhysMemory};

const RAM_BASE: u64 = 0x4000_0000;
const RAM_LEN: usize = 8 << 20;
/// Exception vectors (VBAR_EL1), in a 2 MiB block for EL1 only.
const VBAR: u64 = 0x4000_0800;
/// The program, in another 2 MiB block: writable and executable at the
/// level it runs at (memory writable from EL0 is never executable at
/// EL1).
const CODE: u64 = 0x4060_0000;
const START: u64 = CODE + 0x1_0e00;
const PROG_LEN: usize = 256;
/// Data: 2 MiB mapped in pages with different permissions.
const DATA: u64 = 0x4020_0000;
const DATA_LEN: u64 = 0x20_0000;
/// Page tables (outside the virtual space: the program cannot
/// write them).
const TABLES: u64 = 0x4050_0000;
const STEP_LIMIT: u64 = 3000;

/// Handler for every exception: skips the instruction and returns.
const HANDLER: [u32; 4] = [
    0xd538403c, // mrs x28, ELR_EL1
    0x9100139c, // add x28, x28, #0x4
    0xd518403c, // msr ELR_EL1, x28
    0xd69f03e0, // eret
];

/// System instructions (registers Rt = x0, Rn = x1, Rs = w2, Rt2 = x3:
/// the generator changes them at random).
const SYSTEM: [u32; 50] = [
    0xd53be040, // mrs x0, CNTVCT_EL0 (ADR 0026)
    0xd53be020, // mrs x0, CNTPCT_EL0
    0xd53bd040, // mrs x0, TPIDR_EL0
    0xd51bd040, // msr TPIDR_EL0, x0
    0xd53bd060, // mrs x0, TPIDRRO_EL0
    0xd51bd060, // msr TPIDRRO_EL0, x0
    0xd538d080, // mrs x0, TPIDR_EL1
    0xd518d080, // msr TPIDR_EL1, x0
    0xd5384100, // mrs x0, SP_EL0
    0xd5184100, // msr SP_EL0, x0
    0xd5382040, // mrs x0, TCR_EL1
    0xd53b00e0, // mrs x0, DCZID_EL0
    0xd5384240, // mrs x0, CurrentEL
    0xd50b7420, // dc zva, x0
    0xc85f7c20, // ldxr x0, [x1]
    0x885ffc20, // ldaxr w0, [x1]
    0xc8027c20, // stxr w2, x0, [x1]
    0x8802fc20, // stlxr w2, w0, [x1]
    0xc87f0c20, // ldxp x0, x3, [x1]
    0xc8220c20, // stxp w2, x0, x3, [x1]
    0x887f0c20, // ldxp w0, w3, [x1]
    0x88220c20, // stxp w2, w0, w3, [x1]
    0x085f7c20, // ldxrb w0, [x1]
    0x48027c20, // stxrh w2, w0, [x1]
    0x9ac24c20, // crc32x w0, w1, x2
    0x1ac25020, // crc32cb w0, w1, w2
    0xf8400820, // ldtr x0, [x1]
    0xf8000820, // sttr x0, [x1]
    0xd4000001, // svc #0
    0xd508871f, // tlbi vmalle1
    0xd50342df, // msr DAIFSet, #0x2
    0xd50b7e20, // dc civac, x0
    // ADR 0024: DAIF, ELR/SPSR/ESR/FAR at EL1 in the blocks.
    0xd53b4220, // mrs x0, DAIF
    0xd51b4220, // msr DAIF, x0
    0xd50342ff, // msr DAIFClr, #0x2
    0xd5034fdf, // msr DAIFSet, #0xf
    0xd5384020, // mrs x0, ELR_EL1
    0xd5184020, // msr ELR_EL1, x0
    0xd5384000, // mrs x0, SPSR_EL1
    0xd5184000, // msr SPSR_EL1, x0
    0xd5385200, // mrs x0, ESR_EL1
    0xd5386000, // mrs x0, FAR_EL1
    // M4: FPCR/FPSR, TTBRs (read), CONTEXTIDR, MIDR in the regions.
    0xd53b4400, // mrs x0, FPCR
    0xd53b4420, // mrs x0, FPSR
    0xd51b4420, // msr FPSR, x0
    0xd5382020, // mrs x0, TTBR1_EL1
    0xd5382000, // mrs x0, TTBR0_EL1
    0xd538d020, // mrs x0, CONTEXTIDR_EL1
    0xd518d020, // msr CONTEXTIDR_EL1, x0
    0xd5380000, // mrs x0, MIDR_EL1
];

/// Exclusive pairs with the same address in x1 (so that the store can
/// succeed): load, then store.
const EXCLUSIVE_PAIRS: [(u32, u32); 3] = [
    (0xc85f7c20, 0xc8027c20), // ldxr x0, [x1] ; stxr w2, x0, [x1]
    (0xc87f0c20, 0xc8220c20), // ldxp x0, x3, [x1] ; stxp w2, x0, x3, [x1]
    (0x085f7c20, 0x48027c20), // ldxrb w0, [x1] ; stxrh w2, w0, [x1]
];

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        // splitmix64
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

/// Replaces the field `[lo, lo+width)` of `w` with `v`.
fn with_field(w: u32, lo: u32, width: u32, v: i64) -> u32 {
    let mask = ((1u64 << width) - 1) as u32;
    (w & !(mask << lo)) | (((v as u32) & mask) << lo)
}

/// Random registers in an instruction from the table (x28 stays with the handler).
fn random_regs(rng: &mut Rng, w: u32) -> u32 {
    // SVC, TLBI, MSR DAIFSet: no register to change.
    if w >> 24 == 0xd4 || (w & 0x1f == 0x1f && w >> 22 == 0x354) {
        return w;
    }
    let mut r = || {
        let v = rng.below(31) as i64;
        if v == 28 { 1 } else { v }
    };
    let (rt, rn, rs, rt2) = (r(), r(), r(), r());
    let mut w = with_field(w, 0, 5, rt);
    if w >> 22 != 0x354 {
        // MRS/MSR have only Rt; the others also have Rn, Rs, Rt2.
        w = with_field(w, 5, 5, rn);
        if w & 0x3f00_0000 == 0x0800_0000 {
            w = with_field(with_field(w, 16, 5, rs), 10, 5, rt2);
        }
    }
    w
}

/// A random instruction for a system-mode block: random bits
/// filtered by the decoder, with branch offsets brought close.
fn random_insn(rng: &mut Rng, sys: SysTarget) -> u32 {
    loop {
        let mut w = rng.next() as u32;
        let insn = decode(w);
        match insn {
            Insn::Unimplemented(_) | Insn::Eret => continue,
            // A few UNDEFINED (the handler skips them) and some other
            // untranslated instructions, to alternate JIT and interpreter.
            Insn::Undefined if rng.below(64) != 0 => continue,
            _ if kind_in(&insn, Some(sys)) == Kind::Unsupported && rng.below(16) != 0 => continue,
            _ => {}
        }
        // x28 belongs to the handler.
        if w & 0x1f == 28 {
            continue;
        }
        let near = rng.below(40) as i64 - 20;
        w = match insn {
            Insn::B { .. } => with_field(w, 0, 26, near),
            Insn::BCond { .. } | Insn::Cbz { .. } | Insn::LdLiteral { .. } => with_field(w, 5, 19, near),
            Insn::Tbz { .. } => with_field(w, 5, 14, near),
            Insn::BranchReg { .. } if rng.below(4) != 0 => continue,
            _ => w,
        };
        return w;
    }
}

// VMSAv8-64 descriptors (4 KiB granule).
const VALID_TABLE: u64 = 0b11;
const VALID_BLOCK: u64 = 0b01;
const VALID_PAGE: u64 = 0b11;
const AF: u64 = 1 << 10;
const SH_INNER: u64 = 0b11 << 8;
const AP_RW_ALL: u64 = 0b01 << 6;
const AP_RO_ALL: u64 = 0b11 << 6;
const AP_RW_EL1: u64 = 0b00 << 6;
const ATTR_NORMAL: u64 = 0 << 2;
const ATTR_DEVICE: u64 = 1 << 2;

/// The test physical memory: RAM at `RAM_BASE` behind a pointer (a
/// `Vec` for the interpreter, wasmtime's memory for the JIT), the rest
/// decode error. Watches the code pages like `vetro_machine::Board`.
struct TestPhys {
    ram: *mut u8,
    watched: Vec<bool>,
    dirty: Vec<u64>,
}

impl TestPhys {
    fn range(&self, pa: u64, len: usize) -> Option<usize> {
        let o = pa.checked_sub(RAM_BASE)?;
        (o + len as u64 <= RAM_LEN as u64).then_some(o as usize)
    }
    fn bytes(&mut self) -> &mut [u8] {
        // SAFETY: `ram` is valid for RAM_LEN bytes for the whole life of `self`, and
        // no WASM block runs while this slice exists.
        unsafe { std::slice::from_raw_parts_mut(self.ram, RAM_LEN) }
    }
}

impl PhysMemory for TestPhys {
    fn read(&mut self, pa: u64, buf: &mut [u8]) -> Result<(), BusError> {
        if self.ram_read(pa, buf) { Ok(()) } else { Err(BusError::Decode) }
    }
    fn write(&mut self, pa: u64, data: &[u8]) -> Result<(), BusError> {
        self.ram_write(pa, data).map(|_| ()).ok_or(BusError::Decode)
    }
}

impl SysPhys for TestPhys {
    fn ram_read(&mut self, pa: u64, buf: &mut [u8]) -> bool {
        match self.range(pa, buf.len()) {
            Some(o) => {
                buf.copy_from_slice(&self.bytes()[o..o + buf.len()]);
                true
            }
            None => false,
        }
    }
    fn ram_write(&mut self, pa: u64, data: &[u8]) -> Option<bool> {
        let o = self.range(pa, data.len())?;
        self.bytes()[o..o + data.len()].copy_from_slice(data);
        let mut hit = false;
        for p in o >> 12..=(o + data.len().max(1) - 1) >> 12 {
            if self.watched[p] {
                self.watched[p] = false;
                self.dirty.push((RAM_BASE >> 12) + p as u64);
                hit = true;
            }
        }
        Some(hit)
    }
    fn watch_code(&mut self, page: u64) -> bool {
        match (page << 12).checked_sub(RAM_BASE).map(|o| (o >> 12) as usize) {
            Some(i) if i < self.watched.len() => {
                self.watched[i] = true;
                true
            }
            _ => false,
        }
    }
    fn is_watched(&self, page: u64) -> bool {
        (page << 12)
            .checked_sub(RAM_BASE)
            .is_some_and(|o| self.watched.get((o >> 12) as usize) == Some(&true))
    }
    fn take_code_dirty(&mut self, out: &mut Vec<u64>) {
        out.append(&mut self.dirty);
    }
    fn ram_region(&mut self) -> Option<(u64, *mut u8, usize)> {
        Some((RAM_BASE, self.ram, RAM_LEN))
    }
}

/// CNTVOFF of the tests.
const CNTVOFF: u64 = 12345;

/// CNTPCT after `steps` instructions, like `vetro_machine` (62.5 MHz over 100).
fn counter(steps: u64) -> u64 {
    steps / 8 * 5 + steps % 8 * 5 / 8
}

/// No interrupts; CNTPCT and CNTVCT from the number of instructions already executed.
struct NoEnv {
    steps: u64,
}

std::thread_local! {
    /// The counter divisor of the case (ADR 0042: several cores, the counter
    /// of `steps / div`), for the interpreter and the JIT alike.
    static DIV: core::cell::Cell<u64> = const { core::cell::Cell::new(1) };
    /// A fixed JIT configuration for the next runs (threshold, batch, names)
    /// instead of a random one.
    static CFG: core::cell::Cell<Option<(u32, usize, bool)>> = const { core::cell::Cell::new(None) };
    /// The engine's `shared_table` for the next runs instead of one by seed.
    static SHARED: core::cell::Cell<Option<bool>> = const { core::cell::Cell::new(None) };
    /// The step limit of the next runs (longer programs than the random ones).
    static LIMIT: core::cell::Cell<u64> = const { core::cell::Cell::new(STEP_LIMIT) };
    /// `SysJitConfig::profile` for the next runs (measurements: the class
    /// profile and the base blocks' execution counters).
    static PROFILE: core::cell::Cell<bool> = const { core::cell::Cell::new(false) };
}

impl CpuEnv for NoEnv {
    fn irq_line(&mut self) -> bool {
        false
    }
    fn read_sysreg(&mut self, r: EnvReg) -> u64 {
        match r {
            EnvReg::CntpctEl0 => counter(self.steps / DIV.get()),
            EnvReg::CntvctEl0 => counter(self.steps / DIV.get()).wrapping_sub(CNTVOFF),
            _ => 0,
        }
    }
    fn write_sysreg(&mut self, _: EnvReg, _: u64) {}
}

/// Initial RAM and CPU of a case.
fn setup(seed: u64) -> (Cpu, Vec<u8>) {
    let mut rng = Rng(seed.wrapping_mul(0x2545_F491_4F6C_DD1D) ^ 0x5eed_5eed);
    let mut ram = vec![0u8; RAM_LEN];
    let put = |ram: &mut [u8], pa: u64, bytes: &[u8]| {
        let o = (pa - RAM_BASE) as usize;
        ram[o..o + bytes.len()].copy_from_slice(bytes);
    };
    // Recognisable data.
    for (i, b) in
        ram[(DATA - RAM_BASE) as usize..(DATA - RAM_BASE + DATA_LEN) as usize].iter_mut().enumerate()
    {
        *b = (i as u64).wrapping_mul(0x9E37_79B9) as u8 >> 1;
    }
    // Vectors: the same handler for synchronous and IRQ from every source.
    let handler: Vec<u8> = HANDLER.iter().flat_map(|w| w.to_le_bytes()).collect();
    for off in (0..0x800).step_by(0x80) {
        put(&mut ram, VBAR + off, &handler);
    }
    let el0 = rng.below(4) == 0;
    // Tables: L1[1] -> L2; L2[0] vector block (EL1); L2[1] -> L3
    // (data); L2[3] program block.
    let (l1, l2, l3) = (TABLES, TABLES + 0x1000, TABLES + 0x2000);
    put(&mut ram, l1 + 8, &(l2 | VALID_TABLE).to_le_bytes());
    let block = |pa: u64, ap: u64| pa | VALID_BLOCK | AF | SH_INNER | ap | ATTR_NORMAL;
    put(&mut ram, l2, &block(RAM_BASE, AP_RW_EL1).to_le_bytes());
    put(&mut ram, l2 + 8, &(l3 | VALID_TABLE).to_le_bytes());
    let code_ap = if el0 { AP_RW_ALL } else { AP_RW_EL1 };
    put(&mut ram, l2 + 8 * 3, &block(CODE, code_ap).to_le_bytes());
    for i in 0..512u64 {
        let pa = DATA + i * 0x1000;
        let attrs = match rng.below(100) {
            0..=4 => None,
            5..=8 => Some(AP_RO_ALL | ATTR_NORMAL),
            9..=11 => Some(AP_RW_EL1 | ATTR_NORMAL),
            12..=14 => Some(AP_RW_ALL | ATTR_DEVICE),
            _ => Some(AP_RW_ALL | ATTR_NORMAL),
        };
        if let Some(a) = attrs {
            put(&mut ram, l3 + 8 * i, &(pa | VALID_PAGE | AF | SH_INNER | a).to_le_bytes());
        }
    }
    let sys = SysTarget {
        el: if el0 { 0 } else { 1 },
        tbi0: rng.below(2) == 0,
        tbi1: false,
        spsel: !el0,
        fp: true,
        cntk: 0,
        yields: false,
        parallel: false,
    };
    // Program: random instructions, system instructions, exclusive pairs.
    let mut prog = Vec::with_capacity(PROG_LEN);
    while prog.len() < PROG_LEN {
        match rng.below(10) {
            0 => {
                let w = SYSTEM[rng.below(SYSTEM.len() as u64) as usize];
                prog.push(random_regs(&mut rng, w));
            }
            1 if prog.len() + 3 < PROG_LEN => {
                let (ld, st) = EXCLUSIVE_PAIRS[rng.below(EXCLUSIVE_PAIRS.len() as u64) as usize];
                let rn = [1, 5, 9][rng.below(3) as usize];
                prog.push(with_field(ld, 5, 5, rn));
                prog.push(random_insn(&mut rng, sys));
                prog.push(with_field(st, 5, 5, rn));
            }
            _ => prog.push(random_insn(&mut rng, sys)),
        }
    }
    // ADR 0042: WFE and YIELD at fixed places (NOPs in the regions, or left
    // to the interpreter with `set_yields`), without drawing from the
    // generator.
    for (i, w) in prog.iter_mut().enumerate() {
        if i % 61 == 17 {
            *w = if i / 61 % 2 == 0 { 0xd503205f } else { 0xd503203f }; // wfe; yield
        }
    }
    let code: Vec<u8> = prog.iter().flat_map(|w| w.to_le_bytes()).collect();
    put(&mut ram, START, &code);

    let mut cpu = Cpu::new();
    cpu.reset_system(SysConfig::default());
    let s = &mut cpu.sys;
    s.vbar_el1 = VBAR;
    s.mair_el1 = 0x00ff; // attr0 Normal WB, attr1 Device-nGnRnE
    // T0SZ = 25 (39-bit VA, starting from L1), 4 KiB granule, 40-bit IPS,
    // no walk from TTBR1.
    s.tcr_el1 = 25 | 0b01 << 8 | 0b01 << 10 | 0b11 << 12 | 1 << 23 | 0b010 << 32;
    if sys.tbi0 {
        s.tcr_el1 |= 1 << 37;
    }
    s.ttbr0_el1 = l1;
    let mut sctlr_v = s.sctlr_el1 | sctlr::M | sctlr::DZE | sctlr::UCI;
    for bit in [sctlr::A, sctlr::SA, sctlr::SA0, sctlr::UMA] {
        match rng.below(3) {
            0 => sctlr_v |= bit,
            1 => sctlr_v &= !bit,
            _ => {}
        }
    }
    if rng.below(4) == 0 {
        sctlr_v &= !sctlr::DZE;
    }
    s.sctlr_el1 = sctlr_v;
    s.daif = 0;
    if rng.below(2) == 0 {
        s.cpacr_el1 = 0b11 << 20; // FP/SIMD without trap
    }
    s.tpidr_el1 = rng.next();
    // CNTKCTL_EL1.EL0PCTEN/EL0VCTEN: MRS of the counter at EL0 allowed or not.
    s.cntkctl_el1 = rng.below(4);
    cpu.tpidr_el0 = rng.next();
    cpu.tpidrro_el0 = rng.next();
    cpu.nzcv = (rng.below(16) as u32) << 28;
    let stack = DATA + 0x8_0000 + rng.below(0x1000) * 16 + if rng.below(8) == 0 { 8 } else { 0 };
    for x in cpu.x.iter_mut() {
        *x = match rng.below(8) {
            0..=2 => DATA + rng.below(DATA_LEN - 0x2000) + 0x1000,
            3 => START + 4 * rng.below(PROG_LEN as u64),
            4 => rng.below(64),
            5 => (rng.below(64) as i64 - 32) as u64,
            _ => rng.next(),
        };
    }
    cpu.pc = START;
    if el0 {
        cpu.sys.el = 0;
        cpu.sys.spsel = false;
        cpu.sp = stack;
        cpu.sys.sp_el[1] = DATA + 0x10_0000;
    } else {
        cpu.sys.spsel = rng.below(4) != 0;
        cpu.sp = stack;
        cpu.sys.sp_el[0] = DATA + 0x10_0000 + rng.below(0x100) * 8;
    }
    (cpu, ram)
}

/// Outcome: events (exceptions, HVC, ...) with the step at which they arrive, steps,
/// final CPU and RAM.
#[derive(Debug, PartialEq)]
struct Trace {
    events: Vec<(u64, SysEvent)>,
    steps: u64,
    cpu: Cpu,
    ram_hash: u64,
}

fn hash(b: &[u8]) -> u64 {
    b.iter().fold(0xcbf2_9ce4_8422_2325u64, |h, &x| (h ^ x as u64).wrapping_mul(0x100_0000_01b3))
}

/// One interpreter step; `None` if execution stops.
fn step(
    cpu: &mut Cpu,
    mmu: &mut Mmu,
    phys: &mut TestPhys,
    events: &mut Vec<(u64, SysEvent)>,
    n: u64,
) -> bool {
    // `n` also counts this step: n - 1 had been done before.
    let ev = cpu.step_system(&mut MmuBus::new(mmu, phys), &mut NoEnv { steps: n - 1 });
    match ev {
        SysEvent::Executed | SysEvent::WaitForInterrupt | SysEvent::Yield => true,
        SysEvent::Unimplemented { .. } => {
            events.push((n, ev));
            false
        }
        _ => {
            events.push((n, ev));
            true
        }
    }
}

fn run_interp(cpu: Cpu, ram: Vec<u8>) -> Trace {
    run_interp_stops(cpu, ram, &[]).0
}

/// Like [`run_interp`]; also counts the steps done with the PC in `stops`.
fn run_interp_stops(mut cpu: Cpu, mut ram: Vec<u8>, stops: &[u64]) -> (Trace, u64) {
    let mut phys = TestPhys { ram: ram.as_mut_ptr(), watched: vec![false; RAM_LEN >> 12], dirty: Vec::new() };
    let mut mmu = Mmu::new(Mmu::PA_BITS_CORTEX_A53);
    let mut events = Vec::new();
    let mut n = 0;
    let mut hits = 0;
    while n < LIMIT.get() {
        n += 1;
        hits += u64::from(stops.contains(&cpu.pc));
        if !step(&mut cpu, &mut mmu, &mut phys, &mut events, n) {
            break;
        }
    }
    (Trace { events, steps: n, cpu, ram_hash: hash(&ram) }, hits)
}

/// Offset of guest RAM in wasmtime's memory (after the
/// JIT area).
/// After `JitState` (at 16) and its area, at a MiB boundary.
const RAM_IN_ENGINE: usize = (16 + vetro_jit::state::area::SIZE as usize).next_multiple_of(1 << 20);

fn run_jit(cpu: Cpu, ram: &[u8], seed: u64) -> (Trace, vetro_jit::SysJitStats) {
    let (t, s, _) = run_jit_stops(cpu, ram, seed, &[]);
    (t, s)
}

/// Like [`run_jit`] with `SysJit::set_stops(stops)`; also counts the
/// interpreter steps done with the PC in `stops`.
fn run_jit_stops(cpu: Cpu, ram: &[u8], seed: u64, stops: &[u64]) -> (Trace, vetro_jit::SysJitStats, u64) {
    let mut engine = NativeEngine::new();
    // Chaining through the shared table, or within the module and through
    // the dispatcher (ADR 0049).
    engine.set_shared_table(SHARED.get().unwrap_or(seed % 4 < 2));
    run_jit_on(engine, cpu, ram, seed, stops, false)
}

/// Like [`run_jit_stops`] on any engine.
fn run_jit_on<E: Engine>(
    engine: E,
    cpu: Cpu,
    ram: &[u8],
    seed: u64,
    stops: &[u64],
    resets_ok: bool,
) -> (Trace, vetro_jit::SysJitStats, u64) {
    let (t, s, hits, _) = run_jit_shared(engine, cpu, ram, seed, stops, resets_ok, None);
    (t, s, hits)
}

/// Like [`run_jit_on`], with the JIT sharing its code through `share` (ADR
/// 0068); returns the JIT too, so that the code it published stays offered.
fn run_jit_shared<E: Engine>(
    mut engine: E,
    mut cpu: Cpu,
    ram: &[u8],
    seed: u64,
    stops: &[u64],
    resets_ok: bool,
    share: Option<std::sync::Arc<vetro_jit::CodeShare>>,
) -> (Trace, vetro_jit::SysJitStats, u64, SysJit<E>) {
    let mut rng = Rng(seed ^ 0xb0d9e7);
    vetro_jit::Engine::reserve(&mut engine, RAM_IN_ENGINE + RAM_LEN);
    let (hot_threshold, batch, names) =
        CFG.get().unwrap_or((rng.below(3) as u32, 1 + rng.below(4) as usize, rng.below(2) == 1));
    let cfg = SysJitConfig { hot_threshold, batch, names, profile: PROFILE.get(), ..Default::default() };
    let mut jit = SysJit::new(engine, cfg);
    jit.set_stops(stops);
    // Odd seeds: WFE and YIELD stay with the interpreter (several cores).
    jit.set_yields(seed % 2 == 1);
    // Every third seed: the code of a core in parallel (ADR 0042), the same
    // execution on one thread (fences, atomic LDAR/STLR, STXR interpreted).
    jit.set_parallel(seed % 3 == 2);
    jit.set_share(share);
    let base = vetro_jit::Engine::memory(jit.engine())[RAM_IN_ENGINE..].as_mut_ptr();
    let mut phys = TestPhys { ram: base, watched: vec![false; RAM_LEN >> 12], dirty: Vec::new() };
    phys.bytes().copy_from_slice(ram);
    let mut mmu = Mmu::new(Mmu::PA_BITS_CORTEX_A53);
    let mut events = Vec::new();
    let mut n = 0;
    let mut hits = 0;
    let mut interp = Next::Jit;
    loop {
        if n >= LIMIT.get() {
            break;
        }
        // Like `Machine::jit_budget`: no interrupts in this test.
        if interp == Next::Jit && !cpu.sys.il && cpu.pc & 3 == 0 {
            let budget = (LIMIT.get() - n).min(1 + rng.below(300));
            // The clock (sometimes not: an MRS of the counter exits to the interpreter).
            if rng.below(8) != 0 {
                jit.set_time(vetro_jit::Clock { div: DIV.get(), ..vetro_jit::Clock::new(n, CNTVOFF) });
            }
            let r = jit.run(&mut cpu, &mut mmu, &mut phys, budget);
            n += r.steps;
            interp = if r.next == Next::Jit && r.steps == 0 { Next::One } else { r.next };
            if r.steps > 0 {
                continue;
            }
        }
        let old = cpu.pc;
        n += 1;
        hits += u64::from(stops.contains(&cpu.pc));
        let before = events.len();
        if !step(&mut cpu, &mut mmu, &mut phys, &mut events, n) {
            break;
        }
        interp = match interp {
            Next::Cold
                if events.len() == before && cpu.pc == old.wrapping_add(4) && cpu.pc >> 12 == old >> 12 =>
            {
                Next::Cold
            }
            _ => Next::Jit,
        };
    }
    let stats = jit.stats();
    // An engine reset would move the RAM (it lives in the engine's memory),
    // unless the engine keeps its store (`Budgeted`).
    assert!(resets_ok || stats.resets == 0, "RAM lives in the engine memory: no resets");
    let h = hash(phys.bytes());
    (Trace { events, steps: n, cpu, ram_hash: h }, stats, hits, jit)
}

/// JIT stop points (ADR 0027, introspection hook
/// points): with program addresses in `set_stops`, the
/// regions do not contain them. Execution stays identical to the interpreter,
/// and every step with the PC on a stop point is done by the interpreter (the
/// same number of times as in the fully interpreted run), so
/// the machine can check the hook points there. Without the stops
/// in the regions the count drops (tested by removing the check in
/// `install`).
#[test]
fn punti_di_fermata_restano_all_interprete() {
    let mut total_hits = 0;
    let mut jit_steps = 0;
    for seed in 0..150u64 {
        let (cpu, ram) = setup(seed);
        let mut rng = Rng(seed ^ 0x5709);
        let stops: Vec<u64> = (0..3).map(|_| START + 4 * rng.below(PROG_LEN as u64 / 2)).collect();
        let (want, want_hits) = run_interp_stops(cpu.clone(), ram.clone(), &stops);
        let (got, s, got_hits) = run_jit_stops(cpu, &ram, seed, &stops);
        assert_eq!(got, want, "seed {seed}: interpreter and JIT with stops {stops:x?}");
        assert_eq!(got_hits, want_hits, "seed {seed}: the JIT executed a stop point {stops:x?}");
        total_hits += want_hits;
        jit_steps += s.jit_steps;
    }
    assert!(
        total_hits > 100 && jit_steps > 10_000,
        "test too weak: {total_hits} stops, {jit_steps} steps in the JIT"
    );
}

fn env_u64(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

#[test]
fn sistema_interprete_e_jit_identici() {
    let cases = env_u64("VETRO_JIT_SYS_PARITY_CASES", 400);
    let first = env_u64("VETRO_JIT_SYS_PARITY_SEED", 0);
    let mut total = vetro_jit::SysJitStats::default();
    let mut exceptions = 0;
    for seed in first..first + cases {
        let (cpu, ram) = setup(seed);
        // The cases with the code of several cores (odd seeds: in turns; every
        // third: in parallel) read a counter divided by 2 or 3; half of the
        // others, with the code of one core, read one divided by 4 (the guest
        // CPU speed, ADR 0051: one core's regions did not divide at all).
        DIV.set(if seed % 2 == 1 || seed % 3 == 2 {
            2 + seed % 2
        } else if seed % 4 == 0 {
            4
        } else {
            1
        });
        let want = run_interp(cpu.clone(), ram.clone());
        if std::env::var_os("VETRO_JIT_SYS_PARITY_DEBUG").is_some() {
            eprintln!("seed {seed}: {:?}", &want.events[..want.events.len().min(8)]);
        }
        let (got, s) = run_jit(cpu, &ram, seed);
        if got != want {
            let first_diff = got.events.iter().zip(&want.events).position(|(a, b)| a != b);
            let around = |e: &[(u64, SysEvent)]| {
                let i = first_diff.unwrap_or(e.len()).saturating_sub(1);
                format!("{:?}", &e[i.min(e.len())..(i + 3).min(e.len())])
            };
            eprintln!("nearby events: interpreter {}\nJIT {}", around(&want.events), around(&got.events));
            panic!(
                "seed {seed}: interpreter and JIT differ (VETRO_JIT_SYS_PARITY_SEED={seed} \
                 VETRO_JIT_SYS_PARITY_CASES=1)\nfirst differing event: {first_diff:?}\n\
                 steps {} / {}, events {} / {}, RAM equal: {}\ninterpreter: {:?}\nJIT:         {:?}",
                want.steps,
                got.steps,
                want.events.len(),
                got.events.len(),
                want.ram_hash == got.ram_hash,
                want.cpu,
                got.cpu
            );
        }
        exceptions += want.events.len();
        total.jit_steps += s.jit_steps;
        total.blocks += s.blocks;
        total.faults += s.faults;
        total.stops += s.stops;
        total.invalidated_pages += s.invalidated_pages;
        total.resolves += s.resolves;
        total.runs += s.runs;
        total.calls += s.calls;
        total.modules += s.modules;
        total.reused += s.reused;
        total.svcs += s.svcs;
        total.epochs += s.epochs;
        total.tlb_flushes += s.tlb_flushes;
        total.tlb_fills += s.tlb_fills;
        total.yields += s.yields;
    }
    eprintln!("{cases} programs, {exceptions} exceptions; JIT: {total:?}");
    // The test is valid only if the JIT really did work, even in the
    // hard cases.
    assert!(total.jit_steps > cases * STEP_LIMIT / 10, "too few steps in the blocks: {total:?}");
    assert!(total.faults > 0 && total.stops > 0 && total.invalidated_pages > 0, "{total:?}");
    assert!(total.tlb_fills > 0 && total.svcs > 0 && total.resolves > 0, "{total:?}");
    // MSR DAIF/DAIFClr that unmask (ADR 0024).
    assert!(total.yields > 0, "{total:?}");
}

/// ADR 0068: two cores' JITs sharing their code. The second runs the same
/// program after the first, which is still alive: it instantiates the
/// modules the first published instead of compiling the same regions again,
/// and both execute exactly as the interpreter. Without the sharing (no
/// `adopt` in `SysJit::install`/`compile_pending`) the second compiles as
/// many modules as the first and adopts none. With a module's own table
/// (`shared_table` false) nothing is shared: its code names the first core's
/// table entries.
#[test]
fn a_second_core_reuses_the_modules_of_the_first() {
    let mut adopted = 0;
    let mut compiled = [0u64; 2];
    for seed in 0..60u64 {
        let (cpu, ram) = setup(seed);
        DIV.set(1);
        let want = run_interp(cpu.clone(), ram.clone());
        let shared = seed % 5 != 0;
        SHARED.set(Some(shared));
        // The same settings for both cores (the threshold, the batch and the
        // names are drawn from the seed).
        let share = std::sync::Arc::new(vetro_jit::CodeShare::new());
        let mk = || {
            let mut e = NativeEngine::new();
            e.set_shared_table(shared);
            e
        };
        let (a, sa, _, first) =
            run_jit_shared(mk(), cpu.clone(), &ram, seed, &[], false, Some(share.clone()));
        let (b, sb, _, _) = run_jit_shared(mk(), cpu, &ram, seed, &[], false, Some(share.clone()));
        assert_eq!(a, want, "seed {seed}: first core");
        assert_eq!(b, want, "seed {seed}: second core");
        if !shared {
            assert_eq!((sa.published, sb.adopted), (0, 0), "seed {seed}: own tables share nothing");
            continue;
        }
        assert_eq!(sa.adopted, 0, "seed {seed}: nothing to take before the first core compiled");
        assert_eq!(sa.published, sa.modules, "seed {seed}: every module of the first core published");
        adopted += sb.adopted;
        compiled[0] += sa.modules;
        compiled[1] += sb.modules;
        drop(first);
        assert!(share.is_empty(), "seed {seed}: the modules of a dropped JIT are withdrawn");
    }
    SHARED.set(None);
    eprintln!(
        "modules compiled: first core {}, second {}; regions adopted {adopted}",
        compiled[0], compiled[1]
    );
    assert!(compiled[0] > 100 && adopted > 100, "test too weak: {compiled:?}, {adopted} adopted");
    // The second core compiles only what the first did not publish (self-
    // modified code, regions cut by a write), a small fraction.
    assert!(compiled[1] * 4 < compiled[0], "the second core compiled {compiled:?}");
}

/// Unaligned-access TLB (ADR 0024): a Normal page filled by
/// a successful unaligned access must not let through an unaligned
/// access that spills into the next, unmapped page: there
/// the interpreter gives the fault. Also a Q aligned to 8 but not to 16 on
/// Device memory goes to the interpreter (alignment fault).
#[test]
fn tlb_non_allineata_non_sconfina() {
    // (current page, next page) looked up in the tables of a case.
    let l3 = TABLES + 0x2000;
    let pte = |ram: &[u8], i: u64| {
        let o = (l3 + 8 * i - RAM_BASE) as usize;
        u64::from_le_bytes(ram[o..o + 8].try_into().unwrap())
    };
    let mut checked = 0;
    for seed in 0..400 {
        let (mut cpu, mut ram) = setup(seed);
        if cpu.sys.el != 1 {
            continue;
        }
        // Normal RW followed by an unmapped page.
        let normal = |d: u64| d & 3 == VALID_PAGE && d & (1 << 2) == ATTR_NORMAL && d & (0b10 << 6) == 0;
        let Some(i) = (1..511).find(|&i| normal(pte(&ram, i)) && pte(&ram, i + 1) == 0) else { continue };
        let page = DATA + i * 0x1000;
        // ldr x0, [x1]; ldr x0, [x2]; b . (tools/a64asm.sh)
        let prog = [0xf9400020u32, 0xf9400040, 0x14000000];
        let o = (START - RAM_BASE) as usize;
        for (k, w) in prog.iter().enumerate() {
            ram[o + 4 * k..o + 4 * k + 4].copy_from_slice(&w.to_le_bytes());
        }
        cpu.sys.sctlr_el1 &= !sctlr::A;
        cpu.x[1] = page + 1;
        cpu.x[2] = page + 0xffd;
        let want = run_interp(cpu.clone(), ram.clone());
        let (got, _) = run_jit(cpu, &ram, seed);
        assert!(!want.events.is_empty(), "the straddling access must fault");
        assert_eq!(got, want, "seed {seed}");
        checked += 1;
        if checked == 8 {
            break;
        }
    }
    assert!(checked > 0, "no suitable case");
}

/// The unaligned software TLB (ADR 0024) serves every misalignment, not only
/// the odd ones (ADR 0060): loads and stores of 2, 4 and 8 bytes at offsets
/// 1, 2, 4 and 6 of a Normal page, in a loop that gets compiled, reach the
/// host only to fill the TLB. Same trace as the interpreter. Failed with the
/// fast path's old test (`(va & (n - 1)) & hit`, true only for odd offsets):
/// every even misalignment went to the host at every iteration.
#[test]
fn unaligned_tlb_serves_even_misalignments() {
    let l3 = TABLES + 0x2000;
    let pte = |ram: &[u8], i: u64| {
        let o = (l3 + 8 * i - RAM_BASE) as usize;
        u64::from_le_bytes(ram[o..o + 8].try_into().unwrap())
    };
    let prog = [
        0xb9400023u32, // top: ldr w3, [x1]
        0xf9400044,    // ldr x4, [x2]
        0xf9400125,    // ldr x5, [x9]
        0x79400146,    // ldrh w6, [x10]
        0xb9000163,    // str w3, [x11]
        0xf9000184,    // str x4, [x12]
        0xf90001a5,    // str x5, [x13]
        0x790001c6,    // strh w6, [x14]
        0x8b0300e7,    // add x7, x7, x3
        0x8b040108,    // add x8, x8, x4
        0xd1000673,    // sub x19, x19, #0x1
        0xb5fffeb3,    // cbnz x19, top
        0x14000000,    // b .
    ];
    const ROUNDS: u64 = 200;
    let mut checked = 0;
    for seed in 0..400 {
        let (mut cpu, mut ram) = setup(seed);
        if cpu.sys.el != 1 {
            continue;
        }
        let normal = |d: u64| d & 3 == VALID_PAGE && d & (1 << 2) == ATTR_NORMAL && d & (0b10 << 6) == 0;
        let Some(i) = (1..511).find(|&i| normal(pte(&ram, i))) else { continue };
        let page = DATA + i * 0x1000;
        let o = (START - RAM_BASE) as usize;
        for (k, w) in prog.iter().enumerate() {
            ram[o + 4 * k..o + 4 * k + 4].copy_from_slice(&w.to_le_bytes());
        }
        cpu.sys.sctlr_el1 &= !sctlr::A;
        cpu.pc = START;
        cpu.x[19] = ROUNDS;
        (cpu.x[1], cpu.x[2], cpu.x[9], cpu.x[10]) = (page + 2, page + 0x14, page + 0x26, page + 0x31);
        (cpu.x[11], cpu.x[12], cpu.x[13], cpu.x[14]) =
            (page + 0x102, page + 0x204, page + 0x306, page + 0x401);
        let want = run_interp(cpu.clone(), ram.clone());
        assert_eq!(want.cpu.x[19], 0, "seed {seed}: the loop must finish");
        let (got, s) = run_jit(cpu, &ram, seed);
        assert_eq!(got, want, "seed {seed}");
        assert!(s.jit_steps > 1000, "seed {seed}: not run in regions: {s:?}");
        // Without the unaligned TLB: 8 host accesses per compiled iteration.
        assert!(
            s.host_lds + s.host_sts < 64,
            "seed {seed}: unaligned accesses through the host: {} + {} (why {:?} {:?})",
            s.host_lds,
            s.host_sts,
            s.ld_why,
            s.st_why
        );
        checked += 1;
        if checked == 8 {
            break;
        }
    }
    assert!(checked > 0, "no suitable case");
}

/// DC ZVA in the regions (ADR 0060) zeroes directly only pages of the
/// unaligned write TLB, which the host fills after a DC ZVA that succeeded
/// (Normal memory) with SCTLR_EL1.A at 0. Kind 0: a Device page that aligned
/// stores put in the aligned write TLB; its DC ZVA must still take the
/// alignment fault (red if the inline path looks in the aligned TLB, tried).
/// Kind 1: SCTLR_EL1.A at 1; an unaligned store to a page zeroed by DC ZVA
/// must still fault (red without the host's SCTLR_EL1.A check, tried). In
/// both, DC ZVA on a Normal page reaches the host only once.
#[test]
fn dc_zva_inline_only_on_normal_pages() {
    let l3 = TABLES + 0x2000;
    let pte = |ram: &[u8], i: u64| {
        let o = (l3 + 8 * i - RAM_BASE) as usize;
        u64::from_le_bytes(ram[o..o + 8].try_into().unwrap())
    };
    let prog = [
        0xf9000023u32, // top: str x3, [x1]
        0xd50b7421,    // dc zva, x1
        0xf9400044,    // ldr x4, [x2]
        0xd50b7429,    // dc zva, x9
        0xf9000145,    // str x5, [x10]
        0x91000463,    // add x3, x3, #0x1
        0xd1000673,    // sub x19, x19, #0x1
        0xb5ffff33,    // cbnz x19, top
        0x14000000,    // b .
    ];
    const ROUNDS: u64 = 100;
    let mut checked = [0; 2];
    for seed in 0..400 {
        let (mut cpu, mut ram) = setup(seed);
        if cpu.sys.el != 1 {
            continue;
        }
        let rw = |d: u64| d & 3 == VALID_PAGE && d & (0b10 << 6) == 0;
        let normal = |d: u64| rw(d) && d & (1 << 2) == ATTR_NORMAL;
        let device = |d: u64| rw(d) && d & (1 << 2) == ATTR_DEVICE;
        let Some(n) = (1..511).find(|&i| normal(pte(&ram, i))) else { continue };
        let Some(m) = (n + 1..511).find(|&i| normal(pte(&ram, i))) else { continue };
        let kind = if checked[0] <= checked[1] { 0 } else { 1 };
        let o = (START - RAM_BASE) as usize;
        for (k, w) in prog.iter().enumerate() {
            ram[o + 4 * k..o + 4 * k + 4].copy_from_slice(&w.to_le_bytes());
        }
        cpu.pc = START;
        cpu.x[19] = ROUNDS;
        let (pn, pm) = (DATA + n * 0x1000, DATA + m * 0x1000);
        (cpu.x[2], cpu.x[9]) = (pm + 0x80, pn + 0x40);
        if kind == 0 {
            let Some(d) = (1..511).find(|&i| device(pte(&ram, i))) else { continue };
            cpu.sys.sctlr_el1 &= !sctlr::A;
            (cpu.x[1], cpu.x[10]) = (DATA + d * 0x1000 + 0x40, pn + 0x84);
        } else {
            cpu.sys.sctlr_el1 |= sctlr::A;
            (cpu.x[1], cpu.x[10]) = (pm + 0x200, pn + 0x83);
        }
        let want = run_interp(cpu.clone(), ram.clone());
        assert_eq!(want.cpu.x[19], 0, "seed {seed}: the loop must finish");
        assert!(
            want.events.len() as u64 >= ROUNDS,
            "seed {seed}, kind {kind}: the DC ZVA or the store must fault"
        );
        let (got, s) = run_jit(cpu, &ram, seed);
        assert_eq!(got, want, "seed {seed}, kind {kind}");
        assert!(s.jit_steps > 200, "seed {seed}: not run in regions: {s:?}");
        let zva = s.st_why[vetro_jit::Why::Zva as usize];
        if kind == 0 {
            assert!(zva < 8, "seed {seed}: DC ZVA on a Normal page through the host {zva} times");
        }
        checked[kind] += 1;
        if checked == [6, 6] {
            break;
        }
    }
    assert!(checked[0] > 0 && checked[1] > 0, "no suitable case: {checked:?}");
}

/// The second way of the aligned software TLB (ADR 0060): two virtual
/// pages that share a slot (here the same page with and without a TBI tag,
/// as Android's tagged heap pointers and their untagged uses) alternate in a
/// loop that gets compiled; after the first fills neither reaches the host.
/// Same trace as the interpreter. Without the second way every iteration
/// fills the slot again for the other page (red, tried).
#[test]
fn second_tlb_way_keeps_both_pages_of_a_slot() {
    let l3 = TABLES + 0x2000;
    let pte = |ram: &[u8], i: u64| {
        let o = (l3 + 8 * i - RAM_BASE) as usize;
        u64::from_le_bytes(ram[o..o + 8].try_into().unwrap())
    };
    let prog = [
        0xf9400024u32, // top: ldr x4, [x1]
        0xf9400045,    // ldr x5, [x2]
        0xf9000124,    // str x4, [x9]
        0xf9000145,    // str x5, [x10]
        0x8b0400e7,    // add x7, x7, x4
        0xd1000673,    // sub x19, x19, #0x1
        0xb5ffff53,    // cbnz x19, top
        0x14000000,    // b .
    ];
    const ROUNDS: u64 = 200;
    const TAG: u64 = 0xb4 << 56;
    let mut checked = 0;
    for seed in 0..400 {
        let (mut cpu, mut ram) = setup(seed);
        if cpu.sys.el != 1 {
            continue;
        }
        let normal = |d: u64| d & 3 == VALID_PAGE && d & (1 << 2) == ATTR_NORMAL && d & (0b10 << 6) == 0;
        let Some(i) = (1..511).find(|&i| normal(pte(&ram, i))) else { continue };
        let page = DATA + i * 0x1000;
        let o = (START - RAM_BASE) as usize;
        for (k, w) in prog.iter().enumerate() {
            ram[o + 4 * k..o + 4 * k + 4].copy_from_slice(&w.to_le_bytes());
        }
        cpu.pc = START;
        cpu.x[19] = ROUNDS;
        // TCR_EL1.TBI0: the top byte of TTBR0 addresses is ignored.
        cpu.sys.tcr_el1 |= 1 << 37;
        (cpu.x[1], cpu.x[2]) = (page + 0x10, TAG | (page + 0x18));
        (cpu.x[9], cpu.x[10]) = (TAG | (page + 0x20), page + 0x28);
        let want = run_interp(cpu.clone(), ram.clone());
        assert_eq!(want.cpu.x[19], 0, "seed {seed}: the loop must finish");
        assert!(want.events.is_empty(), "seed {seed}: no faults expected: {:?}", want.events);
        let (got, s) = run_jit(cpu, &ram, seed);
        assert_eq!(got, want, "seed {seed}");
        assert!(s.jit_steps > 500, "seed {seed}: not run in regions: {s:?}");
        assert!(
            s.host_lds + s.host_sts < 32,
            "seed {seed}: a page of the slot through the host: {} + {} (why {:?} {:?})",
            s.host_lds,
            s.host_sts,
            s.ld_why,
            s.st_why
        );
        checked += 1;
        if checked == 8 {
            break;
        }
    }
    assert!(checked > 0, "no suitable case");
}

/// A TLBI by VA forgets the second way too (ADR 0060): the loop leaves one
/// alias of a page in the slot and the other in its second way, then the
/// kernel maps the page elsewhere and invalidates it; both aliases must
/// read the new page. Red if a fill does not list the entry it moves into
/// the second way (tried): the range TLBI goes through those lists.
#[test]
fn tlbi_forgets_the_second_tlb_way() {
    let l3 = TABLES + 0x2000;
    let pte = |ram: &[u8], i: u64| {
        let o = (l3 + 8 * i - RAM_BASE) as usize;
        u64::from_le_bytes(ram[o..o + 8].try_into().unwrap())
    };
    let prog = [
        0xf9400024u32, // top: ldr x4, [x1]
        0xf9400045,    // ldr x5, [x2]
        0xd1000673,    // sub x19, x19, #0x1
        0xb5ffffb3,    // cbnz x19, top
        0xf900018b,    // str x11, [x12]
        0xd5033b9f,    // dsb ish
        0xd508872d,    // tlbi vae1, x13
        0xd5033b9f,    // dsb ish
        0xd5033fdf,    // isb
        0xf9400026,    // ldr x6, [x1]
        0xf9400048,    // ldr x8, [x2]
        0x14000000,    // b .
    ];
    const TAG: u64 = 0xb4 << 56;
    let mut checked = 0;
    for seed in 0..400 {
        let (mut cpu, mut ram) = setup(seed);
        if cpu.sys.el != 1 {
            continue;
        }
        let normal = |d: u64| d & 3 == VALID_PAGE && d & (1 << 2) == ATTR_NORMAL && d & (0b10 << 6) == 0;
        let Some(i) = (1..511).find(|&i| normal(pte(&ram, i))) else { continue };
        let Some(j) = (i + 1..511).find(|&j| normal(pte(&ram, j))) else { continue };
        let (page, other) = (DATA + i * 0x1000, DATA + j * 0x1000);
        for (pa, v) in [(page + 0x10, 0x1111u64), (other + 0x10, 0x2222)] {
            let o = (pa - RAM_BASE) as usize;
            ram[o..o + 8].copy_from_slice(&v.to_le_bytes());
        }
        let o = (START - RAM_BASE) as usize;
        for (k, w) in prog.iter().enumerate() {
            ram[o + 4 * k..o + 4 * k + 4].copy_from_slice(&w.to_le_bytes());
        }
        // The tables writable at EL1: a 2 MiB block over them (L2[2]).
        let block = (TABLES & !0x1f_ffff) | VALID_BLOCK | AF | SH_INNER | AP_RW_EL1 | ATTR_NORMAL;
        let l2 = TABLES + 0x1000;
        let at = (l2 + 16 - RAM_BASE) as usize;
        ram[at..at + 8].copy_from_slice(&block.to_le_bytes());
        cpu.pc = START;
        cpu.x[19] = 100;
        cpu.sys.tcr_el1 |= 1 << 37;
        (cpu.x[1], cpu.x[2]) = (page + 0x10, TAG | (page + 0x10));
        cpu.x[11] = (pte(&ram, i) & !0xffff_ffff_f000) | other;
        cpu.x[12] = l3 + 8 * i;
        cpu.x[13] = page >> 12;
        let want = run_interp(cpu.clone(), ram.clone());
        assert!(want.events.is_empty(), "seed {seed}: no faults expected: {:?}", want.events);
        assert_eq!(want.cpu.x[4], 0x1111, "seed {seed}: the old mapping");
        assert_eq!(want.cpu.x[6], 0x2222, "seed {seed}: the new mapping");
        assert_eq!(want.cpu.x[8], want.cpu.x[6], "seed {seed}");
        let (got, s) = run_jit(cpu, &ram, seed);
        assert_eq!(got, want, "seed {seed}");
        assert!(s.jit_steps > 200, "seed {seed}: not run in regions: {s:?}");
        checked += 1;
        if checked == 8 {
            break;
        }
    }
    assert!(checked > 0, "no suitable case");
}

/// Inline pairs and Qs (ADR 0049): LDP/STP of W and X registers, LDR/STR Q
/// and LDP/STP Q at the end of a Normal page followed by an unmapped one (the
/// pair or Q inside the page, or straddling it: the second half faults), and
/// unaligned on a Device page (alignment faults), in a loop that gets
/// compiled. Same trace as the interpreter. Fails if the inline path drops
/// the within-page check or the alignment check (both tried).
#[test]
fn inline_pairs_and_qs_stay_in_their_page() {
    let l3 = TABLES + 0x2000;
    let pte = |ram: &[u8], i: u64| {
        let o = (l3 + 8 * i - RAM_BASE) as usize;
        u64::from_le_bytes(ram[o..o + 8].try_into().unwrap())
    };
    let prog = [
        0xa9001023u32, // stp x3, x4, [x1]
        0xa9401825,    // ldp x5, x6, [x1]
        0x29001163,    // stp w3, w4, [x11]
        0x2940356c,    // ldp w12, w13, [x11]
        0xa9001043,    // stp x3, x4, [x2]
        0xa9402047,    // ldp x7, x8, [x2]
        0x3d800020,    // str q0, [x1]
        0x3dc00021,    // ldr q1, [x1]
        0xad000520,    // stp q0, q1, [x9]
        0xad400d22,    // ldp q2, q3, [x9]
        0xad401544,    // ldp q4, q5, [x10]
        0xad001544,    // stp q4, q5, [x10]
        0x91000c63,    // add x3, x3, #0x3
        0xd1000673,    // sub x19, x19, #0x1
        0xb5fffe53,    // cbnz x19, 0x0
        0x14000000,    // b .
    ];
    let mut checked = [0; 2];
    for seed in 0..400 {
        let (mut cpu, mut ram) = setup(seed);
        if cpu.sys.el != 1 {
            continue;
        }
        let rw = |d: u64| d & 3 == VALID_PAGE && d & (0b10 << 6) == 0;
        let normal = |d: u64| rw(d) && d & (1 << 2) == ATTR_NORMAL;
        let device = |d: u64| rw(d) && d & (1 << 2) == ATTR_DEVICE;
        let o = (START - RAM_BASE) as usize;
        for (k, w) in prog.iter().enumerate() {
            ram[o + 4 * k..o + 4 * k + 4].copy_from_slice(&w.to_le_bytes());
        }
        cpu.sys.sctlr_el1 &= !sctlr::A;
        cpu.sys.cpacr_el1 = 0b11 << 20;
        cpu.pc = START;
        cpu.x[19] = 40;
        // Kind 0: the end of a Normal page before an unmapped one; kind 1:
        // unaligned on a Device page.
        let kind = if checked[0] <= checked[1] { 0 } else { 1 };
        let found = if kind == 0 {
            (1..511).find(|&i| normal(pte(&ram, i)) && pte(&ram, i + 1) == 0)
        } else {
            (1..511).find(|&i| device(pte(&ram, i)))
        };
        let Some(i) = found else { continue };
        let page = DATA + i * 0x1000;
        let at = |off: u64| page + off;
        if kind == 0 {
            (cpu.x[1], cpu.x[2], cpu.x[11], cpu.x[9], cpu.x[10]) =
                (at(0xff0), at(0xff8), at(0xffc), at(0xfe0), at(0xff0));
        } else {
            (cpu.x[1], cpu.x[2], cpu.x[11], cpu.x[9], cpu.x[10]) =
                (at(0x108), at(0x204), at(0x302), at(0x408), at(0x500));
        }
        let want = run_interp(cpu.clone(), ram.clone());
        assert!(want.events.len() >= 40, "seed {seed}: the straddling or unaligned accesses must fault");
        let (got, s) = run_jit(cpu, &ram, seed);
        assert_eq!(got, want, "seed {seed}, kind {kind}");
        assert!(s.jit_steps > 100, "seed {seed}: not run in regions: {s:?}");
        checked[kind] += 1;
        if checked == [6, 6] {
            break;
        }
    }
    assert!(checked[0] > 0 && checked[1] > 0, "no suitable case: {checked:?}");
}

/// MSR DAIFClr that unmasks an interrupt (ADR 0024): the block exits with
/// YIELD right after the instruction, so the machine checks the
/// interrupts again at the right boundary (the same as the interpreter). DAIFSet, and
/// DAIFClr of a bit already zero, do not exit.
#[test]
fn daifclr_esce_dopo_l_istruzione() {
    let seed = (0..100).find(|&s| setup(s).0.sys.el == 1).expect("a case at EL1");
    let (mut cpu, mut ram) = setup(seed);
    let prog = [
        0xd5034fdfu32, // msr DAIFSet, #0xf
        0xd50342ff,    // msr DAIFClr, #0x2
        0x91000400,    // add x0, x0, #1
        0xd50342ff,    // msr DAIFClr, #0x2 (I already 0)
        0x91000400,    // add x0, x0, #1
        0x14000000,    // b .
    ];
    let o = (START - RAM_BASE) as usize;
    for (k, w) in prog.iter().enumerate() {
        ram[o + 4 * k..o + 4 * k + 4].copy_from_slice(&w.to_le_bytes());
    }
    let mut engine = NativeEngine::new();
    vetro_jit::Engine::reserve(&mut engine, RAM_IN_ENGINE + RAM_LEN);
    let cfg = SysJitConfig { hot_threshold: 0, batch: 1, ..Default::default() };
    let mut jit = SysJit::new(engine, cfg);
    let base = vetro_jit::Engine::memory(jit.engine())[RAM_IN_ENGINE..].as_mut_ptr();
    let mut phys = TestPhys { ram: base, watched: vec![false; RAM_LEN >> 12], dirty: Vec::new() };
    phys.bytes().copy_from_slice(&ram);
    let mut mmu = Mmu::new(Mmu::PA_BITS_CORTEX_A53);
    let x0 = cpu.x[0];
    let r = jit.run(&mut cpu, &mut mmu, &mut phys, 100);
    assert_eq!((r.steps, r.next), (2, Next::Jit), "YIELD after DAIFClr");
    assert_eq!(cpu.pc, START + 8);
    assert_eq!(cpu.sys.daif, 0x340, "D, A, F masked, I not");
    assert_eq!(jit.stats().yields, 1);
    // The rest up to the limit: no other exit.
    let r = jit.run(&mut cpu, &mut mmu, &mut phys, 10);
    assert_eq!((r.steps, r.next), (10, Next::Jit));
    assert_eq!(cpu.x[0], x0.wrapping_add(2));
    assert_eq!(jit.stats().yields, 1);
}

/// Table bases per half of the address space (ADR 0036): kernel code in
/// TTBR1, and two TTBR0 tables (different ASIDs) that map the same user
/// addresses to different code and data. The kernel switches TTBR0 at
/// every SVC, like Linux's software PAN switches it at every entry and
/// exit. Jump cache entries and software TLB entries made under one table
/// must not be used under the other (the user region at `x24` is reached
/// by chaining from the dispatcher; the loads go through the TLB at EL0 and
/// at EL1), and the kernel's entries survive the switches. Fails if the
/// context ignores a table base (TTBR0 for EL0 or for EL1 code in TTBR0),
/// or if the TLB groups are not emptied on a base change (all tried).
#[test]
fn ttbr0_switches_keep_code_and_data_apart() {
    const K: u64 = 0xffff_ff80_0000_0000;
    const U: u64 = 0x20_0000;
    const NG: u64 = 1 << 11;
    let (l1a, l2a, l3a) = (TABLES, TABLES + 0x1000, TABLES + 0x2000);
    let (l1b, l2b, l3b) = (TABLES + 0x3000, TABLES + 0x4000, TABLES + 0x5000);
    let (l1k, l2k) = (TABLES + 0x6000, TABLES + 0x7000);
    let (ua, da, ub, db) = (DATA, DATA + 0x1000, DATA + 0x2000, DATA + 0x3000);
    let mut ram = vec![0u8; RAM_LEN];
    let put = |ram: &mut [u8], pa: u64, bytes: &[u8]| {
        let o = (pa - RAM_BASE) as usize;
        ram[o..o + bytes.len()].copy_from_slice(bytes);
    };
    let words = |ws: &[u32]| ws.iter().flat_map(|w| w.to_le_bytes()).collect::<Vec<u8>>();
    let handler = words(&HANDLER);
    for off in (0..0x800).step_by(0x80) {
        put(&mut ram, VBAR + off, &handler);
    }
    // Synchronous exception from EL0 (the SVC): switch table, back to EL0.
    put(
        &mut ram,
        VBAR + 0x400,
        &words(&[
            0x10000059, // adr x25, 0x8
            0xd61f0340, // br x26 (EL1 code in TTBR0, different per table)
            0xf94002e4, // ldr x4, [x23]
            0x8b0400a5, // add x5, x5, x4
            0xd1000673, // sub x19, x19, #0x1
            0xb4000133, // cbz x19, 0x30
            0x36000073, // tbz w19, #0x0, 0x1c
            0xd5182015, // msr TTBR0_EL1, x21
            0x14000002, // b 0x20
            0xd5182014, // msr TTBR0_EL1, x20
            0xd5033fdf, // isb
            0xd5184036, // msr ELR_EL1, x22
            0xd518401f, // msr SPSR_EL1, xzr
            0xd69f03e0, // eret
            0x14000000, // b 0x30
        ]),
    );
    // Kernel entry: table A, to EL0.
    put(
        &mut ram,
        START,
        &words(&[
            0xd5182014, // msr TTBR0_EL1, x20
            0xd5033fdf, // isb
            0xd5184036, // msr ELR_EL1, x22
            0xd518401f, // msr SPSR_EL1, xzr
            0xd69f03e0, // eret
        ]),
    );
    // User code: the same first part, a second part (at U + 0x40) that
    // differs between the two tables.
    let first = words(&[
        0xf94002e1, // ldr x1, [x23]
        0xd61f0300, // br x24
    ]);
    put(&mut ram, ua, &first);
    put(&mut ram, ub, &first);
    put(
        &mut ram,
        ua + 0x40,
        &words(&[
            0x8b010042, // add x2, x2, x1
            0x91000442, // add x2, x2, #0x1
            0xf9000ae2, // str x2, [x23, #0x10]
            0xd4000001, // svc #0
        ]),
    );
    put(
        &mut ram,
        ub + 0x40,
        &words(&[
            0xca010042, // eor x2, x2, x1
            0x91000c42, // add x2, x2, #0x3
            0xf9000ee2, // str x2, [x23, #0x18]
            0xd4000001, // svc #0
        ]),
    );
    // EL1 code in TTBR0 (like the identity map): it must follow the table too.
    let (ka, kb) = (DATA + 0x4000, DATA + 0x5000);
    put(&mut ram, ka, &words(&[0x910004c6, 0xd61f0320])); // add x6, x6, #0x1; br x25
    put(&mut ram, kb, &words(&[0x910014c6, 0xd61f0320])); // add x6, x6, #0x5; br x25
    put(&mut ram, da, &0x1111u64.to_le_bytes());
    put(&mut ram, db, &0x2_2222_0000u64.to_le_bytes());
    let block = |pa: u64, ap: u64| pa | VALID_BLOCK | AF | SH_INNER | ap | ATTR_NORMAL;
    let page = |pa: u64| pa | VALID_PAGE | AF | SH_INNER | AP_RW_ALL | ATTR_NORMAL | NG;
    let kpage = |pa: u64| pa | VALID_PAGE | AF | SH_INNER | AP_RW_EL1 | ATTR_NORMAL | NG;
    for (l1, l2, l3, code, data, kcode) in [(l1a, l2a, l3a, ua, da, ka), (l1b, l2b, l3b, ub, db, kb)] {
        put(&mut ram, l3 + 16, &kpage(kcode).to_le_bytes());
        put(&mut ram, l1, &(l2 | VALID_TABLE).to_le_bytes());
        put(&mut ram, l2 + 8, &(l3 | VALID_TABLE).to_le_bytes());
        put(&mut ram, l3, &page(code).to_le_bytes());
        put(&mut ram, l3 + 8, &page(data).to_le_bytes());
    }
    put(&mut ram, l1k, &(l2k | VALID_TABLE).to_le_bytes());
    put(&mut ram, l2k, &block(RAM_BASE, AP_RW_EL1).to_le_bytes());
    put(&mut ram, l2k + 8 * 3, &block(CODE, AP_RW_EL1).to_le_bytes());

    let mut cpu = Cpu::new();
    cpu.reset_system(SysConfig::default());
    let s = &mut cpu.sys;
    s.vbar_el1 = K + (VBAR - RAM_BASE);
    s.mair_el1 = 0x00ff;
    // T0SZ = T1SZ = 25, 4 KiB granules, 40-bit IPS, ASID from TTBR0 (A1 = 0).
    s.tcr_el1 = 25
        | 0b01 << 8
        | 0b01 << 10
        | 0b11 << 12
        | 25 << 16
        | 0b01 << 24
        | 0b01 << 26
        | 0b11 << 28
        | 0b10 << 30
        | 0b010 << 32;
    s.ttbr0_el1 = l1a | 1 << 48;
    s.ttbr1_el1 = l1k;
    s.sctlr_el1 |= sctlr::M;
    s.daif = 0;
    s.cpacr_el1 = 0b11 << 20;
    cpu.sys.el = 1;
    cpu.sys.spsel = true;
    cpu.pc = K + (START - RAM_BASE);
    cpu.x[19] = 1000;
    cpu.x[20] = l1a | 1 << 48;
    cpu.x[21] = l1b | 2 << 48;
    cpu.x[22] = U;
    cpu.x[23] = U + 0x1000;
    cpu.x[24] = U + 0x40;
    cpu.x[26] = U + 0x2000;

    let want = run_interp(cpu.clone(), ram.clone());
    assert!(want.events.len() > 100, "too few SVCs: {:?}", &want.events[..want.events.len().min(4)]);
    for seed in 0..24 {
        let (got, s) = run_jit(cpu.clone(), &ram, seed);
        assert_eq!(got, want, "seed {seed}: interpreter and JIT differ ({s:?})");
        assert!(
            s.jit_steps > 500 && s.base_switches > 50 && s.resolves > 0,
            "seed {seed}: test too weak: {s:?}"
        );
    }
}

/// TLBI by VA (ADR 0036): the JIT forgets only the software TLB and jump
/// cache entries within the 1 GiB around the address, not everything. Here
/// the kernel swaps a 2 MiB block descriptor between two physical blocks
/// (different data and code) and invalidates only the block's first page:
/// an entry covers the whole block, so the other pages of the block (the
/// data at +0x5000, the code at +0x6000 reached by chaining) must follow.
/// Fails if only the invalidated page is forgotten, or nothing (both tried).
#[test]
fn tlbi_by_va_forgets_the_whole_block() {
    const K: u64 = 0xffff_ff80_0000_0000;
    const D: u64 = 0x4000_0000;
    let (l1, l2d, l1k, l2k) = (TABLES, TABLES + 0x1000, TABLES + 0x2000, TABLES + 0x3000);
    let (x1, x2) = (DATA, DATA + 0x20_0000);
    let mut ram = vec![0u8; RAM_LEN];
    let put = |ram: &mut [u8], pa: u64, bytes: &[u8]| {
        let o = (pa - RAM_BASE) as usize;
        ram[o..o + bytes.len()].copy_from_slice(bytes);
    };
    let words = |ws: &[u32]| ws.iter().flat_map(|w| w.to_le_bytes()).collect::<Vec<u8>>();
    let handler = words(&HANDLER);
    for off in (0..0x800).step_by(0x80) {
        put(&mut ram, VBAR + off, &handler);
    }
    put(
        &mut ram,
        START,
        &words(&[
            0xf94002e1, // ldr x1, [x23]
            0x8b010042, // add x2, x2, x1
            0x10000059, // adr x25, 0x10
            0xd61f0300, // br x24
            0x36000073, // tbz w19, #0x0, 0x1c
            0xf9000354, // str x20, [x26]
            0x14000002, // b 0x20
            0xf9000355, // str x21, [x26]
            0xd5033b9f, // dsb ish
            0xd5088736, // tlbi vae1, x22
            0xd5033b9f, // dsb ish
            0xd5033fdf, // isb
            0xd1000673, // sub x19, x19, #0x1
            0xb5fffe73, // cbnz x19, 0x0
            0x14000000, // b .
        ]),
    );
    put(&mut ram, x1 + 0x5000, &0x1111u64.to_le_bytes());
    put(&mut ram, x2 + 0x5000, &0x2_2222_0000u64.to_le_bytes());
    put(&mut ram, x1 + 0x6000, &words(&[0x91000463, 0xd61f0320])); // add x3, x3, #0x1; br x25
    put(&mut ram, x2 + 0x6000, &words(&[0x91001c63, 0xd61f0320])); // add x3, x3, #0x7; br x25
    let block = |pa: u64| pa | VALID_BLOCK | AF | SH_INNER | AP_RW_EL1 | ATTR_NORMAL;
    put(&mut ram, l1 + 8, &(l2d | VALID_TABLE).to_le_bytes());
    put(&mut ram, l2d, &block(x1).to_le_bytes());
    put(&mut ram, l1k, &(l2k | VALID_TABLE).to_le_bytes());
    put(&mut ram, l2k, &block(RAM_BASE).to_le_bytes());
    put(&mut ram, l2k + 8 * 2, &block(RAM_BASE + 0x40_0000).to_le_bytes());
    put(&mut ram, l2k + 8 * 3, &block(CODE).to_le_bytes());

    let mut cpu = Cpu::new();
    cpu.reset_system(SysConfig::default());
    let s = &mut cpu.sys;
    s.vbar_el1 = K + (VBAR - RAM_BASE);
    s.mair_el1 = 0x00ff;
    s.tcr_el1 = 25
        | 0b01 << 8
        | 0b01 << 10
        | 0b11 << 12
        | 25 << 16
        | 0b01 << 24
        | 0b01 << 26
        | 0b11 << 28
        | 0b10 << 30
        | 0b010 << 32;
    s.ttbr0_el1 = l1;
    s.ttbr1_el1 = l1k;
    s.sctlr_el1 |= sctlr::M;
    s.daif = 0;
    cpu.sys.el = 1;
    cpu.sys.spsel = true;
    cpu.pc = K + (START - RAM_BASE);
    cpu.x[19] = 1000;
    cpu.x[20] = block(x1);
    cpu.x[21] = block(x2);
    cpu.x[22] = D >> 12;
    cpu.x[23] = D + 0x5000;
    cpu.x[24] = D + 0x6000;
    cpu.x[26] = K + (l2d - RAM_BASE);

    let want = run_interp(cpu.clone(), ram.clone());
    assert!(want.events.is_empty(), "no exception expected: {:?}", &want.events[..want.events.len().min(4)]);
    assert!(want.cpu.x[19] < 900, "too few iterations: {}", want.cpu.x[19]);
    for seed in 0..24 {
        let (got, s) = run_jit(cpu.clone(), &ram, seed);
        assert_eq!(got, want, "seed {seed}: interpreter and JIT differ ({s:?})");
        assert!(s.jit_steps > 500 && s.tlbi_partial > 50, "seed {seed}: test too weak: {s:?}");
    }
}

/// A program for the software TLB's group lists (ADR 0060): phases read
/// from a table at `x28` (12 u64 each: x1, x2, x3, x6, x19, x12, x11, x14,
/// x15, x9, x10, unused). Each phase loads and stores `x19` times at `x1`
/// and `x3` (strides `x2` and `x6`), sums the loads in x7 (stored at `x27`),
/// writes `x11` at `x12` and `x15` at `x14` if the address is not zero,
/// then a TLBI by `x10` (1 VAE1 x9, 2 ASIDE1 x9, 3 VMALLE1) and, with
/// `x10` = 4, stops.
const GROUP_PROGRAM: [u32; 37] = [
    0xa8c10b81, // ldp x1, x2, [x28], #0x10
    0xa8c11b83, // ldp x3, x6, [x28], #0x10
    0xa8c13393, // ldp x19, x12, [x28], #0x10
    0xa8c13b8b, // ldp x11, x14, [x28], #0x10
    0xa8c1278f, // ldp x15, x9, [x28], #0x10
    0xa8c1438a, // ldp x10, x16, [x28], #0x10
    0xd2800007, // mov x7, #0x0
    0xf9400024, // loop: ldr x4, [x1]
    0x8b0400e7, // add x7, x7, x4
    0xf9000424, // str x4, [x1, #0x8]
    0xf9400065, // ldr x5, [x3]
    0x8b0500e7, // add x7, x7, x5
    0xf9000465, // str x5, [x3, #0x8]
    0x8b020021, // add x1, x1, x2
    0x8b060063, // add x3, x3, x6
    0xd1000673, // sub x19, x19, #0x1
    0xb5fffef3, // cbnz x19, loop
    0xf8008767, // str x7, [x27], #0x8
    0xb400004c, // cbz x12, 1f
    0xf900018b, // str x11, [x12]
    0xb400004e, // 1: cbz x14, 2f
    0xf90001cf, // str x15, [x14]
    0xd5033b9f, // 2: dsb ish
    0xf100055f, // cmp x10, #0x1
    0x54000041, // b.ne 3f
    0xd5088729, // tlbi vae1, x9
    0xf100095f, // 3: cmp x10, #0x2
    0x54000041, // b.ne 4f
    0xd5088749, // tlbi aside1, x9
    0xf1000d5f, // 4: cmp x10, #0x3
    0x54000041, // b.ne 5f
    0xd508871f, // tlbi vmalle1
    0xd5033b9f, // 5: dsb ish
    0xd5033fdf, // isb
    0xf100115f, // cmp x10, #0x4
    0x54fffba1, // b.ne main
    0x14000000, // b .
];

/// TTBR1 half of the address space in the group tests.
const GK: u64 = 0xffff_ff80_0000_0000;
/// Aliases of the DATA block: 2 MiB blocks 0..8 from this offset in each
/// half (TTBR0 from 0, TTBR1 from [`GK`]), all mapping DATA.
const GALIAS: u64 = 0x8000_0000;
/// Pages walked to overflow a TLB group: read and write entries, the first
/// way (2048 slots) and the second, well over `TlbGroup::MAX` (4096) slots.
const GOVERFLOW: u64 = 3000;

fn galias(half: u64, page: u64) -> u64 {
    (if half == 0 { GALIAS } else { GK + GALIAS }) + page * 0x1000
}

/// Value at page offset 0 of alias page `page`: DATA before a remap, the
/// RAM_BASE block after.
fn gvalue(page: u64, remapped: bool) -> u64 {
    (if remapped { 0x10_0000 } else { 0x1000 }) + page % 512
}

/// Physical address of the descriptor of block `block` of the alias of `half`.
fn gdesc(half: u64, block: u64) -> u64 {
    TABLES + if half == 0 { 0x2000 } else { 0x4000 } + 8 * block
}

/// RAM, CPU and the phases' table for [`GROUP_PROGRAM`] at EL1, both halves
/// mapped (ASID 0, not global).
fn group_setup(phases: &[[u64; 12]]) -> (Cpu, Vec<u8>) {
    const NG: u64 = 1 << 11;
    let (l1, l2, l2a, l1k, l2k) =
        (TABLES, TABLES + 0x1000, TABLES + 0x2000, TABLES + 0x3000, TABLES + 0x4000);
    let (table, results) = (CODE + 0x2_0000, CODE + 0x3_0000);
    let mut ram = vec![0u8; RAM_LEN];
    let put = |ram: &mut [u8], pa: u64, bytes: &[u8]| {
        let o = (pa - RAM_BASE) as usize;
        ram[o..o + bytes.len()].copy_from_slice(bytes);
    };
    let words = |ws: &[u32]| ws.iter().flat_map(|w| w.to_le_bytes()).collect::<Vec<u8>>();
    for off in (0..0x800).step_by(0x80) {
        put(&mut ram, VBAR + off, &words(&HANDLER));
    }
    put(&mut ram, START, &words(&GROUP_PROGRAM));
    let flat: Vec<u8> = phases.iter().flatten().flat_map(|v| v.to_le_bytes()).collect();
    put(&mut ram, table, &flat);
    for j in 1..512 {
        put(&mut ram, DATA + j * 0x1000, &gvalue(j, false).to_le_bytes());
        put(&mut ram, RAM_BASE + j * 0x1000, &gvalue(j, true).to_le_bytes());
    }
    let block = |pa: u64, ap: u64| pa | VALID_BLOCK | AF | SH_INNER | ap | ATTR_NORMAL;
    // Identity: vectors, the tables (writable), the program and its table.
    put(&mut ram, l1 + 8, &(l2 | VALID_TABLE).to_le_bytes());
    put(&mut ram, l2, &block(RAM_BASE, AP_RW_EL1).to_le_bytes());
    put(&mut ram, l2 + 8 * 2, &block(RAM_BASE + 0x40_0000, AP_RW_EL1).to_le_bytes());
    put(&mut ram, l2 + 8 * 3, &block(CODE, AP_RW_EL1).to_le_bytes());
    put(&mut ram, l1 + 8 * 2, &(l2a | VALID_TABLE).to_le_bytes());
    put(&mut ram, l1k + 8 * 2, &(l2k | VALID_TABLE).to_le_bytes());
    for b in 0..8 {
        for half in 0..2 {
            put(&mut ram, gdesc(half, b), &(block(DATA, AP_RW_EL1) | NG).to_le_bytes());
        }
    }
    let mut cpu = Cpu::new();
    cpu.reset_system(SysConfig::default());
    let s = &mut cpu.sys;
    s.vbar_el1 = VBAR;
    s.mair_el1 = 0x00ff;
    s.tcr_el1 = 25
        | 0b01 << 8
        | 0b01 << 10
        | 0b11 << 12
        | 25 << 16
        | 0b01 << 24
        | 0b01 << 26
        | 0b11 << 28
        | 0b10 << 30
        | 0b010 << 32;
    s.ttbr0_el1 = l1;
    s.ttbr1_el1 = l1k;
    s.sctlr_el1 |= sctlr::M;
    s.daif = 0;
    cpu.sys.el = 1;
    cpu.sys.spsel = true;
    cpu.sp = DATA + 0x10_0000;
    cpu.pc = START;
    cpu.x[27] = results;
    cpu.x[28] = table;
    (cpu, ram)
}

/// The remapped descriptor: the RAM_BASE block, read-only at EL1.
fn gremap() -> u64 {
    RAM_BASE | VALID_BLOCK | AF | SH_INNER | 0b10 << 6 | ATTR_NORMAL | 1 << 11
}

/// Last phase: loads at `a`, `p`, `b`, `p` (and stores 8 bytes further),
/// then stop.
fn gread(a: u64, b: u64, p: u64) -> [u64; 12] {
    [a, b.wrapping_sub(a), p, 0, 2, 0, 0, 0, 0, 0, 4, 0]
}

/// Runs `phases` with the interpreter and the JIT: same trace, and the last
/// phase's loads (x7) give `want_x7`.
fn group_check(name: &str, phases: &[[u64; 12]], want_x7: u64) {
    LIMIT.set(GOVERFLOW * 12 + 2000);
    let (cpu, ram) = group_setup(phases);
    let want = run_interp(cpu.clone(), ram.clone());
    assert_eq!(want.cpu.pc, START + 4 * (GROUP_PROGRAM.len() as u64 - 1), "{name}: did not finish");
    assert_eq!(want.cpu.x[7], want_x7, "{name}: the interpreter's last loads");
    for seed in 0..4 {
        let (got, s) = run_jit(cpu.clone(), &ram, seed);
        assert_eq!(got.cpu.x[7], want_x7, "{name}, seed {seed}: a stale software TLB entry ({s:?})");
        assert_eq!(got, want, "{name}, seed {seed}: interpreter and JIT differ ({s:?})");
        assert!(s.jit_steps > GOVERFLOW * 8, "{name}, seed {seed}: not run in regions: {s:?}");
    }
    LIMIT.set(STEP_LIMIT);
}

/// TLBIs after a TLB group lost count (ADR 0060: more than
/// `TlbGroup::MAX` slots filled in one half at one EL). A loop over
/// [`GOVERFLOW`] pages of one half fills the read and write tables and
/// their second ways (page 500 is pushed into the second way by page 2548),
/// while the other half keeps a few listed entries (page 7). Then one block
/// is remapped (another page, read-only) and invalidated: by VA in the
/// overflowed half or in the other, by ASID, or all; the last loads must
/// see the new mapping and the stores to it fault. The ranges of a TLBI by
/// VA also pick the halves whose groups are looked at: a TTBR1 VA leaves
/// the TTBR0 groups alone and the reverse.
///
/// Red (tried) without the full scan of an overflowed group in
/// `invalidate_ranges` (the VAE1 cases in the overflowed half) or in
/// `flush_group` (ASIDE1, VMALLE1), with the half filter inverted (VAE1 in
/// the overflowed TTBR0 half), and with `half` taken from bit 63 instead
/// of 55 (the ranges have no bit 63: VAE1 in the overflowed TTBR1 half).
#[test]
fn tlbi_after_a_tlb_group_overflow() {
    // (case, overflowed half, (half, block) remapped, TLBI kind, TLBI by the VA of)
    let (a, b, p) = (500, GOVERFLOW - 1, 7);
    for (name, o, remaps, kind, by_a) in [
        ("VAE1 in the overflowed TTBR0 half", 0, &[(0, 0)][..], 1, true),
        ("VAE1 in the overflowed TTBR1 half", 1, &[(1, 0)][..], 1, true),
        ("VAE1 in TTBR1, the TTBR0 half overflowed", 0, &[(1, 0)][..], 1, false),
        ("VAE1 in TTBR0, the TTBR1 half overflowed", 1, &[(0, 0)][..], 1, false),
        ("ASIDE1, the TTBR0 half overflowed", 0, &[(0, 0), (1, 0)][..], 2, true),
        ("VMALLE1, the TTBR1 half overflowed", 1, &[(0, 0), (1, 0)][..], 3, true),
    ] {
        let q = 1 - o;
        let mut warm = [galias(o, 0), 0x1000, galias(q, p), 0, GOVERFLOW, 0, 0, 0, 0, 0, kind, 0];
        for (k, &(h, blk)) in remaps.iter().enumerate() {
            warm[5 + 2 * k] = gdesc(h, blk);
            warm[6 + 2 * k] = gremap();
        }
        warm[9] = match kind {
            1 => (if by_a { galias(o, a) } else { galias(q, p) } >> 12) & ((1 << 44) - 1),
            _ => 0, // ASID 0
        };
        let remapped = |h: u64, page: u64| remaps.contains(&(h, page / 512));
        let want = gvalue(a, remapped(o, a)) + gvalue(b, remapped(o, b)) + 2 * gvalue(p, remapped(q, p));
        group_check(name, &[warm, gread(galias(o, a), galias(o, b), galias(q, p))], want);
    }
}

/// After an overflowed TLB group is flushed it lists again from empty: the
/// slots it had listed before losing count are not taken as listed (ADR
/// 0060's bitmap). The TTBR0 half overflows, VMALLE1, 600 pages are filled
/// again, page 500 is remapped and invalidated by VA: the last loads see the
/// new page. Red (tried) if `TlbGroup::note` keeps the bitmap when it
/// overflows: the refilled slot is not listed, the range TLBI skips it.
#[test]
fn tlb_group_lists_again_after_an_overflow_flush() {
    let (a, b, p) = (500, 300, 7);
    let overflow = [galias(0, 0), 0x1000, galias(1, p), 0, GOVERFLOW, 0, 0, 0, 0, 0, 3, 0];
    let va = (galias(0, a) >> 12) & ((1 << 44) - 1);
    let refill = [galias(0, 0), 0x1000, galias(1, p), 0, 600, gdesc(0, 0), gremap(), 0, 0, va, 1, 0];
    let want = gvalue(a, true) + gvalue(b, true) + 2 * gvalue(p, false);
    group_check(
        "overflow, VMALLE1, refill, VAE1",
        &[overflow, refill, gread(galias(0, a), galias(0, b), galias(1, p))],
        want,
    );
}

/// LDTR/STTR at EL1 in regions (M4): through the host with the permissions
/// of EL0, never through the software TLB. On a page EL0 may use they
/// succeed; on an EL1-only page they fault (a permission fault the
/// interpreter takes), a store to a read-only page too. Same exceptions,
/// state and RAM as the interpreter, with the instructions really run in
/// regions. Fails if the host checks them with the permissions of EL1
/// (tried).
#[test]
fn ldtr_sttr_at_el1_use_el0_permissions() {
    let l3 = TABLES + 0x2000;
    let pte = |ram: &[u8], i: u64| {
        let o = (l3 + 8 * i - RAM_BASE) as usize;
        u64::from_le_bytes(ram[o..o + 8].try_into().unwrap())
    };
    let kind = |d: u64, ap: u64| d & 3 == VALID_PAGE && d & (1 << 2) == ATTR_NORMAL && d & (0b11 << 6) == ap;
    let mut checked = 0;
    for seed in 0..400 {
        let (mut cpu, mut ram) = setup(seed);
        if cpu.sys.el != 1 {
            continue;
        }
        let find = |ap: u64| (0..512).find(|&i| kind(pte(&ram, i), ap)).map(|i| DATA + i * 0x1000);
        let (Some(all), Some(el1), Some(ro)) = (find(AP_RW_ALL), find(AP_RW_EL1), find(AP_RO_ALL)) else {
            continue;
        };
        let prog = [
            0xf8400820u32, // ldtr x0, [x1]
            0xf8400862,    // ldtr x2, [x3]
            0xf80008a4,    // sttr x4, [x5]
            0xf8000864,    // sttr x4, [x3]
            0x38403826,    // ldtrb w6, [x1, #0x3]
            0x91000484,    // add x4, x4, #0x1
            0x17fffffa,    // b 0x0
        ];
        let o = (START - RAM_BASE) as usize;
        for (k, w) in prog.iter().enumerate() {
            ram[o + 4 * k..o + 4 * k + 4].copy_from_slice(&w.to_le_bytes());
        }
        cpu.sys.sctlr_el1 &= !(sctlr::A | sctlr::SA);
        cpu.x[1] = all + 0x40;
        // EL1-only, then read-only for the store to x5.
        cpu.x[3] = el1 + 0x80;
        cpu.x[5] = if seed % 2 == 0 { ro + 0x10 } else { all + 0x10 };
        let want = run_interp(cpu.clone(), ram.clone());
        assert!(want.events.len() > 100, "seed {seed}: the EL1-only accesses must fault");
        let (got, s) = run_jit(cpu, &ram, seed);
        assert_eq!(got, want, "seed {seed}: interpreter and JIT differ ({s:?})");
        assert!(s.jit_steps > 500 && s.faults > 50, "seed {seed}: not run in regions: {s:?}");
        checked += 1;
        if checked == 8 {
            break;
        }
    }
    assert!(checked >= 4, "only {checked} suitable cases");
}

/// MSR TTBR0_EL1 inside a region (M4): the region exits right after it
/// (YIELD, `exit_detail` 3) and the host goes on in the new regime within the
/// same run (ADR 0041; before, the run ended). Here EL1 code in TTBR1 loads
/// the same TTBR0 address under two tables in one loop: a software TLB entry
/// filled under the first table must not serve the load after the switch.
/// Fails if the MSR does not end the region, or if the host does not resync
/// the regime (contexts, TLB groups, translation registers) before going on
/// (all tried).
#[test]
fn msr_ttbr0_in_a_region_switches_the_regime() {
    const K: u64 = 0xffff_ff80_0000_0000;
    const U: u64 = 0x20_0000;
    let (l1a, l2a, l3a) = (TABLES, TABLES + 0x1000, TABLES + 0x2000);
    let (l1b, l2b, l3b) = (TABLES + 0x3000, TABLES + 0x4000, TABLES + 0x5000);
    let (l1k, l2k) = (TABLES + 0x6000, TABLES + 0x7000);
    let (da, db) = (DATA, DATA + 0x1000);
    let mut ram = vec![0u8; RAM_LEN];
    let put = |ram: &mut [u8], pa: u64, bytes: &[u8]| {
        let o = (pa - RAM_BASE) as usize;
        ram[o..o + bytes.len()].copy_from_slice(bytes);
    };
    let words = |ws: &[u32]| ws.iter().flat_map(|w| w.to_le_bytes()).collect::<Vec<u8>>();
    let handler = words(&HANDLER);
    for off in (0..0x800).step_by(0x80) {
        put(&mut ram, VBAR + off, &handler);
    }
    put(
        &mut ram,
        START,
        &words(&[
            0xf94002e1, // ldr x1, [x23]
            0x8b0100a5, // add x5, x5, x1
            0xd5182015, // msr TTBR0_EL1, x21
            0xf94002e2, // ldr x2, [x23]
            0x8b0200c6, // add x6, x6, x2
            0xd5182014, // msr TTBR0_EL1, x20
            0xd1000673, // sub x19, x19, #0x1
            0xb5ffff33, // cbnz x19, 0x0
            0x14000000, // b .
        ]),
    );
    put(&mut ram, da, &0x1111u64.to_le_bytes());
    put(&mut ram, db, &0x2_2222_0000u64.to_le_bytes());
    let block = |pa: u64| pa | VALID_BLOCK | AF | SH_INNER | AP_RW_EL1 | ATTR_NORMAL;
    let page = |pa: u64| pa | VALID_PAGE | AF | SH_INNER | AP_RW_EL1 | ATTR_NORMAL | (1 << 11);
    for (l1, l2, l3, data) in [(l1a, l2a, l3a, da), (l1b, l2b, l3b, db)] {
        put(&mut ram, l1, &(l2 | VALID_TABLE).to_le_bytes());
        put(&mut ram, l2 + 8, &(l3 | VALID_TABLE).to_le_bytes());
        put(&mut ram, l3, &page(data).to_le_bytes());
    }
    put(&mut ram, l1k, &(l2k | VALID_TABLE).to_le_bytes());
    put(&mut ram, l2k, &block(RAM_BASE).to_le_bytes());
    put(&mut ram, l2k + 8 * 3, &block(CODE).to_le_bytes());

    let mut cpu = Cpu::new();
    cpu.reset_system(SysConfig::default());
    let s = &mut cpu.sys;
    s.vbar_el1 = K + (VBAR - RAM_BASE);
    s.mair_el1 = 0x00ff;
    s.tcr_el1 = 25
        | 0b01 << 8
        | 0b01 << 10
        | 0b11 << 12
        | 25 << 16
        | 0b01 << 24
        | 0b01 << 26
        | 0b11 << 28
        | 0b10 << 30
        | 0b010 << 32;
    s.ttbr0_el1 = l1a | 1 << 48;
    s.ttbr1_el1 = l1k;
    s.sctlr_el1 |= sctlr::M;
    s.daif = 0;
    cpu.sys.el = 1;
    cpu.sys.spsel = true;
    cpu.pc = K + (START - RAM_BASE);
    cpu.x[19] = 300;
    cpu.x[20] = l1a | 1 << 48;
    cpu.x[21] = l1b | 2 << 48;
    cpu.x[23] = U;

    let want = run_interp(cpu.clone(), ram.clone());
    assert!(want.events.is_empty() && want.cpu.x[19] == 0, "the loop must finish: {}", want.cpu.x[19]);
    assert_eq!(want.cpu.x[6], 300 * 0x2_2222_0000, "the second load reads the second table");
    for seed in 0..24 {
        let (got, s) = run_jit(cpu.clone(), &ram, seed);
        assert_eq!(got, want, "seed {seed}: interpreter and JIT differ ({s:?})");
        assert!(s.jit_steps > 500 && s.yields > 50, "seed {seed}: not run in regions: {s:?}");
        assert!(s.regime_switches > 50, "seed {seed}: the run ended at every MSR TTBR0: {s:?}");
    }
}

/// Self-modifying code at EL1 (ADR 0041): a loop rewrites its own first
/// instruction at every round (`add x0, x0, #1` and `#2` in turn). Every
/// round must run the instruction just written: the store ends the region,
/// the page's regions are dropped, and a lookup must not hand out the old one
/// (the entry's cached hot variant goes with them). Fails if the hot variant
/// survives the invalidation (tried).
#[test]
fn self_modifying_code_drops_the_hot_variant() {
    let seed = (0..100).find(|&s| setup(s).0.sys.el == 1).expect("a case at EL1");
    let (mut cpu, mut ram) = setup(seed);
    let prog = [
        0x91000400u32, // add x0, x0, #0x1 (rewritten)
        0xd1000673,    // sub x19, x19, #0x1
        0xb4000093,    // cbz x19, 0x18
        0xb90002b4,    // str w20, [x21]
        0x4a160294,    // eor w20, w20, w22
        0x17fffffb,    // b 0x0
        0x14000000,    // b .
    ];
    let o = (START - RAM_BASE) as usize;
    for (k, w) in prog.iter().enumerate() {
        ram[o + 4 * k..o + 4 * k + 4].copy_from_slice(&w.to_le_bytes());
    }
    cpu.sys.sctlr_el1 &= !(sctlr::A | sctlr::SA);
    cpu.pc = START;
    cpu.x[0] = 0;
    cpu.x[19] = 200;
    cpu.x[20] = 0x91000800; // add x0, x0, #0x2
    cpu.x[21] = START;
    cpu.x[22] = 0x91000400 ^ 0x91000800;
    let want = run_interp(cpu.clone(), ram.clone());
    assert_eq!(want.cpu.x[19], 0, "the loop must finish");
    assert_eq!(want.cpu.x[0], 100 + 2 * 100, "the rewritten instruction runs at every round");
    for seed in 0..24 {
        let (got, s) = run_jit(cpu.clone(), &ram, seed);
        assert_eq!(got, want, "seed {seed}: interpreter and JIT differ ({s:?})");
        assert!(s.jit_steps > 300 && s.invalidated_pages > 20, "seed {seed}: test too weak: {s:?}");
    }
}

/// The jump cache's second way (ADR 0041): two regions whose PCs share an
/// index (32 KiB apart), both in TTBR0 and different under the two tables,
/// called from kernel code that switches TTBR0 at every round. Under table A
/// the second region's entry pushes the first one's into the second way;
/// under table B the first PC must not match it (other context). Fails if
/// the dispatcher or the host ignores the context in the second way (tried).
#[test]
fn jump_cache_second_way_checks_the_context() {
    const K: u64 = 0xffff_ff80_0000_0000;
    const U: u64 = 0x20_0000;
    const NG: u64 = 1 << 11;
    let (l1a, l2a, l3a) = (TABLES, TABLES + 0x1000, TABLES + 0x2000);
    let (l1b, l2b, l3b) = (TABLES + 0x3000, TABLES + 0x4000, TABLES + 0x5000);
    let (l1k, l2k) = (TABLES + 0x6000, TABLES + 0x7000);
    // Code pages: (U, U + 0x8000) under A and under B.
    let (ua, ua8, ub, ub8) = (DATA, DATA + 0x1000, DATA + 0x2000, DATA + 0x3000);
    let mut ram = vec![0u8; RAM_LEN];
    let put = |ram: &mut [u8], pa: u64, bytes: &[u8]| {
        let o = (pa - RAM_BASE) as usize;
        ram[o..o + bytes.len()].copy_from_slice(bytes);
    };
    let words = |ws: &[u32]| ws.iter().flat_map(|w| w.to_le_bytes()).collect::<Vec<u8>>();
    // Kernel (TTBR1): call U + 0x8040, switch TTBR0, again.
    put(
        &mut ram,
        START,
        &words(&[
            0xd63f0300, // blr x24
            0xd1000673, // sub x19, x19, #0x1
            0xb40000d3, // cbz x19, 0x20
            0x36000073, // tbz w19, #0x0, 0x18
            0xd5182015, // msr TTBR0_EL1, x21
            0x17fffffb, // b 0x0
            0xd5182014, // msr TTBR0_EL1, x20
            0x17fffff9, // b 0x0
            0x14000000, // b .
        ]),
    );
    // U + 0x8040: x7 += 1 (A) or 2 (B), then U + 0x40: x8 += 1 or 3, return.
    put(&mut ram, ua8 + 0x40, &words(&[0x910004e7, 0xd61f0320])); // add x7, x7, #1; br x25
    put(&mut ram, ub8 + 0x40, &words(&[0x910008e7, 0xd61f0320])); // add x7, x7, #2; br x25
    put(&mut ram, ua + 0x40, &words(&[0x91000508, 0xd65f03c0])); // add x8, x8, #1; ret
    put(&mut ram, ub + 0x40, &words(&[0x91000d08, 0xd65f03c0])); // add x8, x8, #3; ret
    let block = |pa: u64| pa | VALID_BLOCK | AF | SH_INNER | AP_RW_EL1 | ATTR_NORMAL;
    let page = |pa: u64| pa | VALID_PAGE | AF | SH_INNER | AP_RW_EL1 | ATTR_NORMAL | NG;
    for (l1, l2, l3, code, code8) in [(l1a, l2a, l3a, ua, ua8), (l1b, l2b, l3b, ub, ub8)] {
        put(&mut ram, l1, &(l2 | VALID_TABLE).to_le_bytes());
        put(&mut ram, l2 + 8, &(l3 | VALID_TABLE).to_le_bytes());
        put(&mut ram, l3, &page(code).to_le_bytes());
        put(&mut ram, l3 + 8 * 8, &page(code8).to_le_bytes());
    }
    put(&mut ram, l1k, &(l2k | VALID_TABLE).to_le_bytes());
    put(&mut ram, l2k, &block(RAM_BASE).to_le_bytes());
    put(&mut ram, l2k + 8 * 3, &block(CODE).to_le_bytes());

    let mut cpu = Cpu::new();
    cpu.reset_system(SysConfig::default());
    let s = &mut cpu.sys;
    s.vbar_el1 = K + (VBAR - RAM_BASE);
    s.mair_el1 = 0x00ff;
    s.tcr_el1 = 25
        | 0b01 << 8
        | 0b01 << 10
        | 0b11 << 12
        | 25 << 16
        | 0b01 << 24
        | 0b01 << 26
        | 0b11 << 28
        | 0b10 << 30
        | 0b010 << 32;
    s.ttbr0_el1 = l1a | 1 << 48;
    s.ttbr1_el1 = l1k;
    s.sctlr_el1 |= sctlr::M;
    s.daif = 0;
    cpu.sys.el = 1;
    cpu.sys.spsel = true;
    cpu.pc = K + (START - RAM_BASE);
    cpu.x[19] = 300;
    cpu.x[20] = l1a | 1 << 48;
    cpu.x[21] = l1b | 2 << 48;
    cpu.x[24] = U + 0x8040;
    cpu.x[25] = U + 0x40;

    let want = run_interp(cpu.clone(), ram.clone());
    assert!(want.events.is_empty() && want.cpu.x[19] == 0, "the loop must finish: {}", want.cpu.x[19]);
    assert_eq!((want.cpu.x[7], want.cpu.x[8]), (150 + 2 * 150, 150 + 3 * 150), "A and B alternate");
    for seed in 0..24 {
        let (got, s) = run_jit(cpu.clone(), &ram, seed);
        assert_eq!(got, want, "seed {seed}: interpreter and JIT differ ({s:?})");
        assert!(s.jit_steps > 1000 && s.resolves > 100, "seed {seed}: not run in regions: {s:?}");
    }
}

/// Chaining (ADR 0049): a loop calls a function in the next page, which
/// calls one in the page after; every exit (BL off the page, RET) is a jump
/// cache hit once the host resolved it. With the shared table the regions go
/// on with tail calls to any region; without, in one module (batch 8) they go
/// on with tail calls, one module each (batch 1) they return `CHAIN` and the
/// dispatcher calls the next one directly. Random
/// budgets put the step limit everywhere. Same trace as the interpreter, and
/// the chains really happen (both counters are zero with the chain tail
/// removed, tried).
#[test]
fn regions_chain_within_a_module_and_through_the_dispatcher() {
    let seed = (0..100).find(|&s| setup(s).0.sys.el == 1).expect("a case at EL1");
    let (mut cpu, mut ram) = setup(seed);
    let mut put = |at: u64, ws: &[u32]| {
        let o = (at - RAM_BASE) as usize;
        for (k, w) in ws.iter().enumerate() {
            ram[o + 4 * k..o + 4 * k + 4].copy_from_slice(&w.to_le_bytes());
        }
    };
    put(
        START,
        &[
            0x94000400, // bl 0x1000
            0xd1000673, // sub x19, x19, #0x1
            0xb5ffffd3, // cbnz x19, 0x0
            0x14000000, // b .
        ],
    );
    put(
        START + 0x1000,
        &[
            0x91000400, // add x0, x0, #0x1
            0xaa1e03ea, // mov x10, x30
            0x94000400, // bl 0x1000
            0xaa0a03fe, // mov x30, x10
            0xd65f03c0, // ret
        ],
    );
    put(
        START + 0x2008,
        &[
            0x8b000021, // add x1, x1, x0
            0xd65f03c0, // ret
        ],
    );
    cpu.pc = START;
    cpu.x[0] = 0;
    cpu.x[1] = 0;
    cpu.x[19] = 200;
    let want = run_interp(cpu.clone(), ram.clone());
    assert_eq!(
        (want.cpu.x[19], want.cpu.x[0], want.cpu.x[1]),
        (0, 200, 200 * 201 / 2),
        "the loop must finish"
    );
    for (shared, batch, what) in [
        (false, 8, "tail calls"),
        (false, 1, "CHAIN returns"),
        (true, 8, "tail calls"),
        (true, 1, "tail calls"),
    ] {
        for seed in 0..12 {
            CFG.set(Some((1, batch, true)));
            SHARED.set(Some(shared));
            let (got, s) = run_jit(cpu.clone(), &ram, seed);
            CFG.set(None);
            SHARED.set(None);
            let case = format!("shared table {shared}, batch {batch}, seed {seed}");
            assert_eq!(got, want, "{case}: interpreter and JIT differ ({s:?})");
            let chained = if !shared && batch == 1 { s.chain_calls } else { s.chains };
            assert!(s.jit_steps > 1500 && chained > 300, "{case}: too few {what}: {s:?}");
            assert!(!shared || s.chain_calls == 0, "{case}: CHAIN with the shared table: {s:?}");
        }
    }
}

/// LDTR/STTR at EL1 through the EL0 software TLB (ADR 0041), as in Linux's
/// uaccess with software PAN: EL0 code loads and stores a user page (filling
/// the EL0 tables under table A), then an SVC; the EL1 handler reads and
/// writes the same page with LDTR/STTR (hits in the EL0 tables), loads an
/// EL1-only page with LDR (an EL1 entry) and then with LDTR (must fault: EL0
/// permissions), switches TTBR0 to table B, where the same VA maps another
/// page (the EL0 entries filled under A must not serve it), and back. Same
/// trace as the interpreter, and the user page accesses mostly without the
/// host. Fails if the EL0 tables are used under another base, or if LDTR
/// takes an EL1 entry (both tried).
#[test]
fn ldtr_sttr_at_el1_use_the_el0_tlb_of_the_same_tables() {
    const K: u64 = 0xffff_ff80_0000_0000;
    const U: u64 = 0x20_0000;
    const UCODE: u64 = 0x40_0000 + 0x8000;
    let (l1a, l2a, l3a) = (TABLES, TABLES + 0x1000, TABLES + 0x2000);
    let (l1b, l2b, l3b) = (TABLES + 0x3000, TABLES + 0x4000, TABLES + 0x5000);
    let (l1k, l2k) = (TABLES + 0x6000, TABLES + 0x7000);
    let (da, db, dk) = (DATA, DATA + 0x1000, DATA + 0x2000);
    let mut ram = vec![0u8; RAM_LEN];
    let put = |ram: &mut [u8], pa: u64, bytes: &[u8]| {
        let o = (pa - RAM_BASE) as usize;
        ram[o..o + bytes.len()].copy_from_slice(bytes);
    };
    let words = |ws: &[u32]| ws.iter().flat_map(|w| w.to_le_bytes()).collect::<Vec<u8>>();
    // Current EL, SPx, synchronous: skip the instruction (the faulting LDTR).
    put(&mut ram, VBAR + 0x200, &words(&HANDLER));
    // Lower EL, AArch64, synchronous: the SVC handler.
    put(
        &mut ram,
        VBAR + 0x400,
        &words(&[
            0xd5384039, // mrs x25, ELR_EL1
            0xd538401a, // mrs x26, SPSR_EL1
            0xf8400ae2, // ldtr x2, [x23]
            0x8b0200c6, // add x6, x6, x2
            0xf8010ae5, // sttr x5, [x23, #0x10]
            0xf9400309, // ldr x9, [x24]
            0xf8400b07, // ldtr x7, [x24]
            0x8b070108, // add x8, x8, x7
            0x38403aeb, // ldtrb w11, [x23, #0x3]
            0x8b0b018c, // add x12, x12, x11
            0xd5182015, // msr TTBR0_EL1, x21
            0xf8400ae3, // ldtr x3, [x23]
            0x8b03014a, // add x10, x10, x3
            0xf8018ae5, // sttr x5, [x23, #0x18]
            0xd5182014, // msr TTBR0_EL1, x20
            0xd5184039, // msr ELR_EL1, x25
            0xd518401a, // msr SPSR_EL1, x26
            0xd69f03e0, // eret
        ]),
    );
    put(
        &mut ram,
        CODE + (UCODE - 0x40_0000),
        &words(&[
            0xf94002e1, // ldr x1, [x23]
            0xf90006e5, // str x5, [x23, #0x8]
            0x910004a5, // add x5, x5, #0x1
            0xd4000001, // svc #0
            0xd1000673, // sub x19, x19, #0x1
            0xb5ffff73, // cbnz x19, 0x0
            0x14000000, // b .
        ]),
    );
    put(&mut ram, da, &0x1111u64.to_le_bytes());
    put(&mut ram, db, &0x2_2222_0000u64.to_le_bytes());
    put(&mut ram, dk, &0x3_0000_0003u64.to_le_bytes());
    let block = |pa: u64, ap: u64| pa | VALID_BLOCK | AF | SH_INNER | ap | ATTR_NORMAL;
    let page = |pa: u64, ap: u64| pa | VALID_PAGE | AF | SH_INNER | ap | ATTR_NORMAL | (1 << 11);
    for (l1, l2, l3, data) in [(l1a, l2a, l3a, da), (l1b, l2b, l3b, db)] {
        put(&mut ram, l1, &(l2 | VALID_TABLE).to_le_bytes());
        put(&mut ram, l2 + 8, &(l3 | VALID_TABLE).to_le_bytes());
        put(&mut ram, l2 + 16, &(block(CODE, AP_RW_ALL) | 1 << 11).to_le_bytes());
        put(&mut ram, l3, &page(data, AP_RW_ALL).to_le_bytes());
        put(&mut ram, l3 + 8, &page(dk, AP_RW_EL1).to_le_bytes());
    }
    put(&mut ram, l1k, &(l2k | VALID_TABLE).to_le_bytes());
    put(&mut ram, l2k, &block(RAM_BASE, AP_RW_EL1).to_le_bytes());

    let mut cpu = Cpu::new();
    cpu.reset_system(SysConfig::default());
    let s = &mut cpu.sys;
    s.vbar_el1 = K + (VBAR - RAM_BASE);
    s.mair_el1 = 0x00ff;
    s.tcr_el1 = 25
        | 0b01 << 8
        | 0b01 << 10
        | 0b11 << 12
        | 25 << 16
        | 0b01 << 24
        | 0b01 << 26
        | 0b11 << 28
        | 0b10 << 30
        | 0b010 << 32;
    s.ttbr0_el1 = l1a | 1 << 48;
    s.ttbr1_el1 = l1k;
    s.sctlr_el1 |= sctlr::M;
    s.daif = 0;
    cpu.sys.el = 0;
    cpu.sys.spsel = false;
    cpu.pc = UCODE;
    cpu.x[19] = 1000;
    cpu.x[20] = l1a | 1 << 48;
    cpu.x[21] = l1b | 2 << 48;
    cpu.x[23] = U;
    cpu.x[24] = U + 0x1000;

    let want = run_interp(cpu.clone(), ram.clone());
    let rounds = 1000 - want.cpu.x[19];
    assert!(rounds > 50, "only {rounds} rounds");
    assert_eq!(want.cpu.x[6], rounds * 0x1111, "LDTR reads the user page under table A");
    assert_eq!(want.cpu.x[10], rounds * 0x2_2222_0000, "under table B the other page");
    assert_eq!(want.cpu.x[8], 0, "LDTR of the EL1-only page faults");
    for seed in 0..24 {
        let (got, s) = run_jit(cpu.clone(), &ram, seed);
        assert_eq!(got, want, "seed {seed}: interpreter and JIT differ ({s:?})");
        assert!(s.jit_steps > 1000, "seed {seed}: not run in regions: {s:?}");
        // The runs after each MSR TTBR0 find their regions again without the
        // MMU (remembered fetch translations, ADR 0041).
        assert!(s.memo_hits > rounds, "seed {seed}: fetch translations not remembered: {s:?}");
        // Per round: the faulting LDTR and the LDTR/STTR under table B go to
        // the host; those under table A are TLB hits.
        assert!(
            s.host_lds + s.host_sts < 5 * rounds,
            "seed {seed}: LDTR/STTR through the host: {} + {} for {rounds} rounds",
            s.host_lds,
            s.host_sts
        );
    }
}

/// An engine with a code budget like the browser's (ADR 0041): it refuses
/// a module when the live modules' bytes would exceed `budget`, a dropped
/// module stops counting, and its table entries get a module whose regions
/// trap, so a jump cache entry or a region that outlived its eviction makes
/// the test fail instead of running stale code.
struct Budgeted {
    inner: NativeEngine,
    budget: usize,
    live: std::rc::Rc<std::cell::Cell<usize>>,
    freed: std::rc::Rc<std::cell::RefCell<Vec<(u32, u32)>>>,
    trap: Option<vetro_jit_native::NativeModule>,
}

struct BudgetModule {
    m: vetro_jit_native::NativeModule,
    bytes: usize,
    live: std::rc::Rc<std::cell::Cell<usize>>,
    place: std::cell::Cell<Option<(u32, u32)>>,
    freed: std::rc::Rc<std::cell::RefCell<Vec<(u32, u32)>>>,
}

impl Drop for BudgetModule {
    fn drop(&mut self) {
        self.live.set(self.live.get() - self.bytes);
        if let Some(p) = self.place.get() {
            self.freed.borrow_mut().push(p);
        }
    }
}

impl Budgeted {
    fn new(budget: usize) -> Self {
        Budgeted {
            inner: NativeEngine::new(),
            budget,
            live: Default::default(),
            freed: Default::default(),
            trap: None,
        }
    }

    /// The entries of dropped modules: regions that trap.
    fn clear_freed(&mut self) {
        let freed: Vec<(u32, u32)> = self.freed.borrow_mut().drain(..).collect();
        if freed.is_empty() {
            return;
        }
        let trap = match self.trap.take() {
            Some(t) => t,
            None => {
                use vetro_jit::wasm::{Func, Module, ValType, op};
                let mut m = Module::new();
                let t = m.ty(&[ValType::I32], &[ValType::I32]);
                for i in 0..16 {
                    let mut f = Func::default();
                    f.op(op::UNREACHABLE);
                    let idx = m.func(t, f);
                    m.export_func(&format!("b{i}"), idx);
                }
                self.inner.compile(&m.encode()).expect("trap module")
            }
        };
        for (count, base) in freed {
            self.inner.place(&trap, count, base);
        }
        self.trap = Some(trap);
    }
}

impl Engine for Budgeted {
    type Module = BudgetModule;
    fn runtime(&mut self, wasm: &[u8]) -> Result<(), String> {
        self.inner.runtime(wasm)
    }
    fn compile(&mut self, wasm: &[u8]) -> Result<BudgetModule, String> {
        self.clear_freed();
        if self.live.get() + wasm.len() > self.budget {
            return Err("code budget".into());
        }
        let m = self.inner.compile(wasm)?;
        self.live.set(self.live.get() + wasm.len());
        Ok(BudgetModule {
            m,
            bytes: wasm.len(),
            live: self.live.clone(),
            place: Default::default(),
            freed: self.freed.clone(),
        })
    }
    fn run(&mut self, m: &BudgetModule, index: u32, state: u32, host: &mut dyn Host) -> u32 {
        self.clear_freed();
        self.inner.run(&m.m, index, state, host)
    }
    fn memory(&mut self) -> &mut [u8] {
        self.inner.memory()
    }
    fn place(&mut self, m: &BudgetModule, count: u32, base: u32) {
        self.clear_freed();
        m.place.set(Some((count, base)));
        self.inner.place(&m.m, count, base);
    }
    /// The store stays (the tests' RAM lives in its memory): the new
    /// modules overwrite the table, and every entry the jump cache could name
    /// was cleared with it.
    fn reset(&mut self) {
        self.freed.borrow_mut().clear();
    }
    fn reserve(&mut self, bytes: usize) {
        self.inner.reserve(bytes);
    }
    fn host_address(&mut self, p: *const u8, len: usize) -> Option<u32> {
        self.inner.host_address(p, len)
    }
}

/// Eviction instead of a reset (ADR 0041): with a code budget of a few
/// modules, the modules not entered since the last eviction go, their table
/// entries trap, and execution stays identical to the interpreter. Red if
/// the jump cache keeps entries of evicted regions (tried), or if evicting
/// does not free the budget (more resets).
#[test]
fn eviction_keeps_the_execution() {
    let (mut evictions, mut resets, mut jit_steps) = (0, 0, 0);
    for seed in 0..200u64 {
        let (cpu, ram) = setup(seed);
        let want = run_interp(cpu.clone(), ram.clone());
        let (got, s, _) = run_jit_on(Budgeted::new(30_000), cpu, &ram, seed, &[], true);
        assert_eq!(got, want, "seed {seed}: interpreter and JIT with a small code budget ({s:?})");
        evictions += s.evictions;
        resets += s.resets;
        jit_steps += s.jit_steps;
    }
    assert!(
        evictions > 100 && jit_steps > 10_000,
        "test too weak: {evictions} evictions ({resets} resets), {jit_steps} steps in the JIT"
    );
    // Evicting frees the budget: resets become the exception.
    assert!(resets * 10 < evictions, "{evictions} evictions but {resets} resets");
}

/// The measurement mode (`SysJitConfig::profile`: base block counters in the
/// regions, `vetro_jit::counts`) changes nothing: the same random programs
/// give the interpreter's exceptions, registers and RAM. Its counts add up to
/// the regions' steps, more only by the base blocks a fault, a store to code
/// or a YIELD left early (these random programs fault often: about 20% more
/// here; Android's regions fault rarely), and say how the code runs. Without the counters in the
/// regions (`Tx::bb`) nothing is counted and the test fails.
#[test]
fn counting_mode_changes_nothing_and_counts_the_regions() {
    let cases = env_u64("VETRO_JIT_SYS_PARITY_CASES", 400).min(150);
    let (mut counted, mut executed) = (0u64, 0u64);
    let mut report = String::new();
    PROFILE.set(true);
    for seed in 0..cases {
        let (cpu, ram) = setup(seed);
        DIV.set(1);
        let want = run_interp(cpu.clone(), ram.clone());
        let (got, s, _, mut jit) = run_jit_shared(NativeEngine::new(), cpu, &ram, seed, &[], false, None);
        assert!(got == want, "seed {seed}: the counting mode changed the execution");
        let r = jit.path_report(20, 5).expect("a report with the profile on");
        let head = r.lines().next().unwrap_or_default();
        let n = |after: &str| -> u64 {
            let i = head.find(after).unwrap_or_else(|| panic!("{head}"));
            head[..i].split_whitespace().last().unwrap().trim_start_matches('(').parse().unwrap()
        };
        let (c, e) = (n(" instructions counted"), n(" executed by them"));
        assert_eq!(e, s.jit_steps, "{head}");
        assert!(c >= e, "seed {seed}: counted {c} < executed {e}: {head}");
        // A base block left early (a fault, a store to code, a YIELD after
        // MSR DAIF) was counted whole: less than a block's steps each.
        let early = s.faults + s.stops + s.yields;
        assert!(c - e < 64 * early.max(1), "seed {seed}: counted {c}, executed {e}, early exits {early}");
        counted += c;
        executed += e;
        if seed == cases - 1 {
            report = r;
        }
    }
    PROFILE.set(false);
    eprintln!("counted {counted}, executed by the regions {executed}\n{report}");
    assert!(executed > cases * STEP_LIMIT / 10, "too few steps in the regions");
    assert!(report.contains("path ") && report.contains("class ") && report.contains("\nbb "), "{report}");
}

/// A hot guest loop timed through the JIT (wasmtime) and the host doing the
/// same work (M4, "where the time goes"): `iters` calls of the routine at
/// `START + routine_at` from the driver at `START`, which ends at a BRK
/// (`end`, never executed). EL1, every data page read/write Normal memory.
/// Returns the guest instructions and the seconds of the JIT run (after one
/// warm-up run that compiles); the final state is checked against the
/// interpreter's on a short run.
fn bench_guest(
    driver: &[u32],
    routine_at: u64,
    routine: &[u32],
    end: u64,
    regs: &[(usize, u64)],
    data: &[(u64, &[u8])],
) -> (u64, f64) {
    let seed = (0..100).find(|&s| setup(s).0.sys.el == 1).expect("a case at EL1");
    let (mut cpu, mut ram) = setup(seed);
    let l3 = TABLES + 0x2000;
    let mut put = |at: u64, b: &[u8]| {
        let o = (at - RAM_BASE) as usize;
        ram[o..o + b.len()].copy_from_slice(b);
    };
    for i in 0..512u64 {
        let pte = (DATA + i * 0x1000) | VALID_PAGE | AF | SH_INNER | AP_RW_EL1 | ATTR_NORMAL;
        put(l3 + 8 * i, &pte.to_le_bytes());
    }
    let words = |ws: &[u32]| ws.iter().flat_map(|w| w.to_le_bytes()).collect::<Vec<u8>>();
    put(START, &words(driver));
    put(START + routine_at, &words(routine));
    for &(at, d) in data {
        put(at, d);
    }
    cpu.pc = START;
    cpu.sys.cpacr_el1 = 0b11 << 20;
    cpu.sys.sctlr_el1 &= !(sctlr::A | sctlr::SA);
    for &(r, v) in regs {
        cpu.x[r] = v;
    }
    let run = |cpu: Cpu, ram: &[u8], use_jit: bool| {
        let mut engine = NativeEngine::new();
        vetro_jit::Engine::reserve(&mut engine, RAM_IN_ENGINE + RAM_LEN);
        let cfg = SysJitConfig { hot_threshold: 1, batch: 1, ..Default::default() };
        let mut jit = SysJit::new(engine, cfg);
        let base = vetro_jit::Engine::memory(jit.engine())[RAM_IN_ENGINE..].as_mut_ptr();
        let mut phys = TestPhys { ram: base, watched: vec![false; RAM_LEN >> 12], dirty: Vec::new() };
        phys.bytes().copy_from_slice(ram);
        let mut mmu = Mmu::new(Mmu::PA_BITS_CORTEX_A53);
        let mut cpu = cpu;
        let (mut n, mut events) = (0u64, Vec::new());
        let t = std::time::Instant::now();
        while cpu.pc != end {
            let r = if use_jit {
                jit.run(&mut cpu, &mut mmu, &mut phys, 1 << 20)
            } else {
                vetro_jit::SysRun { steps: 0, next: Next::One, flushed: 0 }
            };
            n += r.steps;
            if cpu.pc != end && (r.steps == 0 || r.next != Next::Jit) {
                n += 1;
                assert!(step(&mut cpu, &mut mmu, &mut phys, &mut events, n), "{events:?}");
            }
        }
        assert!(events.is_empty(), "no exceptions in a bench: {events:?}");
        (n, t.elapsed().as_secs_f64(), cpu, hash(phys.bytes()))
    };
    // Parity on a short run, then the timed one.
    let mut short = cpu.clone();
    short.x[19] = 3;
    let (wn, _, want, wh) = run(short.clone(), &ram, false);
    let (n, _, got, h) = run(short, &ram, true);
    assert_eq!((n, &got, h), (wn, &want, wh), "JIT and interpreter differ");
    run(cpu.clone(), &ram, true);
    let (n, secs, _, _) = run(cpu, &ram, true);
    (n, secs)
}

/// The NEON copy loop of bionic's memcpy (64 bytes an iteration: two LDP Q,
/// two STP Q) over one 4 KiB page, and a byte-at-a-time scan (strlen's
/// shape), through the JIT and on the host. Timing only: run alone with
/// `cargo test --release -p vetro-jit-native --test sys_parity bench_ -- --ignored --nocapture`.
#[test]
#[ignore]
fn bench_hot_loops_jit_against_host() {
    const ITERS: u64 = 40_000;
    let (dst, src) = (DATA + 0x4_0000, DATA + 0x6_0000);
    // tools/a64asm.sh
    let driver = [
        0xaa1403e0, // mov x0, x20
        0xaa1503e1, // mov x1, x21
        0xaa1603e2, // mov x2, x22
        0x94000400, // bl 0x100c
        0xf1000673, // subs x19, x19, #0x1
        0x54ffff61, // b.ne 0x0
        0xd4200000, // brk #0
    ];
    let copy = [
        0xad400420, // ldp q0, q1, [x1]
        0xad410c22, // ldp q2, q3, [x1, #0x20]
        0x91010021, // add x1, x1, #0x40
        0xad000400, // stp q0, q1, [x0]
        0xad010c02, // stp q2, q3, [x0, #0x20]
        0x91010000, // add x0, x0, #0x40
        0xf1010042, // subs x2, x2, #0x40
        0x54ffff28, // b.hi 0x0
        0xd65f03c0, // ret
    ];
    let regs = [(19, ITERS), (20, dst), (21, src), (22, 4096)];
    let (n, s) = bench_guest(&driver, 0x100c, &copy, START + 0x18, &regs, &[]);
    let bytes = (ITERS * 4096) as f64;
    // The host: the same copies within a buffer of the same size.
    let mut buf = vec![7u8; 0x10_0000];
    let t = std::time::Instant::now();
    for i in 0..ITERS {
        let o = (i as usize * 64) & 0xffff;
        buf.copy_within(0x6_0000 + o..0x6_0000 + o + 4096, 0x4_0000 + o);
        std::hint::black_box(&mut buf);
    }
    let h = t.elapsed().as_secs_f64();
    eprintln!(
        "copy 4 KiB: JIT {:.2} ns/byte ({} guest instructions, {:.0} MIPS), host {:.3} ns/byte: host {:.0}x faster",
        1e9 * s / bytes,
        n,
        n as f64 / s / 1e6,
        1e9 * h / bytes,
        s / h
    );
    let driver = [
        0xaa1503e0, // mov x0, x21
        0x94000400, // bl 0x1004
        0xf1000673, // subs x19, x19, #0x1
        0x54ffffa1, // b.ne 0x0
        0xd4200000, // brk #0
    ];
    let strlen = [
        0xaa0003e1, // mov x1, x0
        0x38401403, // ldrb w3, [x0], #0x1
        0x35ffffe3, // cbnz w3, 0x4
        0xcb010000, // sub x0, x0, x1
        0xd65f03c0, // ret
    ];
    // A string of 999 bytes and its terminator.
    let hay: Vec<u8> = (0..1000u32).map(|i| if i == 999 { 0 } else { 1 + (i % 200) as u8 }).collect();
    let iters = 20_000;
    let (n, s) = bench_guest(
        &driver,
        0x1004,
        &strlen,
        START + 0x10,
        &[(19, iters), (21, DATA + 0x1_0000)],
        &[(DATA + 0x1_0000, &hay)],
    );
    let scanned = (iters * 1000) as f64;
    let t = std::time::Instant::now();
    let mut tot = 0;
    for _ in 0..iters {
        tot += std::hint::black_box(&hay).iter().position(|&b| b == 0).unwrap();
    }
    let h = t.elapsed().as_secs_f64();
    let host_bytes = (tot as f64).max(1.0);
    eprintln!(
        "byte scan: JIT {:.2} ns/byte ({n} guest instructions, {:.0} MIPS), host {:.3} ns/byte: host {:.0}x faster",
        1e9 * s / scanned,
        n as f64 / s / 1e6,
        1e9 * h / host_bytes,
        (s / scanned) / (h / host_bytes)
    );
}
