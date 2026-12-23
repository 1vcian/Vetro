//! What the module's heap holds (ADR 0107): the bytes allocated and not yet
//! freed, counted by a thin wrapper around the system allocator.
//!
//! The linear memory only grows (wasm32 cannot give memory back), so its size
//! is the high-water mark of the heap plus the allocator's slack. This
//! counter says how much of it is live now: the difference is memory the
//! allocator holds free (and may or may not be able to reuse for a large
//! request). One relaxed atomic add per allocation and per free; read with
//! the stats (`vetro_heap_used`), never by the guest.

use core::alloc::{GlobalAlloc, Layout};
use core::sync::atomic::{AtomicUsize, Ordering};
use std::alloc::System;

/// Bytes allocated and not freed (requested sizes, without the allocator's headers).
static USED: AtomicUsize = AtomicUsize::new(0);

/// The system allocator, counted.
pub struct Counting;

// SAFETY: every call is forwarded to `System` unchanged; only the counter is added.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        // SAFETY: the caller's contract is `System`'s.
        let p = unsafe { System.alloc(l) };
        if !p.is_null() {
            USED.fetch_add(l.size(), Ordering::Relaxed);
        }
        p
    }

    unsafe fn alloc_zeroed(&self, l: Layout) -> *mut u8 {
        // SAFETY: as above.
        let p = unsafe { System.alloc_zeroed(l) };
        if !p.is_null() {
            USED.fetch_add(l.size(), Ordering::Relaxed);
        }
        p
    }

    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        // SAFETY: as above.
        unsafe { System.dealloc(p, l) };
        USED.fetch_sub(l.size(), Ordering::Relaxed);
    }

    unsafe fn realloc(&self, p: *mut u8, l: Layout, new: usize) -> *mut u8 {
        // SAFETY: as above.
        let q = unsafe { System.realloc(p, l, new) };
        if !q.is_null() {
            if new >= l.size() {
                USED.fetch_add(new - l.size(), Ordering::Relaxed);
            } else {
                USED.fetch_sub(l.size() - new, Ordering::Relaxed);
            }
        }
        q
    }
}

/// Bytes allocated and not freed now.
pub fn used() -> usize {
    USED.load(Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The wrapper counts what it hands out and what comes back, through
    /// alloc, realloc both ways and dealloc (called directly: the native test
    /// binary does not install it as the global allocator).
    #[test]
    fn counts_what_is_live() {
        let a = Counting;
        let before = used();
        let l = Layout::from_size_align(1000, 8).unwrap();
        // SAFETY: a valid non-zero layout; the pointers come from `a` and go back to it.
        unsafe {
            let p = a.alloc(l);
            assert!(!p.is_null());
            assert_eq!(used() - before, 1000);
            let q = a.realloc(p, l, 5000);
            assert_eq!(used() - before, 5000);
            let r = a.realloc(q, Layout::from_size_align(5000, 8).unwrap(), 200);
            assert_eq!(used() - before, 200);
            a.dealloc(r, Layout::from_size_align(200, 8).unwrap());
            let z = a.alloc_zeroed(l);
            assert!(std::slice::from_raw_parts(z, 1000).iter().all(|&b| b == 0));
            a.dealloc(z, l);
        }
        assert_eq!(used(), before);
    }
}
