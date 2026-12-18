//! A harness for multi-core litmus programs (ADR 0042), shared by
//! `litmus.rs` and `cross_core_code.rs`.
//!
//! The guest program is [`HARNESS`] at `R` plus one body per core at
//! `R + 0x400 + 0x100 * core` (at most 64 instructions each). Core 0 starts
//! the other cores (PSCI CPU_ON); then, for each iteration `i` < N, every
//! core increments the barrier word `R + 0x10000 + 8i` (LDAXR/STLXR), waits
//! until all cores have arrived (LDAR spin), waits `skew(core, i)` loop turns
//! and calls its body with `BLR`. After the last iteration's barrier core 0
//! powers the machine off. All encodings come from `tools/a64asm.sh` (the
//! sources are in the comments).
//!
//! The bodies see (and must preserve, apart from x0-x8, x27, x28, x30):
//!
//! - x9: the iteration `i`; x13: the core's index; x20: `R`;
//! - x14: `&x[i]` (`R + 0x20000 + 8i`), x15: `&y[i]` (`R + 0x30000 + 8i`);
//! - x17: `&res0[i]` (`R + 0x40000 + 8i`); result `k` is at `x17 + 0x10000 k`;
//! - x16 = 1, x18 = 2;
//! - x23: the mode word (`R + 0x818`), x22: the parameter word (`R + 0x820`).
//!
//! Data words: N at `R + 0x800` (at most 8192), the number of cores at
//! `R + 0x808`, the skew mask at `R + 0x810` (the delay before the body is
//! `((core + 1) * i) ^ (((core + 1) * i) >> 3)` masked with it: 0 = the cores
//! start each body together, larger masks shift them against each other by
//! up to that many loop turns, differently every iteration).
//!
//! Every run is under a wall-clock limit ([`TimeLimit`]): a hang ends the
//! test binary with a message instead of stalling CI (`tests/web/litmus.mjs`
//! once hung for six hours on a runner).

#![allow(dead_code)]

use std::sync::mpsc;
use std::time::Duration;

use vetro_machine::{Core, Devices, Machine, MachineConfig, Stop};
use vetro_platform::map;

pub const R: u64 = map::RAM_BASE;

/// Where core `k`'s body goes.
pub fn body_at(k: usize) -> u64 {
    R + 0x400 + 0x100 * k as u64
}

