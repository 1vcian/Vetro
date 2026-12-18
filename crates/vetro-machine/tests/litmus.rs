//! Litmus tests of the cores in parallel (ADR 0042): what the ARM memory
//! model forbids must never be seen with the cores on host threads, with the
//! interpreter and with the JIT. QEMU cannot be the oracle of a race; these
//! are the classic shapes (herd7's AArch64 names), run many times.
//!
//! - **SB+dmbs** (store buffering): each core stores 1 to its variable, DMB
//!   ISH, then loads the other's. Forbidden: both load 0. A host with store
//!   buffers (x86, ARM) shows it at once if the DMB is not a host fence.
//!
//! - **MP+dmbs** and **MP+rel+acq** (message passing): core 1 stores the
//!   data, then (after DMB ISH, or with STLR) the flag; core 0 loads the flag,
//!   then (after DMB ISH, or with LDAR) the data. Forbidden: flag 1, data 0.
//! - **Exclusive counter**: both cores increment one word with LDXR/STXR;
//!   no increment is lost (the store-exclusive is an atomic
//!   compare-and-exchange against the value the load saw).
//!
//! Every iteration uses fresh variables and starts with a barrier of both
//! cores (LDAXR/STLXR increment, LDAR spin), so the two cores race at the
//! same time.
//!
//! The later shapes run on a shared harness (`tests/common`, up to four
//! cores, a skew that shifts the cores against each other differently every
//! iteration) with the interpreter, the JIT and the two mixed: LB+dmbs,
//! LB+datas, MP+dmb+addr, 2+2W+dmbs, S+dmbs, R+dmbs, CoRR, CoWR, CoRW,
//! IRIW+dmbs, IRIW+addrs, WRC+data+addr, Peterson's lock, and a
//! store-exclusive after another core's store (which pins down that STXR is
//! a compare-and-exchange: ABA succeeds). Plain LB and MP are run too and
//! only recorded (their relaxed outcomes are allowed). Every test has a
//! wall-clock limit (`common::TimeLimit`).

use vetro_machine::{Core, Devices, Machine, MachineConfig, Stop};
use vetro_platform::map;

const R: u64 = map::RAM_BASE;

/// SB+dmbs (encodings from `tools/a64asm.sh`). Core 0 starts core 1 at
/// `both`; per iteration `i` < N (the word at R+0x800): a barrier on
/// R+0x10000[i], then core 0 `x[i] = 1; dmb ish; r0[i] = y[i]` and core 1
/// `y[i] = 1; dmb ish; r1[i] = x[i]` (x at R+0x20000, y at R+0x30000, r0 at
/// R+0x40000, r1 at R+0x50000, 8 bytes each); after a last barrier core 0
/// powers the machine off.
const SB: [u32; 51] = [
    0xd2a80014, // mov x20, #0x40000000        // =1073741824
    0xd2a10001, // mov x1, #0x8000000          // =134217728
    0x52800042, // mov w2, #0x2                // =2
    0xb9000022, // str w2, [x1]
    0xd2800060, // mov x0, #0x3                // =3
    0xf2b88000, // movk x0, #0xc400, lsl #16
    0xd2800021, // mov x1, #0x1                // =1
    0x10000062, // adr x2, 0x28 <both>
    0xd2800003, // mov x3, #0x0                // =0
    0xd4000002, // hvc #0
    0xd2a80014, // mov x20, #0x40000000        // =1073741824
    0xd53800ad, // mrs x13, MPIDR_EL1
    0x92401dad, // and x13, x13, #0xff
    0xd2800009, // mov x9, #0x0                // =0
    0x91404295, // add x21, x20, #0x10, lsl #12 // =0x10000
    0x91408296, // add x22, x20, #0x20, lsl #12 // =0x20000
    0x9140c297, // add x23, x20, #0x30, lsl #12 // =0x30000
    0x91410298, // add x24, x20, #0x40, lsl #12 // =0x40000
    0x91414299, // add x25, x20, #0x50, lsl #12 // =0x50000
    0xf944029a, // ldr x26, [x20, #0x800]
    0x8b090eaa, // add x10, x21, x9, lsl #3
    0xc85ffd4b, // ldaxr x11, [x10]
    0x9100056b, // add x11, x11, #0x1
    0xc80cfd4b, // stlxr w12, x11, [x10]
    0x35ffffac, // cbnz w12, 0x54 <loop+0x4>
    0xc8dffd4b, // ldar x11, [x10]
    0xf100097f, // cmp x11, #0x2
    0x54ffffcb, // b.lt 0x64 <loop+0x14>
    0xeb1a013f, // cmp x9, x26
    0x54000200, // b.eq 0xb4 <done>
    0x8b090ece, // add x14, x22, x9, lsl #3
    0x8b090eef, // add x15, x23, x9, lsl #3
    0xd2800030, // mov x16, #0x1               // =1
    0xb50000cd, // cbnz x13, 0x9c <core1>
    0xf90001d0, // str x16, [x14]
    0xd5033bbf, // dmb ish
    0xf94001f1, // ldr x17, [x15]
    0xf8297b11, // str x17, [x24, x9, lsl #3]
    0x14000005, // b 0xac <next>
    0xf90001f0, // str x16, [x15]
    0xd5033bbf, // dmb ish
    0xf94001d1, // ldr x17, [x14]
    0xf8297b31, // str x17, [x25, x9, lsl #3]
    0x91000529, // add x9, x9, #0x1
    0x17ffffe8, // b 0x50 <loop>
    0xb500008d, // cbnz x13, 0xc4 <park>
    0xd2800100, // mov x0, #0x8                // =8
    0xf2b08000, // movk x0, #0x8400, lsl #16
    0xd4000002, // hvc #0
    0xd503207f, // wfi
    0x17ffffff, // b 0xc4 <park>
];

