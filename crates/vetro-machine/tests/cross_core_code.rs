//! Code modified by one core while another core has it translated and keeps
//! executing it (cores in parallel, ADR 0042), with the interpreter, the JIT
//! and the two mixed.
//!
//! What the Arm architecture requires (Arm ARM, "Concurrent modification and
//! execution of instructions" and the cache maintenance rules for
//! instruction fetches; CTR_EL0 here has IDC = DIC = 0, so both cleans are
//! needed): after core 0 writes an instruction, cleans the data cache to the
//! point of unification (`DC CVAU`), `DSB ISH`, invalidates the instruction
//! cache by address (`IC IVAU`, broadcast to the inner shareable domain) and
//! `DSB ISH`, any core that then observes a later store of core 0 (here a
//! flag written with STLR, read with LDAR and a conditional branch) and
//! executes an `ISB` must fetch the new instruction. Core 0 itself sees it
//! after its own `ISB`. That is the sequence Linux uses
//! (`aarch64_insn_patch_text`, `flush_icache_range`, module loading) and the
//! one JITs such as ART use.
//!
//! What it leaves open: without the `ISB` on the executing core, that core
//! may still run the old instruction (it may have been fetched before), so
//! the outcome without it is only recorded here. Executing an instruction
//! while another core modifies it is CONSTRAINED UNPREDICTABLE except for a
//! few instructions (B, BL, NOP, BRK, SVC, HVC, SMC, ISB); the protocol below
//! never does that: core 1 calls the function only while core 0 is not
//! writing it.
//!
//! The protocol, per iteration `i` (generation `g = i + 1`), on the shared
//! harness (`tests/common`):
//!
//! - core 1 (the reader) calls `f` (after an `ISB` in the ISB mode): it must
//!   return `g - 1`, which also keeps `f` translated by its JIT; it stores
//!   that to res0, then writes READY = g (STLR) and spins on GO (LDAR) without
//!   executing `f`;
//! - core 0 (the writer) waits for READY = g, rewrites the first instruction
//!   of `f` to `mov x0, #g` (from the template `mov x0, #0` with the
//!   generation ORed into the immediate field), `DC CVAU; DSB ISH; IC IVAU;
//!   DSB ISH`; in the writer-runs mode it then executes `ISB; BLR f` itself
//!   (res2, must be `g`); then GO = g (STLR);
//! - core 1 sees GO = g, executes `ISB` (in the ISB mode) and calls `f`:
//!   res1, must be `g`.
//!
//! `f` is at the parameter address: alone in its page (R+0x8000), or in
//! the page that also holds the harness and the bodies both cores are
//! running (R+0xf00).
//!
//! Red before ADR 0093 with the reader on the JIT (in 3 to 6% of the
//! iterations of the configurations where it showed, Apple M2 Pro,
//! 2026-12-18; at iterations 1 and 13 in CI run 50326249355): the reader ran
//! its stale translation after its `ISB`, which was only a fence. Since then
//! a translated `ISB` leaves the run when another core wrote code this core
//! has translated. With 1200 iterations per configuration, a 3% rate gives
//! a green run by chance with probability below 1e-15.
//! `tests/web/cross-core.mjs` runs the same in V8 with Workers.

mod common;

use std::collections::BTreeMap;
use std::time::Duration;

use common::{R, Setup, TimeLimit, res, run_parallel};

