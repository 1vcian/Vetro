//! The machine's JIT across the switches between the cores in turns and in
//! parallel (ADR 0042, 0063, 0074). A switch changes the JIT's mode, which
//! forgets every block: the hot region starts (the hint saved with a
//! snapshot) were lost, so a snapshot saved after the cores ran in parallel
//! had no hint and a hint seeded at the restore was gone as soon as the
//! cores went parallel. And core 0's JIT kept the abort flag that stopping
//! the cores raises, so back in turns it never ran again.

use vetro_machine::{Devices, Machine, MachineConfig, Stop};
use vetro_platform::map;

const R: u64 = map::RAM_BASE;

/// Core 0 counts down from 100 000 in a loop, then powers off (encodings
/// from `tools/a64asm.sh`); core 1 stays off.
const LOOP: [u32; 8] = [
    0xd290d409, // mov x9, #0x86a0
    0xf2a00029, // movk x9, #0x1, lsl #16
    0xf1000529, // subs x9, x9, #0x1
    0x54ffffe1, // b.ne 0x8 <loop>
    0xd503201f, // nop
    0xd2800100, // mov x0, #0x8
    0xf2b08000, // movk x0, #0x8400, lsl #16
    0xd4000002, // hvc #0
];

fn machine(threshold: u32) -> Machine {
    let cfg = MachineConfig { ram_size: 1 << 20, cpus: 2, ..MachineConfig::default() };
    let mut m = Machine::with_devices(&cfg, &Devices::none());
    {
        let b = m.board.borrow();
        for (i, w) in LOOP.iter().enumerate() {
            assert!(b.ram.write(R + 4 * i as u64, &w.to_le_bytes()));
        }
    }
    m.cpu.pc = R;
    m.set_jit(Some(vetro_jit_native::system_jit(threshold)));
    m
}

/// The cores to parallel and straight back (core 1 is off: nothing runs).
fn round_trip(m: &mut Machine) {
    let cores = m.start_parallel().expect("parallel");
    m.request_stop();
    m.stop_parallel(cores);
}

fn jit_steps(m: &Machine) -> u64 {
    m.jit_stats().expect("JIT").jit_steps
}

#[test]
fn the_jit_runs_again_in_turns_after_parallel() {
    let mut m = machine(4);
    assert_eq!(m.run(50_000), Stop::Budget);
    round_trip(&mut m);
    let before = jit_steps(&m);
    assert_eq!(m.run(2_000), Stop::Budget);
    assert!(jit_steps(&m) > before + 1_000, "{before} -> {}", jit_steps(&m));
}

#[test]
fn hot_starts_survive_parallel_switches() {
    let mut m = machine(4);
    assert_eq!(m.run(50_000), Stop::Budget);
    let hot = m.jit_hot_starts();
    assert!(!hot.is_empty(), "the loop was compiled");
    round_trip(&mut m);
    let after = m.jit_hot_starts();
    assert!(hot.iter().all(|k| after.contains(k)), "kept for the hint: {hot:?} against {after:?}");

    // A hint seeded at the restore is still seeded after a switch: with a
    // threshold the loop never reaches, it runs compiled at once.
    let mut seeded = machine(1 << 20);
    seeded.jit_seed_hot(&hot);
    round_trip(&mut seeded);
    assert_eq!(seeded.run(2_000), Stop::Budget);
    let mut plain = machine(1 << 20);
    round_trip(&mut plain);
    assert_eq!(plain.run(2_000), Stop::Budget);
    assert_eq!(jit_steps(&plain), 0, "not hot without the hint");
    assert!(jit_steps(&seeded) > 1_000, "the hint survived the switch: {}", jit_steps(&seeded));
}