/// The harness (see the module comment), from:
///
/// ```text
///     mov x20, #0x40000000
///     mov x1, #0x8000000          // GICD_CTLR = ARE
///     mov w2, #0x2
///     str w2, [x1]
///     ldr x21, [x20, #0x808]      // cores
///     mov x22, #1
/// on: cmp x22, x21                // CPU_ON for cores 1..cores-1
///     b.ge both
///     mov x0, #3
///     movk x0, #0xc400, lsl #16
///     mov x1, x22
///     adr x2, both
///     mov x3, #0
///     hvc #0
///     add x22, x22, #1
///     b on
/// both:
///     mov x20, #0x40000000
///     mrs x13, MPIDR_EL1
///     and x13, x13, #0xff
///     ldr x21, [x20, #0x808]
///     ldr x26, [x20, #0x800]
///     ldr x19, [x20, #0x810]
///     ldr x23, [x20, #0x818]
///     ldr x22, [x20, #0x820]
///     add x24, x20, #0x10, lsl #12
///     add x25, x20, #0x400
///     add x25, x25, x13, lsl #8
///     mov x9, #0
/// loop:
///     add x10, x24, x9, lsl #3
/// inc:
///     ldaxr x11, [x10]
///     add x11, x11, #1
///     stlxr w12, x11, [x10]
///     cbnz w12, inc
/// wait:
///     ldar x11, [x10]
///     cmp x11, x21
///     b.lt wait
///     cmp x9, x26
///     b.eq done
///     add x14, x20, #0x20, lsl #12
///     add x14, x14, x9, lsl #3
///     add x15, x20, #0x30, lsl #12
///     add x15, x15, x9, lsl #3
///     add x17, x20, #0x40, lsl #12
///     add x17, x17, x9, lsl #3
///     mov x16, #1
///     mov x18, #2
///     add x5, x13, #1
///     mul x5, x5, x9
///     eor x5, x5, x5, lsr #3
///     and x5, x5, x19
/// delay:
///     cbz x5, body
///     sub x5, x5, #1
///     b delay
/// body:
///     blr x25
///     add x9, x9, #1
///     b loop
/// done:
///     cbnz x13, park
///     mov x0, #8                  // SYSTEM_OFF
///     movk x0, #0x8400, lsl #16
///     hvc #0
/// park:
///     wfi
///     b park
/// ```
pub const HARNESS: [u32; 62] = [
    0xd2a80014, // mov x20, #0x40000000        // =1073741824
    0xd2a10001, // mov x1, #0x8000000          // =134217728
    0x52800042, // mov w2, #0x2                // =2
    0xb9000022, // str w2, [x1]
    0xf9440695, // ldr x21, [x20, #0x808]
    0xd2800036, // mov x22, #0x1               // =1
    0xeb1502df, // cmp x22, x21
    0x5400012a, // b.ge 0x40 <both>
    0xd2800060, // mov x0, #0x3                // =3
    0xf2b88000, // movk x0, #0xc400, lsl #16
    0xaa1603e1, // mov x1, x22
    0x100000a2, // adr x2, 0x40 <both>
    0xd2800003, // mov x3, #0x0                // =0
    0xd4000002, // hvc #0
    0x910006d6, // add x22, x22, #0x1
    0x17fffff7, // b 0x18 <on>
    0xd2a80014, // mov x20, #0x40000000        // =1073741824
    0xd53800ad, // mrs x13, MPIDR_EL1
    0x92401dad, // and x13, x13, #0xff
    0xf9440695, // ldr x21, [x20, #0x808]
    0xf944029a, // ldr x26, [x20, #0x800]
    0xf9440a93, // ldr x19, [x20, #0x810]
    0xf9440e97, // ldr x23, [x20, #0x818]
    0xf9441296, // ldr x22, [x20, #0x820]
    0x91404298, // add x24, x20, #0x10, lsl #12 // =0x10000
    0x91100299, // add x25, x20, #0x400
    0x8b0d2339, // add x25, x25, x13, lsl #8
    0xd2800009, // mov x9, #0x0                // =0
    0x8b090f0a, // add x10, x24, x9, lsl #3
    0xc85ffd4b, // ldaxr x11, [x10]
    0x9100056b, // add x11, x11, #0x1
    0xc80cfd4b, // stlxr w12, x11, [x10]
    0x35ffffac, // cbnz w12, 0x74 <inc>
    0xc8dffd4b, // ldar x11, [x10]
    0xeb15017f, // cmp x11, x21
    0x54ffffcb, // b.lt 0x84 <wait>
    0xeb1a013f, // cmp x9, x26
    0x54000260, // b.eq 0xe0 <done>
    0x9140828e, // add x14, x20, #0x20, lsl #12 // =0x20000
    0x8b090dce, // add x14, x14, x9, lsl #3
    0x9140c28f, // add x15, x20, #0x30, lsl #12 // =0x30000
    0x8b090def, // add x15, x15, x9, lsl #3
    0x91410291, // add x17, x20, #0x40, lsl #12 // =0x40000
    0x8b090e31, // add x17, x17, x9, lsl #3
    0xd2800030, // mov x16, #0x1               // =1
    0xd2800052, // mov x18, #0x2               // =2
    0x910005a5, // add x5, x13, #0x1
    0x9b097ca5, // mul x5, x5, x9
    0xca450ca5, // eor x5, x5, x5, lsr #3
    0x8a1300a5, // and x5, x5, x19
    0xb4000065, // cbz x5, 0xd4 <body>
    0xd10004a5, // sub x5, x5, #0x1
    0x17fffffe, // b 0xc8 <delay>
    0xd63f0320, // blr x25
    0x91000529, // add x9, x9, #0x1
    0x17ffffe5, // b 0x70 <loop>
    0xb500008d, // cbnz x13, 0xf0 <park>
    0xd2800100, // mov x0, #0x8                // =8
    0xf2b08000, // movk x0, #0x8400, lsl #16
    0xd4000002, // hvc #0
    0xd503207f, // wfi
    0x17ffffff, // b 0xf0 <park>
];

/// How a run is set up.
#[derive(Clone, Copy, Debug)]
pub struct Setup {
    /// Iterations (at most 8192).
    pub n: u64,
    /// Skew mask (see the module comment).
    pub skew: u64,
    /// The mode word, for the body.
    pub mode: u64,
    /// The parameter word, for the body.
    pub param: u64,
}