/// Core 0's body (`tools/a64asm.sh`), from:
///
/// ```text
///     mov x28, x30
///     add x8, x9, #1               // g
///     add x6, x20, #0x20, lsl #12  // READY (R+0x20000)
///     add x7, x6, #0x40            // GO (R+0x20040)
/// wait:
///     ldar x2, [x6]
///     cmp x2, x8
///     b.ne wait
///     ldr w5, tmpl
///     orr w5, w5, w8, lsl #5       // mov x0, #g
///     str w5, [x22]
///     dc cvau, x22
///     dsb ish
///     ic ivau, x22
///     dsb ish
///     tbz x23, #0, publish         // mode bit 0: the writer runs f
///     isb
///     blr x22
///     add x3, x17, #0x20, lsl #12
///     str x0, [x3]                 // res2
/// publish:
///     stlr x8, [x7]
///     ret x28
/// tmpl:
///     mov x0, #0
/// ```
const WRITER: [u32; 22] = [
    0xaa1e03fc, // mov x28, x30
    0x91000528, // add x8, x9, #0x1
    0x91408286, // add x6, x20, #0x20, lsl #12 // =0x20000
    0x910100c7, // add x7, x6, #0x40
    0xc8dffcc2, // ldar x2, [x6]
    0xeb08005f, // cmp x2, x8
    0x54ffffc1, // b.ne 0x10 <wait>
    0x180001c5, // ldr w5, 0x54 <tmpl>
    0x2a0814a5, // orr w5, w5, w8, lsl #5
    0xb90002c5, // str w5, [x22]
    0xd50b7b36, // dc cvau, x22
    0xd5033b9f, // dsb ish
    0xd50b7536, // ic ivau, x22
    0xd5033b9f, // dsb ish
    0x360000b7, // tbz w23, #0x0, 0x4c <publish>
    0xd5033fdf, // isb
    0xd63f02c0, // blr x22
    0x91408223, // add x3, x17, #0x20, lsl #12 // =0x20000
    0xf9000060, // str x0, [x3]
    0xc89ffce8, // stlr x8, [x7]
    0xd65f0380, // ret x28
    0xd2800000, // mov x0, #0x0                // =0
];

/// Core 1's body, from:
///
/// ```text
///     mov x28, x30
///     add x8, x9, #1
///     add x6, x20, #0x20, lsl #12
///     add x7, x6, #0x40
///     tbz x23, #1, a               // mode bit 1: ISB before each call
///     isb
/// a:  blr x22
///     str x0, [x17]                // res0: g - 1
///     stlr x8, [x6]                // READY = g
/// wait:
///     ldar x2, [x7]
///     cmp x2, x8
///     b.ne wait
///     tbz x23, #1, b
///     isb
/// b:  blr x22
///     add x3, x17, #0x10, lsl #12
///     str x0, [x3]                 // res1: g
///     ret x28
/// ```
const READER: [u32; 18] = [
    0xaa1e03fc, // mov x28, x30
    0x91000528, // add x8, x9, #0x1
    0x91408286, // add x6, x20, #0x20, lsl #12 // =0x20000
    0x910100c7, // add x7, x6, #0x40
    0x36080057, // tbz w23, #0x1, 0x18 <a>
    0xd5033fdf, // isb
    0xd63f02c0, // blr x22
    0xf9000220, // str x0, [x17]
    0xc89ffcc8, // stlr x8, [x6]
    0xc8dffce2, // ldar x2, [x7]
    0xeb08005f, // cmp x2, x8
    0x54ffffc1, // b.ne 0x24 <wait>
    0x36080057, // tbz w23, #0x1, 0x38 <b>
    0xd5033fdf, // isb
    0xd63f02c0, // blr x22
    0x91404223, // add x3, x17, #0x10, lsl #12 // =0x10000
    0xf9000060, // str x0, [x3]
    0xd65f0380, // ret x28
];

/// `f` as it starts (generation 0).
const F0: [u32; 2] = [
    0xd2800000, // mov x0, #0x0                // =0
    0xd65f03c0, // ret
];

/// Mode bits.
const WRITER_RUNS: u64 = 1;
const ISB: u64 = 2;

/// Where `f` goes: alone in its page, or in the page of the running code.
const PLACES: [(&str, u64); 2] = [("own page", R + 0x8000), ("page of the running code", R + 0xf00)];