/// MP+dmbs: like [`SB`] with core 0 `r0[i] = flag[i]; dmb ish; r1[i] =
/// data[i]` and core 1 `data[i] = 1; dmb ish; flag[i] = 1` (flag at
/// R+0x20000, data at R+0x30000).
const MP_DMB: [u32; 51] = [
    0xd2a80014, // mov x20, #0x40000000        // =1073741824
    0xd2a10001, // mov x1, #0x8000000          // =134217728
    0x52800042, // mov w2, #0x2                // =2
    0xb9000022, // str w2, [x1]
    0xd2800060, // mov x0, #0x3                // =3
    0xf2b88000, // movk x0, #0xc400, lsl #16
    0xd2800021, // mov x1, #0x1                // =1
    0x10000062, // adr x2, 0x28 <both>
    0xd2800003, // mov x3, #0x0                // =0
    0xd4000002, // hvc #0
    0xd2a80014, // mov x20, #0x40000000        // =1073741824
    0xd53800ad, // mrs x13, MPIDR_EL1
    0x92401dad, // and x13, x13, #0xff
    0xd2800009, // mov x9, #0x0                // =0
    0x91404295, // add x21, x20, #0x10, lsl #12 // =0x10000
    0x91408296, // add x22, x20, #0x20, lsl #12 // =0x20000
    0x9140c297, // add x23, x20, #0x30, lsl #12 // =0x30000
    0x91410298, // add x24, x20, #0x40, lsl #12 // =0x40000
    0x91414299, // add x25, x20, #0x50, lsl #12 // =0x50000
    0xf944029a, // ldr x26, [x20, #0x800]
    0x8b090eaa, // add x10, x21, x9, lsl #3
    0xc85ffd4b, // ldaxr x11, [x10]
    0x9100056b, // add x11, x11, #0x1
    0xc80cfd4b, // stlxr w12, x11, [x10]
    0x35ffffac, // cbnz w12, 0x54 <loop+0x4>
    0xc8dffd4b, // ldar x11, [x10]
    0xf100097f, // cmp x11, #0x2
    0x54ffffcb, // b.lt 0x64 <loop+0x14>
    0xeb1a013f, // cmp x9, x26
    0x54000200, // b.eq 0xb4 <done>
    0x8b090ece, // add x14, x22, x9, lsl #3
    0x8b090eef, // add x15, x23, x9, lsl #3
    0xd2800030, // mov x16, #0x1               // =1
    0xb50000ed, // cbnz x13, 0xa0 <writer>
    0xf94001d1, // ldr x17, [x14]
    0xd5033bbf, // dmb ish
    0xf94001f2, // ldr x18, [x15]
    0xf8297b11, // str x17, [x24, x9, lsl #3]
    0xf8297b32, // str x18, [x25, x9, lsl #3]
    0x14000004, // b 0xac <next>
    0xf90001f0, // str x16, [x15]
    0xd5033bbf, // dmb ish
    0xf90001d0, // str x16, [x14]
    0x91000529, // add x9, x9, #0x1
    0x17ffffe8, // b 0x50 <loop>
    0xb500008d, // cbnz x13, 0xc4 <park>
    0xd2800100, // mov x0, #0x8                // =8
    0xf2b08000, // movk x0, #0x8400, lsl #16
    0xd4000002, // hvc #0
    0xd503207f, // wfi
    0x17ffffff, // b 0xc4 <park>
];

/// MP+rel+acq: [`MP_DMB`] with `stlr` for the flag and `ldar` to read it.
const MP_RELACQ: [u32; 49] = [
    0xd2a80014, // mov x20, #0x40000000        // =1073741824
    0xd2a10001, // mov x1, #0x8000000          // =134217728
    0x52800042, // mov w2, #0x2                // =2
    0xb9000022, // str w2, [x1]
    0xd2800060, // mov x0, #0x3                // =3
    0xf2b88000, // movk x0, #0xc400, lsl #16
    0xd2800021, // mov x1, #0x1                // =1
    0x10000062, // adr x2, 0x28 <both>
    0xd2800003, // mov x3, #0x0                // =0
    0xd4000002, // hvc #0
    0xd2a80014, // mov x20, #0x40000000        // =1073741824
    0xd53800ad, // mrs x13, MPIDR_EL1
    0x92401dad, // and x13, x13, #0xff
    0xd2800009, // mov x9, #0x0                // =0
    0x91404295, // add x21, x20, #0x10, lsl #12 // =0x10000
    0x91408296, // add x22, x20, #0x20, lsl #12 // =0x20000
    0x9140c297, // add x23, x20, #0x30, lsl #12 // =0x30000
    0x91410298, // add x24, x20, #0x40, lsl #12 // =0x40000
    0x91414299, // add x25, x20, #0x50, lsl #12 // =0x50000
    0xf944029a, // ldr x26, [x20, #0x800]
    0x8b090eaa, // add x10, x21, x9, lsl #3
    0xc85ffd4b, // ldaxr x11, [x10]
    0x9100056b, // add x11, x11, #0x1
    0xc80cfd4b, // stlxr w12, x11, [x10]
    0x35ffffac, // cbnz w12, 0x54 <loop+0x4>
    0xc8dffd4b, // ldar x11, [x10]
    0xf100097f, // cmp x11, #0x2
    0x54ffffcb, // b.lt 0x64 <loop+0x14>
    0xeb1a013f, // cmp x9, x26
    0x540001c0, // b.eq 0xac <done>
    0x8b090ece, // add x14, x22, x9, lsl #3
    0x8b090eef, // add x15, x23, x9, lsl #3
    0xd2800030, // mov x16, #0x1               // =1
    0xb50000cd, // cbnz x13, 0x9c <writer>
    0xc8dffdd1, // ldar x17, [x14]
    0xf94001f2, // ldr x18, [x15]
    0xf8297b11, // str x17, [x24, x9, lsl #3]
    0xf8297b32, // str x18, [x25, x9, lsl #3]
    0x14000003, // b 0xa4 <next>
    0xf90001f0, // str x16, [x15]
    0xc89ffdd0, // stlr x16, [x14]
    0x91000529, // add x9, x9, #0x1
    0x17ffffea, // b 0x50 <loop>
    0xb500008d, // cbnz x13, 0xbc <park>
    0xd2800100, // mov x0, #0x8                // =8
    0xf2b08000, // movk x0, #0x8400, lsl #16
    0xd4000002, // hvc #0
    0xd503207f, // wfi
    0x17ffffff, // b 0xbc <park>
];

