//! Wall-time counters of the host's GPU work and of the board's lock
//! (ADR 0080, the measurement before graphics moved to a Worker of its own):
//! how long the host's thread services the WebGL-backed GPU (gfxstream's
//! decoding and the executor's WebGL calls, under the board's lock), and how
//! long each core waits for that lock, in all and while the GPU held it.
//!
//! Host measurement only: nothing here is machine state, nothing reaches the
//! guest, and without a clock ([`set_clock`], the page's `performance.now()`)
//! every counter stays 0 and each probe is one atomic load.

use core::cell::Cell;
use core::sync::atomic::{AtomicBool, AtomicPtr, AtomicU64, Ordering};

/// Cores counted one by one; a higher index shares the last counter.
pub const MAX_CORES: usize = 8;

static CLOCK: AtomicPtr<()> = AtomicPtr::new(core::ptr::null_mut());

/// The host's clock in milliseconds (monotonic): turns the counters on.
pub fn set_clock(f: fn() -> f64) {
    CLOCK.store(f as *mut (), Ordering::SeqCst);
}

/// Now, in nanoseconds of the host's clock; None without one.
#[inline]
pub fn now_ns() -> Option<u64> {
    let p = CLOCK.load(Ordering::Relaxed);
    if p.is_null() {
        return None;
    }
    // SAFETY: only `set_clock` stores here, a `fn() -> f64`.
    let f: fn() -> f64 = unsafe { core::mem::transmute::<*mut (), fn() -> f64>(p) };
    Some((f() * 1e6) as u64)
}

std::thread_local! {
    /// The core this thread runs (0: the host's thread).
    static CORE: Cell<usize> = const { Cell::new(0) };
}

/// This thread runs core `i` (a core Worker, before its first run).
pub fn set_core(i: usize) {
    CORE.with(|c| c.set(i.min(MAX_CORES - 1)));
}

fn core() -> usize {
    CORE.with(|c| c.get())
}

/// The counters (nanoseconds and counts since the start).
pub struct Counters {
    /// Time the host's slots (the GPU) were being serviced, and how often.
    pub gpu_ns: AtomicU64,
    pub gpu_runs: AtomicU64,
    /// The GPU is being serviced now (under the board's lock).
    gpu_busy: AtomicBool,
    /// Per core: time waiting for the board's lock when it was taken, and how often.
    pub wait_ns: [AtomicU64; MAX_CORES],
    pub waits: [AtomicU64; MAX_CORES],
    /// Of those waits, the ones that began while the GPU was being serviced.
    pub wait_gpu_ns: [AtomicU64; MAX_CORES],
    pub waits_gpu: [AtomicU64; MAX_CORES],
}

// The initialiser of each counter (copied, never used as a value itself).
#[allow(clippy::declare_interior_mutable_const)]
const Z: AtomicU64 = AtomicU64::new(0);

pub static COUNTERS: Counters = Counters {
    gpu_ns: Z,
    gpu_runs: Z,
    gpu_busy: AtomicBool::new(false),
    wait_ns: [Z; MAX_CORES],
    waits: [Z; MAX_CORES],
    wait_gpu_ns: [Z; MAX_CORES],
    waits_gpu: [Z; MAX_CORES],
};

/// Runs `f` as the GPU's service: timed, and marked busy for the lock's waiters.
pub fn gpu<R>(f: impl FnOnce() -> R) -> R {
    let Some(t0) = now_ns() else { return f() };
    let c = &COUNTERS;
    c.gpu_busy.store(true, Ordering::Relaxed);
    let r = f();
    c.gpu_busy.store(false, Ordering::Relaxed);
    let t1 = now_ns().unwrap_or(t0);
    c.gpu_ns.fetch_add(t1.saturating_sub(t0), Ordering::Relaxed);
    c.gpu_runs.fetch_add(1, Ordering::Relaxed);
    r
}

