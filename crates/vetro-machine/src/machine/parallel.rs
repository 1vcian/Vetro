//! Cores in parallel on host threads (ADR 0042, step 3 of ADR 0038).
//!
//! [`Machine::start_parallel`] splits a machine with several cores: core 0
//! keeps running in [`Machine::run`] on the host's thread, every other core
//! becomes a [`Core`] that the host runs on a thread of its own
//! ([`Core::run`]), each with its own registers, MMU (TLB) and JIT, all on the
//! same RAM. What they share:
//!
//! - **RAM**, without a lock (`board::Ram`): plain accesses, single-copy
//!   atomic for 1–8 aligned bytes; store-exclusives are atomic
//!   compare-and-exchanges against the value of the exclusive load.
//! - **Devices** behind the board's lock: MMIO, the GIC's CPU interfaces and
//!   the timers' system registers. The IRQ lines are computed under the lock
//!   whenever the GIC may have changed, and a core whose line rose is kicked
//!   (out of its JIT run, out of a WFI wait).
//! - **Time**: one clock, every core's instructions added to it (CNTPCT is
//!   that of `clock / n`, like the cores in turns); when every core waits in
//!   WFI time jumps to the earliest deadline.
//! - **TLB and code coherence**: a broadcast TLBI is applied by every other
//!   core (kicked, between two runs) before the issuer goes on; a page that
//!   gets translated code is first made unwritable through the other cores'
//!   software TLBs, then translated; written code pages reach every JIT.
//! - **Memory ordering**: the JIT's regions use fences for the barriers and
//!   atomic accesses for LDAR/STLR (`SysJit::set_parallel`); the interpreter
//!   ends every instruction with a sequentially consistent fence.
//!
//! What it gives up: determinism. The interleaving depends on the host, so
//! recording and replay, snapshots and introspection hooks need the cores
//! back in turns ([`Machine::stop_parallel`]), which is always possible
//! between two runs.

use core::sync::atomic::{Ordering, fence};
use std::sync::Arc;
use std::time::Duration;

use vetro_cpu::Cpu;
use vetro_cpu::sys::SysEvent;
use vetro_jit::{Next, SysJitDyn};
use vetro_mmu::{Mmu, MmuBus};

use super::{Machine, PA_BITS, Stop, counter, smp, steps_for};
use crate::board::{BoardCell, Cores, Env, LazyClock, Phys, Request};
use crate::psci::{self, Call};

/// Most instructions of one JIT run or interpreter stretch before the core
/// looks at its requests and the clock again.
const SLICE: u64 = 1 << 15;

/// Most interpreter steps a core keeps out of the shared clock (they are
/// added at the latest then; any timer or GIC access adds them at once).
const LAZY_FLUSH: u64 = 256;

/// Longest a core waits in WFI on the host's own thread (core 0) before
/// returning to the host, which must keep handling its inputs: this many
/// sleeps of [`MAIN_NAP`] (no clock is needed, which wasm32 lacks).
const MAIN_WAIT: Duration = Duration::from_millis(4);
const MAIN_NAP: Duration = Duration::from_millis(1);

/// One core's execution state while the cores run in parallel.
pub(crate) struct ParCore {
    pub idx: usize,
    pub cpu: Cpu,
    pub mmu: Mmu,
    pub jit: Option<Box<dyn SysJitDyn>>,
    pub interp: Next,
    pub wfi_pending: bool,
    /// Instructions executed and not yet added to the clock.
    pending: u64,
    /// Instructions already added to the clock one for one (by the JIT's
    /// regions and by counter reads in the interpreter), whose share of the
    /// waiting cores' time ([`ParCore::flush`]) is still to be added.
    unscaled: u64,
    /// Remainder of the last share division (clock steps times cores).
    share_rem: u64,
    /// Broadcasts posted by this core still to be acknowledged.
    waits: Vec<(usize, u64)>,
    /// The machine's cores.
    n: u64,
    /// CNTVOFF of its generic timer (as of the last sync).
    cntvoff: u64,
    /// Instructions executed (for measurements).
    pub executed: u64,
}

/// A core other than 0 running on a host thread of its own
/// ([`Machine::start_parallel`]): [`Core::set_jit`] once on that thread, then
/// [`Core::run`] in a loop until it returns [`Stop::PowerOff`] or
/// [`Stop::Reset`], or the host asks the cores to stop
/// ([`Machine::request_stop`], then [`Core::stopped`] is true).
pub struct Core {
    board: Arc<BoardCell>,
    core: ParCore,
    /// The JIT code the cores share (ADR 0068).
    share: Arc<vetro_jit::CodeShare>,
}

// SAFETY: a `Core` is moved to its thread before its JIT exists (`set_jit`
// is called there) and the JIT is dropped there (`drop_jit`) before the core
// is handed back; everything else is plain data or `Arc`s of `Sync` data.
unsafe impl Send for Core {}

/// How a stretch of one core ended.
enum Event {
    /// Instructions (or the budget) ran out.
    Budget,
    /// WFI (or CPU_SUSPEND) with nothing to take: wait.
    Wfi,
    /// CPU_OFF.
    Off,
    /// The machine stops (power off or reset), or the host asked.
    Halt,
    Unimplemented {
        pc: u64,
        raw: u32,
        what: &'static str,
    },
}

/// How a WFI wait ended.
enum Wait {
    Woken,
    /// Still waiting, but the caller must return to the host.
    Later,
    /// Every core waits with nothing that can wake it: only the host can.
    Idle,
}

impl ParCore {
    fn new(idx: usize, cpu: Cpu, mmu: Mmu, wfi_pending: bool, n: u64) -> Self {
        ParCore {
            idx,
            cpu,
            mmu,
            jit: None,
            interp: Next::Jit,
            wfi_pending,
            pending: 0,
            unscaled: 0,
            share_rem: 0,
            waits: Vec::new(),
            n,
            cntvoff: 0,
            executed: 0,
        }
    }

    /// Adds the pending instructions to the clock and wakes the cores whose
    /// WFI deadline it reached; returns the clock.
    ///
    /// Guest time flows at the pace of the cores that run, not of the sum of
    /// all cores (ADR 0042, amended 2026-12-03): CNTPCT is the counter of
    /// `clock / cores`, so each running core adds its steps times
    /// `cores / running`, the share of the cores waiting in WFI or off. With
    /// every core busy that is one for one, as before; with one busy core of
    /// four, time advances as on a one-core machine instead of four times
    /// slower (timers, animations and timeouts took four times the wall
    /// time, and four parallel cores were slower than one).
    fn flush(&mut self, cores: &Cores) -> u64 {
        let d = core::mem::take(&mut self.pending);
        let u = core::mem::take(&mut self.unscaled);
        let add = if d + u > 0 {
            let (n, running) = share(cores);
            let total = (d + u) * n + self.share_rem;
            self.share_rem = total % running;
            // `u` of them are in the clock already; n >= running, so the
            // share is at least `d + u`.
            total / running - u
        } else {
            0
        };
        let c = if add > 0 {
            cores.clock.fetch_add(add, Ordering::SeqCst) + add
        } else {
            cores.clock.load(Ordering::SeqCst)
        };
        if add > 0 && cores.idle.load(Ordering::SeqCst) > 0 {
            wake_due(cores, c);
        }
        c
    }