/// Both cores add 1 to the word at R+0x60000 N times with LDXR/STXR (with
/// a plain store to the same page in the loop, so the JIT's software TLB has
/// the page for writing and the store-exclusive runs inside the region as a
/// compare-and-exchange), then meet at R+0x10000 and core 0 powers the
/// machine off.
const ATOM: [u32; 39] = [
    0xd2a80014, // mov x20, #0x40000000        // =1073741824
    0xd2a10001, // mov x1, #0x8000000          // =134217728
    0x52800042, // mov w2, #0x2                // =2
    0xb9000022, // str w2, [x1]
    0xd2800060, // mov x0, #0x3                // =3
    0xf2b88000, // movk x0, #0xc400, lsl #16
    0xd2800021, // mov x1, #0x1                // =1
    0x10000062, // adr x2, 0x28 <both>
    0xd2800003, // mov x3, #0x0                // =0
    0xd4000002, // hvc #0
    0xd2a80014, // mov x20, #0x40000000        // =1073741824
    0xd53800ad, // mrs x13, MPIDR_EL1
    0x92401dad, // and x13, x13, #0xff
    0xf944029a, // ldr x26, [x20, #0x800]
    0x9141828a, // add x10, x20, #0x60, lsl #12 // =0x60000
    0x91404295, // add x21, x20, #0x10, lsl #12 // =0x10000
    0xd2800009, // mov x9, #0x0                // =0
    0x8b0d0d4e, // add x14, x10, x13, lsl #3
    0xf90005c9, // str x9, [x14, #0x8]
    0xc85f7d4b, // ldxr x11, [x10]
    0x9100056b, // add x11, x11, #0x1
    0xc80c7d4b, // stxr w12, x11, [x10]
    0x35ffffac, // cbnz w12, 0x4c <loop+0x4>
    0x91000529, // add x9, x9, #0x1
    0xeb1a013f, // cmp x9, x26
    0x54ffff21, // b.ne 0x48 <loop>
    0xc85ffeab, // ldaxr x11, [x21]
    0x9100056b, // add x11, x11, #0x1
    0xc80cfeab, // stlxr w12, x11, [x21]
    0x35ffffac, // cbnz w12, 0x68 <loop+0x20>
    0xb50000ed, // cbnz x13, 0x94 <park>
    0xc8dffeab, // ldar x11, [x21]
    0xf100097f, // cmp x11, #0x2
    0x54ffffcb, // b.lt 0x7c <loop+0x34>
    0xd2800100, // mov x0, #0x8                // =8
    0xf2b08000, // movk x0, #0x8400, lsl #16
    0xd4000002, // hvc #0
    0xd503207f, // wfi
    0x17ffffff, // b 0x94 <park>
];

fn machine(code: &[u32], n: u64) -> Machine {
    let cfg = MachineConfig { ram_size: 1 << 20, cpus: 2, ..MachineConfig::default() };
    let mut m = Machine::with_devices(&cfg, &Devices::none());
    {
        let b = m.board.borrow();
        for (i, w) in code.iter().enumerate() {
            assert!(b.ram.write(R + 4 * i as u64, &w.to_le_bytes()));
        }
        assert!(b.ram.write(R + 0x800, &n.to_le_bytes()));
    }
    m.cpu.pc = R;
    m
}

fn word(m: &Machine, pa: u64) -> u64 {
    let mut v = [0u8; 8];
    assert!(m.board.borrow().ram.read(pa, &mut v));
    u64::from_le_bytes(v)
}

/// Runs `m` with its two cores on two host threads up to the power-off,
/// with the JIT (wasmtime, threshold `jit`) on both cores or the interpreter.
fn run_parallel(m: &mut Machine, jit: Option<u32>) {
    if let Some(t) = jit {
        m.set_jit(Some(vetro_jit_native::system_jit(t)));
    }
    let cores = m.start_parallel().expect("parallel");
    std::thread::scope(|s| {
        let handles: Vec<_> = cores
            .into_iter()
            .map(|mut c: Core| {
                s.spawn(move || {
                    c.set_jit(jit.map(vetro_jit_native::system_jit));
                    while !c.stopped() {
                        match c.run(1 << 20) {
                            Stop::Budget | Stop::Idle => {}
                            Stop::PowerOff | Stop::Reset => break,
                            other => panic!("core {}: {other:?}", c.index()),
                        }
                    }
                    c.drop_jit();
                    c
                })
            })
            .collect();
        let limit = m.steps + 50_000_000_000;
        let stop = loop {
            match m.run(1 << 20) {
                Stop::Budget | Stop::Idle if m.steps < limit => {}
                other => break other,
            }
        };
        m.request_stop();
        let cores = handles.into_iter().map(|h| h.join().expect("core thread")).collect();
        m.stop_parallel(cores);
        assert_eq!(stop, Stop::PowerOff);
    });
}

/// SB+dmbs: never both loads 0 (`r0 = r1 = 0`), with the interpreter and
/// the JIT; the other three outcomes are allowed.
#[test]
fn store_buffering_with_dmb_is_forbidden() {
    let _limit = TimeLimit::new("SB+dmbs", SHAPE_LIMIT);
    const N: u64 = 4000;
    for jit in [None, Some(1)] {
        let mut seen = [0u32; 4];
        for _ in 0..3 {
            let mut m = machine(&SB, N);
            run_parallel(&mut m, jit);
            for i in 0..N {
                let r0 = word(&m, R + 0x4_0000 + 8 * i);
                let r1 = word(&m, R + 0x5_0000 + 8 * i);
                assert!(r0 <= 1 && r1 <= 1);
                seen[(r0 * 2 + r1) as usize] += 1;
            }
        }
        eprintln!(
            "SB+dmbs (JIT {jit:?}): r0r1 = 00: {}, 01: {}, 10: {}, 11: {}",
            seen[0], seen[1], seen[2], seen[3]
        );
        assert_eq!(seen[0], 0, "SB+dmbs: both loads saw 0 (JIT {jit:?})");
    }
}