/// Takes `m`, counting the wait when another thread holds it.
pub fn lock<T>(m: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    match m.try_lock() {
        Ok(g) => return g,
        Err(std::sync::TryLockError::Poisoned(e)) => return e.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) => {}
    }
    let Some(t0) = now_ns() else { return m.lock().unwrap_or_else(|e| e.into_inner()) };
    let c = &COUNTERS;
    let busy = c.gpu_busy.load(Ordering::Relaxed);
    let g = m.lock().unwrap_or_else(|e| e.into_inner());
    let dt = now_ns().unwrap_or(t0).saturating_sub(t0);
    let k = core();
    c.wait_ns[k].fetch_add(dt, Ordering::Relaxed);
    c.waits[k].fetch_add(1, Ordering::Relaxed);
    if busy {
        c.wait_gpu_ns[k].fetch_add(dt, Ordering::Relaxed);
        c.waits_gpu[k].fetch_add(1, Ordering::Relaxed);
    }
    g
}

/// The counters as u64s: gpu_ns, gpu_runs, then per core (MAX_CORES each)
/// wait_ns, waits, wait_gpu_ns, waits_gpu.
pub fn snapshot() -> Vec<u64> {
    let c = &COUNTERS;
    let mut v = vec![c.gpu_ns.load(Ordering::Relaxed), c.gpu_runs.load(Ordering::Relaxed)];
    for a in [&c.wait_ns, &c.waits, &c.wait_gpu_ns, &c.waits_gpu] {
        v.extend(a.iter().map(|x| x.load(Ordering::Relaxed)));
    }
    v
}

/// What core 0's host thread is doing, for the horizon waits of the other
/// cores (the measurement before ADR 0042's follow-up on their cost): inside
/// `Machine::run`, or out of it and why (set by the host).
pub mod phase {
    /// Inside `Machine::run` (core 0 runs or waits in WFI).
    pub const RUN: u8 = 0;
    /// Out of `Machine::run` between two quanta of one page slice.
    pub const BETWEEN: u8 = 1;
    /// The page's bookkeeping between slices (frames, adb, stats, events).
    pub const SLICE: u8 = 2;
    /// The page's real-time rest (the guest ahead of the real clock).
    pub const REST: u8 = 3;
    /// Waiting for disk blocks from the host (`Stop::Blocked`).
    pub const DISK: u8 = 4;
    /// Anything else the host does out of `run` (a save, a switch of mode).
    pub const OTHER: u8 = 5;
    /// Inside `Machine::run`, core 0 waiting in WFI (its naps included).
    pub const WFI: u8 = 6;
    /// Inside `Machine::run`, core 0 servicing devices and the network stack
    /// (`par_sync`, its `sync` for the host's slots).
    pub const SYNC: u8 = 7;
    /// Inside `Machine::run`, core 0 waiting for the other cores to apply its
    /// broadcast TLBIs.
    pub const ACKS: u8 = 8;
    pub const COUNT: usize = 9;
}

struct Holds {
    phase: core::sync::atomic::AtomicU8,
    since: AtomicU64,
    /// Wall time of core 0's host thread in each phase.
    phase_ns: [AtomicU64; phase::COUNT],
    /// Wall time cores 1..n waited at the horizon, by core 0's phase when the
    /// wait began, and how many waits.
    held_ns: [AtomicU64; phase::COUNT],
    holds: [AtomicU64; phase::COUNT],
    /// Wall time cores 1..n spent in `Core::run` in all (the denominator).
    run_ns: AtomicU64,
    /// The same per core (index of the thread's core, `set_core`).
    run_core_ns: [AtomicU64; MAX_CORES],
}

static HOLDS: Holds = Holds {
    phase: core::sync::atomic::AtomicU8::new(phase::OTHER),
    since: Z,
    phase_ns: [Z; phase::COUNT],
    held_ns: [Z; phase::COUNT],
    holds: [Z; phase::COUNT],
    run_ns: Z,
    run_core_ns: [Z; MAX_CORES],
};

