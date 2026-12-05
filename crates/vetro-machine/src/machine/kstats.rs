//! Kernel and user accounting (research, `docs/research/no-emulated-kernel.md`):
//! how many executed guest instructions are EL1 and why the kernel was
//! entered. Off unless [`super::Machine::kstats_enable`] is called; not machine
//! state (never saved, never compared); no effect on execution.
//!
//! Only the cores in turns are counted (one `Machine`, ADR 0042): the cores
//! in parallel (`parallel.rs`) run their own loops and are not.

use vetro_cpu::sys::{ExceptionKind, SysEvent};

/// Causes of a kernel entry from EL0: `0..SYSCALLS` the system call number
/// (x8 at SVC), then the other synchronous exceptions by ESR.EC, then IRQ,
/// then anything else (FIQ, SError).
pub const SYSCALLS: usize = 512;
pub const CAUSE_EC: usize = SYSCALLS;
pub const CAUSE_IRQ: usize = SYSCALLS + 64;
pub const CAUSE_OTHER: usize = CAUSE_IRQ + 1;
pub const CAUSES: usize = CAUSE_OTHER + 1;
/// No entry from EL0 open on the core (kernel threads, the idle loop, boot).
const NONE: u16 = u16::MAX;
const CORES: usize = 16;

#[derive(Clone)]
pub struct KStats {
    /// Executed instructions by EL (interpreter and JIT; WFI skips excluded;
    /// an exception entry counts as the step the machine counts for it).
    pub steps: [u64; 2],
    /// Of `steps`, those of the interpreter (whole and plain steps).
    pub interp: [u64; 2],
    /// Synchronous exceptions taken, by the EL they came from and ESR.EC.
    pub sync_from: [[u64; 64]; 2],
    /// IRQs (and FIQ/SError) taken, by the EL they came from.
    pub irq_from: [u64; 2],
    pub other_from: [u64; 2],
    /// Returns from EL1 to EL0 (ERET).
    pub to_el0: u64,
    /// Entries from EL0 by cause, and the EL1 instructions executed on the
    /// same core from such an entry to the next return to EL0, by the cause
    /// of the entry (the kernel's whole round trip: the handler, and any
    /// scheduling, other tasks' kernel work and kernel threads that ran on
    /// the core before it went back to user mode).
    pub entries: Vec<u64>,
    pub round_trip: Vec<u64>,
    /// Host time (ms) by the EL the machine was at, when a clock is given
    /// (`clock`, the host's; measurements only): from each point where the
    /// EL may change (a JIT run's end, an interpreter step that changes it,
    /// the start of a core's turn) to the next, so it covers the JIT's
    /// regions, its dispatcher and lookups, the interpreter, exception
    /// entry, table walks and compilation at that EL; time outside the
    /// machine's quanta is not counted.
    pub time_ms: [f64; 2],
    pub clock: Option<fn() -> f64>,
    last: f64,
    last_el: usize,
    /// Per core: the open entry's cause and the core's EL1 count at it.
    cause: [u16; CORES],
    mark: [u64; CORES],
    el1: [u64; CORES],
}

impl Default for KStats {
    fn default() -> Self {
        KStats {
            steps: [0; 2],
            interp: [0; 2],
            sync_from: [[0; 64]; 2],
            irq_from: [0; 2],
            other_from: [0; 2],
            to_el0: 0,
            entries: vec![0; CAUSES],
            round_trip: vec![0; CAUSES],
            time_ms: [0.0; 2],
            clock: None,
            last: f64::NAN,
            last_el: 0,
            cause: [NONE; CORES],
            mark: [0; CORES],
            el1: [0; CORES],
        }
    }
}

impl KStats {
    /// `n` instructions executed at `el` on `core` (JIT runs: one EL per run).
    #[inline]
    pub fn ran(&mut self, core: usize, el: u8, n: u64, interp: bool) {
        let e = (el != 0) as usize;
        self.steps[e] += n;
        if interp {
            self.interp[e] += n;
        }
        if e == 1 {
            self.el1[core % CORES] += n;
        }
    }