/// MP+dmbs and MP+rel+acq: never the flag without the data.
#[test]
fn message_passing_is_ordered() {
    let _limit = TimeLimit::new("MP", SHAPE_LIMIT);
    const N: u64 = 4000;
    for (name, code) in [("MP+dmbs", &MP_DMB[..]), ("MP+rel+acq", &MP_RELACQ[..])] {
        for jit in [None, Some(1)] {
            let mut seen = [0u32; 4];
            for _ in 0..3 {
                let mut m = machine(code, N);
                run_parallel(&mut m, jit);
                for i in 0..N {
                    let flag = word(&m, R + 0x4_0000 + 8 * i);
                    let data = word(&m, R + 0x5_0000 + 8 * i);
                    assert!(flag <= 1 && data <= 1);
                    seen[(flag * 2 + data) as usize] += 1;
                }
            }
            eprintln!(
                "{name} (JIT {jit:?}): flag,data = 00: {}, 01: {}, 10: {}, 11: {}",
                seen[0], seen[1], seen[2], seen[3]
            );
            assert_eq!(seen[2], 0, "{name}: the flag without the data (JIT {jit:?})");
        }
    }
}

/// The exclusive counter loses no increment with the cores in parallel.
#[test]
fn exclusive_increments_are_atomic() {
    let _limit = TimeLimit::new("exclusive counter", SHAPE_LIMIT);
    const N: u64 = 200_000;
    for jit in [None, Some(1)] {
        let mut m = machine(&ATOM, N);
        run_parallel(&mut m, jit);
        assert_eq!(word(&m, R + 0x6_0000), 2 * N, "lost increments (JIT {jit:?})");
    }
}

// ---- More shapes, on the shared harness (`tests/common`) --------------------
//
// Each shape runs with the interpreter, the JIT and the two mixed (even cores
// interpreted, odd cores translated), each with three schedules: 2000
// iterations with the cores starting each body together, 1000 with a skew of
// up to 15 loop turns, 400 with a skew of up to 255. The outcomes the Arm
// memory model forbids must never appear; every outcome seen is printed
// (`--nocapture`), so the allowed relaxed ones that do appear are on record
// without being asserted (a host with a stronger model, such as x86, may
// never show them).

mod common;

use std::collections::BTreeMap;
use std::time::Duration;

use common::{ENGINES, Setup, TimeLimit, engines, res, run_parallel as run_on, x, y};

/// The schedules of every shape.
const SCHEDULES: [(u64, u64); 3] = [(2000, 0), (1000, 15), (400, 255)];

/// Longest one shape may run (all engines and schedules), in debug on a
/// four-thread runner with other tests at the same time.
const SHAPE_LIMIT: Duration = Duration::from_secs(900);

// Bodies (`tools/a64asm.sh`), one per core; see `tests/common` for the
// registers. x14 = &x[i], x15 = &y[i], x17 = &res0[i], x6 = &res1..3[i].
const LB_DMB_0: [u32; 5] = [
    0xf94001c2, // ldr x2, [x14]
    0xd5033bbf, // dmb ish
    0xf90001f0, // str x16, [x15]
    0xf9000222, // str x2, [x17]
    0xd65f03c0, // ret
];

const LB_DMB_1: [u32; 6] = [
    0xf94001e2, // ldr x2, [x15]
    0xd5033bbf, // dmb ish
    0xf90001d0, // str x16, [x14]
    0x91404226, // add x6, x17, #0x10, lsl #12 // =0x10000
    0xf90000c2, // str x2, [x6]
    0xd65f03c0, // ret
];

const LB_0: [u32; 4] = [
    0xf94001c2, // ldr x2, [x14]
    0xf90001f0, // str x16, [x15]
    0xf9000222, // str x2, [x17]
    0xd65f03c0, // ret
];

const LB_1: [u32; 5] = [
    0xf94001e2, // ldr x2, [x15]
    0xf90001d0, // str x16, [x14]
    0x91404226, // add x6, x17, #0x10, lsl #12 // =0x10000
    0xf90000c2, // str x2, [x6]
    0xd65f03c0, // ret
];

const LB_DATA_0: [u32; 6] = [
    0xf94001c2, // ldr x2, [x14]
    0xca020043, // eor x3, x2, x2
    0x91000463, // add x3, x3, #0x1
    0xf90001e3, // str x3, [x15]
    0xf9000222, // str x2, [x17]
    0xd65f03c0, // ret
];

const LB_DATA_1: [u32; 7] = [
    0xf94001e2, // ldr x2, [x15]
    0xca020043, // eor x3, x2, x2
    0x91000463, // add x3, x3, #0x1
    0xf90001c3, // str x3, [x14]
    0x91404226, // add x6, x17, #0x10, lsl #12 // =0x10000
    0xf90000c2, // str x2, [x6]
    0xd65f03c0, // ret
];

const MP_READ: [u32; 6] = [
    0xf94001c2, // ldr x2, [x14]
    0xf94001e3, // ldr x3, [x15]
    0xf9000222, // str x2, [x17]
    0x91404226, // add x6, x17, #0x10, lsl #12 // =0x10000
    0xf90000c3, // str x3, [x6]
    0xd65f03c0, // ret
];

const MP_WRITE: [u32; 3] = [
    0xf90001f0, // str x16, [x15]
    0xf90001d0, // str x16, [x14]
    0xd65f03c0, // ret
];

const MP_READ_ADDR: [u32; 7] = [
    0xf94001c2, // ldr x2, [x14]
    0xca020044, // eor x4, x2, x2
    0xf86469e3, // ldr x3, [x15, x4]
    0xf9000222, // str x2, [x17]
    0x91404226, // add x6, x17, #0x10, lsl #12 // =0x10000
    0xf90000c3, // str x3, [x6]
    0xd65f03c0, // ret
];

const MP_WRITE_DMB: [u32; 4] = [
    0xf90001f0, // str x16, [x15]
    0xd5033bbf, // dmb ish
    0xf90001d0, // str x16, [x14]
    0xd65f03c0, // ret
];

