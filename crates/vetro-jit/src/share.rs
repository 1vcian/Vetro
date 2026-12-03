//! Compiled code shared by the JITs of cores running in parallel (ADR 0068).
//!
//! Each core has its own [`SysJit`](crate::SysJit) and engine (in the browser
//! a Worker's `WebAssembly` objects belong to that Worker), but the cores of
//! a guest mostly run the same code. A [`CodeShare`] is a registry common to
//! the cores' JITs: the core that compiles a module publishes it
//! ([`Engine::share`](crate::Engine::share)) and records each of its regions
//! by the region's key and instructions; another core that needs one of
//! those regions instantiates the published module
//! ([`Engine::adopt`](crate::Engine::adopt)) instead of compiling its own.
//!
//! A region's code is a function of its key (`pc` and the [`SysTarget`]
//! flags), its instructions and the JIT's settings (memory import, names,
//! yields, parallel): the registry is keyed by all of them, so a region is
//! only ever taken by a JIT that would have generated the same bytes. Only
//! modules whose regions chain through the shared table are published (a
//! module with its own table names its table entries, which differ per core).
//!
//! The registry holds no code and no engine object: only which module (a
//! process-wide id) holds which region. An entry lives as long as the
//! publishing core keeps its module: when that core drops it (eviction,
//! reset) its entries go, and the engine tells the others to forget it.
//!
//! [`SysTarget`]: crate::translate::SysTarget

use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};

/// Ids of published modules, unique in the process (in the threads build of
/// vetro-wasm this static is in the shared memory, so it is the same for every
/// Worker): a module published under an earlier registry never shares an id
/// with a later one.
static NEXT_ID: AtomicU32 = AtomicU32::new(1);

/// A new id for a published module.
pub fn next_id() -> u32 {
    NEXT_ID.fetch_add(1, Ordering::Relaxed)
}

/// Where a published region is: module id, index of the region in it (export
/// `b<index>`), regions in the module.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Found {
    pub id: u32,
    pub index: u32,
    pub count: u32,
}

/// Key of a published region: the JIT's settings, `pc`, the target flags and
/// the instructions.
type ShareKey = (u64, u64, u8, Box<[u32]>);

#[derive(Default)]
struct Inner {
    regions: HashMap<ShareKey, Found>,
    /// Module id → its keys, to remove them when the module goes.
    modules: HashMap<u32, Vec<ShareKey>>,
    /// Counters (measurements): regions published, lookups that found one.
    published: u64,
    found: u64,
}

/// The registry of the regions published by the cores' JITs (one per
/// parallel run, shared by the cores' JITs through an `Arc`).
#[derive(Default)]
pub struct CodeShare {
    inner: Mutex<Inner>,
}

impl CodeShare {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        // A panic while holding the lock leaves a consistent map (every
        // operation is a single insert or removal): go on with it.
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Records the regions of module `id`: `(settings, pc, flags,
    /// instructions)` of region `i` at index `i`. A region already published
    /// by another module keeps that one.
    pub fn publish(&self, id: u32, regions: &[(u64, u64, u8, &[u32])]) {
        let count = regions.len() as u32;
        let mut g = self.lock();
        let mut keys = Vec::with_capacity(regions.len());
        for (i, &(cfg, pc, fl, words)) in regions.iter().enumerate() {
            let k: ShareKey = (cfg, pc, fl, words.into());
            if let std::collections::hash_map::Entry::Vacant(e) = g.regions.entry(k.clone()) {
                e.insert(Found { id, index: i as u32, count });
                keys.push(k);
            }
        }
        g.published += keys.len() as u64;
        if !keys.is_empty() {
            g.modules.insert(id, keys);
        }
    }

    /// The published module that holds this region, if any.
    pub fn lookup(&self, cfg: u64, pc: u64, fl: u8, words: &[u32]) -> Option<Found> {
        let mut g = self.lock();
        // A borrowed key would need the boxed slice anyway: the lookups are
        // on the cold path (a region becoming hot).
        let k: ShareKey = (cfg, pc, fl, words.into());
        let f = g.regions.get(&k).copied();
        if f.is_some() {
            g.found += 1;
        }
        f
    }

    /// Module `id` is gone (its publisher dropped it): its regions are no
    /// longer offered.
    pub fn withdraw(&self, id: u32) {
        let mut g = self.lock();
        if let Some(keys) = g.modules.remove(&id) {
            for k in keys {
                if g.regions.get(&k).is_some_and(|f| f.id == id) {
                    g.regions.remove(&k);
                }
            }
        }
    }

    /// Regions offered now.
    pub fn len(&self) -> usize {
        self.lock().regions.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// (regions published, lookups that found a region) so far.
    pub fn counters(&self) -> (u64, u64) {
        let g = self.lock();
        (g.published, g.found)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_region_is_found_by_settings_key_and_words_until_withdrawn() {
        let s = CodeShare::new();
        let a = next_id();
        let b = next_id();
        assert_ne!(a, b);
        s.publish(a, &[(7, 0x1000, 1, &[1, 2]), (7, 0x2000, 1, &[3])]);
        assert_eq!(s.lookup(7, 0x2000, 1, &[3]), Some(Found { id: a, index: 1, count: 2 }));
        // Other instructions, flags or settings: not the same code.
        assert_eq!(s.lookup(7, 0x1000, 1, &[1, 3]), None);
        assert_eq!(s.lookup(7, 0x1000, 0, &[1, 2]), None);
        assert_eq!(s.lookup(8, 0x1000, 1, &[1, 2]), None);
        // Published again by another module: the first one stays.
        s.publish(b, &[(7, 0x1000, 1, &[1, 2])]);
        assert_eq!(s.lookup(7, 0x1000, 1, &[1, 2]).map(|f| f.id), Some(a));
        s.withdraw(b);
        assert_eq!(s.lookup(7, 0x1000, 1, &[1, 2]).map(|f| f.id), Some(a));
        s.withdraw(a);
        assert!(s.is_empty());
        assert_eq!(s.counters(), (2, 3));
    }
}
