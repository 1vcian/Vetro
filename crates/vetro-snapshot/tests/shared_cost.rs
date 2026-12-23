//! What a sharing deferred writer costs beside its buffer (ADR 0107): the room
//! vetro-wasm asks for before such a save starts must cover it, or a save
//! close to the 4 GiB ceiling would abort the machine instead of being refused.
//! Its own test binary: it counts every allocation.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use vetro_snapshot::deferred::SHARED_PIECE_COST;
use vetro_snapshot::{Shared, Writer, compress_shared};

static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

struct Peak;

fn more(n: usize) {
    PEAK.fetch_max(LIVE.fetch_add(n, Relaxed) + n, Relaxed);
}

// SAFETY: every call goes to `System` unchanged. No `realloc` of its own: the
// default one allocates, copies and frees, the worst case on wasm32 too.
unsafe impl GlobalAlloc for Peak {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        more(l.size());
        // SAFETY: the caller's contract is `System`'s.
        unsafe { System.alloc(l) }
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        // SAFETY: as above.
        unsafe { System.dealloc(p, l) };
        LIVE.fetch_sub(l.size(), Relaxed);
    }
}

#[global_allocator]
static A: Peak = Peak;

#[test]
fn a_sharing_writer_stays_within_the_cost_it_declares() {
    let piece: Shared = vec![7u8; 4096].into();
    // Just past a doubling of the lists (the worst case), and a phone near the ceiling.
    for n in [(1usize << 16) + 1, 100_000, 430_000] {
        let buffer = n * 16;
        let before = LIVE.load(Relaxed);
        PEAK.store(before, Relaxed);
        let mut w = Writer::deferred_sharing(buffer);
        for c in 0..n as u64 {
            w.u64(c);
            compress_shared(&mut w, &piece);
        }
        let (_plan, raw) = w.into_plan_raw(0, 0);
        assert_eq!(raw.len(), n as u64 * (8 + 4096));
        let beside = PEAK.load(Relaxed) - before - buffer;
        assert!(
            beside <= n * SHARED_PIECE_COST,
            "{n} pieces: {} bytes each, declared {SHARED_PIECE_COST}",
            beside.div_ceil(n)
        );
    }
}