const W22_0: [u32; 4] = [
    0xf90001d0, // str x16, [x14]
    0xd5033bbf, // dmb ish
    0xf90001f2, // str x18, [x15]
    0xd65f03c0, // ret
];

const W22_1: [u32; 4] = [
    0xf90001f0, // str x16, [x15]
    0xd5033bbf, // dmb ish
    0xf90001d2, // str x18, [x14]
    0xd65f03c0, // ret
];

const S_0: [u32; 4] = [
    0xf90001d2, // str x18, [x14]
    0xd5033bbf, // dmb ish
    0xf90001f0, // str x16, [x15]
    0xd65f03c0, // ret
];

const S_1: [u32; 5] = [
    0xf94001e2, // ldr x2, [x15]
    0xd5033bbf, // dmb ish
    0xf90001d0, // str x16, [x14]
    0xf9000222, // str x2, [x17]
    0xd65f03c0, // ret
];

const R_0: [u32; 4] = [
    0xf90001d0, // str x16, [x14]
    0xd5033bbf, // dmb ish
    0xf90001f0, // str x16, [x15]
    0xd65f03c0, // ret
];

const R_1: [u32; 5] = [
    0xf90001f2, // str x18, [x15]
    0xd5033bbf, // dmb ish
    0xf94001c2, // ldr x2, [x14]
    0xf9000222, // str x2, [x17]
    0xd65f03c0, // ret
];

const STORE1_X: [u32; 2] = [
    0xf90001d0, // str x16, [x14]
    0xd65f03c0, // ret
];

const STORE1_Y: [u32; 2] = [
    0xf90001f0, // str x16, [x15]
    0xd65f03c0, // ret
];

const STORE2_X: [u32; 2] = [
    0xf90001d2, // str x18, [x14]
    0xd65f03c0, // ret
];

const CORR_1: [u32; 6] = [
    0xf94001c2, // ldr x2, [x14]
    0xf94001c3, // ldr x3, [x14]
    0xf9000222, // str x2, [x17]
    0x91404226, // add x6, x17, #0x10, lsl #12 // =0x10000
    0xf90000c3, // str x3, [x6]
    0xd65f03c0, // ret
];

const COWR_0: [u32; 4] = [
    0xf90001d0, // str x16, [x14]
    0xf94001c2, // ldr x2, [x14]
    0xf9000222, // str x2, [x17]
    0xd65f03c0, // ret
];

const CORW_0: [u32; 4] = [
    0xf94001c2, // ldr x2, [x14]
    0xf90001d0, // str x16, [x14]
    0xf9000222, // str x2, [x17]
    0xd65f03c0, // ret
];

const IRIW_DMB_2: [u32; 7] = [
    0xf94001c2, // ldr x2, [x14]
    0xd5033bbf, // dmb ish
    0xf94001e3, // ldr x3, [x15]
    0xf9000222, // str x2, [x17]
    0x91404226, // add x6, x17, #0x10, lsl #12 // =0x10000
    0xf90000c3, // str x3, [x6]
    0xd65f03c0, // ret
];

const IRIW_DMB_3: [u32; 8] = [
    0xf94001e2, // ldr x2, [x15]
    0xd5033bbf, // dmb ish
    0xf94001c3, // ldr x3, [x14]
    0x91408226, // add x6, x17, #0x20, lsl #12 // =0x20000
    0xf90000c2, // str x2, [x6]
    0x9140c226, // add x6, x17, #0x30, lsl #12 // =0x30000
    0xf90000c3, // str x3, [x6]
    0xd65f03c0, // ret
];

const IRIW_ADDR_2: [u32; 7] = [
    0xf94001c2, // ldr x2, [x14]
    0xca020044, // eor x4, x2, x2
    0xf86469e3, // ldr x3, [x15, x4]
    0xf9000222, // str x2, [x17]
    0x91404226, // add x6, x17, #0x10, lsl #12 // =0x10000
    0xf90000c3, // str x3, [x6]
    0xd65f03c0, // ret
];

const IRIW_ADDR_3: [u32; 8] = [
    0xf94001e2, // ldr x2, [x15]
    0xca020044, // eor x4, x2, x2
    0xf86469c3, // ldr x3, [x14, x4]
    0x91408226, // add x6, x17, #0x20, lsl #12 // =0x20000
    0xf90000c2, // str x2, [x6]
    0x9140c226, // add x6, x17, #0x30, lsl #12 // =0x30000
    0xf90000c3, // str x3, [x6]
    0xd65f03c0, // ret
];

const WRC_1: [u32; 6] = [
    0xf94001c2, // ldr x2, [x14]
    0xca020043, // eor x3, x2, x2
    0x91000463, // add x3, x3, #0x1
    0xf90001e3, // str x3, [x15]
    0xf9000222, // str x2, [x17]
    0xd65f03c0, // ret
];

const WRC_2: [u32; 8] = [
    0xf94001e2, // ldr x2, [x15]
    0xca020044, // eor x4, x2, x2
    0xf86469c3, // ldr x3, [x14, x4]
    0x91404226, // add x6, x17, #0x10, lsl #12 // =0x10000
    0xf90000c2, // str x2, [x6]
    0x91408226, // add x6, x17, #0x20, lsl #12 // =0x20000
    0xf90000c3, // str x3, [x6]
    0xd65f03c0, // ret
];

/// One litmus shape: the body of each core, what an iteration observed and
/// the outcome the Arm memory model forbids (`None`: every outcome is
/// allowed; the run records which relaxed ones appear).
struct Shape {
    name: &'static str,
    bodies: &'static [&'static [u32]],
    legend: &'static str,
    observe: fn(&Machine, u64) -> Vec<u64>,
    forbidden: Option<fn(&[u64]) -> bool>,
}

fn r01(m: &Machine, i: u64) -> Vec<u64> {
    vec![res(m, 0, i), res(m, 1, i)]
}

fn r0x(m: &Machine, i: u64) -> Vec<u64> {
    vec![res(m, 0, i), x(m, i)]
}

fn r0123(m: &Machine, i: u64) -> Vec<u64> {
    vec![res(m, 0, i), res(m, 1, i), res(m, 2, i), res(m, 3, i)]
}