    /// CNTPCT at clock value `clock`.
    fn counter(&self, clock: u64) -> u64 {
        counter(clock / self.n)
    }

    /// The device side at the current time: the counter, the lines (its
    /// timer's included), devices touched since; its next timer deadline.
    fn sync(&mut self, cell: &BoardCell) {
        let c = self.flush(&cell.cores);
        let now = self.counter(c);
        let mut b = cell.borrow_mut();
        b.cntpct = b.cntpct.max(now);
        // Core 0 also services what the others left to its thread (ADR 0069).
        let host = self.idx == 0 && cell.cores.host_due.swap(false, Ordering::SeqCst);
        if b.virtio_dirty || host {
            b.service_virtio_on(self.idx);
        }
        b.update_irqs();
        self.cntvoff = b.virt.timers[self.idx].cntvoff;
    }

    /// Its generic timer's next deadline (CNTPCT), as of the last
    /// `update_irqs` by any core.
    fn deadline(&self, cores: &Cores) -> Option<u64> {
        let d = cores.slots[self.idx].deadline.load(Ordering::SeqCst);
        (d != u64::MAX).then_some(d)
    }

    /// Applies the other cores' requests (TLBIs, newly watched pages) and
    /// acknowledges them.
    fn service(&mut self, cores: &Cores) {
        let reqs = cores.take(self.idx);
        if reqs.is_empty() {
            return;
        }
        for r in &reqs {
            match *r {
                Request::Tlbi(op, xt) => self.mmu.tlbi(op, xt),
                Request::Watch(_) => {
                    if let Some(j) = self.jit.as_mut() {
                        j.flush_writes();
                    }
                }
            }
        }
        cores.done(self.idx, reqs.len());
    }

    /// Waits until every core this one broadcast to has applied the
    /// requests, applying its own meanwhile (two cores may wait for each
    /// other). Gives up only if the host stops the cores.
    fn wait_acks(&mut self, cores: &Cores) {
        let mut spins = 0u32;
        while !cores.acked(&self.waits) {
            self.service(cores);
            if cores.stop.load(Ordering::SeqCst) || cores.halt.load(Ordering::SeqCst) != 0 {
                return;
            }
            spins += 1;
            if spins < 64 {
                core::hint::spin_loop();
            } else {
                std::thread::yield_now();
            }
        }
        self.waits.clear();
    }

    /// IRQ line of this core (the lines are computed eagerly in parallel).
    fn irq(&self, cell: &BoardCell) -> bool {
        use vetro_cpu::sys::CpuEnv;
        Env::new(cell, self.idx).irq_line()
    }

    /// Instructions the JIT may run now (like `Machine::jit_budget`): none
    /// if an interrupt would be taken, otherwise up to `left` and its timer
    /// deadline.
    fn jit_budget(&self, cell: &BoardCell, left: u64) -> Option<u64> {
        let s = &self.cpu.sys;
        if s.il || self.cpu.pc & 3 != 0 {
            return None;
        }
        if s.daif & 1 << 7 == 0 && self.irq(cell) {
            return None;
        }
        if s.daif & 1 << 8 == 0 && s.serror_pending.is_some() {
            return None;
        }
        let mut limit = left;
        if let Some(d) = self.deadline(&cell.cores) {
            let at = steps_for(d).saturating_mul(self.n);
            let now = cell.cores.clock.load(Ordering::SeqCst) + self.pending;
            if at <= now {
                return None;
            }
            // Clock steps to this core's steps (its share, see `flush`).
            let (n, running) = share(&cell.cores);
            limit = limit.min(((at - now) * running).div_ceil(n));
        }
        Some(limit)
    }

