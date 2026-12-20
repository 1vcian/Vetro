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

/// Most steps a core keeps out of the shared clock or without their share of
/// the waiting cores' time: interpreter steps not yet added, and steps the
/// JIT's regions or a timer access added one for one ([`ParCore::flush`]).
/// Any timer or GIC access adds the pending ones at once.
const LAZY_FLUSH: u64 = 256;

/// Longest a core waits in WFI on the host's own thread (core 0) before
/// returning to the host, which must keep handling its inputs: this many
/// sleeps of [`MAIN_NAP`] (no clock is needed, which wasm32 lacks).
const MAIN_WAIT: Duration = Duration::from_millis(4);
const MAIN_NAP: Duration = Duration::from_millis(1);

/// A change of the clock's rate with the cores in parallel (ADR 0103):
/// how long a paused core sleeps before it looks at the pause again, how
/// many times core 0 looks before it sleeps, and how many of its
/// [`MAIN_NAP`]s it waits for the cores to pause before it gives up. A
/// pause takes microseconds to a few milliseconds (a core stops at its next
/// block); one blocked longer (a long compilation, a page fetched by a lazy
/// restore) refuses the change after about 50 ms rather than holding core 0's
/// thread, and the page tries again a window later.
const PAUSE_NAP: Duration = Duration::from_millis(1);
const PAUSE_SPINS: u32 = 1 << 12;
const PAUSE_NAPS: u32 = 50;

/// Publishes a core's JIT code flag in the RAM's list of that core
/// (consumer `i`, ADR 0093).
fn code_sink(ram: &Arc<crate::board::Ram>, i: usize) -> vetro_jit::CodeSink {
    let ram = ram.clone();
    Arc::new(move |addr| ram.set_code_flag(i, addr))
}