/// Runs `s` with every engine and schedule; panics on a forbidden outcome.
/// Returns the outcomes seen, with their counts.
fn run_shape(s: &Shape) -> BTreeMap<Vec<u64>, u32> {
    let _limit = TimeLimit::new(s.name, SHAPE_LIMIT);
    let mut all = BTreeMap::new();
    for engine in ENGINES {
        let jits = engines(engine, s.bodies.len());
        let mut seen: BTreeMap<Vec<u64>, u32> = BTreeMap::new();
        for (n, skew) in SCHEDULES {
            let mut m = common::machine(s.bodies, Setup { n, skew, mode: 0, param: 0 });
            run_on(&mut m, &jits);
            for i in 0..n {
                let o = (s.observe)(&m, i);
                if let Some(f) = s.forbidden {
                    assert!(
                        !f(&o),
                        "{}: forbidden outcome {} = {o:?} at iteration {i} ({engine}, {n} iterations, skew {skew})",
                        s.name,
                        s.legend
                    );
                }
                *seen.entry(o).or_default() += 1;
            }
        }
        eprintln!("{} ({engine}): {} = {seen:?}", s.name, s.legend);
        for (k, v) in seen {
            *all.entry(k).or_default() += v;
        }
    }
    all
}

/// LB+dmbs, LB+datas (load buffering): each core loads its variable, then
/// (after DMB ISH, or with a false data dependency: `eor x3, x2, x2; add x3,
/// x3, #1`) stores 1 to the other's. Forbidden: both loads see 1. Plain LB
/// (no barrier, no dependency) allows it: only recorded.
#[test]
fn load_buffering() {
    for s in [
        Shape {
            name: "LB+dmbs",
            bodies: &[&LB_DMB_0, &LB_DMB_1],
            legend: "r0 r1",
            observe: r01,
            forbidden: Some(|o| o == [1, 1]),
        },
        Shape {
            name: "LB+datas",
            bodies: &[&LB_DATA_0, &LB_DATA_1],
            legend: "r0 r1",
            observe: r01,
            forbidden: Some(|o| o == [1, 1]),
        },
        Shape { name: "LB", bodies: &[&LB_0, &LB_1], legend: "r0 r1", observe: r01, forbidden: None },
    ] {
        run_shape(&s);
    }
}

/// MP+dmb+addr: the writer stores the data, DMB ISH, the flag; the reader
/// loads the flag and then the data through a false address dependency
/// (`eor x4, x2, x2; ldr x3, [x15, x4]`). Forbidden: flag 1, data 0. Plain
/// MP (no barrier, no dependency) allows it: only recorded.
#[test]
fn message_passing_with_an_address_dependency() {
    for s in [
        Shape {
            name: "MP+dmb+addr",
            bodies: &[&MP_READ_ADDR, &MP_WRITE_DMB],
            legend: "flag data",
            observe: r01,
            forbidden: Some(|o| o == [1, 0]),
        },
        Shape {
            name: "MP",
            bodies: &[&MP_READ, &MP_WRITE],
            legend: "flag data",
            observe: r01,
            forbidden: None,
        },
    ] {
        run_shape(&s);
    }
}

/// 2+2W+dmbs, S+dmbs and R+dmbs: shapes that mix coherence (the final value
/// of a location) with the order DMB ISH gives.
///
/// - 2+2W: core 0 `x = 1; dmb; y = 2`, core 1 `y = 1; dmb; x = 2`.
///   Forbidden: finally x = 1 and y = 1.
/// - S: core 0 `x = 2; dmb; y = 1`, core 1 `r0 = y; dmb; x = 1`.
///   Forbidden: r0 = 1 and finally x = 2.
/// - R: core 0 `x = 1; dmb; y = 1`, core 1 `y = 2; dmb; r0 = x`.
///   Forbidden: finally y = 2 and r0 = 0.
#[test]
fn write_shapes_with_dmb() {
    for s in [
        Shape {
            name: "2+2W+dmbs",
            bodies: &[&W22_0, &W22_1],
            legend: "x y",
            observe: |m, i| vec![x(m, i), y(m, i)],
            forbidden: Some(|o| o == [1, 1]),
        },
        Shape {
            name: "S+dmbs",
            bodies: &[&S_0, &S_1],
            legend: "r0 x",
            observe: r0x,
            forbidden: Some(|o| o == [1, 2]),
        },
        Shape {
            name: "R+dmbs",
            bodies: &[&R_0, &R_1],
            legend: "y r0",
            observe: |m, i| vec![y(m, i), res(m, 0, i)],
            forbidden: Some(|o| o == [2, 0]),
        },
    ] {
        run_shape(&s);
    }
}

/// Coherence of one location, with no barriers at all (the guarantee holds
/// for plain accesses):
///
/// - CoRR: core 0 `x = 1`, core 1 `r0 = x; r1 = x`. Forbidden: r0 = 1, r1 = 0.
/// - CoWR: core 0 `x = 1; r0 = x`, core 1 `x = 2`. Forbidden: r0 = 2 and
///   finally x = 1.
/// - CoRW: core 0 `r0 = x; x = 1`, core 1 `x = 2`. Forbidden: r0 = 2 and
///   finally x = 2.
#[test]
fn coherence_of_one_location() {
    for s in [
        Shape {
            name: "CoRR",
            bodies: &[&STORE1_X, &CORR_1],
            legend: "r0 r1",
            observe: r01,
            forbidden: Some(|o| o == [1, 0]),
        },
        Shape {
            name: "CoWR",
            bodies: &[&COWR_0, &STORE2_X],
            legend: "r0 x",
            observe: r0x,
            forbidden: Some(|o| o == [2, 1]),
        },
        Shape {
            name: "CoRW",
            bodies: &[&CORW_0, &STORE2_X],
            legend: "r0 x",
            observe: r0x,
            forbidden: Some(|o| o == [2, 2]),
        },
    ] {
        run_shape(&s);
    }
}