/// A machine with `bodies.len()` cores (1 MiB of RAM, no devices) and the
/// harness, the bodies and the data words in RAM.
pub fn machine(bodies: &[&[u32]], s: Setup) -> Machine {
    assert!(s.n <= 8192 && (1..=4).contains(&bodies.len()));
    let cfg = MachineConfig { ram_size: 1 << 20, cpus: bodies.len() as u32, ..MachineConfig::default() };
    let m = Machine::with_devices(&cfg, &Devices::none());
    {
        let b = m.board.borrow();
        let put = |pa: u64, code: &[u32]| {
            for (i, w) in code.iter().enumerate() {
                assert!(b.ram.write(pa + 4 * i as u64, &w.to_le_bytes()));
            }
        };
        put(R, &HARNESS);
        for (k, body) in bodies.iter().enumerate() {
            assert!(body.len() <= 64, "body {k} is longer than its slot");
            put(body_at(k), body);
        }
        for (off, v) in
            [(0x800, s.n), (0x808, bodies.len() as u64), (0x810, s.skew), (0x818, s.mode), (0x820, s.param)]
        {
            assert!(b.ram.write(R + off, &v.to_le_bytes()));
        }
    }
    let mut m = m;
    m.cpu.pc = R;
    m
}

/// The 8 bytes at `pa`.
pub fn word(m: &Machine, pa: u64) -> u64 {
    let mut v = [0u8; 8];
    assert!(m.board.borrow().ram.read(pa, &mut v));
    u64::from_le_bytes(v)
}

/// `x[i]`, `y[i]` and result `k` of iteration `i`.
pub fn x(m: &Machine, i: u64) -> u64 {
    word(m, R + 0x2_0000 + 8 * i)
}
pub fn y(m: &Machine, i: u64) -> u64 {
    word(m, R + 0x3_0000 + 8 * i)
}
pub fn res(m: &Machine, k: u64, i: u64) -> u64 {
    word(m, R + 0x4_0000 + 0x1_0000 * k + 8 * i)
}

/// Ends the test binary if it is still alive after `limit`: a hang is a
/// failure with a message, not a stalled CI job. Dropping it disarms it.
pub struct TimeLimit(Option<mpsc::Sender<()>>);

impl TimeLimit {
    pub fn new(what: &str, limit: Duration) -> Self {
        let (tx, rx) = mpsc::channel::<()>();
        let what = what.to_string();
        std::thread::spawn(move || {
            if let Err(mpsc::RecvTimeoutError::Timeout) = rx.recv_timeout(limit) {
                eprintln!("{what}: still running after {limit:?}: ended as a failure (a hang)");
                std::process::exit(101);
            }
        });
        TimeLimit(Some(tx))
    }
}

impl Drop for TimeLimit {
    fn drop(&mut self) {
        if let Some(tx) = self.0.take() {
            let _ = tx.send(());
        }
    }
}

/// The JIT of each core: `None` = the interpreter, `Some(t)` = the JIT on
/// wasmtime with translation threshold `t`.
pub type Jits<'a> = &'a [Option<u32>];

/// The engine choices the tests run: the interpreter, the JIT, and both mixed
/// (even cores interpreted, odd cores translated).
pub const ENGINES: [&str; 3] = ["interpreter", "JIT", "mixed"];

pub fn engines(name: &str, cpus: usize) -> Vec<Option<u32>> {
    (0..cpus)
        .map(|k| match name {
            "interpreter" => None,
            "JIT" => Some(1),
            "mixed" => (k % 2 == 1).then_some(1),
            other => panic!("unknown engine {other}"),
        })
        .collect()
}

/// Runs `m` with its cores on host threads up to the power-off, core `k`
/// with the engine `jits[k]`.
pub fn run_parallel(m: &mut Machine, jits: Jits) {
    assert_eq!(jits.len(), m.cpus() as usize);
    if let Some(t) = jits[0] {
        m.set_jit(Some(vetro_jit_native::system_jit(t)));
    }
    let cores = m.start_parallel().expect("parallel");
    std::thread::scope(|s| {
        let handles: Vec<_> = cores
            .into_iter()
            .map(|mut c: Core| {
                let jit = jits[c.index()];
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
        let stop = loop {
            match m.run(1 << 20) {
                Stop::Budget | Stop::Idle => {}
                other => break other,
            }
        };
        m.request_stop();
        let cores = handles.into_iter().map(|h| h.join().expect("core thread")).collect();
        m.stop_parallel(cores);
        assert_eq!(stop, Stop::PowerOff);
    });
}