/// Core 0's host thread enters phase `p` (one writer: that thread).
pub fn set_phase(p: u8) {
    let h = &HOLDS;
    let Some(t) = now_ns() else {
        h.phase.store(p, Ordering::Relaxed);
        return;
    };
    let old = h.phase.swap(p, Ordering::Relaxed) as usize;
    let since = h.since.swap(t, Ordering::Relaxed);
    if since != 0 && old < phase::COUNT {
        h.phase_ns[old].fetch_add(t.saturating_sub(since), Ordering::Relaxed);
    }
}

/// A core other than 0 begins to wait at the horizon: (start, core 0's phase).
pub fn hold_start() -> Option<(u64, u8)> {
    now_ns().map(|t| (t, HOLDS.phase.load(Ordering::Relaxed)))
}

/// That wait ended.
pub fn hold_end(start: Option<(u64, u8)>) {
    let Some((t0, p)) = start else { return };
    let dt = now_ns().unwrap_or(t0).saturating_sub(t0);
    let p = (p as usize).min(phase::COUNT - 1);
    HOLDS.held_ns[p].fetch_add(dt, Ordering::Relaxed);
    HOLDS.holds[p].fetch_add(1, Ordering::Relaxed);
}

/// Wall time of one `Core::run` of a core other than 0.
pub fn core_run(ns: u64) {
    HOLDS.run_ns.fetch_add(ns, Ordering::Relaxed);
    HOLDS.run_core_ns[core()].fetch_add(ns, Ordering::Relaxed);
}

/// The hold counters as u64s: run_ns, then phase_ns, held_ns and holds
/// (phase::COUNT each), then run_ns per core (MAX_CORES)
/// (phase::COUNT each). Core 0's current phase is closed at the call.
pub fn hold_snapshot() -> Vec<u64> {
    let h = &HOLDS;
    set_phase(h.phase.load(Ordering::Relaxed));
    let mut v = vec![h.run_ns.load(Ordering::Relaxed)];
    for a in [&h.phase_ns, &h.held_ns, &h.holds] {
        v.extend(a.iter().map(|x| x.load(Ordering::Relaxed)));
    }
    v.extend(h.run_core_ns.iter().map(|x| x.load(Ordering::Relaxed)));
    v
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn clock() -> f64 {
        static T0: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
        T0.get_or_init(std::time::Instant::now).elapsed().as_secs_f64() * 1e3
    }

    /// A core that waits for the lock while the GPU holds it is counted
    /// under its own index, in all and as a wait behind the GPU.
    #[test]
    fn a_wait_behind_the_gpu_is_counted_for_the_waiting_core() {
        set_clock(clock);
        let m = Arc::new(Mutex::new(()));
        let before = snapshot();
        let g = lock(&m);
        let held = Arc::new(AtomicBool::new(false));
        let t = {
            let (m, held) = (m.clone(), held.clone());
            std::thread::spawn(move || {
                set_core(7);
                while !held.load(Ordering::SeqCst) {}
                drop(lock(&m));
            })
        };
        gpu(|| {
            held.store(true, Ordering::SeqCst);
            std::thread::sleep(std::time::Duration::from_millis(30));
            drop(g);
        });
        t.join().unwrap();
        let after = snapshot();
        let d = |i: usize| after[i] - before[i];
        assert!(d(0) >= 25_000_000, "GPU time {}", d(0));
        // Other tests of this process may service a GPU too; core 7 is this test's own.
        assert!(d(1) >= 1);
        let k = 7;
        let (wait, waits, wait_gpu, waits_gpu) =
            (2 + k, 2 + MAX_CORES + k, 2 + 2 * MAX_CORES + k, 2 + 3 * MAX_CORES + k);
        assert_eq!((d(waits), d(waits_gpu)), (1, 1));
        assert!(
            d(wait) >= 10_000_000 && d(wait_gpu) == d(wait),
            "wait {} behind the GPU {}",
            d(wait),
            d(wait_gpu)
        );
    }
}