/// Multi-copy atomicity (ARMv8 is other-multi-copy atomic), with four and
/// three cores:
///
/// - IRIW+dmbs, IRIW+addrs: cores 0 and 1 store 1 to x and to y; core 2
///   reads x then y, core 3 reads y then x (after DMB ISH, or through a
///   false address dependency). Forbidden: the readers disagree on the order
///   of the two stores (1 0 1 0).
/// - WRC+data+addr: core 0 `x = 1`; core 1 `r0 = x; y = 1` (false data
///   dependency); core 2 `r1 = y; r2 = x` (false address dependency).
///   Forbidden: r0 = 1, r1 = 1, r2 = 0.
#[test]
fn multi_copy_atomicity() {
    for s in [
        Shape {
            name: "IRIW+dmbs",
            bodies: &[&STORE1_X, &STORE1_Y, &IRIW_DMB_2, &IRIW_DMB_3],
            legend: "r0 r1 r2 r3",
            observe: r0123,
            forbidden: Some(|o| o == [1, 0, 1, 0]),
        },
        Shape {
            name: "IRIW+addrs",
            bodies: &[&STORE1_X, &STORE1_Y, &IRIW_ADDR_2, &IRIW_ADDR_3],
            legend: "r0 r1 r2 r3",
            observe: r0123,
            forbidden: Some(|o| o == [1, 0, 1, 0]),
        },
        Shape {
            name: "WRC+data+addr",
            bodies: &[&STORE1_X, &WRC_1, &WRC_2],
            legend: "r0 r1 r2",
            observe: |m, i| vec![res(m, 0, i), res(m, 1, i), res(m, 2, i)],
            forbidden: Some(|o| o == [1, 1, 0]),
        },
    ] {
        run_shape(&s);
    }
}

/// Peterson's lock (two-core mutual exclusion, the Dekker family): each core
/// sets its flag, DMB ISH, gives the turn to the other, DMB ISH, waits while
/// the other has its flag up and the turn, DMB ISH, increments a plain
/// counter (LDR/ADD/STR), DMB ISH, lowers its flag; 16 times per iteration.
///
/// Both barriers before the wait are needed on Arm: the second orders the
/// two stores before the loads (store buffering), the first orders the flag
/// before the turn. Without the first, the turn can reach the other core
/// before the flag: core A writes the turn, core B writes its flag and the
/// turn (now A's), reads A's flag still 0 and enters; A's flag arrives, A
/// reads B's flag 1 but the turn is A's (B wrote it last), so A enters too.
/// The Arm memory model allows it (two stores to different locations are
/// not ordered without a barrier); `PETERSON_UNORDERED` is that version, run
/// and only recorded: it lost one increment in 64000 in V8 on an arm64
/// runner (CI run 50356996757, 2026-12-18), where the hardware reorders the
/// stores; x86 (TSO) and the interpreter (a fence after every instruction)
/// never do.
///
/// Flags at R+0x90000 and R+0x90040, the turn at R+0x90080, the counter at
/// R+0x900c0 (x16 = 1, x13 = this core). Source:
///
/// ```text
///     add x6, x20, #0x90, lsl #12
///     mov x7, #1
///     sub x7, x7, x13              // the other core
///     add x2, x6, x13, lsl #6      // &flag[me]
///     add x3, x6, x7, lsl #6       // &flag[other]
///     mov x8, #16
/// again:
///     str x16, [x2]                // flag[me] = 1
///     dmb ish
///     str x7, [x6, #0x80]          // turn = other
///     dmb ish
/// spin:
///     ldr x4, [x3]
///     cbz x4, enter
///     ldr x4, [x6, #0x80]
///     cmp x4, x7
///     b.eq spin
/// enter:
///     dmb ish
///     ldr x4, [x6, #0xc0]          // counter += 1
///     add x4, x4, #1
///     str x4, [x6, #0xc0]
///     dmb ish
///     str xzr, [x2]                // flag[me] = 0
///     subs x8, x8, #1
///     b.ne again
///     ret
/// ```
const PETERSON: [u32; 24] = [
    0x91424286, // add x6, x20, #0x90, lsl #12 // =0x90000
    0xd2800027, // mov x7, #0x1                // =1
    0xcb0d00e7, // sub x7, x7, x13
    0x8b0d18c2, // add x2, x6, x13, lsl #6
    0x8b0718c3, // add x3, x6, x7, lsl #6
    0xd2800208, // mov x8, #0x10               // =16
    0xf9000050, // str x16, [x2]
    0xd5033bbf, // dmb ish
    0xf90040c7, // str x7, [x6, #0x80]
    0xd5033bbf, // dmb ish
    0xf9400064, // ldr x4, [x3]
    0xb4000084, // cbz x4, 0x3c <enter>
    0xf94040c4, // ldr x4, [x6, #0x80]
    0xeb07009f, // cmp x4, x7
    0x54ffff80, // b.eq 0x28 <spin>
    0xd5033bbf, // dmb ish
    0xf94060c4, // ldr x4, [x6, #0xc0]
    0x91000484, // add x4, x4, #0x1
    0xf90060c4, // str x4, [x6, #0xc0]
    0xd5033bbf, // dmb ish
    0xf900005f, // str xzr, [x2]
    0xf1000508, // subs x8, x8, #0x1
    0x54fffe01, // b.ne 0x18 <again>
    0xd65f03c0, // ret
];