    /// Runs up to `left` instructions (one stretch).
    fn stretch(&mut self, cell: &BoardCell, left: u64) -> (u64, Event) {
        let cores = &*cell.cores;
        let slot = &cores.slots[self.idx];
        let mut done = 0u64;
        while done < left {
            if slot.kick_seen()
                || slot.has_requests()
                || cores.stop.load(Ordering::SeqCst)
                || cores.halt.load(Ordering::SeqCst) != 0
            {
                // Requests, an interrupt or a stop: back to the loop.
                return (
                    done,
                    if cores.halt.load(Ordering::SeqCst) != 0 { Event::Halt } else { Event::Budget },
                );
            }
            let now = self.counter(cores.clock.load(Ordering::SeqCst) + self.pending);
            if self.deadline(cores).is_some_and(|d| now >= d) {
                self.sync(cell);
            }
            if self.interp == Next::Jit
                && self.jit.is_some()
                && let Some(limit) = self.jit_budget(cell, left - done)
            {
                slot.abort.store(false, Ordering::SeqCst);
                let jit = self.jit.as_mut().expect("checked above");
                // The shared clock for MRS CNTPCT/CNTVCT inside the regions
                // (an atomic add, then the counter of clock / n).
                jit.set_time(vetro_jit::Clock {
                    steps: 0,
                    cntvoff: self.cntvoff,
                    div: self.n,
                    shared: core::ptr::from_ref(&*cores.clock).addr(),
                });
                let mut phys =
                    Phys { cell, core: self.idx, consumer: self.idx, waits: &mut self.waits, mmio: false };
                let r = jit.run(&mut self.cpu, &mut self.mmu, &mut phys, limit);
                done += r.steps;
                // The regions already added `flushed` of them to the clock,
                // one for one: their share is added at the next flush.
                self.pending += r.steps - r.flushed;
                self.unscaled += r.flushed;
                self.executed += r.steps;
                self.interp = if r.next == Next::Jit && r.steps == 0 { Next::One } else { r.next };
                if self.pending >= LAZY_FLUSH {
                    self.flush(cores);
                }
                if !self.waits.is_empty() {
                    self.wait_acks(cores);
                }
                if r.steps > 0 {
                    continue;
                }
            }
            // One instruction in the interpreter. Its steps reach the shared
            // clock only when it reads a timer or GIC register (`Env::lazy`),
            // at the next JIT run or at the end of the stretch: an atomic add
            // on every instruction made every core write the one cache line
            // all of them read, and two cores ran slower than one.
            if self.pending >= LAZY_FLUSH {
                self.flush(cores);
            }
            let old_pc = self.cpu.pc;
            let ev = {
                let mut phys =
                    Phys { cell, core: self.idx, consumer: self.idx, waits: &mut self.waits, mmio: false };
                let mut bus = MmuBus::new(&mut self.mmu, &mut phys);
                let lazy = LazyClock {
                    clock: &cores.clock,
                    pending: &mut self.pending,
                    unscaled: &mut self.unscaled,
                    div: self.n,
                    counter,
                };
                let mut env = Env { cell, core: self.idx, now: None, lazy: Some(lazy), touched: false };
                self.cpu.step_system(&mut bus, &mut env)
            };
            // The interpreter's accesses are ordered like the guest's
            // strongest barrier: whatever the instruction was (DMB, LDAR,
            // STLR, an exclusive), other cores see it in order.
            fence(Ordering::SeqCst);
            done += 1;
            self.pending += 1;
            self.executed += 1;
            if !self.waits.is_empty() {
                self.wait_acks(cores);
            }
            if self.interp == Next::Cold {
                let next = old_pc.wrapping_add(4);
                if !(ev == SysEvent::Executed && self.cpu.pc == next && next >> 12 == old_pc >> 12) {
                    self.interp = Next::Jit;
                }
            } else {
                self.interp = Next::Jit;
            }
            match ev {
                SysEvent::Executed | SysEvent::Exception { .. } | SysEvent::Yield => {}
                SysEvent::WaitForInterrupt => return (done, Event::Wfi),
                SysEvent::Hvc(_) | SysEvent::Smc(_) => {
                    let x = [self.cpu.x[0], self.cpu.x[1], self.cpu.x[2], self.cpu.x[3]];
                    match psci::call(x) {
                        Call::Ret(v) => self.cpu.x[0] = v as u64,
                        Call::Suspend => {
                            self.cpu.x[0] = 0;
                            return (done, Event::Wfi);
                        }
                        Call::CpuOn { target, entry, context } => {
                            self.cpu.x[0] = cpu_on(cores, target, entry, context) as u64;
                        }
                        Call::AffinityInfo { target } => {
                            self.cpu.x[0] = match by_affinity(cores, target) {
                                None => psci::RET_INVALID_PARAMS,
                                Some(i) if cores.slots[i].on.load(Ordering::SeqCst) => psci::AFFINITY_ON,
                                Some(_) => psci::AFFINITY_OFF,
                            } as u64;
                        }
                        Call::CpuOff => return (done, Event::Off),
                        Call::SystemOff => {
                            halt(cores, 1);
                            return (done, Event::Halt);
                        }
                        Call::SystemReset => {
                            halt(cores, 2);
                            return (done, Event::Halt);
                        }
                    }
                }
                SysEvent::Unimplemented { raw, what } => {
                    done -= 1;
                    self.pending -= 1;
                    self.executed -= 1;
                    return (done, Event::Unimplemented { pc: self.cpu.pc, raw, what });
                }
            }
        }
        (done, Event::Budget)
    }

    /// WFI: waits for an interrupt, its timer deadline (on the clock the
    /// others advance), a kick or the host. When every core waits, time
    /// jumps to the earliest deadline.
    fn wait(&mut self, cell: &BoardCell, main: bool) -> Wait {
        let cores = &*cell.cores;
        let slot = &cores.slots[self.idx];
        // The kick count before looking at the line: a kick from here on
        // (an interrupt raised meanwhile) ends the wait.
        let seen = slot.kick.load(Ordering::SeqCst);
        self.sync(cell);
        if self.irq(cell) {
            return Wait::Woken;
        }
        let horizon = cores.horizon.load(Ordering::SeqCst);
        let mut target = self.deadline(cores).map_or(u64::MAX, |d| steps_for(d).saturating_mul(self.n));
        if main {
            // Core 0 returns to the host at the end of its quantum.
            target = target.min(horizon);
        }
        if main && cores.net_deadline.load(Ordering::SeqCst) <= cores.clock.load(Ordering::SeqCst) {
            // The network stack is due: core 0's caller polls it first.
            return Wait::Later;
        }
        slot.wait_until.store(target, Ordering::SeqCst);
        let idle = cores.idle.fetch_add(1, Ordering::SeqCst) + 1;
        let on = cores.slots.iter().filter(|s| s.on.load(Ordering::SeqCst)).count();
        let mut naps = 0u32;
        let mut out = Wait::Later;
        if idle >= on {
            // Every core waits: time jumps to the earliest deadline.
            let t = cores
                .slots
                .iter()
                .filter(|s| s.on.load(Ordering::SeqCst))
                .map(|s| s.wait_until.load(Ordering::SeqCst))
                .filter(|&w| w != 0)
                .chain([cores.net_deadline.load(Ordering::SeqCst)])
                .min()
                .unwrap_or(u64::MAX)
                .min(horizon);
            if t == u64::MAX {
                if main {
                    out = Wait::Idle;
                }
            } else {
                let old = cores.clock.fetch_max(t, Ordering::SeqCst);
                cores.skipped.fetch_add(t.saturating_sub(old), Ordering::SeqCst);
                wake_due(cores, old.max(t));
            }
        }
        if !matches!(out, Wait::Idle) {
            loop {
                if cores.clock.load(Ordering::SeqCst) >= target {
                    out = if main && target == horizon && target != u64::MAX {
                        Wait::Later
                    } else {
                        Wait::Woken
                    };
                    break;
                }
                if main && cores.host_due.load(Ordering::SeqCst) {
                    // Another core left a device to this thread (ADR 0069):
                    // serviced by the caller, still in WFI.
                    out = Wait::Later;
                    break;
                }
                if slot.kick.load(Ordering::SeqCst) != seen
                    || slot.has_requests()
                    || self.irq(cell)
                    || cores.stop.load(Ordering::SeqCst)
                    || cores.halt.load(Ordering::SeqCst) != 0
                {
                    // An interrupt, a request or the host: the caller looks.
                    out = Wait::Woken;
                    break;
                }
                if main
                    && (naps as u128 * MAIN_NAP.as_millis() >= MAIN_WAIT.as_millis()
                        || cores.net_deadline.load(Ordering::SeqCst) <= cores.clock.load(Ordering::SeqCst))
                {
                    out = Wait::Later;
                    break;
                }
                let g = crate::board::lock_slot(&slot.sleep);
                if slot.kick.load(Ordering::SeqCst) == seen
                    && !slot.has_requests()
                    && cores.clock.load(Ordering::SeqCst) < target
                {
                    let _ =
                        slot.wake.wait_timeout(g, if main { MAIN_NAP } else { Duration::from_millis(20) });
                    naps += 1;
                }
            }
        }
        slot.wait_until.store(0, Ordering::SeqCst);
        cores.idle.fetch_sub(1, Ordering::SeqCst);
        out
    }