    /// A point where the EL may change: the host time since the last one
    /// goes to the EL then, and `el` is the EL from now on.
    #[inline]
    pub fn tick(&mut self, el: u8) {
        if let Some(clock) = self.clock {
            let t = clock();
            if self.last.is_finite() {
                self.time_ms[self.last_el] += t - self.last;
            }
            self.last = t;
            self.last_el = (el != 0) as usize;
        }
    }

    /// The end of a quantum: the time until the next tick is not counted.
    pub fn pause(&mut self, el: u8) {
        self.tick(el);
        self.last = f64::NAN;
    }

    /// One interpreter step at `old_el` with outcome `ev`; `el` is the EL
    /// after it and `x8` the core's x8 (the system call number at SVC).
    pub fn step(&mut self, core: usize, old_el: u8, el: u8, ev: &SysEvent, x8: u64) {
        let c = core % CORES;
        self.ran(core, old_el, 1, true);
        if old_el != el {
            self.tick(el);
        }
        if let SysEvent::Exception { kind, esr, from_el } = *ev {
            let f = (from_el != 0) as usize;
            let ec = ((esr >> 26) & 0x3f) as usize;
            match kind {
                ExceptionKind::Sync => self.sync_from[f][ec] += 1,
                ExceptionKind::Irq => self.irq_from[f] += 1,
                _ => self.other_from[f] += 1,
            }
            if from_el == 0 {
                let cause = match kind {
                    ExceptionKind::Sync if ec == 0x15 => (x8 as usize).min(SYSCALLS - 1),
                    ExceptionKind::Sync => CAUSE_EC + ec,
                    ExceptionKind::Irq => CAUSE_IRQ,
                    _ => CAUSE_OTHER,
                };
                self.entries[cause] += 1;
                self.cause[c] = cause as u16;
                self.mark[c] = self.el1[c];
            }
        } else if old_el != 0 && el == 0 {
            self.to_el0 += 1;
            let cause = self.cause[c];
            if cause != NONE {
                self.round_trip[cause as usize] += self.el1[c] - self.mark[c];
                self.cause[c] = NONE;
            }
        }
    }

    /// The counters as one flat list (for `vetro_kstats`): steps[2],
    /// interp[2], irq_from[2], other_from[2], to_el0, sync_from[2][64],
    /// entries[CAUSES], round_trip[CAUSES] (the machine appends the MMU's
    /// walks and `time_ms` in microseconds).
    pub fn flat(&self) -> Vec<u64> {
        let mut v = Vec::with_capacity(9 + 128 + 2 * CAUSES);
        v.extend_from_slice(&self.steps);
        v.extend_from_slice(&self.interp);
        v.extend_from_slice(&self.irq_from);
        v.extend_from_slice(&self.other_from);
        v.push(self.to_el0);
        v.extend_from_slice(&self.sync_from[0]);
        v.extend_from_slice(&self.sync_from[1]);
        v.extend_from_slice(&self.entries);
        v.extend_from_slice(&self.round_trip);
        v
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_system_call_round_trip_is_attributed_to_its_number() {
        let mut k = KStats::default();
        k.ran(0, 0, 10, false);
        let svc = SysEvent::Exception { kind: ExceptionKind::Sync, esr: 0x15 << 26, from_el: 0 };
        k.step(0, 0, 1, &svc, 63);
        k.ran(0, 1, 100, false);
        k.step(0, 1, 0, &SysEvent::Executed, 0);
        assert_eq!(k.entries[63], 1);
        assert_eq!(k.round_trip[63], 101, "the handler and the ERET");
        assert_eq!(k.steps, [11, 101]);
        assert_eq!(k.to_el0, 1);
        // A kernel-only stretch is counted at EL1 but attributed to no cause.
        k.ran(0, 1, 50, false);
        assert_eq!(k.round_trip.iter().sum::<u64>(), 101);
    }
}