/// [`PETERSON`] without the barrier between the flag and the turn (the
/// version that lost an increment in V8 on arm64): only recorded.
const PETERSON_UNORDERED: [u32; 23] = [
    0x91424286, // add x6, x20, #0x90, lsl #12 // =0x90000
    0xd2800027, // mov x7, #0x1                // =1
    0xcb0d00e7, // sub x7, x7, x13
    0x8b0d18c2, // add x2, x6, x13, lsl #6
    0x8b0718c3, // add x3, x6, x7, lsl #6
    0xd2800208, // mov x8, #0x10               // =16
    0xf9000050, // str x16, [x2]
    0xf90040c7, // str x7, [x6, #0x80]
    0xd5033bbf, // dmb ish
    0xf9400064, // ldr x4, [x3]
    0xb4000084, // cbz x4, 0x38 <enter>
    0xf94040c4, // ldr x4, [x6, #0x80]
    0xeb07009f, // cmp x4, x7
    0x54ffff80, // b.eq 0x24 <spin>
    0xd5033bbf, // dmb ish
    0xf94060c4, // ldr x4, [x6, #0xc0]
    0x91000484, // add x4, x4, #0x1
    0xf90060c4, // str x4, [x6, #0xc0]
    0xd5033bbf, // dmb ish
    0xf900005f, // str xzr, [x2]
    0xf1000508, // subs x8, x8, #0x1
    0x54fffe21, // b.ne 0x18 <again>
    0xd65f03c0, // ret
];
#[test]
fn petersons_lock_excludes() {
    let _limit = TimeLimit::new("Peterson", SHAPE_LIMIT);
    for engine in ENGINES {
        let jits = engines(engine, 2);
        for (n, skew) in SCHEDULES {
            let mut m = common::machine(&[&PETERSON, &PETERSON], Setup { n, skew, mode: 0, param: 0 });
            run_on(&mut m, &jits);
            assert_eq!(
                common::word(&m, common::R + 0x9_00c0),
                2 * 16 * n,
                "Peterson: lost increments ({engine}, {n} iterations, skew {skew})"
            );
        }
    }
}

/// [`PETERSON_UNORDERED`]: lost increments are allowed by the architecture
/// (the flag and the turn may reach the other core in either order); only
/// recorded. On x86 (TSO) and with the interpreter none are expected.
#[test]
fn petersons_lock_without_the_store_order_is_recorded() {
    let _limit = TimeLimit::new("Peterson without the store order", SHAPE_LIMIT);
    for engine in ENGINES {
        let jits = engines(engine, 2);
        let mut lost = 0;
        for (n, skew) in SCHEDULES {
            let mut m = common::machine(
                &[&PETERSON_UNORDERED, &PETERSON_UNORDERED],
                Setup { n, skew, mode: 0, param: 0 },
            );
            run_on(&mut m, &jits);
            lost += 2 * 16 * n - common::word(&m, common::R + 0x9_00c0);
        }
        eprintln!("Peterson without the store order ({engine}): {lost} increments lost");
    }
}

/// A store-exclusive after another core wrote the location between the
/// LDXR and the STXR. Core 0: `ldxr x2, [x]`, signal core 1, wait for it,
/// `stxr w5, #7, [x]`, status to res0. Core 1, by the mode: 0 writes 2
/// (another value), 1 writes 2 and then 0 back (ABA), 2 writes 0 (the value
/// already there), 3 writes nothing.
///
/// The architecture: a store by another core to the address marked by the
/// LDXR clears the global monitor, so the STXR fails (status 1) in modes 0,
/// 1 and 2; in mode 3 it may succeed or fail (a store-exclusive may always
/// fail). Vetro implements STXR as a compare-and-exchange against the value
/// the LDXR loaded (ADR 0042; QEMU does the same): mode 0 fails as
/// required, but modes 1 and 2 **succeed**, because the value is the one
/// the LDXR saw. This test pins that known departure down; if a future
/// change makes the monitor see the intervening stores, modes 1 and 2 turn
/// red here and the assertion should flip to the architecture's answer.
const EXCL_0: [u32; 9] = [
    0x91410227, // add x7, x17, #0x40, lsl #12 // =0x40000
    0xc85f7dc2, // ldxr x2, [x14]
    0xc89ffdf0, // stlr x16, [x15]
    0xc8dffce3, // ldar x3, [x7]
    0xb4ffffe3, // cbz x3, 0xc <wait>
    0xd28000e4, // mov x4, #0x7                // =7
    0xc8057dc4, // stxr w5, x4, [x14]
    0xf9000225, // str x5, [x17]
    0xd65f03c0, // ret
];

const EXCL_1: [u32; 18] = [
    0x91410227, // add x7, x17, #0x40, lsl #12 // =0x40000
    0xc8dffde3, // ldar x3, [x15]
    0xb4ffffe3, // cbz x3, 0x4 <wait>
    0xf10006ff, // cmp x23, #0x1
    0x54000080, // b.eq 0x20 <aba>
    0x540000e8, // b.hi 0x30 <same_or_none>
    0xf90001d2, // str x18, [x14]
    0x14000008, // b 0x3c <out>
    0xf90001d2, // str x18, [x14]
    0xd5033bbf, // dmb ish
    0xf90001df, // str xzr, [x14]
    0x14000004, // b 0x3c <out>
    0xf1000eff, // cmp x23, #0x3
    0x54000040, // b.eq 0x3c <out>
    0xf90001df, // str xzr, [x14]
    0xd5033bbf, // dmb ish
    0xc89ffcf0, // stlr x16, [x7]
    0xd65f03c0, // ret
];
#[test]
fn store_exclusive_is_a_compare_and_exchange() {
    let _limit = TimeLimit::new("STXR after another core's store", SHAPE_LIMIT);
    const N: u64 = 500;
    for engine in ENGINES {
        let jits = engines(engine, 2);
        for mode in 0..4u64 {
            let mut fails = 0;
            for skew in [0, 15] {
                let mut m = common::machine(&[&EXCL_0, &EXCL_1], Setup { n: N, skew, mode, param: 0 });
                run_on(&mut m, &jits);
                for i in 0..N {
                    let (status, last) = (res(&m, 0, i), x(&m, i));
                    assert!(status <= 1);
                    // The location holds 7 if and only if the STXR succeeded.
                    assert_eq!(last == 7, status == 0, "mode {mode}, iteration {i} ({engine})");
                    fails += status;
                }
            }
            eprintln!("STXR after another core's store, mode {mode} ({engine}): {fails} of {} failed", 2 * N);
            match mode {
                // Another value: required to fail, and fails.
                0 => assert_eq!(fails, 2 * N, "mode 0: a STXR succeeded over another value ({engine})"),
                // ABA, and the same value written again: the architecture
                // requires a failure; Vetro succeeds (documented departure).
                1 | 2 => assert_eq!(fails, 0, "mode {mode}: the STXR no longer accepts ABA ({engine})"),
                _ => {}
            }
        }
    }
}