    /// Runs up to `budget` instructions: what both [`Machine::run`] (core 0)
    /// and [`Core::run`] do.
    fn run(&mut self, cell: &BoardCell, budget: u64, main: bool) -> Stop {
        let cores = &*cell.cores;
        let slot = &cores.slots[self.idx];
        let mut left = budget;
        loop {
            match cores.halt.load(Ordering::SeqCst) {
                1 => return Stop::PowerOff,
                2 => return Stop::Reset,
                _ => {}
            }
            self.service(cores);
            if !self.waits.is_empty() {
                self.wait_acks(cores);
            }
            if main && cores.host_due.load(Ordering::SeqCst) {
                // A device another core touched that only this thread may
                // service (the WebGL-backed GPU, ADR 0069).
                self.sync(cell);
            }
            if cores.stop.load(Ordering::SeqCst) {
                self.flush(cores);
                return Stop::Budget;
            }
            if main && cell.borrow().host_wait {
                // A virtio-blk request (from any core) waits for data only
                // the host can bring (ADR 0014): core 0 returns to it. The
                // other cores go on; they cannot jump time while core 0 is
                // out, since it does not count as idle.
                self.flush(cores);
                return Stop::Blocked;
            }
            slot.clear_kick();
            if !slot.on.load(Ordering::SeqCst) {
                // Off: waits for PSCI CPU_ON.
                if let Some((entry, context)) = crate::board::lock_slot(&slot.start).take() {
                    self.power_on(entry, context);
                    continue;
                }
                let seen = slot.kick.load(Ordering::SeqCst);
                let g = crate::board::lock_slot(&slot.sleep);
                if slot.kick.load(Ordering::SeqCst) == seen
                    && !slot.on.load(Ordering::SeqCst)
                    && !slot.has_requests()
                {
                    let _ =
                        slot.wake.wait_timeout(g, if main { MAIN_WAIT } else { Duration::from_millis(20) });
                }
                if main {
                    return Stop::Budget;
                }
                continue;
            }
            if let Some(start) = crate::board::lock_slot(&slot.start).take() {
                // A CPU_ON that raced with the core's own power-off.
                self.power_on(start.0, start.1);
            }
            if left == 0 || (main && self.flush(cores) >= cores.horizon.load(Ordering::SeqCst)) {
                self.flush(cores);
                return Stop::Budget;
            }
            if self.wfi_pending {
                match self.wait(cell, main) {
                    Wait::Woken => self.wfi_pending = false,
                    Wait::Later => return Stop::Budget,
                    Wait::Idle => return Stop::Idle,
                }
                continue;
            }
            let mut n = left.min(SLICE);
            if main {
                let (c, h) =
                    (cores.clock.load(Ordering::SeqCst) + self.pending, cores.horizon.load(Ordering::SeqCst));
                n = n.min(h.saturating_sub(c).max(1));
            }
            let (done, ev) = self.stretch(cell, n);
            left -= done.min(left);
            match ev {
                Event::Budget => {}
                Event::Wfi => self.wfi_pending = true,
                Event::Off => {
                    slot.on.store(false, Ordering::SeqCst);
                    if cores.slots.iter().all(|s| !s.on.load(Ordering::SeqCst)) {
                        halt(cores, 1);
                    }
                }
                Event::Halt => {}
                Event::Unimplemented { pc, raw, what } => {
                    self.flush(cores);
                    return Stop::Unimplemented { pc, raw, what };
                }
            }
        }
    }

    /// PSCI CPU_ON reaches this core: the reset state, at `entry` with x0 =
    /// `context`, with an empty TLB.
    fn power_on(&mut self, entry: u64, context: u64) {
        let mut cpu = Cpu::new();
        cpu.reset_system(smp::sys_config(self.idx));
        cpu.pc = entry;
        cpu.x[0] = context;
        self.cpu = cpu;
        self.mmu.tlb_mut().flush_all();
        self.interp = Next::Jit;
        self.wfi_pending = false;
    }
}

/// Wakes the waiting cores whose deadline the clock `c` reached.
/// The machine's cores and how many of them run (on and not waiting in
/// WFI, at least one): the clock's share factor ([`ParCore::flush`]).
fn share(cores: &Cores) -> (u64, u64) {
    let n = cores.slots.len() as u64;
    let on = cores.slots.iter().filter(|s| s.on.load(Ordering::Relaxed)).count() as u64;
    let running = on.saturating_sub(cores.idle.load(Ordering::Relaxed) as u64).clamp(1, n);
    (n, running)
}

fn wake_due(cores: &Cores, c: u64) {
    for (i, s) in cores.slots.iter().enumerate() {
        let w = s.wait_until.load(Ordering::SeqCst);
        if w != 0 && w <= c {
            cores.kick(i);
        }
    }
}

fn halt(cores: &Cores, how: u8) {
    cores.halt.store(how, Ordering::SeqCst);
    for i in 0..cores.slots.len() {
        cores.kick(i);
    }
}

fn by_affinity(cores: &Cores, target: u64) -> Option<usize> {
    (0..cores.slots.len()).find(|&i| vetro_platform::gic::cpu_affinity(i) == target)
}

/// PSCI CPU_ON from a core in parallel: the target starts at its next look.
fn cpu_on(cores: &Cores, target: u64, entry: u64, context: u64) -> i64 {
    let Some(i) = by_affinity(cores, target) else {
        return psci::RET_INVALID_PARAMS;
    };
    let s = &cores.slots[i];
    let mut start = crate::board::lock_slot(&s.start);
    if s.on.load(Ordering::SeqCst) {
        return psci::RET_ALREADY_ON;
    }
    *start = Some((entry, context));
    s.on.store(true, Ordering::SeqCst);
    drop(start);
    cores.kick(i);
    psci::RET_SUCCESS
}

impl Core {
    /// Index of the core.
    pub fn index(&self) -> usize {
        self.core.idx
    }

    /// The core's JIT, created on the core's thread (the JS engine of a
    /// browser Worker belongs to that Worker); `None` = interpreter only.
    pub fn set_jit(&mut self, jit: Option<Box<dyn SysJitDyn>>) {
        let slot = &self.board.cores.slots[self.core.idx];
        slot.limit.store(0, Ordering::SeqCst);
        self.core.jit = jit.map(|mut j| {
            j.set_yields(false);
            j.set_parallel(true);
            j.set_share(Some(self.share.clone()));
            j.set_abort(slot.abort.clone());
            slot.limit.store(j.limit_addr(), Ordering::SeqCst);
            j
        });
    }