/// Engines of (writer, reader).
const ENGINES: [(&str, [Option<u32>; 2]); 4] = [
    ("interpreter", [None, None]),
    ("JIT", [Some(1), Some(1)]),
    ("writer interpreted, reader JIT", [None, Some(1)]),
    ("writer JIT, reader interpreted", [Some(1), None]),
];

/// Iterations and skew of each run.
const SCHEDULES: [(u64, u64); 2] = [(800, 0), (400, 63)];

/// What a set of runs observed: per result, how many iterations returned
/// the expected generation, the previous one, or anything else.
#[derive(Default, Debug)]
struct Seen {
    /// Reader before the flag (expects g - 1), reader after (expects g),
    /// writer after its own write (expects g).
    counts: BTreeMap<&'static str, [u64; 3]>,
    /// The first iteration that broke a requirement, if any.
    first_bad: Option<String>,
}

/// Runs the protocol with `mode` with every engine and placement of `f`,
/// printing what each result returned.
fn run(mode: u64) -> BTreeMap<String, Seen> {
    let mut out = BTreeMap::new();
    for (engine, jits) in ENGINES {
        for (place, f) in PLACES {
            let mut seen = Seen::default();
            for (n, skew) in SCHEDULES {
                let mut m = common::machine(&[&WRITER, &READER], Setup { n, skew, mode, param: f });
                {
                    let b = m.board.borrow();
                    for (k, w) in F0.iter().enumerate() {
                        assert!(b.ram.write(f + 4 * k as u64, &w.to_le_bytes()));
                    }
                }
                run_parallel(&mut m, &jits);
                for i in 0..n {
                    let g = i + 1;
                    let mut results = vec![
                        ("reader before the flag", res(&m, 0, i), g - 1),
                        ("reader after the flag", res(&m, 1, i), g),
                    ];
                    if mode & WRITER_RUNS != 0 {
                        results.push(("writer after its write", res(&m, 2, i), g));
                    }
                    for (what, got, want) in results {
                        let c = seen.counts.entry(what).or_default();
                        let k = if got == want {
                            0
                        } else if got + 1 == want {
                            1
                        } else {
                            2
                        };
                        c[k] += 1;
                        if k != 0 && seen.first_bad.is_none() {
                            seen.first_bad = Some(format!(
                                "{what}: iteration {i} returned {got}, the current generation is {want} \
                                 ({n} iterations, skew {skew})"
                            ));
                        }
                    }
                }
            }
            eprintln!(
                "mode {mode} ({engine}, f in the {place}): [current, previous, other] = {:?}",
                seen.counts
            );
            out.insert(format!("{engine}, f in the {place}"), seen);
        }
    }
    out
}

/// The required part: with `DC CVAU; DSB ISH; IC IVAU; DSB ISH` on the
/// writer, and an `ISB` on the reader after it observed the writer's flag,
/// the reader executes the new instruction; so does the writer after its own
/// `ISB`. With the writer executing `f` too (it translates the new code and
/// watches the page again) and without.
#[test]
fn code_written_by_another_core_runs_after_isb() {
    let _limit = TimeLimit::new("cross-core code modification", Duration::from_secs(900));
    let mut bad = Vec::new();
    for mode in [ISB, ISB | WRITER_RUNS] {
        for (case, seen) in run(mode) {
            if let Some(b) = seen.first_bad {
                bad.push(format!("mode {mode}, {case}: {b}"));
            }
        }
    }
    assert!(bad.is_empty(), "stale code executed after the required sequence:\n{}", bad.join("\n"));
}

/// The part the architecture leaves open: without the reader's `ISB` it may
/// still run the old instruction. Only recorded (`--nocapture`).
#[test]
fn code_written_by_another_core_without_isb_is_recorded() {
    let _limit = TimeLimit::new("cross-core code modification without ISB", Duration::from_secs(900));
    for mode in [0, WRITER_RUNS] {
        run(mode);
    }
}