/// One core's execution state while the cores run in parallel.
pub(crate) struct ParCore {
    pub idx: usize,
    pub cpu: Cpu,
    pub mmu: Mmu,
    pub jit: Option<Box<dyn SysJitDyn>>,
    pub interp: Next,
    pub wfi_pending: bool,
    /// Core 0 waiting in WFI is out at the host (`Wait::Later`, `Wait::Idle`)
    /// and still counts as waiting: in `Cores::idle` (for the clock's share
    /// and the all-idle jump) with its `wait_until`.
    parked: bool,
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
    /// The clock's divisor (cores × guest CPU speed): CNTPCT is the
    /// counter of `clock / n`. Reloaded from [`Cores::rate`] after a pause
    /// and when the core's thread enters [`Core::run`] (ADR 0103).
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
            parked: false,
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
        // The regions' one-for-one additions may have reached a waiting
        // core's deadline too.
        if d + u > 0 && cores.idle.load(Ordering::SeqCst) > 0 {
            wake_due(cores, c);
        }
        c
    }

    /// Flushes once the steps kept out of the clock or out of its share reach
    /// [`LAZY_FLUSH`].
    fn flush_due(&mut self, cores: &Cores) {
        if self.pending + self.unscaled >= LAZY_FLUSH {
            self.flush(cores);
        }
    }

    /// A change of the clock's rate (ADR 0103): this core's steps reach
    /// the clock, it waits until core 0 lowers the pause, then takes the new
    /// rate. Nothing if there is no pause.
    fn pause_here(&mut self, cores: &Cores) {
        if !cores.pause.load(Ordering::SeqCst) {
            return;
        }
        self.flush(cores);
        let slot = &cores.slots[self.idx];
        slot.paused.store(true, Ordering::SeqCst);
        while cores.pause.load(Ordering::SeqCst) {
            let g = crate::board::lock_slot(&slot.sleep);
            if cores.pause.load(Ordering::SeqCst) {
                let _ = slot.wake.wait_timeout(g, PAUSE_NAP);
            }
        }
        self.n = cores.rate.load(Ordering::SeqCst);
        slot.paused.store(false, Ordering::SeqCst);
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
            // Core 0 may be changing the clock's rate meanwhile (ADR 0103).
            self.pause_here(cores);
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
            limit = limit.min(core_steps(&cell.cores, at - now));
        }
        Some(limit)
    }

    /// Runs up to `left` instructions (one stretch).
    fn stretch(&mut self, cell: &BoardCell, left: u64) -> (u64, Event) {
        let cores = &*cell.cores;
        let slot = &cores.slots[self.idx];
        // The socket tap (ADR 0092): read once per stretch.
        let tapped = cell.tap.on();
        let mut done = 0u64;
        while done < left {
            if slot.kick_seen()
                || slot.has_requests()
                || cores.stop.load(Ordering::SeqCst)
                || cores.pause.load(Ordering::SeqCst)
                || cores.halt.load(Ordering::SeqCst) != 0
            {
                // Requests, an interrupt, a stop or a pause: back to the loop.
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
                self.flush_due(cores);
                if !self.waits.is_empty() {
                    self.wait_acks(cores);
                }
                if r.steps > 0 {
                    continue;
                }
            }
            // One instruction in the interpreter. Its steps reach the shared
            // clock only when it reads a timer or GIC register (`Env::lazy`),
            // or after `LAZY_FLUSH` steps: an atomic add on every instruction
            // made every core write the one cache line all of them read, and
            // two cores ran slower than one.
            self.flush_due(cores);
            let old_pc = self.cpu.pc;
            let old_el = self.cpu.sys.el;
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
            if tapped && old_el != self.cpu.sys.el {
                let clock = cores.clock.load(Ordering::Relaxed) + self.pending;
                cell.tap.after(old_el, &ev, &self.cpu, cell.ram(), clock);
            }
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
    ///
    /// Core 0 that goes back to the host still waiting (`Later`, `Idle`)
    /// stays counted as waiting ([`ParCore::parked`]): otherwise it counted
    /// as running for the clock's share all the time the host spent outside
    /// `run`, and a busy core's steps went one for one.
    fn wait(&mut self, cell: &BoardCell, main: bool) -> Wait {
        let cores = &*cell.cores;
        let slot = &cores.slots[self.idx];
        // The kick count before looking at the line: a kick from here on
        // (an interrupt raised meanwhile) ends the wait.
        let mut seen = slot.kick.load(Ordering::SeqCst);
        self.sync(cell);
        if self.irq(cell) {
            self.unpark(cores);
            return Wait::Woken;
        }
        let horizon = cores.horizon.load(Ordering::SeqCst);
        let mut target = self.deadline(cores).map_or(u64::MAX, |d| steps_for(d).saturating_mul(self.n));
        if main {
            // Core 0 returns to the host at the end of its quantum.
            target = target.min(horizon);
        }
        slot.wait_until.store(target, Ordering::SeqCst);
        let idle = if core::mem::take(&mut self.parked) {
            cores.idle.load(Ordering::SeqCst)
        } else {
            cores.idle.fetch_add(1, Ordering::SeqCst) + 1
        };
        if main && cores.net_deadline.load(Ordering::SeqCst) <= cores.clock.load(Ordering::SeqCst) {
            // The network stack is due: core 0's caller polls it first.
            self.parked = true;
            return Wait::Later;
        }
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
                    if !main && cores.pause.load(Ordering::SeqCst) {
                        // A change of the clock's rate (ADR 0103; core 0
                        // raises the pause before its kick): the core stays
                        // in WFI through it, no spurious wake-up, and then
                        // computes its wake-up again in the new rate. What
                        // else happened meanwhile (a line, a request, a
                        // stop) is looked at on the next turn.
                        self.pause_here(cores);
                        seen = slot.kick.load(Ordering::SeqCst);
                        target =
                            self.deadline(cores).map_or(u64::MAX, |d| steps_for(d).saturating_mul(self.n));
                        slot.wait_until.store(target, Ordering::SeqCst);
                        continue;
                    }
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
        if main && !matches!(out, Wait::Woken) {
            self.parked = true;
        } else {
            slot.wait_until.store(0, Ordering::SeqCst);
            cores.idle.fetch_sub(1, Ordering::SeqCst);
        }
        out
    }

    /// A core other than 0 that reached the horizon waits until the host
    /// moves it ([`Cores::set_horizon`]), for a kick (requests, interrupts),
    /// a stop, or 20 ms (the caller looks again). Its steps reach the clock
    /// first. It does not count as waiting in WFI: the time jumps of
    /// [`ParCore::wait`] stop at the horizon anyway.
    fn hold(&mut self, cores: &Cores, h: u64) {
        self.flush(cores);
        let slot = &cores.slots[self.idx];
        let seen = slot.kick.load(Ordering::SeqCst);
        slot.held.store(true, Ordering::SeqCst);
        {
            let g = crate::board::lock_slot(&slot.sleep);
            if cores.horizon.load(Ordering::SeqCst) == h
                && slot.kick.load(Ordering::SeqCst) == seen
                && !slot.has_requests()
                && !cores.stop.load(Ordering::SeqCst)
                && cores.halt.load(Ordering::SeqCst) == 0
            {
                let _ = slot.wake.wait_timeout(g, Duration::from_millis(20));
            }
        }
        slot.held.store(false, Ordering::SeqCst);
    }

    /// Core 0 no longer counts as waiting ([`ParCore::parked`]).
    fn unpark(&mut self, cores: &Cores) {
        if core::mem::take(&mut self.parked) {
            cores.slots[self.idx].wait_until.store(0, Ordering::SeqCst);
            cores.idle.fetch_sub(1, Ordering::SeqCst);
        }
    }

    /// Runs up to `budget` instructions: what both [`Machine::run`] (core 0)
    /// and [`Core::run`] do.
    fn run(&mut self, cell: &BoardCell, budget: u64, main: bool) -> Stop {
        let cores = &*cell.cores;
        let slot = &cores.slots[self.idx];
        let mut left = budget;
        loop {
            // A change of the clock's rate (ADR 0103): never with core 0,
            // which is the one making it.
            if !main {
                self.pause_here(cores);
            }
            match cores.halt.load(Ordering::SeqCst) {
                0 => {}
                how => {
                    // Its last steps reach the clock (the host reads it).
                    self.flush(cores);
                    return if how == 1 { Stop::PowerOff } else { Stop::Reset };
                }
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
                // other cores go on up to the horizon; they cannot jump time
                // while core 0 is out, since it does not count as idle (not
                // even in WFI).
                self.flush(cores);
                self.unpark(cores);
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
            let (c, h) =
                (cores.clock.load(Ordering::SeqCst) + self.pending, cores.horizon.load(Ordering::SeqCst));
            if !main && c >= h {
                // The host's quantum is over: this core waits for the next
                // one, as in turns. Running on, the other cores pushed guest
                // time ahead of the host without bound while core 0 waited
                // for the real clock to catch up (the page's real time), and
                // core 0, out of the guest all that time, held up every core
                // that needed it (a TLBI acknowledgement, an IPI): the phone
                // froze for minutes during an app install.
                // Back to its thread's caller after the wait (its Worker
                // returns to its event loop now and then).
                self.hold(cores, h);
                return Stop::Budget;
            }
            // The quantum is a stretch of the clock: in this core's steps,
            // its share of it.
            n = n.min(core_steps(cores, h.saturating_sub(c)).max(1));
            let (done, ev) = self.stretch(cell, n);
            left -= done.min(left);
            match ev {
                Event::Budget => {}
                Event::Wfi => self.wfi_pending = true,
                Event::Off => {
                    // Its steps with the share of the cores waiting while it ran.
                    self.flush(cores);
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

/// The machine's cores and how many of them run (on and not waiting in
/// WFI, at least one): the clock's share factor ([`ParCore::flush`]).
fn share(cores: &Cores) -> (u64, u64) {
    let n = cores.slots.len() as u64;
    let on = cores.slots.iter().filter(|s| s.on.load(Ordering::Relaxed)).count() as u64;
    let running = on.saturating_sub(cores.idle.load(Ordering::Relaxed) as u64).clamp(1, n);
    (n, running)
}

/// Steps of a running core that move the clock by about `dist` (at least
/// that much): each adds `cores / running` to it ([`ParCore::flush`]).
/// Saturating: `dist` may come from a deadline the guest set anywhere.
fn core_steps(cores: &Cores, dist: u64) -> u64 {
    let (n, running) = share(cores);
    let s = (u128::from(dist) * u128::from(running)).div_ceil(u128::from(n));
    u64::try_from(s).unwrap_or(u64::MAX)
}

/// Wakes the waiting cores whose deadline the clock `c` reached.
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
            j.set_code_sink(Some(code_sink(self.board.ram_arc(), self.core.idx)));
            j
        });
    }

    /// The counters of the core's JIT, if it has one.
    pub fn jit_stats(&self) -> Option<vetro_jit::SysJitStats> {
        self.core.jit.as_ref().map(|j| j.stats())
    }

    /// Drops the JIT on the core's thread, before the core is handed back
    /// ([`Machine::stop_parallel`]).
    pub fn drop_jit(&mut self) {
        self.board.cores.slots[self.core.idx].limit.store(0, Ordering::SeqCst);
        if let Some(j) = self.core.jit.as_mut() {
            j.set_code_sink(None);
        }
        self.core.jit = None;
    }

    /// Runs up to `budget` instructions of this core (fewer if it waits, the
    /// host asks the cores to stop or the machine stops).
    pub fn run(&mut self, budget: u64) -> Stop {
        let board = self.board.clone();
        let cores = &board.cores;
        let slot = &cores.slots[self.core.idx];
        // Inside, then the pause (ADR 0103): core 0 raises the pause, then
        // looks at `inside`; so a core it saw outside sees the pause here,
        // and one that saw no pause here is waited for.
        slot.inside.store(true, Ordering::SeqCst);
        self.core.pause_here(cores);
        self.core.n = cores.rate.load(Ordering::SeqCst);
        let stop = self.core.run(&board, budget, false);
        slot.inside.store(false, Ordering::SeqCst);
        stop
    }

    /// True once the host asked the cores to stop ([`Machine::request_stop`]):
    /// the thread then hands the core back.
    pub fn stopped(&self) -> bool {
        let c = &self.board.cores;
        c.stop.load(Ordering::SeqCst) || c.halt.load(Ordering::SeqCst) != 0
    }

    /// Its host thread is dying (in the page: its Worker trapped or threw
    /// after `ready`): the core is lost, and the cores are asked to stop, so
    /// that no core waits for it (a broadcast TLBI, the all-idle jump) and
    /// core 0's host hears it ([`Machine::lost_core`]). Atomics only: callable
    /// right after a trap, whatever the core was doing.
    pub fn fail(&self) {
        let cores = &self.board.cores;
        let _ = cores.lost.compare_exchange(0, self.core.idx, Ordering::SeqCst, Ordering::SeqCst);
        cores.stop.store(true, Ordering::SeqCst);
        for i in 0..cores.slots.len() {
            cores.kick(i);
        }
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
        cores.rate.store(rate, Ordering::SeqCst);
        cores.pause.store(false, Ordering::SeqCst);
        cores.idle.store(0, Ordering::SeqCst);
        cores.stop.store(false, Ordering::SeqCst);
        cores.halt.store(0, Ordering::SeqCst);
        cores.host_due.store(false, Ordering::SeqCst);
        cores.lost.store(0, Ordering::SeqCst);
        for (i, s) in cores.slots.iter().enumerate() {
            s.on.store(smp.vcpus[i].on, Ordering::SeqCst);
            *crate::board::lock_slot(&s.start) = None;
            s.wait_until.store(0, Ordering::SeqCst);
            s.inside.store(false, Ordering::SeqCst);
            s.paused.store(false, Ordering::SeqCst);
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
            j.set_code_sink(Some(code_sink(self.board.ram_arc(), 0)));
            j
        });
        self.par = Some(Box::new(core0));
        Ok(others)
    }

    /// The first core whose thread died while the cores ran in parallel
    /// ([`Core::fail`]), if any: the machine cannot go on (that core stopped
    /// at an unknown point, possibly holding shared state).
    pub fn lost_core(&self) -> Option<usize> {
        let i = self.board.cores.lost.load(Ordering::SeqCst);
        (i != 0).then_some(i)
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
        let Some(mut core0) = self.par.take() else { return };
        let board = self.board.clone();
        let cores = &board.cores;
        core0.unpark(cores);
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
            j.set_code_sink(None);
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
        for mut c in others {
            let i = c.core.idx;
            cores.slots[i].limit.store(0, Ordering::SeqCst);
            if let Some(j) = c.core.jit.take() {
                // Its thread died before dropping it (`Core::fail`): the JIT
                // belongs to that thread's engine (in the page, a JS engine
                // whose module indices mean other modules here). Leaked.
                core::mem::forget(j);
            }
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
        cores.set_horizon(end);
        loop {
            // The network stack (core 0's duty) and the devices it feeds.
            let clock = cores.clock.load(Ordering::SeqCst);
            self.steps = self.steps_of(clock);
            self.par_sync(counter(clock / self.rate()));
            let mut core0 = self.par.take().expect("parallel");
            // The network and sound deadlines are on the clock: in core 0's
            // steps, its share of the earliest distance.
            let next_deadline = match (self.net_deadline, self.snd_deadline) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (a, b) => a.or(b),
            };
            let step = match next_deadline {
                Some(d) => left.min(
                    core_steps(cores, steps_for(d).saturating_mul(self.rate()).saturating_sub(clock)).max(1),
                ),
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
        let snd_due = self.snd_deadline.is_some_and(|d| now >= d);
        let touched = core::mem::take(&mut b.serviced);
        if let Some(slot) = self.slots.snd
            && (snd_due || b.virtio_dirty || touched)
        {
            let now_ns = Self::ns_at_cnt(now);
            if let Some(snd) =
                b.virt.virtio_mut(slot).and_then(|t| t.device_as_mut::<vetro_platform::virtio::VirtioSnd>())
            {
                snd.set_now_ns(now_ns);
            }
            if snd_due {
                b.virtio_dirty = true;
            }
        }
        let mut serviced = false;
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
            serviced = b.virtio_dirty;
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
            serviced = true;
            b.service_virtio();
        }
        if let Some(slot) = self.slots.snd
            && (snd_due || serviced || touched)
        {
            let next_ns = b
                .virt
                .virtio(slot)
                .and_then(|t| t.device_as::<vetro_platform::virtio::VirtioSnd>())
                .and_then(|d| d.next_deadline_ns());
            self.snd_deadline = next_ns.map(|ns| Self::cnt_at_ns(ns).max(now + 1));
        }
        b.update_irqs();
        b.cores.net_deadline.store(self.par_net_deadline(), Ordering::SeqCst);
    }

    /// The clock value of the network's or the sound's next deadline
    /// (`u64::MAX` none), for the all-idle jump ([`Cores::net_deadline`]).
    fn par_net_deadline(&self) -> u64 {
        let next_deadline = match (self.net_deadline, self.snd_deadline) {
            (Some(a), Some(c)) => Some(a.min(c)),
            (a, c) => a.or(c),
        };
        next_deadline.map_or(u64::MAX, |d| steps_for(d).saturating_mul(self.rate()))
    }

    /// Changes the guest CPU speed with the cores in parallel (ADR 0103),
    /// on core 0's thread between two of its runs: the other cores pause
    /// (their steps in the clock), the shared clock is re-based as
    /// [`GuestClock::set_speed`] does in turns (the counter goes on from its
    /// value), what is kept as clock values is converted, and the cores go
    /// on with the new rate. False, and nothing changed, if a core does not
    /// pause in time (its thread stuck or dead) or the machine stops.
    ///
    /// [`GuestClock::set_speed`]: super::GuestClock::set_speed
    pub(super) fn set_speed_parallel(&mut self, speed: u64) -> bool {
        let board = self.board.clone();
        let cores = &board.cores;
        let gone = || {
            cores.lost.load(Ordering::SeqCst) != 0
                || cores.halt.load(Ordering::SeqCst) != 0
                || cores.stop.load(Ordering::SeqCst)
        };
        if gone() {
            return false;
        }
        // Raised before looking at `inside` (see `Core::run`).
        cores.pause.store(true, Ordering::SeqCst);
        for i in 1..cores.slots.len() {
            cores.kick(i);
        }
        let mut looks = 0u32;
        let ready = loop {
            if cores.slots[1..]
                .iter()
                .all(|s| s.paused.load(Ordering::SeqCst) || !s.inside.load(Ordering::SeqCst))
            {
                break true;
            }
            if gone() || looks >= PAUSE_SPINS + PAUSE_NAPS {
                break false;
            }
            looks += 1;
            if looks < PAUSE_SPINS {
                core::hint::spin_loop();
            } else {
                let slot = &cores.slots[0];
                let g = crate::board::lock_slot(&slot.sleep);
                let _ = slot.wake.wait_timeout(g, MAIN_NAP);
            }
        };
        if ready {
            // Core 0's own steps first (it is out of `run`: normally none).
            if let Some(core0) = self.par.as_mut() {
                core0.flush(cores);
            }
            let clock = cores.clock.load(Ordering::SeqCst);
            self.steps = self.steps_of(clock);
            let mut c = self.guest_clock();
            c.set_speed(self.steps, speed);
            (self.speed, self.bias) = (c.speed, c.bias);
            let (clock, rate) = (self.clock(), self.rate());
            cores.clock.store(clock, Ordering::SeqCst);
            // No core runs past the clock until core 0's next quantum.
            cores.horizon.store(clock, Ordering::SeqCst);
            cores.net_deadline.store(self.par_net_deadline(), Ordering::SeqCst);
            // Every core waiting in WFI: its wake-up (a clock value) in the new
            // rate, here while all are paused, so that no all-idle jump after
            // the pause can use one in the old rate (when the speed goes down,
            // the old value is past the core's real deadline). Core 0's is at
            // most the horizon (`ParCore::wait`). Each core computes the same
            // again when it leaves its pause.
            for (i, s) in cores.slots.iter().enumerate() {
                if s.wait_until.load(Ordering::SeqCst) == 0 {
                    continue;
                }
                let d = s.deadline.load(Ordering::SeqCst);
                let at = if d == u64::MAX { u64::MAX } else { steps_for(d).saturating_mul(rate) };
                s.wait_until.store(if i == 0 { at.min(clock) } else { at }, Ordering::SeqCst);
            }
            if let Some(core0) = self.par.as_mut() {
                core0.n = rate;
            }
            cores.rate.store(rate, Ordering::SeqCst);
        }
        cores.pause.store(false, Ordering::SeqCst);
        cores.wake_all();
        ready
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
    /// ADR 0109: with the cores in parallel, core 0's state moves into
    /// `par` and `Machine::cpu` is left empty; the introspection (the memory
    /// scanner's freezer between two slices, the TLS search) must read core
    /// 0's registers from where they are, or it finds no kernel. Red before:
    /// the guest view showed TTBR1 and VBAR as zero while in parallel.
    #[test]
    fn the_guest_view_reads_core_0_while_in_parallel() {
        let cfg = crate::MachineConfig { ram_size: 1 << 20, cpus: 2, ..crate::MachineConfig::default() };
        let mut m = Machine::with_devices(&cfg, &crate::Devices::none());
        m.cpu.sys.ttbr1_el1 = 0x4123_4000;
        m.cpu.sys.vbar_el1 = 0xffff_8000_8001_0800;
        let others = m.start_parallel().expect("parallel");
        assert_eq!(m.cpu.sys.ttbr1_el1, 0, "core 0's state has moved out of `cpu`");
        for regs in [m.with_guest(|g| g.cpu_regs()), m.with_guest_unlocked(|g| g.cpu_regs())] {
            assert_eq!(regs.ttbr1, 0x4123_4000);
            assert_eq!(regs.vbar, 0xffff_8000_8001_0800);
        }
        m.stop_parallel(others);
        assert_eq!(m.with_guest(|g| g.cpu_regs()).ttbr1, 0x4123_4000, "and back after");
    }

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

    /// A JIT whose regions read the counter all the time: they add every
    /// step to the shared clock one for one (`SysRun::flushed`).
    struct CounterJit {
        shared: usize,
    }

    impl SysJitDyn for CounterJit {
        fn run(
            &mut self,
            _cpu: &mut Cpu,
            _mmu: &mut Mmu,
            _phys: &mut dyn vetro_jit::SysPhys,
            budget: u64,
        ) -> vetro_jit::SysRun {
            // SAFETY: the address of the shared clock (`ParCore::stretch`).
            let c = unsafe { &*(self.shared as *const core::sync::atomic::AtomicU64) };
            c.fetch_add(budget, Ordering::SeqCst);
            vetro_jit::SysRun { steps: budget, next: Next::Jit, flushed: budget }
        }
        fn stats(&self) -> vetro_jit::SysJitStats {
            Default::default()
        }
        fn set_time(&mut self, c: vetro_jit::Clock) {
            self.shared = c.shared;
        }
        fn set_stops(&mut self, _s: &[u64]) {}
        fn set_yields(&mut self, _on: bool) {}
    }

    /// A machine of `cpus` cores with `code` at the start of RAM, core 0 there.
    fn machine_with(cpus: u32, code: &[u32]) -> Machine {
        let cfg = crate::MachineConfig { ram_size: 1 << 20, cpus, ..crate::MachineConfig::default() };
        let mut m = Machine::with_devices(&cfg, &crate::Devices::none());
        {
            let b = m.board.borrow_mut();
            for (i, c) in code.iter().enumerate() {
                assert!(b.ram.write(vetro_platform::map::RAM_BASE + 4 * i as u64, &c.to_le_bytes()));
            }
        }
        m.cpu.pc = vetro_platform::map::RAM_BASE;
        m
    }

    /// Steps the JIT's regions added to the clock one for one get the share
    /// of the waiting cores within a bounded number of steps, as the
    /// interpreter's do: with one running core of two, a stretch of a
    /// clock-reading loop in the JIT moves the clock twice its steps. Red
    /// when only `pending` counted towards a flush: the clock moved one for
    /// one until the core's whole run ended, then jumped.
    #[test]
    fn jit_counter_reads_get_the_waiting_cores_share() {
        let mut m = machine_with(2, &[0x14000000]); // b .
        let others = m.start_parallel().expect("parallel");
        let board = m.board.clone();
        let cores = &board.cores;
        let mut core0 = m.par.take().expect("core 0");
        core0.jit = Some(Box::new(CounterJit { shared: 0 }));
        let start = cores.clock.load(Ordering::SeqCst);
        let (done, _) = core0.stretch(&board, SLICE);
        let clock = cores.clock.load(Ordering::SeqCst);
        let left = core0.pending + core0.unscaled;
        m.par = Some(core0);
        m.request_stop();
        m.stop_parallel(others);
        assert_eq!(done, SLICE);
        assert!(left < LAZY_FLUSH, "{left} steps not yet shared");
        assert_eq!(clock - start, 2 * (done - left), "one running core of two: its steps count twice");
    }

    /// Core 0 waiting in WFI is idle for the clock's share also while it is
    /// out at the host (`Wait::Later`: every few milliseconds, at the end of
    /// its quantum, for the network or a device): a busy core 1 then counts
    /// for both. Back from the WFI it runs again. Red when `wait` gave the
    /// idle count back on `Later`: core 0 counted as running all the time the
    /// page spent outside `run`, and core 1's steps one for one.
    #[test]
    fn core_0_waiting_at_the_host_is_idle() {
        // From tools/a64asm.sh: wfi, b .-4
        let mut m = machine_with(2, &[0xd503207f, 0x17ffffff]);
        let others = m.start_parallel().expect("parallel");
        let board = m.board.clone();
        let cores = &board.cores;
        // Core 1 counts as running (on, not waiting).
        cores.slots[1].on.store(true, Ordering::SeqCst);
        let stop = m.run(2);
        let wfi = m.par.as_ref().unwrap().wfi_pending;
        let out = share(cores);
        cores.slots[1].on.store(false, Ordering::SeqCst);
        m.request_stop();
        m.stop_parallel(others);
        let after = cores.idle.load(Ordering::SeqCst);
        assert_eq!(stop, Stop::Budget);
        assert!(wfi, "core 0 waits in WFI");
        assert_eq!(out, (2, 1), "core 0 at the host in WFI: only core 1 runs");
        assert_eq!(after, 0, "back in turns, no core counts as waiting");
    }

    /// Core 0's quantum is a stretch of the clock, and core 0's steps add
    /// to it with the waiting cores' share: with core 1 off, `run(10_000)`
    /// moves the clock by about 10 000, not by 10 000 of core 0's steps
    /// (20 000). Red when the distance to the horizon was used as a count
    /// of core 0's steps.
    #[test]
    fn core_0s_quantum_is_a_stretch_of_the_clock() {
        let mut m = machine_with(2, &[0x14000000]); // b .
        let others = m.start_parallel().expect("parallel");
        let board = m.board.clone();
        let start = board.cores.clock.load(Ordering::SeqCst);
        let _ = m.run(10_000);
        let clock = board.cores.clock.load(Ordering::SeqCst);
        m.request_stop();
        m.stop_parallel(others);
        assert!((10_000..=10_000 + 2).contains(&(clock - start)), "clock +{}", clock - start);
    }

    /// A timer deadline the guest sets near the end of the counter (any
    /// CNTP_CVAL_EL0 is valid) with two running cores: the JIT's budget is
    /// computed without overflowing (red: a panic in debug, a wrapped
    /// budget in release, from `(at - now) * running`).
    #[test]
    fn a_far_timer_deadline_does_not_overflow_the_jit_budget() {
        // From tools/a64asm.sh.
        let code = [
            0xd2e60000, // mov x0, #0x3000000000000000
            0xd51be240, // msr CNTP_CVAL_EL0, x0
            0xd2800020, // mov x0, #0x1
            0xd51be220, // msr CNTP_CTL_EL0, x0
            0x14000000, // b .
        ];
        let mut m = machine_with(2, &code);
        let others = m.start_parallel().expect("parallel");
        let board = m.board.clone();
        let cores = &board.cores;
        cores.slots[1].on.store(true, Ordering::SeqCst); // running = 2
        let mut core0 = m.par.take().expect("core 0");
        // The interpreter arms the timer, then the JIT runs.
        let (done, _) = core0.stretch(&board, 4);
        let deadline = core0.deadline(cores);
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| core0.jit_budget(&board, 1000)));
        cores.slots[1].on.store(false, Ordering::SeqCst);
        m.par = Some(core0);
        m.request_stop();
        m.stop_parallel(others);
        assert_eq!(done, 4);
        assert_eq!(deadline, Some(0x3000_0000_0000_0000), "the guest's deadline");
        assert_eq!(r.ok(), Some(Some(1000)), "the whole budget: the deadline is far");
    }

    /// The steps a core runs before it powers itself off (CPU_OFF of the last
    /// core) or the machine (SYSTEM_OFF) reach the clock, with their share.
    /// Red when the run returned on the halt with up to 255 steps (and their
    /// share) still pending.
    #[test]
    fn steps_before_a_power_off_reach_the_clock() {
        // From tools/a64asm.sh: ten NOPs, then PSCI CPU_OFF or SYSTEM_OFF.
        for (call, what) in
            [([0xd2800040u32, 0xf2b08000], "CPU_OFF"), ([0xd2800100, 0xf2b08000], "SYSTEM_OFF")]
        {
            let mut code = vec![0xd503201f; 10];
            code.extend(call);
            code.push(0xd4000002); // hvc #0
            let mut m = machine_with(2, &code);
            let others = m.start_parallel().expect("parallel");
            let board = m.board.clone();
            let start = board.cores.clock.load(Ordering::SeqCst);
            let stop = m.run(1000);
            let clock = board.cores.clock.load(Ordering::SeqCst);
            m.request_stop();
            m.stop_parallel(others);
            assert_eq!(stop, Stop::PowerOff, "{what}");
            assert_eq!(clock - start, 2 * 13, "{what}: 13 steps of the one running core of two");
        }
    }

    /// A JIT that notes when it is dropped.
    struct DropJit(Arc<core::sync::atomic::AtomicUsize>);

    impl SysJitDyn for DropJit {
        fn run(
            &mut self,
            _cpu: &mut Cpu,
            _mmu: &mut Mmu,
            _phys: &mut dyn vetro_jit::SysPhys,
            _budget: u64,
        ) -> vetro_jit::SysRun {
            vetro_jit::SysRun { steps: 0, next: Next::One, flushed: 0 }
        }
        fn stats(&self) -> vetro_jit::SysJitStats {
            Default::default()
        }
        fn set_stops(&mut self, _s: &[u64]) {}
        fn set_yields(&mut self, _on: bool) {}
    }

    impl Drop for DropJit {
        fn drop(&mut self) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    /// A core whose thread dies (in the page: its Worker traps after
    /// `ready`) marks itself lost: the cores are asked to stop, so no core
    /// waits for it (a broadcast TLBI, a WFI), the host learns which core it
    /// was, and taking the cores back does not drop its JIT on the host's
    /// thread (in the page that freed modules of core 0's JS engine with the
    /// same indices). Red without `Core::fail`, `Machine::lost_core` and
    /// the forgotten JIT in `stop_parallel`.
    #[test]
    fn a_lost_core_stops_the_cores_and_keeps_its_jit() {
        let mut m = machine_with(2, &[0x14000000]); // b .
        let mut others = m.start_parallel().expect("parallel");
        let dropped = Arc::new(core::sync::atomic::AtomicUsize::new(0));
        others[0].set_jit(Some(Box::new(DropJit(dropped.clone()))));
        assert_eq!(m.lost_core(), None);
        // Its thread dies without `drop_jit`.
        others[0].fail();
        let lost = m.lost_core();
        let stopped = others[0].stopped();
        let stop = m.run(1000);
        m.stop_parallel(others);
        assert_eq!(lost, Some(1));
        assert!(stopped, "the cores are asked to stop");
        assert_eq!(stop, Stop::Budget);
        assert_eq!(dropped.load(Ordering::SeqCst), 0, "a JIT of another thread is not dropped here");
        // A new parallel run starts with no core lost.
        let others = m.start_parallel().expect("parallel");
        assert_eq!(m.lost_core(), None);
        m.request_stop();
        m.stop_parallel(others);
    }

    /// The two rules for guest time meet without a jump (ADR 0074, and the
    /// review's time share of ADR 0042): in turns the counter is that of
    /// the cores that are on (one here, of four), in parallel that of all
    /// four with each running core's steps scaled by `cores / running`. The
    /// switch re-bases the clock both ways: the counter neither jumps nor
    /// goes back, and back in turns it is shared by the one core on again.
    #[test]
    fn turns_and_parallel_time_rules_meet_without_a_jump() {
        let mut m = with_code(4, &PACE);
        assert_eq!(m.run(50_001), Stop::Budget);
        assert_eq!(m.time_cores(), 1);
        let before = m.now();
        let cores = m.start_parallel().expect("parallel");
        assert_eq!(m.time_cores(), 4, "in parallel: all the cores");
        assert_eq!(counter(m.clock() / m.rate()), before, "no jump into parallel");
        m.request_stop();
        m.stop_parallel(cores);
        assert_eq!(m.time_cores(), 1, "back in turns: the cores that are on");
        assert_eq!(m.now(), before, "no jump back");
        let t0 = m.now();
        assert_eq!(m.run(8_000), Stop::Budget);
        assert_eq!(m.now() - t0, 5_000, "one core on: 8 instructions are 5 ticks, as on a one-core machine");
    }

    /// CPU hotplug with the cores in parallel (ADR 0074): core 1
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

    /// Core 0 starts core 1 with PSCI CPU_ON, then both spin (encodings
    /// from `tools/a64asm.sh`).
    const SPIN: [u32; 7] = [
        0xd2800060, // mov x0, #0x3
        0xf2b88000, // movk x0, #0xc400, lsl #16
        0xd2800021, // mov x1, #0x1
        0x10000062, // adr x2, 0x18 <spin>
        0xd2800003, // mov x3, #0x0
        0xd4000002, // hvc #0
        0x14000000, // b 0x18 <spin>
    ];

    /// While core 0's host is out of [`Machine::run`] (the page waits for
    /// the real clock, a disk block, its own work), the other cores run no
    /// further than the host's quantum (the horizon), and they go on once
    /// the host runs the next one. Red without the horizon for the other
    /// cores: core 1 pushed guest time ahead without bound; in the page the
    /// guest ran minutes ahead of the real clock during an app install,
    /// core 0 stayed out waiting for the real clock to catch up, and the
    /// cores that needed it (a TLBI acknowledgement) spun: the phone froze.
    #[test]
    fn other_cores_wait_for_the_host_at_the_horizon() {
        let mut m = with_code(2, &SPIN);
        while !m.cpu_on(1) {
            assert_eq!(m.run(10), Stop::Budget);
        }
        let board = m.board.clone();
        let cores = &board.cores;
        let quantum = 20_000u64;
        let others = m.start_parallel().expect("parallel");
        let (out, late, next) = std::thread::scope(|s| {
            let handles: Vec<_> = others
                .into_iter()
                .map(|mut c| {
                    s.spawn(move || {
                        c.set_jit(None);
                        while !c.stopped() {
                            let _ = c.run(1 << 16);
                        }
                        c.drop_jit();
                        c
                    })
                })
                .collect();
            assert_eq!(m.run(quantum), Stop::Budget);
            let horizon = cores.horizon.load(Ordering::SeqCst);
            // The host is away: core 1 keeps spinning in the guest.
            std::thread::sleep(Duration::from_millis(300));
            let out = cores.clock.load(Ordering::SeqCst);
            let late = out.saturating_sub(horizon);
            // The next quantum: the clock moves on.
            for _ in 0..10 {
                assert_eq!(m.run(quantum), Stop::Budget);
            }
            let next = cores.clock.load(Ordering::SeqCst);
            m.request_stop();
            let back: Vec<Core> = handles.into_iter().map(|h| h.join().expect("core thread")).collect();
            m.stop_parallel(back);
            (out, late, next)
        });
        // One stretch of core 1 may end past the horizon, by its share of
        // what was left: never more than a slice times the cores.
        assert!(late <= 2 * SLICE, "guest time ran {late} clock steps past the host's quantum");
        assert!(next >= out + quantum, "the next quanta move the clock on ({out} -> {next})");
    }

    // ---- A change of speed with the cores in parallel (ADR 0103) ---------

    /// Core 0 starts core 1 with PSCI CPU_ON; both read CNTVCT_EL0 all the
    /// time. Each keeps the last value at R+0x800 (core 0) or R+0x900
    /// (core 1), and if a read is below the one before, both values at +8
    /// and +16 (encodings from `tools/a64asm.sh`).
    const READERS: [u32; 21] = [
        0xd2800060, // mov x0, #0x3
        0xf2b88000, // movk x0, #0xc400, lsl #16
        0xd2800021, // mov x1, #0x1
        0x100000c2, // adr x2, 0x24 <secondary>
        0xd2800003, // mov x3, #0x0
        0xd4000002, // hvc #0
        0xd2a80014, // mov x20, #0x40000000
        0x91200294, // add x20, x20, #0x800
        0x14000003, // b 0x2c <reader>
        0xd2a80014, // secondary: mov x20, #0x40000000
        0x91240294, // add x20, x20, #0x900
        0xd53be042, // reader: mrs x2, CNTVCT_EL0
        0xd53be041, // loop: mrs x1, CNTVCT_EL0
        0xeb02003f, // cmp x1, x2
        0x54000083, // b.lo 0x48 <back>
        0xaa0103e2, // mov x2, x1
        0xf9000281, // str x1, [x20]
        0x17fffffb, // b 0x30 <loop>
        0xf9000682, // back: str x2, [x20, #0x8]
        0xf9000a81, // str x1, [x20, #0x10]
        0x17fffff8, // b 0x30 <loop>
    ];

    /// Core 0 starts core 1 and waits in WFI for good (no timer). Core 1
    /// arms its physical timer 0x8000 ticks ahead and waits for it in WFI
    /// (again if it wakes early), then stores the deadline (R+0x900), the
    /// counter it read (+8), how many times its WFI ended (+16) and a flag
    /// (+24). With both cores waiting only the all-idle jump moves the clock,
    /// to core 1's wake-up: nothing runs ahead while core 1's thread waits
    /// for the host to schedule it.
    const SLEEPER: [u32; 28] = [
        0xd2800060, // mov x0, #0x3
        0xf2b88000, // movk x0, #0xc400, lsl #16
        0xd2800021, // mov x1, #0x1
        0x100000a2, // adr x2, 0x20 <secondary>
        0xd2800003, // mov x3, #0x0
        0xd4000002, // hvc #0
        0xd503207f, // idle: wfi
        0x17ffffff, // b 0x18 <idle>
        0xd2a80014, // secondary: mov x20, #0x40000000
        0x91240294, // add x20, x20, #0x900
        0xd2800005, // mov x5, #0x0
        0xd53be022, // mrs x2, CNTPCT_EL0
        0xd2900004, // mov x4, #0x8000
        0x8b040043, // add x3, x2, x4
        0xd51be243, // msr CNTP_CVAL_EL0, x3
        0xd2800020, // mov x0, #0x1
        0xd51be220, // msr CNTP_CTL_EL0, x0
        0xd503207f, // wait: wfi
        0x910004a5, // add x5, x5, #0x1
        0xd53be021, // mrs x1, CNTPCT_EL0
        0xeb03003f, // cmp x1, x3
        0x54ffff83, // b.lo 0x44 <wait>
        0xf9000283, // str x3, [x20]
        0xf9000681, // str x1, [x20, #0x8]
        0xf9000a85, // str x5, [x20, #0x10]
        0xd2800026, // mov x6, #0x1
        0xf9000e86, // str x6, [x20, #0x18]
        0x14000000, // park: b 0x6c <park>
    ];

    /// The counter of the shared clock now, as the cores compute it.
    fn shared_now(m: &Machine) -> u64 {
        counter(m.board.cores.clock.load(Ordering::SeqCst) / m.board.cores.rate.load(Ordering::SeqCst))
    }

    /// Core 1's thread, interpreter only, until the cores stop.
    fn core_thread(mut c: Core) -> Core {
        c.set_jit(None);
        while !c.stopped() {
            let _ = c.run(1 << 16);
        }
        c.drop_jit();
        c
    }

    /// The speed changes with the cores in parallel and their threads
    /// outside `Core::run` (in the page, a Worker at its event loop): the
    /// change does not wait for them, the counter is exactly where it was,
    /// from there it needs `speed` times the instructions, and a core that
    /// comes back takes the new rate. Red before ADR 0103: the machine
    /// refused the change while the cores ran in parallel.
    #[test]
    fn speed_changes_in_parallel_keep_the_counter() {
        let mut m = with_code(2, &SPIN);
        while !m.cpu_on(1) {
            assert_eq!(m.run(10), Stop::Budget);
        }
        let mut others = m.start_parallel().expect("parallel");
        assert_eq!(m.run(10_000), Stop::Budget);
        let before = shared_now(&m);
        let steps = m.steps;
        assert_eq!(m.input(crate::Input::Speed(4)), crate::Reply::Done);
        assert_eq!(m.speed(), 4);
        assert_eq!(shared_now(&m), before, "the counter goes on from its value");
        assert_eq!(m.steps, steps, "and so does the instruction count");
        assert_eq!(m.board.cores.rate.load(Ordering::SeqCst), 2 * 4, "two cores at speed 4");
        assert!(!m.board.cores.pause.load(Ordering::SeqCst), "the pause is over");
        // Core 1 is on and counts as running (its thread is away): core 0's
        // steps are one for one, and 8 clock steps of two cores at speed 4
        // are one nominal step.
        let t0 = shared_now(&m);
        let c0 = m.board.cores.clock.load(Ordering::SeqCst);
        assert_eq!(m.run(64_000), Stop::Budget);
        let moved = m.board.cores.clock.load(Ordering::SeqCst) - c0;
        let ticks = shared_now(&m) - t0;
        assert!(moved >= 64_000, "clock +{moved}");
        assert!(ticks.abs_diff(counter(moved / 8)) <= 1, "{ticks} ticks for {moved} clock steps at rate 8");
        // Back down to 1: the counter again goes on from its value.
        let before = shared_now(&m);
        assert_eq!(m.input(crate::Input::Speed(1)), crate::Reply::Done);
        assert_eq!(shared_now(&m), before);
        assert_eq!(m.rate(), 2);
        // Core 1 comes back after both changes: it takes the rate there.
        assert_eq!(others[0].core.n, 2, "set at the start: two cores at speed 1");
        let _ = m.input(crate::Input::Speed(2));
        let _ = others[0].run(100);
        assert_eq!(others[0].core.n, 2 * 2, "the rate of now");
        let t = shared_now(&m);
        m.request_stop();
        m.stop_parallel(others);
        assert_eq!(m.speed(), 2, "the speed stays after the cores return to turns");
        assert_eq!(m.now(), t, "turns go on from the same counter");
    }

    /// Two cores on threads read the counter all the time while the speed
    /// changes up and down: no core ever reads a value below its previous
    /// one, and none reads one ahead of the machine's counter at the end.
    /// A core that went on with the old rate on the re-based clock reads a
    /// counter `speed` times too large or too small.
    #[test]
    fn speed_changes_with_the_cores_running_keep_time_monotonic() {
        let mut m = with_code(2, &READERS);
        while !m.cpu_on(1) {
            assert_eq!(m.run(10), Stop::Budget);
        }
        let others = m.start_parallel().expect("parallel");
        let replies = std::thread::scope(|s| {
            let handles: Vec<_> = others.into_iter().map(|c| s.spawn(move || core_thread(c))).collect();
            let mut replies = Vec::new();
            for k in [4u32, 2, 16, 1, 8, 1, 64, 3].repeat(4) {
                for _ in 0..10 {
                    assert_eq!(m.run(1 << 14), Stop::Budget);
                }
                let before = shared_now(&m);
                replies.push(m.input(crate::Input::Speed(k)));
                assert!(shared_now(&m) >= before, "no step back at the change to {k}");
            }
            for _ in 0..20 {
                assert_eq!(m.run(1 << 14), Stop::Budget);
            }
            m.request_stop();
            let back: Vec<Core> = handles.into_iter().map(|h| h.join().expect("core thread")).collect();
            m.stop_parallel(back);
            replies
        });
        assert!(replies.iter().all(|r| *r == crate::Reply::Done), "{replies:?}");
        assert_eq!(m.speed(), 3);
        let end = m.now();
        for (core, at) in [(0, 0x800), (1, 0x900)] {
            assert_eq!(
                (word(&m, at + 8), word(&m, at + 16)),
                (0, 0),
                "core {core} read the counter going back"
            );
            let last = word(&m, at);
            assert!(last > 0 && last <= end, "core {core}: last read {last}, the counter at the end {end}");
        }
    }

    /// A core waiting in WFI for its timer while the speed changes (here
    /// from 8 to 1, so a wake-up kept in the old rate would come about
    /// 7 × 0x8000 ticks late): it stays in WFI through the change (one
    /// wake-up, not a spurious one), and wakes when the counter reaches its
    /// deadline. Core 0 waits in WFI too, so the clock moves only by the
    /// all-idle jump to core 1's wake-up: how long the host takes to
    /// schedule core 1's thread adds nothing to the lateness. (A first
    /// version kept core 0 spinning; on a loaded runner core 1's thread
    /// started ~29 quanta after its kick and read 2312 ticks late, CI run
    /// 50516188063.)
    #[test]
    fn a_timer_deadline_is_kept_across_a_speed_change_in_parallel() {
        let mut m = with_code(2, &SLEEPER);
        assert_eq!(m.input(crate::Input::Speed(8)), crate::Reply::Done);
        while !m.cpu_on(1) {
            assert_eq!(m.run(10), Stop::Budget);
        }
        let board = m.board.clone();
        let cores = &board.cores;
        let others = m.start_parallel().expect("parallel");
        let changed = std::thread::scope(|s| {
            let handles: Vec<_> = others.into_iter().map(|c| s.spawn(move || core_thread(c))).collect();
            // Until core 1 waits for its timer: small quanta, so the all-idle
            // jumps (bounded by the quantum) leave its deadline far ahead.
            for _ in 0..20_000 {
                if cores.slots[1].wait_until.load(Ordering::SeqCst) != 0 {
                    break;
                }
                assert_eq!(m.run(16), Stop::Budget);
            }
            let waiting = cores.slots[1].wait_until.load(Ordering::SeqCst) != 0;
            let changed = m.input(crate::Input::Speed(1));
            // Large quanta: the jump goes to core 1's wake-up at once.
            for _ in 0..20_000 {
                if word(&m, 0x918) == 1 {
                    break;
                }
                assert_eq!(m.run(1 << 20), Stop::Budget);
            }
            m.request_stop();
            let back: Vec<Core> = handles.into_iter().map(|h| h.join().expect("core thread")).collect();
            m.stop_parallel(back);
            (waiting, changed)
        });
        assert_eq!(changed, (true, crate::Reply::Done), "core 1 waited in WFI, and the speed changed");
        assert_eq!(word(&m, 0x918), 1, "core 1 woke");
        let (deadline, read, wakes) = (word(&m, 0x900), word(&m, 0x908), word(&m, 0x910));
        assert!(read >= deadline, "woken at {read}, before its deadline {deadline}");
        assert!(read - deadline < 0x40, "woken {} ticks after its deadline", read - deadline);
        assert_eq!(wakes, 1, "one wake-up: none at the change");
    }

    /// The re-base converts the wake-up of every core waiting in WFI while
    /// all are paused (a clock value: the all-idle jump goes there). Left in
    /// the old rate until that core's thread computes it again, a change of
    /// speed down left a value past the core's real deadline in that window,
    /// and a jump by another core could take the clock there. Core 1's wait
    /// is staged here (its slot's timer deadline and wake-up, as `wait`
    /// leaves them; its thread is away).
    #[test]
    fn the_re_base_converts_a_waiting_cores_wake_up() {
        let mut m = with_code(2, &SPIN);
        let others = m.start_parallel().expect("parallel");
        assert_eq!(m.input(crate::Input::Speed(8)), crate::Reply::Done);
        assert_eq!(m.run(1000), Stop::Budget);
        let cores = &m.board.cores;
        let deadline = shared_now(&m) + 0x8000;
        cores.slots[1].on.store(true, Ordering::SeqCst);
        cores.slots[1].deadline.store(deadline, Ordering::SeqCst);
        cores.slots[1].wait_until.store(steps_for(deadline) * 2 * 8, Ordering::SeqCst);
        assert_eq!(m.input(crate::Input::Speed(1)), crate::Reply::Done);
        let cores = &m.board.cores;
        let at = cores.slots[1].wait_until.load(Ordering::SeqCst);
        cores.slots[1].wait_until.store(0, Ordering::SeqCst);
        cores.slots[1].on.store(false, Ordering::SeqCst);
        m.request_stop();
        m.stop_parallel(others);
        assert_eq!(at, steps_for(deadline) * 2, "the wake-up in the new rate (two cores at speed 1)");
        assert_eq!(counter(at / 2), deadline, "the counter there is the deadline");
    }

    /// A core whose thread is inside `Core::run` and does not pause (in the
    /// page: stuck in a long compilation, or dead without its report) makes
    /// the change fail after the wait: nothing changes, and the pause is
    /// lowered.
    #[test]
    fn a_core_that_does_not_pause_refuses_the_change() {
        let mut m = with_code(2, &SPIN);
        let others = m.start_parallel().expect("parallel");
        assert_eq!(m.run(1000), Stop::Budget);
        let cores = &m.board.cores;
        cores.slots[1].inside.store(true, Ordering::SeqCst);
        let (clock, before) = (cores.clock.load(Ordering::SeqCst), shared_now(&m));
        let reply = m.input(crate::Input::Speed(4));
        let cores = &m.board.cores;
        let after = (cores.clock.load(Ordering::SeqCst), shared_now(&m), cores.pause.load(Ordering::SeqCst));
        cores.slots[1].inside.store(false, Ordering::SeqCst);
        m.request_stop();
        m.stop_parallel(others);
        assert_eq!(reply, crate::Reply::Rejected);
        assert_eq!(m.speed(), 1);
        assert_eq!(after, (clock, before, false), "clock, counter, pause");
    }
}