    /// Drops the JIT on the core's thread, before the core is handed back
    /// ([`Machine::stop_parallel`]).
    pub fn drop_jit(&mut self) {
        self.board.cores.slots[self.core.idx].limit.store(0, Ordering::SeqCst);
        self.core.jit = None;
    }

    /// Runs up to `budget` instructions of this core (fewer if it waits, the
    /// host asks the cores to stop or the machine stops).
    pub fn run(&mut self, budget: u64) -> Stop {
        let board = self.board.clone();
        self.core.run(&board, budget, false)
    }

    /// True once the host asked the cores to stop ([`Machine::request_stop`]):
    /// the thread then hands the core back.
    pub fn stopped(&self) -> bool {
        let c = &self.board.cores;
        c.stop.load(Ordering::SeqCst) || c.halt.load(Ordering::SeqCst) != 0
    }

    /// Instructions this core executed since the cores went parallel.
    pub fn executed(&self) -> u64 {
        self.core.executed
    }

    /// Its registers (as of its last run).
    pub fn cpu(&self) -> &Cpu {
        &self.core.cpu
    }
}

impl Machine {
    /// True while the cores run in parallel ([`Machine::start_parallel`]).
    pub fn is_parallel(&self) -> bool {
        self.par.is_some()
    }

    /// Splits the machine for parallel execution (ADR 0042): returns the
    /// cores 1..n, to run on host threads of their own; core 0 keeps running
    /// in [`Machine::run`]. Refused with one core and during a recording or
    /// replay (parallel execution is not deterministic). The JIT, if any,
    /// stays with core 0; [`Core::set_jit`] gives the others theirs.
    pub fn start_parallel(&mut self) -> Result<Vec<Core>, &'static str> {
        if self.par.is_some() {
            return Err("the cores already run in parallel");
        }
        if self.smp.is_none() {
            return Err("one core");
        }
        if self.rr.recording() || self.rr.replaying() {
            return Err("recording or replay in progress");
        }
        if self.smp.as_ref().is_some_and(|s| s.cur != 0) {
            self.switch_to(0);
        }
        let n = self.ncpu;
        // In parallel the clock is shared by the cores that run
        // (`share`), counted against all of them.
        self.set_time_cores(n);
        let board = self.board.clone();
        let cores = &board.cores;
        let smp = self.smp.as_ref().expect("several cores");
        // The shared clock is the machine's clock (the instruction count plus
        // the bias of the speed changes, ADR 0051), and the cores divide it by
        // the rate: nothing else needs to know about the speed.
        let rate = self.rate();
        cores.clock.store(self.clock(), Ordering::SeqCst);
        cores.idle.store(0, Ordering::SeqCst);
        cores.stop.store(false, Ordering::SeqCst);
        cores.halt.store(0, Ordering::SeqCst);
        cores.host_due.store(false, Ordering::SeqCst);
        for (i, s) in cores.slots.iter().enumerate() {
            s.on.store(smp.vcpus[i].on, Ordering::SeqCst);
            *crate::board::lock_slot(&s.start) = None;
            s.wait_until.store(0, Ordering::SeqCst);
            cores.take(i);
            s.posted.store(0, Ordering::SeqCst);
            s.applied.store(0, Ordering::SeqCst);
        }
        board.ram().set_consumers(n as usize);
        cores.parallel.store(true, Ordering::SeqCst);
        {
            let mut b = board.borrow_mut();
            b.cntpct = b.cntpct.max(counter(self.clock() / rate));
            b.update_irqs();
        }
        // One registry of shared JIT code per parallel run (ADR 0068).
        let share = Arc::new(vetro_jit::CodeShare::new());
        let others: Vec<Core> = (1..n as usize)
            .map(|i| Core {
                board: board.clone(),
                share: share.clone(),
                core: ParCore::new(
                    i,
                    smp.vcpus[i].cpu.clone(),
                    Mmu::new(PA_BITS),
                    smp.vcpus[i].wfi_pending,
                    rate,
                ),
            })
            .collect();
        let mut core0 = ParCore::new(
            0,
            core::mem::take(&mut self.cpu),
            core::mem::replace(&mut self.mmu, Mmu::new(PA_BITS)),
            self.wfi_pending,
            rate,
        );
        core0.interp = self.interp;
        let jit = self.jit.take();
        if let Some(j) = jit.as_deref() {
            self.keep_hot(j);
        }
        core0.jit = jit.map(|mut j| {
            j.set_yields(false);
            j.set_parallel(true);
            self.reseed_hot(&mut *j);
            j.set_share(Some(share.clone()));
            j.set_abort(cores.slots[0].abort.clone());
            cores.slots[0].limit.store(j.limit_addr(), Ordering::SeqCst);
            j
        });
        self.par = Some(Box::new(core0));
        Ok(others)
    }

    /// Asks the parallel cores to stop: their [`Core::run`] returns soon,
    /// and [`Core::stopped`] is true.
    pub fn request_stop(&self) {
        let cores = &self.board.cores;
        cores.stop.store(true, Ordering::SeqCst);
        for i in 0..cores.slots.len() {
            cores.kick(i);
        }
    }

    /// Back to the cores in turns (deterministic) with the cores handed back
    /// by their threads (after [`Machine::request_stop`] and with their JITs
    /// dropped, [`Core::drop_jit`]). The TLB is flushed: the cores' TLBs
    /// become one again.
    pub fn stop_parallel(&mut self, others: Vec<Core>) {
        let Some(core0) = self.par.take() else { return };
        let board = self.board.clone();
        let cores = &board.cores;
        let core0 = *core0;
        self.steps = self.steps_of(cores.clock.load(Ordering::SeqCst));
        self.cpu = core0.cpu;
        self.mmu = core0.mmu;
        self.mmu.tlb_mut().flush_all();
        self.interp = Next::Jit;
        self.wfi_pending = core0.wfi_pending;
        if let Some(j) = core0.jit.as_deref() {
            self.keep_hot(j);
        }
        self.jit = core0.jit.map(|mut j| {
            j.set_share(None);
            j.set_parallel(false);
            j.set_yields(true);
            // Its abort flag was core 0's slot's, which `request_stop` left
            // raised: in turns every JIT run would end at once (the cores ran
            // interpreted after their first parallel stretch).
            j.set_abort(Arc::new(core::sync::atomic::AtomicBool::new(false)));
            self.reseed_hot(&mut *j);
            j
        });
        cores.slots[0].limit.store(0, Ordering::SeqCst);
        let smp = self.smp.as_mut().expect("several cores");
        for c in others {
            let i = c.core.idx;
            smp.vcpus[i].cpu = c.core.cpu;
            smp.vcpus[i].wfi_pending = c.core.wfi_pending;
            smp.vcpus[i].interp = Next::Jit;
        }
        for (i, s) in cores.slots.iter().enumerate() {
            smp.vcpus[i].on = s.on.load(Ordering::SeqCst);
            // A core switched on and not yet started: it starts in turns.
            if let Some((entry, context)) = crate::board::lock_slot(&s.start).take() {
                let mut v = smp::Vcpu::off(i);
                v.cpu.pc = entry;
                v.cpu.x[0] = context;
                v.on = true;
                if i == 0 {
                    self.cpu = v.cpu.clone();
                }
                smp.vcpus[i] = v;
            }
            cores.take(i);
        }
        smp.cur = 0;
        smp.turn_end = self.steps.saturating_add(smp::QUANTUM);
        // In turns guest time is shared by the cores that are on (ADR 0074).
        let k = self.cores_on();
        self.set_time_cores(k);
        cores.parallel.store(false, Ordering::SeqCst);
        cores.stop.store(false, Ordering::SeqCst);
        board.ram().set_consumers(1);
        let mut b = board.borrow_mut();
        b.virt.set_current_cpu(0);
        b.lines_changed();
        b.irq_dirty = true;
        if cores.host_due.swap(false, Ordering::SeqCst) {
            // Left by another core to core 0 (ADR 0069): serviced in turns.
            b.virtio_dirty = true;
        }
    }

    /// [`Machine::run`] with the cores in parallel: core 0 for up to
    /// `budget` instructions, with the network stack serviced here.
    pub(super) fn run_parallel(&mut self, budget: u64) -> Stop {
        let board = self.board.clone();
        let cores = &board.cores;
        let mut left = budget;
        // Like the cores in turns, a quantum is a stretch of the clock.
        let end = cores.clock.load(Ordering::SeqCst).saturating_add(budget);
        cores.horizon.store(end, Ordering::SeqCst);
        loop {
            // The network stack (core 0's duty) and the devices it feeds.
            let clock = cores.clock.load(Ordering::SeqCst);
            self.steps = self.steps_of(clock);
            self.par_sync(counter(clock / self.rate()));
            let mut core0 = self.par.take().expect("parallel");
            let step = match self.net_deadline {
                Some(d) => left.min(steps_for(d).saturating_mul(self.rate()).saturating_sub(clock).max(1)),
                None => left,
            };
            let before = core0.executed;
            let stop = core0.run(&board, step, true);
            let done = core0.executed - before;
            self.perf.wfi_steps += cores.skipped.swap(0, Ordering::SeqCst);
            self.par = Some(core0);
            let clock = cores.clock.load(Ordering::SeqCst);
            self.steps = self.steps_of(clock);
            left = left.saturating_sub(done.max(1));
            if stop != Stop::Budget || left == 0 || clock >= end || cores.stop.load(Ordering::SeqCst) {
                return stop;
            }
        }
    }

    /// The network stack and the devices with the cores in parallel, at
    /// counter value `now` (like `sync_irqs`).
    fn par_sync(&mut self, now: u64) {
        let mut b = self.board.borrow_mut();
        b.cntpct = b.cntpct.max(now);
        if b.cores.host_due.swap(false, Ordering::SeqCst) {
            // Devices the other cores left to this thread (ADR 0069).
            b.virtio_dirty = true;
        }
        let now = b.cntpct;
        let net_due = self.net_deadline.is_some_and(|d| now >= d);
        let touched = core::mem::take(&mut b.serviced);
        if let Some(slot) = self.slots.net
            && (net_due || b.virtio_dirty || touched)
        {
            let at = crate::net::micros(now);
            let link = b
                .virt
                .virtio_mut(slot)
                .and_then(|t| t.device_as_mut::<vetro_platform::virtio::VirtioNet>())
                .and_then(|d| d.backend_as_mut::<crate::net::NetLink>())
                .expect("virtio-net with NetLink in the network slot");
            link.now = at;
            if net_due {
                link.stack.poll(at);
                if link.stack.pending_frames() > 0 {
                    b.virtio_dirty = true;
                }
            }
            let serviced = b.virtio_dirty;
            if serviced {
                b.service_virtio();
            }
            let link = b
                .virt
                .virtio_mut(slot)
                .and_then(|t| t.device_as_mut::<vetro_platform::virtio::VirtioNet>())
                .and_then(|d| d.backend_as_mut::<crate::net::NetLink>())
                .expect("virtio-net with NetLink in the network slot");
            self.net_deadline = link.stack.next_deadline().map(|t| crate::net::counter_at(t).max(now + 1));
        } else if b.virtio_dirty {
            b.service_virtio();
        }
        b.update_irqs();
        let nd = self.net_deadline.map_or(u64::MAX, |d| steps_for(d).saturating_mul(self.rate()));
        b.cores.net_deadline.store(nd, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::super::smp::tests_support::{HOTPLUG, PACE, machine, to_power_off, with_code, word};
    use super::*;

    /// Runs `m` with its cores in parallel on threads (interpreter) up to the
    /// power-off; back in turns afterwards.
    fn run_parallel(m: &mut Machine) -> Stop {
        let cores = m.start_parallel().expect("parallel");
        std::thread::scope(|s| {
            let handles: Vec<_> = cores
                .into_iter()
                .map(|mut c| {
                    s.spawn(move || {
                        c.set_jit(None);
                        while !c.stopped() {
                            match c.run(1 << 16) {
                                Stop::Budget | Stop::Idle => {}
                                _ => break,
                            }
                        }
                        c.drop_jit();
                        c
                    })
                })
                .collect();
            let stop = loop {
                match m.run(1 << 16) {
                    Stop::Budget | Stop::Idle => {}
                    other => break other,
                }
            };
            m.request_stop();
            let cores: Vec<Core> = handles.into_iter().map(|h| h.join().expect("core thread")).collect();
            m.stop_parallel(cores);
            stop
        })
    }

    /// A virtio-blk request waiting for host data stops [`Machine::run`]
    /// with `Stop::Blocked` with the cores in parallel too (the host's
    /// disk feeder runs only then); once the data is there the request
    /// completes. Red without the `host_wait` check in `ParCore::run`: the
    /// machine kept answering `Budget` and the guest waited forever.
    #[test]
    fn a_disk_waiting_for_the_host_blocks_core_0_in_parallel() {
        use super::super::tests::{DATA, Gate, USED, blk_machine_cpus};
        use vetro_platform::virtio::VirtioBlk;
        let (mut m, slot) = blk_machine_cpus(false, 2);
        let read = |m: &Machine, pa: u64, n: usize| {
            let mut v = vec![0u8; n];
            assert!(m.board.borrow().ram.read(pa, &mut v));
            v
        };
        let cores = m.start_parallel().expect("parallel");
        // What the host sees, checked after the cores stopped (a failed
        // assertion inside the scope would wait for them forever).
        let (first, again, before, after) = std::thread::scope(|s| {
            let handles: Vec<_> = cores
                .into_iter()
                .map(|mut c| {
                    s.spawn(move || {
                        c.set_jit(None);
                        while !c.stopped() {
                            let _ = c.run(1 << 16);
                        }
                        c
                    })
                })
                .collect();
            let first = (0..100).map(|_| m.run(1000)).find(|&s| s != Stop::Budget);
            let again = m.run(1000);
            let before = read(&m, USED + 2, 2);
            m.host_link::<VirtioBlk, _>(Some(slot), |b| b.backend_as_mut::<Gate>().unwrap().open = true)
                .unwrap();
            for _ in 0..100 {
                if m.run(1000) == Stop::Budget && read(&m, USED + 2, 2) == [1, 0] {
                    break;
                }
            }
            let after = read(&m, USED + 2, 2);
            m.request_stop();
            let cores: Vec<Core> = handles.into_iter().map(|h| h.join().expect("core thread")).collect();
            m.stop_parallel(cores);
            (first, again, before, after)
        });
        assert_eq!(first, Some(Stop::Blocked), "the disk is not ready");
        assert_eq!(again, Stop::Blocked, "without data it stays stopped");
        assert_eq!(before, [0, 0], "no response to the guest");
        assert_eq!(after, [1, 0], "one response in the used ring");
        let expected: Vec<u8> = (512..516u32).map(|i| (i * 7 + 1) as u8).collect();
        assert_eq!(read(&m, DATA, 4), expected, "sector 1 of the disk");
    }

    /// A device kept on the host's thread (`Board::host_slots`, the
    /// WebGL-backed GPU in the page, ADR 0069) is serviced on core 0's
    /// thread even when another core notifies it, and the cores stay in
    /// parallel: core 1 notifies a virtio-blk queue while core 0 only
    /// counts, and every read of the disk runs on the host's thread. Red
    /// without `host_slots` in `Board::service_virtio_on`: core 1's thread
    /// serviced it (in the page, a 3D batch in a core Worker, which has no
    /// WebGL).
    #[test]
    fn a_host_slot_is_serviced_on_core_0s_thread() {
        use super::super::tests::{DATA, USED, blk_machine_backend, test_disk};
        use std::sync::Mutex;
        use std::thread::ThreadId;
        use vetro_platform::virtio::{BlockBackend, BlockError, MemBackend};

        /// The disk, noting the thread of every read.
        struct Probe {
            disk: MemBackend,
            threads: Arc<Mutex<Vec<ThreadId>>>,
        }
        impl BlockBackend for Probe {
            fn size(&self) -> u64 {
                self.disk.size()
            }
            fn read_sectors(&mut self, sector: u64, buf: &mut [u8]) -> Result<(), BlockError> {
                self.threads.lock().unwrap().push(std::thread::current().id());
                self.disk.read_sectors(sector, buf)
            }
            fn write_sectors(&mut self, sector: u64, data: &[u8]) -> Result<(), BlockError> {
                self.disk.write_sectors(sector, data)
            }
            fn flush(&mut self) -> Result<(), BlockError> {
                Ok(())
            }
        }

        let threads = Arc::new(Mutex::new(Vec::new()));
        let (mut m, slot) =
            blk_machine_backend(Box::new(Probe { disk: test_disk(), threads: threads.clone() }), 2);
        m.board.borrow_mut().host_slots = 1 << slot;
        // Core 1 runs the notification (`str w1, [x0]`, then counts); core 0
        // starts past it and only counts.
        let notify = m.cpu.x[0];
        {
            let smp = m.smp.as_mut().expect("two cores");
            let v = &mut smp.vcpus[1];
            v.on = true;
            v.cpu.pc = m.cpu.pc;
            v.cpu.x[0] = notify;
        }
        m.cpu.pc += 4;
        let read = |m: &Machine, pa: u64, n: usize| {
            let mut v = vec![0u8; n];
            assert!(m.board.borrow().ram.read(pa, &mut v));
            v
        };
        let cores = m.start_parallel().expect("parallel");
        let host = std::thread::current().id();
        let used = std::thread::scope(|s| {
            let handles: Vec<_> = cores
                .into_iter()
                .map(|mut c| {
                    s.spawn(move || {
                        c.set_jit(None);
                        while !c.stopped() {
                            let _ = c.run(1 << 12);
                        }
                        c
                    })
                })
                .collect();
            let mut used = read(&m, USED + 2, 2);
            for _ in 0..2000 {
                let _ = m.run(1 << 12);
                used = read(&m, USED + 2, 2);
                if used == [1, 0] {
                    break;
                }
            }
            assert!(m.is_parallel(), "the cores stay in parallel");
            m.request_stop();
            let cores: Vec<Core> = handles.into_iter().map(|h| h.join().expect("core thread")).collect();
            m.stop_parallel(cores);
            used
        });
        assert_eq!(used, [1, 0], "one response in the used ring");
        let threads = threads.lock().unwrap().clone();
        assert!(!threads.is_empty(), "the disk was read");
        assert!(
            threads.iter().all(|&t| t == host),
            "every read on the host's thread: {threads:?} (host {host:?})"
        );
        let expected: Vec<u8> = (512..516u32).map(|i| (i * 7 + 1) as u8).collect();
        assert_eq!(read(&m, DATA, 4), expected, "sector 1 of the disk");
    }

    /// Time skipped while every core waits counts as WFI skip in
    /// `perf.wfi_steps`, as with the cores in turns (otherwise the
    /// measurements report idle time as executed instructions). Core 0 arms
    /// its timer and waits in WFI; core 1 stays off.
    #[test]
    fn idle_jumps_count_as_wfi_steps() {
        let cfg = crate::MachineConfig { ram_size: 1 << 20, cpus: 2, ..crate::MachineConfig::default() };
        let mut m = Machine::with_devices(&cfg, &crate::Devices::none());
        // From tools/a64asm.sh.
        let code: [u32; 6] = [
            0xd2820000, // mov x0, #0x1000
            0xd51be200, // msr CNTP_TVAL_EL0, x0
            0xd2800020, // mov x0, #0x1
            0xd51be220, // msr CNTP_CTL_EL0, x0
            0xd503207f, // wfi
            0x17ffffff, // b .-4
        ];
        {
            let b = m.board.borrow_mut();
            for (i, c) in code.iter().enumerate() {
                assert!(b.ram.write(vetro_platform::map::RAM_BASE + 4 * i as u64, &c.to_le_bytes()));
            }
        }
        m.cpu.pc = vetro_platform::map::RAM_BASE;
        let cores = m.start_parallel().expect("parallel");
        std::thread::scope(|s| {
            let handles: Vec<_> = cores
                .into_iter()
                .map(|mut c| {
                    s.spawn(move || {
                        c.set_jit(None);
                        while !c.stopped() {
                            let _ = c.run(1 << 16);
                        }
                        c
                    })
                })
                .collect();
            for _ in 0..4 {
                let _ = m.run(1 << 16);
            }
            m.request_stop();
            let cores: Vec<Core> = handles.into_iter().map(|h| h.join().expect("core thread")).collect();
            m.stop_parallel(cores);
        });
        // The deadline: 4096 ticks of the counter, two cores' clock steps each.
        let jump = steps_for(4096) * 2;
        assert!(m.perf.wfi_steps >= jump / 2, "wfi_steps {} (jump of about {jump})", m.perf.wfi_steps);
        assert!(m.perf.wfi_steps <= m.steps, "wfi_steps {} > clock {}", m.perf.wfi_steps, m.steps);
    }

    /// Interpreter steps reach the shared clock lazily: a stretch of plain
    /// instructions leaves the clock alone (every core used to add to it on
    /// every interpreted instruction, writing the cache line all the cores
    /// read: two cores ran slower than one), and a counter read adds them at
    /// once, so the value read is the clock including this core's steps.
    /// Red without `Env::lazy` and `LAZY_FLUSH`: the clock moves on every
    /// NOP.
    #[test]
    fn interpreter_steps_reach_the_clock_lazily() {
        let cfg = crate::MachineConfig { ram_size: 1 << 20, cpus: 2, ..crate::MachineConfig::default() };
        let mut m = Machine::with_devices(&cfg, &crate::Devices::none());
        // From tools/a64asm.sh: 100 x nop, mrs x0, CNTVCT_EL0, b .
        let mut code = vec![0xd503201fu32; 100];
        code.extend([0xd53be040, 0x14000000]);
        {
            let b = m.board.borrow_mut();
            for (i, c) in code.iter().enumerate() {
                assert!(b.ram.write(vetro_platform::map::RAM_BASE + 4 * i as u64, &c.to_le_bytes()));
            }
        }
        m.cpu.pc = vetro_platform::map::RAM_BASE;
        let others = m.start_parallel().expect("parallel");
        let board = m.board.clone();
        let cores = &board.cores;
        let mut core0 = m.par.take().expect("core 0");
        core0.jit = None;
        let start = cores.clock.load(Ordering::SeqCst);
        let (done, _) = core0.stretch(&board, 100);
        assert_eq!(done, 100);
        assert_eq!(cores.clock.load(Ordering::SeqCst), start, "100 NOPs: the clock is not written");
        assert_eq!(core0.pending, 100);
        let (done, _) = core0.stretch(&board, 1);
        assert_eq!(done, 1);
        let clock = cores.clock.load(Ordering::SeqCst);
        assert_eq!(clock, start + 100, "the counter read adds the steps before it");
        let cntvoff = board.borrow().virt.timers[0].cntvoff;
        assert_eq!(core0.cpu.x[0], counter(clock / core0.n) - cntvoff, "CNTVCT of the clock with them");
        // Time flows at the pace of the running cores (ADR 0042, amended
        // 2026-12-03): core 1 is off, so core 0's 101 steps count for both
        // cores, as on a one-core machine. Red without the share in `flush`:
        // the clock was start + 101, guest time at half the pace.
        let clock = core0.flush(cores);
        assert_eq!(clock, start + 2 * 101, "one running core of two: its steps count twice");
        m.par = Some(core0);
        m.request_stop();
        m.stop_parallel(others);
    }

    /// The two-core probe of `smp.rs` with the cores on two host threads:
    /// the same results (every exclusive increment, CPU_ON, the SGI).
    #[test]
    fn two_cores_in_parallel_meet() {
        for _ in 0..20 {
            let mut m = machine(2);
            assert_eq!(run_parallel(&mut m), Stop::PowerOff);
            assert!(!m.is_parallel());
            assert_eq!(word(&m, 0x800), 40_000, "every exclusive increment of both cores");
            assert_eq!(word(&m, 0x808), 1, "flag from core 1");
            assert_eq!(word(&m, 0x810) as i64, 0, "CPU_ON: SUCCESS");
            assert_eq!(word(&m, 0x818) as i64, -4, "CPU_ON again: ALREADY_ON");
            assert_eq!(word(&m, 0x820), 0, "AFFINITY_INFO: ON");
            assert_eq!(word(&m, 0x828), 1, "SGI 1 from core 1");
            assert_eq!(word(&m, 0x840), 0x1234, "x0 = context of CPU_ON");
            assert_eq!(word(&m, 0x848), 0x8000_0001, "MPIDR_EL1 of core 1");
            // Back in turns, the machine goes on deterministically.
            let _ = to_power_off;
        }
    }

    /// CPU hotplug with the cores in parallel (ADR 0074, proposed): core 1
    /// powers itself off, core 0 times a loop meanwhile and starts it again.
    /// The parked core costs no guest time (the loop takes the one-core
    /// time, give or take core 1's few instructions), CPU_ON works again
    /// after CPU_OFF, and back in turns guest time is shared by the cores
    /// that are on.
    #[test]
    fn cpu_off_then_on_in_parallel() {
        let mut one = with_code(1, &PACE);
        to_power_off(&mut one, 1 << 20);
        let ticks = word(&one, 0x900);
        for _ in 0..10 {
            let mut m = with_code(2, &HOTPLUG);
            assert_eq!(run_parallel(&mut m), Stop::PowerOff);
            assert_eq!(word(&m, 0x910) as i64, 0, "CPU_ON: SUCCESS");
            assert_eq!(word(&m, 0x918) as i64, 0, "CPU_ON again after CPU_OFF: SUCCESS");
            let t = word(&m, 0x900);
            assert!(t.abs_diff(ticks) < ticks / 50, "{t} ticks against {ticks} with one core");
            assert_eq!(u64::from(m.time_cores()), (0..2).filter(|&i| m.cpu_on(i)).count().max(1) as u64);
        }
    }
}
