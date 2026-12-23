//! What lies outside the CPU: RAM, platform and time counter.
//! Implements the physical memory seen by the MMU and the CPU environment
//! ([`CpuEnv`]): generic timer, GIC CPU interface, IRQ line.

use core::sync::atomic::{AtomicBool, AtomicU8, AtomicU16, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

use vetro_cpu::sys::TlbiOp;

use vetro_cpu::sys::CpuEnv;
use vetro_cpu::sysreg::EnvReg;
use vetro_jit::SysPhys;
use vetro_mmu::{BusError, PhysMemory};
use vetro_platform::Virt;
use vetro_platform::map;
use vetro_platform::virtio::{GuestRam, RamError, VirtioBlk};

/// The RAM bytes in one contiguous block of host memory.
///
/// Usually a `Vec<u8>`. On wasm32, however, no Rust allocation (and no
/// slice) can exceed `isize::MAX` = 2 GiB - 1, while linear memory goes up to
/// 4 GiB: a larger RAM (Android wants 2–3 GiB, ADR 0028) is a region taken
/// directly with `memory.grow`, outside the allocator, and is read and written
/// only in small pieces. Contiguous in both cases: the JIT's software TLB
/// points into it ([`SysPhys::ram_region`]).
struct Store {
    ptr: *mut u8,
    len: usize,
    /// The vector owning the bytes (absent for the wasm32 region).
    #[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
    vec: Option<Vec<u8>>,
    /// Lazy restore (ADR 0078): one bit per 4 KiB page whose snapshot bytes
    /// have not arrived yet. Kept here, next to the bytes, so that every
    /// accessor below can check it (debug builds): a page with its bit set
    /// is reached only through [`Store::fill`].
    absent: Vec<AtomicU64>,
    /// Pages with their bit set (0: no lazy restore in progress).
    left: AtomicUsize,
}

// SAFETY: `Store` owns its bytes (the vector, or the region nobody else
// uses) like a `Vec<u8>`.
unsafe impl Send for Store {}

impl Store {
    fn new(size: u64) -> Self {
        let len = usize::try_from(size).expect("RAM larger than the host address space");
        if len <= isize::MAX as usize {
            let mut v = vec![0u8; len];
            return Store {
                ptr: v.as_mut_ptr(),
                len,
                vec: Some(v),
                absent: absent_bits(len),
                left: AtomicUsize::new(0),
            };
        }
        Self::region(len)
    }

    /// A zeroed region of `len` bytes outside the allocator (wasm32 only:
    /// elsewhere `isize::MAX` is always enough). New `memory.grow` pages are
    /// zero by the spec; a region freed by an earlier machine is reused
    /// (linear memory is never given back) after zeroing it.
    #[cfg(target_arch = "wasm32")]
    fn region(len: usize) -> Self {
        let mut free = FREE_REGIONS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(i) = free.iter().position(|&(_, l, _)| l >= len) {
            let (base, _, zeroed) = free.swap_remove(i);
            let ptr = core::ptr::with_exposed_provenance_mut::<u8>(base);
            // In pieces: no write longer than isize::MAX. A region grown by
            // `reserve_ram` and never used is zero already.
            let mut at = 0;
            while !zeroed && at < len {
                let n = (len - at).min(1 << 30);
                // SAFETY: the region is ours and at least `len` bytes long.
                unsafe { core::ptr::write_bytes(ptr.wrapping_add(at), 0, n) };
                at += n;
            }
            return Store { ptr, len, vec: None, absent: absent_bits(len), left: AtomicUsize::new(0) };
        }
        drop(free);
        let pages = len.div_ceil(65536);
        let old = core::arch::wasm32::memory_grow(0, pages);
        assert!(old != usize::MAX, "linear memory exhausted: RAM of {len} bytes");
        Store {
            ptr: core::ptr::with_exposed_provenance_mut(old * 65536),
            len,
            vec: None,
            absent: absent_bits(len),
            left: AtomicUsize::new(0),
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn region(len: usize) -> Self {
        unreachable!("RAM of {len} bytes beyond isize::MAX on a 64-bit host")
    }
    /// `[o, o+n)` (already checked by the caller, `n` small).
    #[inline]
    fn get(&self, o: usize, n: usize) -> &[u8] {
        debug_assert!(o + n <= self.len);
        self.check(o, n);
        // SAFETY: within the owned bytes; a slice of length `n` <= isize::MAX.
        unsafe { core::slice::from_raw_parts(self.ptr.wrapping_add(o), n) }
    }

    /// `[o, o+n)` writable through a shared reference.
    ///
    /// # Safety
    /// Nothing else may access those bytes while the slice lives (a
    /// restore, which has the RAM to itself).
    #[inline]
    #[allow(clippy::mut_from_ref)]
    unsafe fn get_mut_shared(&self, o: usize, n: usize) -> &mut [u8] {
        debug_assert!(o + n <= self.len);
        self.check(o, n);
        // SAFETY: within the owned bytes; exclusivity is the caller's.
        unsafe { core::slice::from_raw_parts_mut(self.ptr.wrapping_add(o), n) }
    }

    /// Copies `[o, o+buf.len())` into `buf` (checked by the caller). An
    /// aligned access of 1, 2, 4 or 8 bytes is a single atomic load.
    #[inline]
    fn load(&self, o: usize, buf: &mut [u8]) {
        debug_assert!(o + buf.len() <= self.len);
        self.check(o, buf.len());
        let p = self.ptr.wrapping_add(o);
        let n = buf.len();
        // SAFETY: within the owned bytes; the atomics are aligned (checked).
        unsafe {
            match n {
                8 if p.addr().is_multiple_of(8) => {
                    buf.copy_from_slice(&AtomicU64::from_ptr(p.cast()).load(Ordering::Relaxed).to_le_bytes())
                }
                4 if p.addr().is_multiple_of(4) => {
                    buf.copy_from_slice(&AtomicU32::from_ptr(p.cast()).load(Ordering::Relaxed).to_le_bytes())
                }
                2 if p.addr().is_multiple_of(2) => {
                    buf.copy_from_slice(&AtomicU16::from_ptr(p.cast()).load(Ordering::Relaxed).to_le_bytes())
                }
                1 => buf[0] = AtomicU8::from_ptr(p).load(Ordering::Relaxed),
                _ => core::ptr::copy_nonoverlapping(p, buf.as_mut_ptr(), n),
            }
        }
    }

    /// Copies `data` to `[o, o+data.len())` (checked by the caller), like
    /// [`Store::load`].
    #[inline]
    fn store(&self, o: usize, data: &[u8]) {
        debug_assert!(o + data.len() <= self.len);
        self.check(o, data.len());
        let p = self.ptr.wrapping_add(o);
        let n = data.len();
        // SAFETY: as in `load`.
        unsafe {
            match n {
                8 if p.addr().is_multiple_of(8) => AtomicU64::from_ptr(p.cast())
                    .store(u64::from_le_bytes(data.try_into().expect("8 bytes")), Ordering::Relaxed),
                4 if p.addr().is_multiple_of(4) => AtomicU32::from_ptr(p.cast())
                    .store(u32::from_le_bytes(data.try_into().expect("4 bytes")), Ordering::Relaxed),
                2 if p.addr().is_multiple_of(2) => AtomicU16::from_ptr(p.cast())
                    .store(u16::from_le_bytes(data.try_into().expect("2 bytes")), Ordering::Relaxed),
                1 => AtomicU8::from_ptr(p).store(data[0], Ordering::Relaxed),
                _ => core::ptr::copy_nonoverlapping(data.as_ptr(), p, n),
            }
        }
    }

    /// Atomic compare-and-exchange of `n` (1, 2, 4, 8) bytes at `o`, as
    /// little-endian values; true if it wrote. Unaligned host addresses (a RAM
    /// vector that is not 8-aligned) fall back to a plain compare and write.
    fn cmpxchg(&self, o: usize, n: usize, old: u64, new: u64) -> bool {
        self.check(o, n);
        let p = self.ptr.wrapping_add(o);
        if !p.addr().is_multiple_of(n) {
            let mut cur = [0u8; 8];
            self.load(o, &mut cur[..n]);
            if u64::from_le_bytes(cur) != old {
                return false;
            }
            self.store(o, &new.to_le_bytes()[..n]);
            return true;
        }
        let (s, f) = (Ordering::SeqCst, Ordering::SeqCst);
        // SAFETY: within the owned bytes, aligned.
        unsafe {
            match n {
                8 => AtomicU64::from_ptr(p.cast()).compare_exchange(old, new, s, f).is_ok(),
                4 => AtomicU32::from_ptr(p.cast()).compare_exchange(old as u32, new as u32, s, f).is_ok(),
                2 => AtomicU16::from_ptr(p.cast()).compare_exchange(old as u16, new as u16, s, f).is_ok(),
                _ => AtomicU8::from_ptr(p).compare_exchange(old as u8, new as u8, s, f).is_ok(),
            }
        }
    }
}

/// The absent bits of a RAM of `len` bytes, all clear.
fn absent_bits(len: usize) -> Vec<AtomicU64> {
    (0..len.div_ceil(4096).div_ceil(64)).map(|_| AtomicU64::new(0)).collect()
}

impl Store {
    /// True if page `i` has not arrived yet (lazy restore, ADR 0078).
    #[inline]
    fn is_absent(&self, i: usize) -> bool {
        self.absent[i / 64].load(Ordering::Acquire) & 1 << (i % 64) != 0
    }

    /// Debug builds: `[o, o+n)` holds no absent page. Every accessor checks
    /// it: whoever reaches the bytes without first bringing the pages in
    /// ([`Ram::ensure`]) fails here instead of reading the poison an absent
    /// page holds in debug builds.
    #[inline]
    fn check(&self, o: usize, n: usize) {
        #[cfg(debug_assertions)]
        if n != 0 && self.left.load(Ordering::Acquire) != 0 {
            for i in o >> 12..=(o + n - 1) >> 12 {
                assert!(
                    !self.is_absent(i),
                    "RAM page {i} reached while absent (lazy restore): an uncovered path"
                );
            }
        }
        #[cfg(not(debug_assertions))]
        let _ = (o, n);
    }

    /// Writes the snapshot bytes of absent page `i` and marks it present (the
    /// only way to write an absent page). Nothing if it is present already.
    fn fill(&self, i: usize, data: &[u8]) {
        if !self.is_absent(i) {
            return;
        }
        let o = i * 4096;
        assert!(data.len() == (self.len - o).min(4096), "page {i}: {} bytes", data.len());
        // SAFETY: within the owned bytes; nobody reads or writes an absent
        // page (every accessor checks the bit, and the fill holds the lazy
        // restore's lock).
        unsafe { core::ptr::copy_nonoverlapping(data.as_ptr(), self.ptr.wrapping_add(o), data.len()) };
        // Release: whoever sees the bit clear (or `left` lower) sees the bytes.
        self.absent[i / 64].fetch_and(!(1 << (i % 64)), Ordering::Release);
        self.left.fetch_sub(1, Ordering::Release);
    }
}

#[cfg(target_arch = "wasm32")]
impl Drop for Store {
    fn drop(&mut self) {
        if self.vec.is_none() {
            FREE_REGIONS.lock().unwrap_or_else(|e| e.into_inner()).push((
                self.ptr.expose_provenance(),
                self.len,
                false,
            ));
        }
    }
}

/// RAM regions to reuse (wasm32): base, length, and whether it is still
/// zero (grown by [`reserve_ram`] and never used) or must be cleared (left by
/// a destroyed machine).
#[cfg(target_arch = "wasm32")]
static FREE_REGIONS: std::sync::Mutex<Vec<(usize, usize, bool)>> = std::sync::Mutex::new(Vec::new());

/// Whether a RAM of `size` bytes can be had now, asked for fallibly (ADR
/// 0107): on wasm32 a RAM above `isize::MAX` is a region grown with
/// `memory.grow` and kept for the next machine (so the grow that succeeded
/// here is the one it uses); a smaller one is a probe of the allocator,
/// given back at once. False when the module's memory cannot grow that far,
/// for instance while the page before this one in the same renderer still
/// holds its memory: the machine is then not created, instead of a trap
/// inside [`Machine::new`](crate::Machine::new). `limit` caps the bytes the
/// probe may take (tests: a memory that cannot grow, staged).
pub fn reserve_ram(size: u64, limit: Option<u64>) -> bool {
    if limit.is_some_and(|l| size > l) {
        return false;
    }
    let Ok(len) = usize::try_from(size) else { return false };
    if len <= isize::MAX as usize {
        let mut probe: Vec<u8> = Vec::new();
        return probe.try_reserve_exact(len).is_ok();
    }
    reserve_region(len)
}

#[cfg(target_arch = "wasm32")]
fn reserve_region(len: usize) -> bool {
    let mut free = FREE_REGIONS.lock().unwrap_or_else(|e| e.into_inner());
    if free.iter().any(|&(_, l, _)| l >= len) {
        return true;
    }
    let old = core::arch::wasm32::memory_grow(0, len.div_ceil(65536));
    if old == usize::MAX {
        return false;
    }
    free.push((old * 65536, len, true));
    true
}

#[cfg(not(target_arch = "wasm32"))]
fn reserve_region(_len: usize) -> bool {
    false
}

/// What an absent page holds in debug builds (lazy restore, ADR 0078).
const POISON: u8 = 0xeb;

/// RAM piece size for whole-RAM operations (hash, comparisons).
pub const RAM_CHUNK: usize = 1 << 28;

/// The guest RAM, from `map::RAM_BASE`.
///
/// Watches the pages from which the JIT translated code
/// ([`watch_code`](Self::watch_code)): every write that goes through here (CPU,
/// device DMA, image loading) marks them dirty. That is
/// why bytes are written only with [`write`](Self::write).
///
/// Shared (ADR 0042): every method takes `&self`, so the cores of a parallel
/// machine read and write it from their threads without a lock, as the
/// JIT's regions do with plain WebAssembly accesses. The watch bitmap is
/// atomic, and each JIT (consumer) has its own list of written pages. Aligned
/// accesses of 1, 2, 4 and 8 bytes are single atomic accesses (the
/// architecture's single-copy atomicity); concurrent accesses to the same bytes
/// are the guest's business, as on hardware and in QEMU.
pub struct Ram {
    bytes: Store,
    /// One bit per 4 KiB page: watched.
    code: Vec<AtomicU64>,
    /// Watched pages.
    watched: AtomicUsize,
    /// Physical pages (`pa >> 12`) watched and then written, for each
    /// consumer (one per JIT, [`Ram::set_consumers`]); only the first
    /// `consumers` receive them.
    /// Per consumer (a core's JIT), the written code pages it has not taken
    /// yet: a set, so a core that takes nothing for long (parked with CPU
    /// hotplug, ADR 0074) holds each page once, at most every page of RAM.
    dirty: Vec<Mutex<CodeList>>,
    consumers: AtomicUsize,
    /// The deferred save's write trap (ADR 0046).
    trap: Trap,
    /// A lazy restore in progress (ADR 0078): where the absent pages come
    /// from. Its lock also makes fills one at a time.
    lazy: Mutex<Option<LazyState>>,
    /// Signalled when a piece fetched outside `lazy`'s lock has been filled
    /// (or its fetch has failed).
    lazy_cv: Condvar,
    /// The pieces the accesses waited for, in order (the order of first
    /// use, for the side file; kept after the restore completes).
    lazy_trace: Mutex<Vec<u32>>,
    /// The counters of the last lazy restore once it completed.
    lazy_last: Mutex<LazyStats>,
}

/// One consumer's written code pages and its code flag (ADR 0093).
#[derive(Default)]
struct CodeList {
    pages: std::collections::BTreeSet<u64>,
    /// Host address of the consumer's JIT's code flag, 0 = none
    /// ([`Ram::set_code_flag`]).
    flag: usize,
}

/// How the pieces of a lazily restored RAM are fetched: blocking, on the
/// thread of the core (or device) whose access needs one (ADR 0078).
/// Shared and callable without the lazy restore's lock: a fault fetches its
/// piece while other cores fill theirs (and the host gives arrived pieces).
pub type LazyFetch = Arc<dyn Fn(u32, &LazyPiece) -> Result<Vec<u8>, String> + Send + Sync>;
pub use vetro_snapshot::lazy::{Index as LazyIndex, Piece as LazyPiece};

struct LazyState {
    loader: vetro_snapshot::lazy::Loader,
    fetch: LazyFetch,
    /// Accesses that found their page absent and waited for its piece.
    faults: u64,
    /// Pieces a thread is fetching now, outside the lock: another thread that
    /// needs one of them waits for it (`Ram::lazy_cv`) instead of fetching it
    /// again.
    fetching: std::collections::HashSet<u32>,
}

/// Counters of a lazy restore ([`Ram::lazy_stats`]).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LazyStats {
    /// Pages and pieces still absent.
    pub pages_left: usize,
    pub pieces_left: usize,
    /// Accesses that waited for a piece.
    pub faults: u64,
    /// Pieces fetched through the blocking fetch, and their bytes.
    pub fetched: u64,
    pub fetched_bytes: u64,
    /// Bytes kept for copies of pages of other pieces.
    pub kept_bytes: usize,
}

/// The pages of a deferred save not copied yet (ADR 0046): one bit per page,
/// set for every page when the save starts. The first write to a page whose
/// bit is set copies its old bytes into `kept` first; the save takes each
/// page, in order, from `kept` or from the RAM (clearing the bit). So the
/// save sees the RAM of the instant it started while the guest goes on.
struct Trap {
    bits: Vec<AtomicU64>,
    /// Bits set (0: no save, every write goes straight through).
    armed: AtomicUsize,
    /// Old bytes of the pages written before the save took them.
    kept: Mutex<HashMap<usize, Box<[u8]>>>,
    kept_bytes: AtomicUsize,
    /// Grows with every start and every restore: a save started before is void.
    epoch: AtomicU64,
}

// SAFETY: the bytes are only reached through `&self` methods that copy in and
// out (atomically for the small aligned accesses), and the bookkeeping is
// atomic or behind mutexes; like guest RAM shared by cores (or by a CPU and
// devices) on hardware.
unsafe impl Sync for Ram {}

impl Ram {
    pub fn new(size: u64) -> Self {
        Self::with_consumers(size, 1)
    }

    /// A RAM whose written code pages up to `n` JITs can follow (one per core
    /// running in parallel, ADR 0042); one at first.
    pub fn with_consumers(size: u64, n: usize) -> Self {
        let pages = size.div_ceil(4096) as usize;
        Ram {
            bytes: Store::new(size),
            code: (0..pages.div_ceil(64)).map(|_| AtomicU64::new(0)).collect(),
            watched: AtomicUsize::new(0),
            dirty: (0..n.max(1)).map(|_| Mutex::new(CodeList::default())).collect(),
            consumers: AtomicUsize::new(1),
            trap: Trap {
                bits: (0..pages.div_ceil(64)).map(|_| AtomicU64::new(0)).collect(),
                armed: AtomicUsize::new(0),
                kept: Mutex::new(HashMap::new()),
                kept_bytes: AtomicUsize::new(0),
                epoch: AtomicU64::new(0),
            },
            lazy: Mutex::new(None),
            lazy_cv: Condvar::new(),
            lazy_trace: Mutex::new(Vec::new()),
            lazy_last: Mutex::new(LazyStats::default()),
        }
    }

    // ---- Lazy restore (ADR 0078) ----------------------------------------

    /// Starts a lazy restore of the RAM from `index` (the side file of the
    /// snapshot whose head was just restored): every page the snapshot
    /// writes becomes absent, every other page zero. An absent page is brought
    /// in, a whole piece at a time through `fetch`, by the first access that
    /// needs it ([`Ram::read`], [`Ram::write`], [`Ram::cmpxchg`], an
    /// instruction fetch, a device's DMA), or by [`Ram::lazy_give`] (the
    /// host's background download), or all at once by
    /// [`Ram::lazy_complete`] (a save, a hash). The guest cannot tell: its time
    /// is its instruction count, and an access completes only once the page
    /// holds its snapshot bytes. Nothing else may use the RAM meanwhile.
    pub fn lazy_arm(&self, index: LazyIndex, fetch: LazyFetch) -> vetro_snapshot::Result<()> {
        if index.data_len != self.size() {
            return Err(vetro_snapshot::Error::invalid(format!(
                "RAM of {} bytes in the side file, {} in the machine",
                index.data_len,
                self.size()
            )));
        }
        self.lazy_cancel();
        // A deferred save in progress no longer describes this RAM.
        self.trap.epoch.fetch_add(1, Ordering::SeqCst);
        self.trap_disarm();
        let len = self.bytes.len;
        let mut n = 0;
        for i in 0..self.pages() {
            // SAFETY: the restore has the RAM to itself (see above).
            let p = unsafe { self.bytes.get_mut_shared(i * 4096, (len - i * 4096).min(4096)) };
            if index.piece_of(i).is_some() {
                // Debug builds: a poison pattern, so that a read of an
                // absent page by a path that bypasses the checks (a raw
                // pointer) shows up as a different run.
                if cfg!(debug_assertions) {
                    p.fill(POISON);
                }
                self.bytes.absent[i / 64].fetch_or(1 << (i % 64), Ordering::SeqCst);
                n += 1;
            } else if !vetro_snapshot::is_zero(p) {
                p.fill(0);
            }
        }
        lock(&self.lazy_trace).clear();
        *lock(&self.lazy_last) = LazyStats::default();
        let loader = vetro_snapshot::lazy::Loader::new(index);
        let done = loader.left() == 0;
        *lock(&self.lazy) =
            (!done).then(|| LazyState { loader, fetch, faults: 0, fetching: Default::default() });
        self.bytes.left.store(n, Ordering::SeqCst);
        self.touch(0, len);
        Ok(())
    }

    /// Ends a lazy restore without filling the absent pages (another restore
    /// overwrites the whole RAM): their bits cleared.
    fn lazy_cancel(&self) {
        let mut g = lock(&self.lazy);
        *g = None;
        for a in &self.bytes.absent {
            a.store(0, Ordering::SeqCst);
        }
        self.bytes.left.store(0, Ordering::SeqCst);
        drop(g);
        self.lazy_cv.notify_all();
    }

    /// True if the page at RAM offset `o` is absent (tests).
    #[cfg(test)]
    pub(crate) fn is_absent_for_test(&self, o: usize) -> bool {
        self.bytes.is_absent(o >> 12)
    }

    /// Pages still absent (0: no lazy restore in progress).
    #[inline]
    pub fn lazy_left(&self) -> usize {
        self.bytes.left.load(Ordering::Acquire)
    }

    /// A lazy restore complete: its state dropped, its counters kept.
    fn lazy_end(&self, g: &mut Option<LazyState>) {
        if let Some(s) = g.take() {
            *lock(&self.lazy_last) = LazyStats { pages_left: 0, pieces_left: 0, ..Self::stats_of(&s) };
        }
    }

    fn stats_of(s: &LazyState) -> LazyStats {
        LazyStats {
            pages_left: 0,
            pieces_left: s.loader.left(),
            faults: s.faults,
            fetched: s.loader.fetched,
            fetched_bytes: s.loader.fetched_bytes,
            kept_bytes: s.loader.kept_bytes(),
        }
    }

    /// The counters of the lazy restore in progress, or of the last one once
    /// complete (zero without one).
    pub fn lazy_stats(&self) -> LazyStats {
        let g = lock(&self.lazy);
        let pages_left = self.lazy_left();
        g.as_ref().map_or(*lock(&self.lazy_last), |s| LazyStats { pages_left, ..Self::stats_of(s) })
    }

    /// The pieces accesses waited for since the last lazy restore, in order
    /// (each once): the order of first use, for a side file's order list.
    pub fn lazy_trace(&self) -> Vec<u32> {
        lock(&self.lazy_trace).clone()
    }

    /// Up to `max` pieces still to fetch, in the side file's order (first use,
    /// then file order): `(piece, offset in the snapshot, length)`.
    pub fn lazy_next(&self, max: usize) -> Vec<(u32, u64, u32)> {
        let g = lock(&self.lazy);
        let Some(s) = g.as_ref() else { return Vec::new() };
        let ix = &s.loader.index;
        ix.fetch_order()
            .into_iter()
            .filter(|&p| !s.loader.is_filled(p))
            .take(max)
            .map(|p| (p, ix.pieces[p as usize].at, ix.pieces[p as usize].len))
            .collect()
    }

    /// Fills piece `p` with `bytes` fetched by the host (checked against its
    /// SHA-256 first, unless `checked`: the host compared them with the sum
    /// [`Ram::lazy_sums`] gave); a copy whose source is in another piece may
    /// still fetch that one. Returns the pages written (0 if it was filled
    /// already). Callable from any thread (the host's fetcher, ADR 0078).
    pub fn lazy_give(&self, p: u32, bytes: Vec<u8>, checked: bool) -> Result<usize, String> {
        let mut g = lock(&self.lazy);
        let Some(s) = g.as_mut() else { return Ok(0) };
        if p as usize >= s.loader.index.pieces.len() {
            return Err(format!("no piece {p}"));
        }
        let n = Self::fill_given(s, p, bytes, checked, &self.bytes)?;
        if s.loader.left() == 0 {
            self.lazy_end(&mut g);
        }
        drop(g);
        self.lazy_cv.notify_all();
        Ok(n)
    }

    /// Fills piece `p` from `bytes` (under the lock).
    fn fill_given(
        s: &mut LazyState,
        p: u32,
        bytes: Vec<u8>,
        checked: bool,
        store: &Store,
    ) -> Result<usize, String> {
        if s.loader.is_filled(p) {
            return Ok(0);
        }
        let mut given = Some(bytes);
        let LazyState { loader, fetch, .. } = s;
        let fetch = fetch.clone();
        let mut f = |q: u32, piece: &LazyPiece| match given.take() {
            Some(b) if q == p => Ok(b),
            other => {
                given = other;
                fetch(q, piece)
            }
        };
        loader.trust(checked.then_some(p));
        let r = loader.fill(p, &mut f, &mut |i, d| store.fill(i, d)).map_err(|e| e.to_string());
        loader.trust(None);
        r
    }

    /// The SHA-256 of every piece of the lazy restore in progress, in piece
    /// order (empty without one): for a host that checks the pieces it
    /// downloads itself ([`Ram::lazy_give`] with `checked`).
    pub fn lazy_sums(&self) -> Vec<[u8; 32]> {
        let g = lock(&self.lazy);
        g.as_ref().map_or_else(Vec::new, |s| s.loader.index.pieces.iter().map(|p| p.sha256).collect())
    }

    /// Brings piece `p` in (blocking): fetched outside the lock (a piece
    /// another thread is fetching is waited for), then filled under it. Each
    /// piece is fetched by one thread at a time. `on_fill` runs under the
    /// lock right before the fill (the fault's counters).
    fn bring(&self, p: u32, mut on_fill: impl FnMut(&mut LazyState)) -> Result<(), String> {
        let mut g = lock(&self.lazy);
        loop {
            let Some(s) = g.as_mut() else { return Ok(()) };
            if s.loader.is_filled(p) {
                return Ok(());
            }
            if !s.fetching.contains(&p) {
                break;
            }
            g = self.lazy_cv.wait(g).unwrap_or_else(|e| e.into_inner());
        }
        let s = g.as_mut().expect("checked above");
        s.fetching.insert(p);
        let fetch = s.fetch.clone();
        let piece = s.loader.index.pieces[p as usize].clone();
        drop(g);
        let got = fetch(p, &piece);
        let mut g = lock(&self.lazy);
        let r = match (g.as_mut(), got) {
            (None, _) => Ok(()),
            (Some(s), got) => {
                s.fetching.remove(&p);
                match got {
                    Err(e) => Err(format!("piece {p}: {e}")),
                    Ok(bytes) => {
                        on_fill(s);
                        let r = Self::fill_given(s, p, bytes, false, &self.bytes).map(|_| ());
                        if s.loader.left() == 0 {
                            self.lazy_end(&mut g);
                        }
                        r
                    }
                }
            }
        };
        drop(g);
        self.lazy_cv.notify_all();
        r
    }

    /// Brings in every absent page (blocking): before a save, a hash, a
    /// comparison, which read the whole RAM. The lock is not held while a
    /// piece is fetched.
    pub fn lazy_complete(&self) -> Result<(), String> {
        if self.lazy_left() == 0 {
            return Ok(());
        }
        let order = {
            let g = lock(&self.lazy);
            match g.as_ref() {
                Some(s) => s.loader.index.fetch_order(),
                None => return Ok(()),
            }
        };
        for p in order {
            self.bring(p, |_| {})?;
        }
        Ok(())
    }

    fn complete_or_stop(&self) {
        if let Err(e) = self.lazy_complete() {
            panic!("lazy restore: the RAM cannot be completed: {e}");
        }
    }

    /// Before an access to `[o, o+len)`: brings in its absent pages.
    #[inline]
    fn ensure(&self, o: usize, len: usize) {
        if len != 0 && self.bytes.left.load(Ordering::Acquire) != 0 {
            self.ensure_cold(o, len);
        }
    }

    #[cold]
    #[inline(never)]
    fn ensure_cold(&self, o: usize, len: usize) {
        for i in o >> 12..=(o + len - 1) >> 12 {
            if self.bytes.is_absent(i) {
                self.fault(i);
            }
        }
    }

    /// Page `i` is absent: its piece is fetched (blocking, without holding
    /// the lock: other cores fill theirs meanwhile) and filled. A piece that
    /// cannot be had (network given up, SHA-256 different, a side file
    /// contradicted by the snapshot) stops the machine: going on would give
    /// the guest other bytes than its own.
    #[cold]
    fn fault(&self, i: usize) {
        let mut counted = false;
        // At most two pieces: the page's own, and for a copy whose source
        // was not there yet, the source's (`Loader::route` then names it).
        // A fill by another thread meanwhile can route the page once more.
        for _ in 0..4 {
            let p = {
                let g = lock(&self.lazy);
                if !self.bytes.is_absent(i) {
                    return; // filled meanwhile by another core or the host
                }
                let s = g.as_ref().expect("an absent page without a lazy restore");
                s.loader.route(i).expect("an absent page is written by a piece")
            };
            let r = self.bring(p, |s| {
                if !counted {
                    s.faults += 1;
                    counted = true;
                }
                let mut t = lock(&self.lazy_trace);
                if t.len() < 1 << 20 {
                    t.push(p);
                }
            });
            if let Err(e) = r {
                panic!("lazy restore: page {i} (piece {p}): {e}");
            }
            if !self.bytes.is_absent(i) {
                return;
            }
        }
        panic!("lazy restore: page {i} not written by its piece");
    }

    // ---- Deferred save (ADR 0046) ---------------------------------------

    /// Number of pages (the last one may be shorter).
    pub fn pages(&self) -> usize {
        self.bytes.len.div_ceil(4096)
    }

    /// Starts the write trap over every page (see [`Trap`]); returns its
    /// epoch, which [`Ram::trap_take`] checks (a later start or a restore
    /// changes it). Whoever writes the RAM
    /// directly (the JIT's software TLB) must stop doing so for pages with
    /// the bit set ([`Ram::write_trapped`]).
    pub fn trap_arm(&self) -> u64 {
        // The save reads every page: a lazy restore is completed first.
        self.complete_or_stop();
        self.trap_disarm();
        let pages = self.pages();
        for (w, a) in self.trap.bits.iter().enumerate() {
            let n = (pages - (w * 64).min(pages)).min(64);
            a.store(if n == 64 { u64::MAX } else { (1u64 << n) - 1 }, Ordering::SeqCst);
        }
        self.trap.armed.store(pages, Ordering::SeqCst);
        self.trap.epoch.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// The trap's current epoch ([`Ram::trap_arm`]).
    pub fn trap_epoch(&self) -> u64 {
        self.trap.epoch.load(Ordering::SeqCst)
    }

    /// Ends the trap: bits cleared, kept pages dropped.
    pub fn trap_disarm(&self) {
        let mut kept = lock(&self.trap.kept);
        for a in &self.trap.bits {
            a.store(0, Ordering::SeqCst);
        }
        self.trap.armed.store(0, Ordering::SeqCst);
        kept.clear();
        self.trap.kept_bytes.store(0, Ordering::SeqCst);
    }

    /// True if page `page` (`pa >> 12`) is still to be copied by a deferred
    /// save: a write must go through [`Ram::write`].
    #[inline]
    pub fn write_trapped(&self, page: u64) -> bool {
        if self.trap.armed.load(Ordering::SeqCst) == 0 {
            return false;
        }
        match (page << 12).checked_sub(map::RAM_BASE) {
            Some(o) if o < self.size() => {
                let i = (o >> 12) as usize;
                self.trap.bits[i / 64].load(Ordering::SeqCst) & 1 << (i % 64) != 0
            }
            _ => false,
        }
    }

    /// Bytes of the pages kept for a deferred save (written by the guest
    /// before the save took them).
    pub fn trap_kept_bytes(&self) -> usize {
        self.trap.kept_bytes.load(Ordering::SeqCst)
    }

    /// Before writing `[o, o+len)`: the old bytes of trapped pages.
    #[inline]
    fn before_write(&self, o: usize, len: usize) {
        if self.trap.armed.load(Ordering::SeqCst) != 0 && len != 0 {
            self.keep(o, len);
        }
    }

    #[cold]
    fn keep(&self, o: usize, len: usize) {
        for i in o >> 12..=(o + len - 1) >> 12 {
            let (w, b) = (i / 64, 1u64 << (i % 64));
            if self.trap.bits[w].load(Ordering::SeqCst) & b == 0 {
                continue;
            }
            // Under the lock, the bit cleared only after the copy: a writer
            // that saw it set waits here until the page is safe.
            let mut kept = lock(&self.trap.kept);
            if self.trap.bits[w].load(Ordering::SeqCst) & b != 0 {
                let n = (self.bytes.len - i * 4096).min(4096);
                kept.insert(i, self.bytes.get(i * 4096, n).into());
                self.trap.bits[w].fetch_and(!b, Ordering::SeqCst);
                self.trap.armed.fetch_sub(1, Ordering::SeqCst);
                self.trap.kept_bytes.fetch_add(n, Ordering::SeqCst);
            }
        }
    }

    /// Appends to `out` the bytes, as of the trap's start, of pages
    /// `[from, to)`: kept, or read now (and no longer trapped). `None` if a
    /// restore came after the trap started at `epoch`, or the trap is not on.
    pub fn trap_take(&self, epoch: u64, from: usize, to: usize, out: &mut Vec<u8>) -> Option<()> {
        // A deferred save starts after a lazy restore is complete; this is
        // only the guarantee that it never reads an absent page.
        let (a, b) = (from.min(self.pages()), to.min(self.pages()));
        if b > a {
            self.ensure(a * 4096, ((b - a) * 4096).min(self.bytes.len - a * 4096));
        }
        let mut kept = lock(&self.trap.kept);
        if self.trap.epoch.load(Ordering::SeqCst) != epoch {
            return None;
        }
        for i in from..to.min(self.pages()) {
            let (w, b) = (i / 64, 1u64 << (i % 64));
            let n = (self.bytes.len - i * 4096).min(4096);
            if self.trap.bits[w].load(Ordering::SeqCst) & b != 0 {
                out.extend_from_slice(self.bytes.get(i * 4096, n));
                self.trap.bits[w].fetch_and(!b, Ordering::SeqCst);
                self.trap.armed.fetch_sub(1, Ordering::SeqCst);
            } else {
                let page = kept.remove(&i)?;
                self.trap.kept_bytes.fetch_sub(n, Ordering::SeqCst);
                out.extend_from_slice(&page);
            }
        }
        Some(())
    }

    /// Number of JITs following the written code pages (at most the number
    /// given to [`Ram::with_consumers`]): [`take_code_dirty_for`](Self::take_code_dirty_for)
    /// takes consumer `i`'s list. The lists of the new consumers start empty
    /// (their JITs have no blocks yet); those of the dropped ones are emptied.
    pub fn set_consumers(&self, n: usize) {
        let n = n.clamp(1, self.dirty.len());
        for d in &self.dirty[1..] {
            lock(d).pages.clear();
        }
        self.consumers.store(n, Ordering::SeqCst);
    }

    /// RAM bytes.
    pub fn size(&self) -> u64 {
        self.bytes.len as u64
    }

    /// The RAM bytes as one slice (read-only, with nothing else writing).
    /// Always on 64-bit hosts; on wasm32 only up to 2 GiB - 1 (beyond that,
    /// [`chunks`](Self::chunks)).
    pub fn bytes(&self) -> &[u8] {
        assert!(self.bytes.len <= isize::MAX as usize, "RAM beyond isize::MAX: use Ram::chunks");
        self.complete_or_stop();
        self.bytes.get(0, self.bytes.len)
    }

    /// The RAM in pieces of [`RAM_CHUNK`] bytes (the last one shorter), in
    /// order: beyond 2 GiB on wasm32 there is no slice of the whole RAM.
    pub fn chunks(&self) -> impl Iterator<Item = &[u8]> {
        self.complete_or_stop();
        let len = self.bytes.len;
        (0..len.div_ceil(RAM_CHUNK))
            .map(move |i| self.bytes.get(i * RAM_CHUNK, (len - i * RAM_CHUNK).min(RAM_CHUNK)))
    }

    /// [`vetro_snapshot::hash64`] of the whole RAM, without a slice of the
    /// whole RAM (same value: the pieces are multiples of 8 bytes).
    pub fn hash(&self) -> u64 {
        const P: u64 = 0x0000_0100_0000_01b3;
        let mut h: u64 = 0xcbf2_9ce4_8422_2325 ^ self.bytes.len as u64;
        for c in self.chunks() {
            let (words, rest) = c.as_chunks::<8>();
            for w in words {
                h = (h ^ u64::from_le_bytes(*w)).wrapping_mul(P).rotate_left(23);
            }
            for &b in rest {
                h = (h ^ u64::from(b)).wrapping_mul(P);
            }
        }
        h = (h ^ (h >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        h = (h ^ (h >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        h ^ (h >> 31)
    }

    /// The content of a snapshot's `RAM ` section ([`vetro_snapshot::blocks`]
    /// format, as [`vetro_snapshot::compress`] at `level`) in chunks of about
    /// 1 MiB, in order: no buffer as large as the snapshot (ADR 0028). Two
    /// calls give the same bytes.
    pub fn save_chunks(&self, level: vetro_snapshot::Level, emit: &mut dyn FnMut(&[u8])) {
        const PAGE: usize = vetro_snapshot::BLOCK;
        self.complete_or_stop();
        let len = self.bytes.len;
        vetro_snapshot::blocks::encode(
            len,
            level,
            &|i| self.bytes.get(i * PAGE, (len - i * PAGE).min(PAGE)),
            emit,
        );
    }

    /// True if the two RAMs have the same bytes.
    pub fn same_bytes(&self, other: &Ram) -> bool {
        self.size() == other.size() && self.chunks().zip(other.chunks()).all(|(a, b)| a == b)
    }

    /// Watches the physical page `page` (`pa >> 12`); false if it is not RAM.
    pub fn watch_code(&self, page: u64) -> bool {
        let Some(i) = (page << 12).checked_sub(map::RAM_BASE).map(|o| (o >> 12) as usize) else {
            return false;
        };
        if (i as u64) << 12 >= self.size() {
            return false;
        }
        let (w, b) = (i / 64, 1u64 << (i % 64));
        if self.code[w].fetch_or(b, Ordering::SeqCst) & b == 0 {
            self.watched.fetch_add(1, Ordering::SeqCst);
        }
        true
    }

    /// True if the physical page `page` is watched.
    pub fn is_watched(&self, page: u64) -> bool {
        match (page << 12).checked_sub(map::RAM_BASE) {
            Some(o) if o < self.size() => {
                let i = (o >> 12) as usize;
                self.code[i / 64].load(Ordering::SeqCst) & 1 << (i % 64) != 0
            }
            _ => false,
        }
    }

    /// Appends to `out` the watched pages written since then (consumer 0).
    pub fn take_code_dirty(&self, out: &mut Vec<u64>) {
        self.take_code_dirty_for(0, out);
    }

    /// Like [`take_code_dirty`](Self::take_code_dirty) for consumer `i`.
    pub fn take_code_dirty_for(&self, i: usize, out: &mut Vec<u64>) {
        let mut d = lock(&self.dirty[i]);
        if !d.pages.is_empty() {
            out.extend(core::mem::take(&mut d.pages));
        }
    }

    /// Publishes (`addr` != 0) or withdraws (0) consumer `i`'s code flag
    /// (ADR 0093): the host address of an aligned u32 (in its JIT's
    /// memory) to which every page added to its list stores 1, under the
    /// list's lock. Once this returns with 0, nobody stores to the old one.
    pub fn set_code_flag(&self, i: usize, addr: usize) {
        if let Some(d) = self.dirty.get(i) {
            let mut d = lock(d);
            d.flag = addr;
            if addr != 0 && !d.pages.is_empty() {
                // SAFETY: as in `touch`.
                unsafe { AtomicU32::from_ptr(addr as *mut u32) }.store(1, Ordering::SeqCst);
            }
        }
    }

    /// Marks dirty (and no longer watched) the pages of `[o, o+len)`
    /// (offset into RAM); true if there was at least one.
    #[inline]
    fn touch(&self, o: usize, len: usize) -> bool {
        if self.watched.load(Ordering::SeqCst) == 0 || len == 0 {
            return false;
        }
        let mut hit = false;
        for i in o >> 12..=(o + len - 1) >> 12 {
            let (w, b) = (i / 64, 1u64 << (i % 64));
            if self.code[w].load(Ordering::SeqCst) & b != 0
                && self.code[w].fetch_and(!b, Ordering::SeqCst) & b != 0
            {
                self.watched.fetch_sub(1, Ordering::SeqCst);
                let page = (map::RAM_BASE >> 12) + i as u64;
                for d in &self.dirty[..self.consumers.load(Ordering::SeqCst)] {
                    let mut d = lock(d);
                    d.pages.insert(page);
                    if d.flag != 0 {
                        // SAFETY: a published code flag (`set_code_flag`):
                        // an aligned u32 that stays valid until it is
                        // withdrawn under this same lock.
                        unsafe { AtomicU32::from_ptr(d.flag as *mut u32) }.store(1, Ordering::SeqCst);
                    }
                }
                hit = true;
            }
        }
        hit
    }

    /// A write that also says whether it touched watched code: `None`
    /// outside RAM.
    pub fn write_watched(&self, pa: u64, data: &[u8]) -> Option<bool> {
        let o = self.range(pa, data.len())?;
        self.ensure(o, data.len());
        self.before_write(o, data.len());
        self.bytes.store(o, data);
        Some(self.touch(o, data.len()))
    }

    /// Offset in `bytes` of `[pa, pa+len)`, if entirely inside RAM.
    #[inline]
    fn range(&self, pa: u64, len: usize) -> Option<usize> {
        let off = pa.checked_sub(map::RAM_BASE)?;
        (off.checked_add(len as u64)? <= self.bytes.len as u64).then_some(off as usize)
    }

    /// Offset of the 4 KiB page of `pa` if it is all RAM (for
    /// [`Ram::word`]).
    #[inline]
    pub(crate) fn page_offset(&self, pa: u64) -> Option<usize> {
        let o = self.range(pa & !0xfff, 4096)?;
        // The page's words are then read with `word`, without checks: it is
        // brought in now (and a page never becomes absent again until the
        // next restore, which drops the cached offset with every whole step).
        self.ensure(o, 4096);
        Some(o)
    }

    /// The aligned 32-bit word at offset `o` (inside a page from
    /// [`Ram::page_offset`]), as [`Ram::read`] reads it.
    #[inline]
    pub(crate) fn word(&self, o: usize) -> u32 {
        let p = self.bytes.ptr.wrapping_add(o);
        assert!(p.addr().is_multiple_of(4) && o + 4 <= self.bytes.len);
        self.bytes.check(o, 4);
        // SAFETY: inside the bytes, aligned (checked above).
        unsafe { AtomicU32::from_ptr(p.cast()).load(Ordering::Relaxed) }
    }

    pub fn read(&self, pa: u64, buf: &mut [u8]) -> bool {
        match self.range(pa, buf.len()) {
            Some(o) => {
                self.ensure(o, buf.len());
                self.bytes.load(o, buf);
                true
            }
            None => false,
        }
    }

    pub fn write(&self, pa: u64, data: &[u8]) -> bool {
        self.write_watched(pa, data).is_some()
    }

    /// Atomic compare-and-exchange of `old.len()` (1, 2, 4 or 8, aligned)
    /// bytes at `pa` (exclusives, ADR 0042): writes `new` if the bytes are
    /// `old`. `None` outside RAM or for another size.
    pub fn cmpxchg(&self, pa: u64, old: &[u8], new: &[u8]) -> Option<bool> {
        let n = old.len();
        if n != new.len() || !matches!(n, 1 | 2 | 4 | 8) || !pa.is_multiple_of(n as u64) {
            return None;
        }
        let o = self.range(pa, n)?;
        let le = |b: &[u8]| {
            let mut v = [0u8; 8];
            v[..n].copy_from_slice(b);
            u64::from_le_bytes(v)
        };
        self.ensure(o, n);
        self.before_write(o, n);
        let ok = self.bytes.cmpxchg(o, n, le(old), le(new));
        if ok {
            self.touch(o, n);
        }
        Some(ok)
    }

    /// Host address of the RAM bytes (for the JIT's software TLB). Raw: whoever
    /// uses it must leave absent pages alone ([`Ram::lazy_left`], ADR 0078).
    pub fn host_ptr(&self) -> *mut u8 {
        self.bytes.ptr
    }
}

#[cfg(test)]
pub(crate) fn sha256_for_test(b: &[u8]) -> [u8; 32] {
    vetro_snapshot::sha256::sha256(b)
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// A mutex of the cores' slots, ignoring poisoning.
pub(crate) fn lock_slot<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    lock(m)
}

// ---- Snapshot (M6, ADR 0015) -------------------------------------------------

/// The RAM bytes in 4 KiB pages: zero pages take no space,
/// the others are compressed (`vetro_snapshot::compress`). Watching
/// code pages is not guest state: on restore every watched page
/// counts as written, so the JIT discards the blocks translated from the
/// earlier RAM.
impl vetro_snapshot::Snapshot for Ram {
    /// The same format as [`vetro_snapshot::compress`] on the whole RAM,
    /// written page by page ([`Ram::save_chunks`]).
    fn save(&self, w: &mut vetro_snapshot::Writer) {
        let level = w.level();
        self.save_chunks(level, &mut |c| w.raw(c));
    }

    /// Like [`vetro_snapshot::decompress_into`] on the whole RAM. Absent pages
    /// must be zero: only those that are not already zero are written, so a
    /// freshly allocated RAM stays untouched (in the browser, pages never
    /// written take no memory).
    fn restore(&mut self, r: &mut vetro_snapshot::Reader<'_>) -> vetro_snapshot::Result<()> {
        self.restore_from(r)
    }
}

/// Where the content of a snapshot's `RAM ` section comes from: a
/// [`vetro_snapshot::Reader`] over the whole file, or the chunks of a file read
/// little by little ([`Machine::load_state_stream`](crate::Machine::load_state_stream)).
pub trait RamSource {
    /// The next `n` bytes.
    fn take(&mut self, n: usize) -> vetro_snapshot::Result<&[u8]>;
}

impl RamSource for vetro_snapshot::Reader<'_> {
    fn take(&mut self, n: usize) -> vetro_snapshot::Result<&[u8]> {
        self.raw(n)
    }
}

impl Ram {
    /// Restores the RAM from the content of the `RAM ` section (see
    /// [`vetro_snapshot::Snapshot::restore`] for [`Ram`]), from any
    /// [`RamSource`]. Nothing else may use the RAM meanwhile.
    pub fn restore_from(&self, r: &mut dyn RamSource) -> vetro_snapshot::Result<()> {
        const PAGE: usize = vetro_snapshot::BLOCK;
        // A lazy restore in progress is replaced (its absent pages are
        // written now) and a deferred save no longer describes this RAM.
        self.lazy_cancel();
        self.trap.epoch.fetch_add(1, Ordering::SeqCst);
        self.trap_disarm();
        struct Src<'a>(&'a mut dyn RamSource);
        impl vetro_snapshot::blocks::Source for Src<'_> {
            fn take(&mut self, n: usize) -> vetro_snapshot::Result<&[u8]> {
                self.0.take(n)
            }
        }
        struct Dst<'a>(&'a Ram);
        impl vetro_snapshot::blocks::Target for Dst<'_> {
            fn block_mut(&mut self, i: usize) -> &mut [u8] {
                let len = self.0.bytes.len;
                // SAFETY: the restore has the RAM to itself (see above).
                unsafe { self.0.bytes.get_mut_shared(i * PAGE, (len - i * PAGE).min(PAGE)) }
            }
        }
        let len = self.bytes.len;
        let pages = len.div_ceil(PAGE);
        let mut present = vec![0u64; pages.div_ceil(64)];
        vetro_snapshot::blocks::decode(&mut Src(r), len, &mut Dst(self), &mut |i| {
            present[i / 64] |= 1 << (i % 64)
        })?;
        for i in 0..pages {
            if present[i / 64] & 1 << (i % 64) == 0 {
                // SAFETY: as above.
                let p = unsafe { self.bytes.get_mut_shared(i * PAGE, (len - i * PAGE).min(PAGE)) };
                if !vetro_snapshot::is_zero(p) {
                    p.fill(0);
                }
            }
        }
        self.touch(0, len);
        Ok(())
    }
}

impl GuestRam for Ram {
    fn read(&self, addr: u64, buf: &mut [u8]) -> Result<(), RamError> {
        if Ram::read(self, addr, buf) { Ok(()) } else { Err(RamError { addr, len: buf.len() }) }
    }
    fn write(&mut self, addr: u64, data: &[u8]) -> Result<(), RamError> {
        if Ram::write(self, addr, data) { Ok(()) } else { Err(RamError { addr, len: data.len() }) }
    }
}

/// A shared reference to the RAM as a [`GuestRam`]: the devices of a
/// parallel machine, whose cores keep using it (ADR 0042).
pub struct RamRef<'a>(pub &'a Ram);

impl GuestRam for RamRef<'_> {
    fn read(&self, addr: u64, buf: &mut [u8]) -> Result<(), RamError> {
        if self.0.read(addr, buf) { Ok(()) } else { Err(RamError { addr, len: buf.len() }) }
    }
    fn write(&mut self, addr: u64, data: &[u8]) -> Result<(), RamError> {
        if self.0.write(addr, data) { Ok(()) } else { Err(RamError { addr, len: data.len() }) }
    }
}

// SAFETY: the board is reached only through `BoardCell`'s lock; its devices
// and their backends are Rust data (disks fed by the host, displays in
// memory), so any core's thread may service them while holding the lock.
unsafe impl Send for Board {}

/// RAM, platform and time.
pub struct Board {
    /// Shared with the cores of a parallel machine (ADR 0042).
    pub ram: Arc<Ram>,
    pub virt: Virt,
    /// Current value of CNTPCT_EL0.
    pub cntpct: u64,
    /// Something may have changed the level of an interrupt line
    /// (MMIO access, timer register): `update_irqs` must be called.
    pub(crate) irq_dirty: bool,
    /// An access to a virtio-mmio slot: the device must be serviced.
    pub(crate) virtio_dirty: bool,
    /// After the last virtio service a virtio-blk request is waiting for
    /// data from the host (`BlockError::NotReady`): the machine executes no
    /// instructions until they arrive (`Stop::Blocked`).
    pub(crate) host_wait: bool,
    /// The cores' IRQ lines as seen without the lock, and their wakeups
    /// (ADR 0042).
    pub(crate) cores: Arc<Cores>,
    /// Devices serviced since the network stack last looked (cores in
    /// parallel: whoever touches a device services it, core 0 polls the
    /// stack).
    pub(crate) serviced: bool,
    /// Virtio slots (bit k = slot k) serviced only on core 0's thread while
    /// the cores run in parallel (ADR 0069): the GPU whose renderer draws
    /// with the WebGL context of the host's thread. Another core that
    /// touches one leaves it to core 0 ([`Cores::host_due`]). Host
    /// configuration, not machine state: not in snapshots.
    pub(crate) host_slots: u32,
}

impl Board {
    pub fn new(ram_size: u64, now_secs: u64) -> Self {
        Self::with_cpus(ram_size, now_secs, 1)
    }

    /// A board for `cpus` cores (a redistributor and a timer each).
    pub fn with_cpus(ram_size: u64, now_secs: u64, cpus: usize) -> Self {
        Board {
            ram: Arc::new(Ram::with_consumers(ram_size, cpus)),
            virt: Virt::with_cpus(now_secs, cpus),
            cntpct: 0,
            irq_dirty: true,
            virtio_dirty: false,
            host_wait: false,
            cores: Arc::new(Cores::new(cpus)),
            serviced: false,
            host_slots: 0,
        }
    }

    /// Something may have changed the GIC's state: the cached lines are
    /// stale. With the cores in parallel the lines are recomputed at once
    /// and a core whose line rose is woken (ADR 0042).
    pub(crate) fn lines_changed(&mut self) {
        let c = &self.cores;
        if !c.parallel.load(Ordering::SeqCst) {
            for s in &c.slots {
                s.irq.store(IRQ_UNKNOWN, Ordering::SeqCst);
            }
            return;
        }
        for (i, s) in c.slots.iter().enumerate() {
            let l = if self.virt.irq_line_of(i) { IRQ_HIGH } else { IRQ_LOW };
            if s.irq.swap(l, Ordering::SeqCst) != IRQ_HIGH && l == IRQ_HIGH {
                c.kick(i);
            }
        }
    }

    /// Brings the levels of all lines to the GIC.
    pub fn update_irqs(&mut self) {
        self.virt.update_irqs(self.cntpct);
        self.lines_changed();
        self.irq_dirty = false;
        if self.cores.parallel.load(Ordering::Relaxed) {
            // Each core's next timer deadline, which it watches without the lock.
            for (i, s) in self.cores.slots.iter().enumerate() {
                let d = self.virt.timers[i].next_deadline(self.cntpct).unwrap_or(u64::MAX);
                s.deadline.store(d, Ordering::SeqCst);
            }
        }
    }

    /// With the cores in parallel, a change is applied at once: devices
    /// serviced, lines and deadlines updated (nobody polls `irq_dirty`).
    /// `core` is the core whose thread this is (0 = the host's).
    fn settle(&mut self, core: usize) {
        if self.cores.parallel.load(Ordering::Relaxed) {
            if self.virtio_dirty {
                self.service_virtio_on(core);
            }
            self.update_irqs();
        }
    }

    /// Runs the virtio devices on top of RAM (on the host's thread: all
    /// of them).
    pub fn service_virtio(&mut self) {
        self.service_virtio_on(0);
    }

    /// [`Board::service_virtio`] on core `core`'s thread: with the cores in
    /// parallel, a core other than 0 leaves the host's slots
    /// ([`Board::host_slots`]) to core 0 (ADR 0069), which
    /// [`Board::host_slot_touched`] called.
    pub(crate) fn service_virtio_on(&mut self, core: usize) {
        let skip = if core != 0 && self.cores.parallel.load(Ordering::Relaxed) { self.host_slots } else { 0 };
        let Board { ram, virt, .. } = self;
        virt.service_virtio_except(&mut RamRef(ram), skip);
        self.host_wait = (0..map::VIRTIO_SLOTS as u32).any(|k| {
            self.virt.virtio(k).and_then(|t| t.device_as::<VirtioBlk>()).is_some_and(VirtioBlk::has_pending)
        });
        self.lines_changed();
        self.virtio_dirty = false;
        self.irq_dirty = true;
        self.serviced = true;
        if self.cores.parallel.load(Ordering::Relaxed) {
            // The network stack may have work now (a frame from the guest):
            // core 0 polls it before time moves on.
            self.cores.net_deadline.store(0, Ordering::SeqCst);
            self.cores.kick(0);
        }
    }

    /// Drives input line `line` of the PL061 GPIO: line 3
    /// (`vetro_platform::pl061::POWER_KEY_LINE`) is the power key
    /// (`gpio-keys`, KEY_POWER). The interrupt reaches the guest before the
    /// next instruction. It is a host input: the host goes through
    /// `Machine::gpio_input` (or `Machine::input`), which records it for
    /// replay (M10, ADR 0019); called here directly it escapes the log.
    pub fn gpio_input(&mut self, line: u32, level: bool) {
        self.virt.gpio_mut().set_input(line, level);
        self.lines_changed();
        self.irq_dirty = true;
        self.settle(0);
    }

    /// Virtio slot `slot` wants servicing: if it is one of the host's slots
    /// and the cores run in parallel, core 0 is asked to service it on its
    /// thread (ADR 0069); any core may be the caller.
    pub(crate) fn host_slot_touched(&mut self, slot: u32) {
        if self.host_slots & (1 << slot) != 0 && self.cores.parallel.load(Ordering::Relaxed) {
            self.cores.host_due.store(true, Ordering::SeqCst);
            self.cores.kick(0);
        }
    }

    fn mmio_touched(&mut self, pa: u64) {
        let virtio_end = map::VIRTIO_BASE + map::VIRTIO_SLOTS * map::VIRTIO_SLOT_SIZE;
        if (map::VIRTIO_BASE..virtio_end).contains(&pa) {
            // ADR 0106: a line the access lowered falls in the GIC now, so a
            // device that raises it again before the next `update_irqs` makes
            // a rising edge (cores in turns or in parallel alike).
            self.virt.virtio_accessed(((pa - map::VIRTIO_BASE) / map::VIRTIO_SLOT_SIZE) as u32);
        }
        self.lines_changed();
        self.irq_dirty = true;
        if (map::VIRTIO_BASE..virtio_end).contains(&pa) {
            self.virtio_dirty = true;
            if self.virt.current_cpu() != 0 {
                self.host_slot_touched(((pa - map::VIRTIO_BASE) / map::VIRTIO_SLOT_SIZE) as u32);
            }
        }
        self.settle(self.virt.current_cpu());
    }
}

/// [`Slot::irq`]: not computed since the last change.
const IRQ_UNKNOWN: u8 = 0;
const IRQ_LOW: u8 = 1;
const IRQ_HIGH: u8 = 2;

/// What every core needs to see of the others without the board's lock
/// (ADR 0042): its IRQ line, a way to wake it, and with the cores in parallel
/// their coordination (`machine::parallel`).
pub(crate) struct Cores {
    pub slots: Vec<Slot>,
    /// The cores run on host threads at the same time: lines are computed
    /// eagerly and TLBIs and code watches are broadcast.
    pub parallel: AtomicBool,
    /// With the cores in parallel: the clock (steps of every core plus the
    /// time skipped when all wait; CNTPCT is that of `clock / n`). On a
    /// cache line of its own: every core adds to it, and the flags around
    /// it are read by every core on every step.
    pub clock: Line<AtomicU64>,
    /// Cores waiting in WFI.
    pub idle: AtomicUsize,
    /// The host wants the cores to stop (`Machine::stop_parallel`).
    pub stop: AtomicBool,
    /// A change of the clock's rate is in progress (ADR 0103): every other
    /// core adds its steps to the clock and waits until it is lowered.
    pub pause: AtomicBool,
    /// With the cores in parallel: the clock's divisor, cores × guest CPU
    /// speed (ADR 0051). Changed only while every core is paused.
    pub rate: AtomicU64,
    /// A core powered the machine off (1) or reset it (2).
    pub halt: AtomicU8,
    /// Clock value of the network stack's next deadline (`u64::MAX` none),
    /// for the jump of time when every core waits.
    pub net_deadline: AtomicU64,
    /// Clock value at which the host's current quantum ends (`Machine::run`
    /// of core 0): time never goes beyond it, neither by a jump nor by the
    /// instructions of the other cores (they wait for the next quantum), so
    /// the guest waits for the host as with the cores in turns (ADR 0039).
    pub horizon: AtomicU64,
    /// Clock steps skipped by the all-idle time jumps since core 0 last
    /// looked (its `perf.wfi_steps`, as with the cores in turns).
    pub skipped: AtomicU64,
    /// Another core left the host's slots (`Board::host_slots`) to be
    /// serviced: core 0 services them on its thread at its next look
    /// (ADR 0069).
    pub host_due: AtomicBool,
    /// A core whose host thread died (`Core::fail`): its index, 0 = none
    /// (core 0 runs on the host's own thread).
    pub lost: AtomicUsize,
}

/// A value on cache lines of its own (128 bytes: two 64-byte lines, as
/// adjacent-line prefetchers pair them), so that writes to it do not slow
/// the reads of its neighbours on other host cores (false sharing).
#[repr(align(128))]
pub(crate) struct Line<T>(pub T);

impl<T> core::ops::Deref for Line<T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.0
    }
}

/// One core's shared state, on cache lines of its own (see [`Line`]): each
/// core reads its slot on every step, other cores write to it.
#[allow(dead_code)] // the parallel cores' fields: machine::parallel
#[repr(align(128))]
pub(crate) struct Slot {
    /// Its IRQ line (`IRQ_*`).
    irq: AtomicU8,
    /// Bumped by every kick; a core waiting in WFI wakes when it changes.
    pub kick: AtomicU32,
    /// The kick count the core last looked at ([`Slot::clear_kick`]).
    seen: AtomicU32,
    /// Set by a kick: the core's JIT run ends at the next region boundary.
    pub abort: Arc<AtomicBool>,
    /// Address of the core's `JitState` step limit (0 = none): a kick writes
    /// zero there, so the dispatcher returns at the next block.
    pub limit: AtomicUsize,
    /// For sleeping in WFI.
    pub sleep: Mutex<()>,
    pub wake: Condvar,
    /// Requests from the other cores ([`Request`]) and how many were applied.
    pub inbox: Mutex<Vec<Request>>,
    pub posted: AtomicU64,
    pub applied: AtomicU64,
    /// Powered on, and the CPU_ON that started it (entry, context).
    pub on: AtomicBool,
    pub start: Mutex<Option<(u64, u64)>>,
    /// Clock value at which this core, waiting in WFI, wants to wake (its
    /// timer deadline), `u64::MAX` = none, 0 = not waiting.
    pub wait_until: AtomicU64,
    /// With the cores in parallel: its generic timer's next deadline
    /// (CNTPCT, `u64::MAX` = none), as of the last `update_irqs`.
    pub deadline: AtomicU64,
    /// Waiting for core 0's host to move the horizon ([`Cores::horizon`]):
    /// a core other than 0 that reached it runs no further, so guest time
    /// never runs ahead of the host (`machine::parallel`).
    pub held: AtomicBool,
    /// Its host thread is inside `Core::run` (ADR 0103): a change of the
    /// clock's rate waits for it to pause. Outside, it does not touch the
    /// clock, and it reloads the rate when it comes back.
    pub inside: AtomicBool,
    /// Paused for a change of the clock's rate ([`Cores::pause`]), its
    /// steps in the clock.
    pub paused: AtomicBool,
}

impl Slot {
    /// The core looks at what kicked it (requests, lines, stop).
    pub fn clear_kick(&self) {
        self.seen.store(self.kick.load(Ordering::SeqCst), Ordering::SeqCst);
    }

    /// Kicked since [`Slot::clear_kick`].
    pub fn kick_seen(&self) -> bool {
        self.kick.load(Ordering::SeqCst) != self.seen.load(Ordering::SeqCst)
    }

    /// Requests from other cores not yet applied.
    pub fn has_requests(&self) -> bool {
        self.posted.load(Ordering::SeqCst) > self.applied.load(Ordering::SeqCst)
    }
}

/// What a core asks of another one in parallel (applied between runs, then
/// acknowledged through [`Slot::applied`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Request {
    /// A TLBI that was broadcast (the local form).
    Tlbi(TlbiOp, u64),
    /// A page now holds translated code: no more direct writes to it from the
    /// JIT's software TLB.
    Watch(u64),
}

#[allow(dead_code)] // the coordination of the parallel cores: machine::parallel
impl Cores {
    /// The cores' shared state as text, for diagnostics (ADR 0106): per
    /// core whether it is on, its IRQ line as last computed, kicks posted
    /// and looked at, its WFI wake time (0 = not waiting), its timer
    /// deadline, whether it waits for the host's horizon, requests posted
    /// and applied; then the clock, the waiting cores, the horizon and the
    /// network deadline. Reads only (no lock).
    pub(crate) fn debug_text(&self) -> String {
        let l = |v: u64| if v == u64::MAX { "none".to_string() } else { v.to_string() };
        let mut s = format!(
            "parallel={} clock={} idle={} horizon={} net_deadline={} stop={} halt={} lost={}",
            self.parallel.load(Ordering::SeqCst) as u8,
            self.clock.load(Ordering::SeqCst),
            self.idle.load(Ordering::SeqCst),
            l(self.horizon.load(Ordering::SeqCst)),
            l(self.net_deadline.load(Ordering::SeqCst)),
            self.stop.load(Ordering::SeqCst) as u8,
            self.halt.load(Ordering::SeqCst),
            self.lost.load(Ordering::SeqCst)
        );
        for (i, c) in self.slots.iter().enumerate() {
            let irq = match c.irq.load(Ordering::SeqCst) {
                IRQ_HIGH => "high",
                IRQ_LOW => "low",
                _ => "unknown",
            };
            s += &format!(
                "\ncore {i}: on={} irq={irq} kick={} seen={} wait_until={} deadline={} held={} posted={} applied={}",
                c.on.load(Ordering::SeqCst) as u8,
                c.kick.load(Ordering::SeqCst),
                c.seen.load(Ordering::SeqCst),
                l(c.wait_until.load(Ordering::SeqCst)),
                l(c.deadline.load(Ordering::SeqCst)),
                c.held.load(Ordering::SeqCst) as u8,
                c.posted.load(Ordering::SeqCst),
                c.applied.load(Ordering::SeqCst)
            );
        }
        s
    }

    fn new(n: usize) -> Self {
        Cores {
            slots: (0..n)
                .map(|i| Slot {
                    irq: AtomicU8::new(IRQ_UNKNOWN),
                    kick: AtomicU32::new(0),
                    seen: AtomicU32::new(0),
                    abort: Arc::new(AtomicBool::new(false)),
                    limit: AtomicUsize::new(0),
                    sleep: Mutex::new(()),
                    wake: Condvar::new(),
                    inbox: Mutex::new(Vec::new()),
                    posted: AtomicU64::new(0),
                    applied: AtomicU64::new(0),
                    on: AtomicBool::new(i == 0),
                    start: Mutex::new(None),
                    wait_until: AtomicU64::new(0),
                    deadline: AtomicU64::new(u64::MAX),
                    held: AtomicBool::new(false),
                    inside: AtomicBool::new(false),
                    paused: AtomicBool::new(false),
                })
                .collect(),
            parallel: AtomicBool::new(false),
            clock: Line(AtomicU64::new(0)),
            idle: AtomicUsize::new(0),
            stop: AtomicBool::new(false),
            pause: AtomicBool::new(false),
            rate: AtomicU64::new(1),
            halt: AtomicU8::new(0),
            net_deadline: AtomicU64::new(u64::MAX),
            horizon: AtomicU64::new(u64::MAX),
            skipped: AtomicU64::new(0),
            host_due: AtomicBool::new(false),
            lost: AtomicUsize::new(0),
        }
    }

    /// Moves the horizon (core 0's host starts a quantum) and wakes the cores
    /// that wait for it ([`Slot::held`]), without a kick: a kick would end
    /// the JIT runs of the cores that are not waiting.
    pub fn set_horizon(&self, h: u64) {
        self.horizon.store(h, Ordering::SeqCst);
        for s in &self.slots[1..] {
            if s.held.load(Ordering::SeqCst) {
                let _g = lock(&s.sleep);
                s.wake.notify_all();
            }
        }
    }

    /// Wakes every core that sleeps on its slot (the pause is over, ADR
    /// 0103), without a kick.
    pub fn wake_all(&self) {
        for s in &self.slots {
            let _g = lock(&s.sleep);
            s.wake.notify_all();
        }
    }

    /// Wakes core `i`: out of a WFI wait, and out of its JIT run at the next
    /// region boundary.
    pub fn kick(&self, i: usize) {
        let s = &self.slots[i];
        s.kick.fetch_add(1, Ordering::SeqCst);
        s.abort.store(true, Ordering::SeqCst);
        let at = s.limit.load(Ordering::SeqCst);
        if at != 0 {
            // SAFETY: the core published the address of its JitState's
            // limit, an aligned u64 that lives as long as its JIT
            // (`machine::parallel`).
            unsafe { AtomicU64::from_ptr(at as *mut u64) }.store(0, Ordering::SeqCst);
        }
        let _g = lock(&s.sleep);
        s.wake.notify_all();
    }

    /// Posts `r` to every other core that is on, kicking them; returns the
    /// count each must reach (`(core, posted)`), for [`Cores::acked`].
    pub fn broadcast(&self, from: usize, r: Request) -> Vec<(usize, u64)> {
        let mut out = Vec::new();
        for (i, s) in self.slots.iter().enumerate() {
            if i == from || !s.on.load(Ordering::SeqCst) {
                continue;
            }
            let n = {
                let mut q = lock(&s.inbox);
                q.push(r);
                s.posted.fetch_add(1, Ordering::SeqCst) + 1
            };
            out.push((i, n));
            self.kick(i);
        }
        out
    }

    /// True if every core in `waits` has applied its requests up to the count.
    pub fn acked(&self, waits: &[(usize, u64)]) -> bool {
        waits.iter().all(|&(i, n)| {
            let s = &self.slots[i];
            s.applied.load(Ordering::SeqCst) >= n || !s.on.load(Ordering::SeqCst)
        })
    }

    /// Takes core `i`'s pending requests; [`Cores::done`] acknowledges them.
    pub fn take(&self, i: usize) -> Vec<Request> {
        core::mem::take(&mut *lock(&self.slots[i].inbox))
    }

    pub fn done(&self, i: usize, n: usize) {
        self.slots[i].applied.fetch_add(n as u64, Ordering::SeqCst);
    }

    /// Core `i`'s IRQ line from the cache, or `None` if it must be computed.
    fn cached_irq(&self, i: usize) -> Option<bool> {
        match self.slots[i].irq.load(Ordering::SeqCst) {
            IRQ_HIGH => Some(true),
            IRQ_LOW => Some(false),
            _ => None,
        }
    }
}

/// The board shared by the cores (ADR 0042): the devices behind a lock, the
/// RAM and the cores' lines outside it. `borrow` and `borrow_mut` take the
/// lock (the names of the single-threaded `RefCell` it replaces).
pub struct BoardCell {
    dev: Mutex<Board>,
    ram: Arc<Ram>,
    pub(crate) cores: Arc<Cores>,
    /// The socket tap (ADR 0092): off unless asked, fed by every core.
    pub(crate) tap: crate::socktap::SockTap,
    /// Debug builds: the thread holding the lock, so that taking it again on
    /// the same thread panics instead of hanging.
    #[cfg(debug_assertions)]
    owner: AtomicUsize,
}

/// A guard of [`BoardCell`]: the board, locked.
pub struct BoardGuard<'a> {
    g: MutexGuard<'a, Board>,
    #[cfg(debug_assertions)]
    owner: &'a AtomicUsize,
}

impl core::ops::Deref for BoardGuard<'_> {
    type Target = Board;
    fn deref(&self) -> &Board {
        &self.g
    }
}

impl core::ops::DerefMut for BoardGuard<'_> {
    fn deref_mut(&mut self) -> &mut Board {
        &mut self.g
    }
}

#[cfg(debug_assertions)]
impl Drop for BoardGuard<'_> {
    fn drop(&mut self) {
        self.owner.store(0, Ordering::SeqCst);
    }
}

#[cfg(debug_assertions)]
fn thread_tag() -> usize {
    thread_local!(static TAG: u8 = const { 0 });
    TAG.with(|t| core::ptr::from_ref(t).addr())
}

impl BoardCell {
    pub fn new(b: Board) -> Self {
        BoardCell {
            ram: b.ram.clone(),
            cores: b.cores.clone(),
            tap: crate::socktap::SockTap::default(),
            dev: Mutex::new(b),
            #[cfg(debug_assertions)]
            owner: AtomicUsize::new(0),
        }
    }

    /// Takes the board's lock (one at a time: the guard must be dropped
    /// before the same thread takes it again).
    pub fn borrow(&self) -> BoardGuard<'_> {
        #[cfg(debug_assertions)]
        assert_ne!(
            self.owner.load(Ordering::SeqCst),
            thread_tag(),
            "board lock taken twice by the same thread"
        );
        let g = lock(&self.dev);
        #[cfg(debug_assertions)]
        self.owner.store(thread_tag(), Ordering::SeqCst);
        BoardGuard {
            g,
            #[cfg(debug_assertions)]
            owner: &self.owner,
        }
    }

    pub fn borrow_mut(&self) -> BoardGuard<'_> {
        self.borrow()
    }

    /// The RAM, without the lock.
    pub fn ram(&self) -> &Ram {
        &self.ram
    }

    #[allow(dead_code)] // machine::parallel
    pub(crate) fn ram_arc(&self) -> &Arc<Ram> {
        &self.ram
    }

    /// The RAM, for a host thread that gives a lazy restore's pieces
    /// ([`Ram::lazy_give`], ADR 0078) while the machine runs elsewhere.
    pub fn ram_shared(&self) -> Arc<Ram> {
        self.ram.clone()
    }
}

fn mmio_size(len: usize) -> Option<u8> {
    matches!(len, 1 | 2 | 4 | 8).then_some(len as u8)
}

/// Physical memory of core `core`: RAM (without the lock), otherwise the MMIO
/// bus (an access of 1, 2, 4 or 8 bytes; whatever does not respond is a
/// decode error). `consumer` is the JIT whose written code pages it takes.
pub(crate) struct Phys<'a> {
    pub cell: &'a BoardCell,
    pub core: usize,
    pub consumer: usize,
    /// Broadcast requests posted by this core whose acknowledgement it
    /// still has to wait for (parallel cores, `machine::parallel`).
    pub waits: &'a mut Vec<(usize, u64)>,
    /// A device was accessed (read or written) through this value: the
    /// interrupt lines or the virtio devices may want attention.
    pub mmio: bool,
}

impl<'a> Phys<'a> {
    /// Core `core` with consumer 0 and no broadcasts (one JIT, cores in turns).
    pub fn single(cell: &'a BoardCell, core: usize, waits: &'a mut Vec<(usize, u64)>) -> Self {
        Phys { cell, core, consumer: 0, waits, mmio: false }
    }

    fn parallel(&self) -> bool {
        self.cell.cores.parallel.load(Ordering::Relaxed)
    }
}

impl PhysMemory for Phys<'_> {
    #[inline]
    fn read_ram(&mut self, pa: u64, buf: &mut [u8]) -> bool {
        self.cell.ram.read(pa, buf)
    }

    fn read(&mut self, pa: u64, buf: &mut [u8]) -> Result<(), BusError> {
        if self.cell.ram.read(pa, buf) {
            return Ok(());
        }
        let size = mmio_size(buf.len()).ok_or(BusError::Slave)?;
        let mut b = self.cell.borrow_mut();
        b.virt.set_current_cpu(self.core);
        self.mmio = true;
        let v = b.virt.bus.read(pa, size).ok_or(BusError::Decode)?;
        buf.copy_from_slice(&v.to_le_bytes()[..buf.len()]);
        b.mmio_touched(pa);
        Ok(())
    }

    fn write(&mut self, pa: u64, data: &[u8]) -> Result<(), BusError> {
        if self.cell.ram.write(pa, data) {
            return Ok(());
        }
        let size = mmio_size(data.len()).ok_or(BusError::Slave)?;
        let mut v = [0u8; 8];
        v[..data.len()].copy_from_slice(data);
        let mut b = self.cell.borrow_mut();
        b.virt.set_current_cpu(self.core);
        self.mmio = true;
        if !b.virt.bus.write(pa, size, u64::from_le_bytes(v)) {
            return Err(BusError::Decode);
        }
        b.mmio_touched(pa);
        Ok(())
    }

    fn cmpxchg(&mut self, pa: u64, old: &[u8], new: &[u8]) -> Result<bool, BusError> {
        if let Some(ok) = self.cell.ram.cmpxchg(pa, old, new) {
            return Ok(ok);
        }
        // 16 bytes (STXP of two doublewords), or not RAM: read, compare and
        // write under the board's lock, which every 16-byte exclusive takes.
        let _g = self.cell.borrow_mut();
        let mut cur = [0u8; 16];
        let cur = &mut cur[..old.len()];
        if !self.cell.ram.read(pa, cur) {
            return Err(BusError::Decode);
        }
        if cur != old {
            return Ok(false);
        }
        self.cell.ram.write(pa, new);
        Ok(true)
    }

    fn tlbi_broadcast(&mut self, op: TlbiOp, xt: u64) {
        if self.parallel() {
            let local = local_tlbi(op);
            let w = self.cell.cores.broadcast(self.core, Request::Tlbi(local, xt));
            self.waits.extend(w);
        }
    }
}

/// The local form of a broadcast TLBI.
fn local_tlbi(op: TlbiOp) -> TlbiOp {
    use TlbiOp::*;
    match op {
        Vmalle1is => Vmalle1,
        Vae1is => Vae1,
        Aside1is => Aside1,
        Vaae1is => Vaae1,
        Vale1is => Vale1,
        Vaale1is => Vaale1,
        other => other,
    }
}

/// Physical memory for the JIT: RAM only, with the code pages
/// watched.
impl SysPhys for Phys<'_> {
    fn ram_read(&mut self, pa: u64, buf: &mut [u8]) -> bool {
        self.cell.ram.read(pa, buf)
    }
    fn ram_write(&mut self, pa: u64, data: &[u8]) -> Option<bool> {
        self.cell.ram.write_watched(pa, data)
    }
    fn watch_code(&mut self, page: u64) -> bool {
        let fresh = !self.cell.ram.is_watched(page);
        let ok = self.cell.ram.watch_code(page);
        if ok && fresh && self.parallel() {
            let w = self.cell.cores.broadcast(self.core, Request::Watch(page));
            self.waits.extend(w);
        }
        ok
    }
    fn watch_ready(&mut self, _page: u64) -> bool {
        // With the cores in parallel a newly watched page is translated only
        // once the others no longer write to it directly.
        self.waits.is_empty()
    }
    fn is_watched(&self, page: u64) -> bool {
        self.cell.ram.is_watched(page)
    }
    fn write_trapped(&self, page: u64) -> bool {
        self.cell.ram.write_trapped(page)
    }
    fn take_code_dirty(&mut self, out: &mut Vec<u64>) {
        self.cell.ram.take_code_dirty_for(self.consumer, out)
    }
    fn ram_region(&mut self) -> Option<(u64, *mut u8, usize)> {
        let r = &self.cell.ram;
        // With a lazy restore in progress (ADR 0078) the region stays: the
        // JIT fills a software TLB entry for a page only right after an
        // access to that page through `ram_read`/`ram_write` succeeded
        // (`SysHost::ld`/`st`), and those bring an absent page in first; a
        // page never becomes absent again before the next restore, which
        // empties the software TLB (new TLB epoch). So translated code never
        // reaches an absent page directly, at full speed. A JIT that filled
        // entries some other way (ahead of an access) would break this:
        // `machine::lazy` tests run the JIT over poisoned absent pages.
        Some((map::RAM_BASE, r.bytes.ptr, r.bytes.len))
    }
}

/// The environment of core `core`: its IRQ line, its generic timer, its GIC
/// CPU interface (ICC_*).
pub(crate) struct Env<'a> {
    pub cell: &'a BoardCell,
    pub core: usize,
    /// CNTPCT for the counter reads, if the caller computes it (the parallel
    /// cores' shared clock); otherwise the board's.
    pub now: Option<u64>,
    /// Cores in parallel, the interpreter: the core's instructions not yet
    /// added to the shared clock. They are added (and `now` computed) only
    /// when a timer or GIC register is accessed, not on every instruction.
    pub lazy: Option<LazyClock<'a>>,
    /// A timer or GIC register was read or written through this value.
    pub touched: bool,
}

impl<'a> Env<'a> {
    pub fn new(cell: &'a BoardCell, core: usize) -> Self {
        Env { cell, core, now: None, lazy: None, touched: false }
    }

    /// Adds the pending instructions of `lazy` to the shared clock and sets
    /// `now`, before a timer or GIC register is accessed: so a counter read
    /// on any core is never behind one made before on another.
    fn settle_clock(&mut self) {
        if let Some(l) = self.lazy.as_mut() {
            let d = core::mem::take(l.pending);
            // One for one here; the core adds the waiting cores' share of
            // them at its next flush (`machine::parallel`).
            *l.unscaled += d;
            let c = if d > 0 {
                l.clock.fetch_add(d, Ordering::SeqCst) + d
            } else {
                l.clock.load(Ordering::SeqCst)
            };
            self.now = Some((l.counter)(c / l.div));
        }
    }
}

/// The shared clock as an interpreter step sees it ([`Env::lazy`]).
pub(crate) struct LazyClock<'a> {
    pub clock: &'a AtomicU64,
    pub pending: &'a mut u64,
    /// Steps added one for one (their share is added later).
    pub unscaled: &'a mut u64,
    /// The machine's cores (CNTPCT is the counter of `clock / div`).
    pub div: u64,
    /// Steps to CNTPCT.
    pub counter: fn(u64) -> u64,
}

/// The CPU interface's "no interrupt" INTID.
const SPURIOUS: u64 = 1023;

impl CpuEnv for Env<'_> {
    fn irq_line(&mut self) -> bool {
        let cores = &self.cell.cores;
        if let Some(l) = cores.cached_irq(self.core) {
            return l;
        }
        // Computed and stored under the lock, so a change made meanwhile by
        // another core cannot be overwritten with a stale level.
        let b = self.cell.borrow();
        let l = b.virt.irq_line_of(self.core);
        cores.slots[self.core].irq.store(if l { IRQ_HIGH } else { IRQ_LOW }, Ordering::SeqCst);
        l
    }

    fn read_sysreg(&mut self, reg: EnvReg) -> u64 {
        use EnvReg::*;
        self.touched = true;
        self.settle_clock();
        let mut b = self.cell.borrow_mut();
        if let Some(n) = self.now {
            b.cntpct = b.cntpct.max(n);
        }
        let c = self.now.unwrap_or(b.cntpct);
        b.virt.set_current_cpu(self.core);
        let v = &mut b.virt;
        let r = match reg {
            CntfrqEl0 => u64::from(map::CNTFRQ_HZ),
            CntpctEl0 => c,
            CntvctEl0 => v.timer_mut().cntvct(c),
            CntpTvalEl0 => v.timer_mut().cntp_tval(c),
            CntpCtlEl0 => v.timer_mut().cntp_ctl(c),
            CntpCvalEl0 => v.timer_mut().cntp_cval(),
            CntvTvalEl0 => v.timer_mut().cntv_tval(c),
            CntvCtlEl0 => v.timer_mut().cntv_ctl(c),
            CntvCvalEl0 => v.timer_mut().cntv_cval(),
            IccPmrEl1 => v.gic().read_pmr(),
            IccIar1El1 => v.gic_mut().read_iar1(),
            IccHppir1El1 => v.gic().read_hppir1(),
            IccBpr1El1 => v.gic().read_bpr1(),
            IccRprEl1 => v.gic().read_rpr(),
            IccCtlrEl1 => v.gic().read_ctlr(),
            IccSreEl1 => v.gic().read_sre(),
            IccIgrpen1El1 => v.gic().read_igrpen1(),
            IccAp1r0El1 => v.gic().read_ap1r0(),
            // Vetro's GIC has only group 1 (Linux does not use group 0).
            IccIar0El1 | IccHppir0El1 => SPURIOUS,
            IccBpr0El1 | IccAp0r0El1 | IccIgrpen0El1 => 0,
            // Write-only registers: the CPU never reads them.
            IccEoir0El1 | IccEoir1El1 | IccDirEl1 | IccSgi1rEl1 | IccAsgi1rEl1 | IccSgi0rEl1 => 0,
        };
        if matches!(reg, IccIar1El1) {
            b.lines_changed();
        }
        r
    }

    fn write_sysreg(&mut self, reg: EnvReg, value: u64) {
        use EnvReg::*;
        self.touched = true;
        self.settle_clock();
        let mut b = self.cell.borrow_mut();
        if let Some(n) = self.now {
            b.cntpct = b.cntpct.max(n);
        }
        let c = self.now.unwrap_or(b.cntpct);
        b.irq_dirty = true;
        b.virt.set_current_cpu(self.core);
        let v = &mut b.virt;
        match reg {
            CntpTvalEl0 => v.timer_mut().set_cntp_tval(c, value),
            CntpCtlEl0 => v.timer_mut().set_cntp_ctl(value),
            CntpCvalEl0 => v.timer_mut().set_cntp_cval(value),
            CntvTvalEl0 => v.timer_mut().set_cntv_tval(c, value),
            CntvCtlEl0 => v.timer_mut().set_cntv_ctl(value),
            CntvCvalEl0 => v.timer_mut().set_cntv_cval(value),
            IccPmrEl1 => v.gic_mut().write_pmr(value),
            IccEoir1El1 => v.gic_mut().write_eoir1(value),
            IccDirEl1 => v.gic_mut().write_dir(value),
            IccSgi1rEl1 | IccAsgi1rEl1 => v.gic_mut().write_sgi1r(value),
            IccBpr1El1 => v.gic_mut().write_bpr1(value),
            IccCtlrEl1 => v.gic_mut().write_ctlr(value),
            IccSreEl1 => v.gic_mut().write_sre(value),
            IccIgrpen1El1 => v.gic_mut().write_igrpen1(value),
            IccAp1r0El1 => v.gic_mut().write_ap1r0(value),
            // Group 0 absent; CNTFRQ/CNTPCT/CNTVCT and the read-only ones do not
            // get here (the CPU rejects the write).
            _ => {}
        }
        b.lines_changed();
        let core = b.virt.current_cpu();
        b.settle(core);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vetro_platform::gic::*;
    use vetro_platform::timer::CTL_ENABLE;

    /// ADR 0107: a RAM that cannot be had is said, not a panic later.
    #[test]
    fn reserve_ram_says_whether_the_ram_can_be_had() {
        assert!(reserve_ram(1 << 20, None));
        assert!(!reserve_ram(1 << 20, Some(1 << 19)), "over the limit");
        assert!(reserve_ram(1 << 20, Some(1 << 20)));
        assert!(!reserve_ram(u64::MAX, None), "more than the host can address");
    }

    /// ADR 0093: a write to a watched page raises the code flag of every
    /// consumer that has published one (also one published with pages
    /// already pending), and none after it was withdrawn.
    #[test]
    fn a_written_code_page_raises_the_published_code_flags() {
        let ram = Ram::with_consumers(1 << 20, 2);
        ram.set_consumers(2);
        let flags = [AtomicU32::new(0), AtomicU32::new(0)];
        let addr = |i: usize| flags[i].as_ptr().addr();
        ram.set_code_flag(0, addr(0));
        let page = map::RAM_BASE >> 12;
        assert!(ram.watch_code(page));
        assert_eq!(ram.write_watched(map::RAM_BASE + 8, &[1]), Some(true));
        assert_eq!(flags[0].load(Ordering::SeqCst), 1, "published: raised");
        assert_eq!(flags[1].load(Ordering::SeqCst), 0, "not published: untouched");
        // Consumer 1 publishes with a page pending: raised at once.
        ram.set_code_flag(1, addr(1));
        assert_eq!(flags[1].load(Ordering::SeqCst), 1);
        // Withdrawn: no store any more.
        let mut out = Vec::new();
        ram.take_code_dirty_for(0, &mut out);
        flags[0].store(0, Ordering::SeqCst);
        ram.set_code_flag(0, 0);
        assert!(ram.watch_code(page));
        assert_eq!(ram.write_watched(map::RAM_BASE + 8, &[2]), Some(true));
        assert_eq!(flags[0].load(Ordering::SeqCst), 0, "withdrawn: untouched");
    }

    /// A consumer that takes nothing for long (a core parked with CPU
    /// hotplug, ADR 0074) holds each written code page once: the same page
    /// watched and written again a thousand times is one entry, not a
    /// thousand. Red with the list it was (one entry per write).
    #[test]
    fn a_parked_consumer_holds_each_dirty_page_once() {
        let ram = Ram::with_consumers(1 << 20, 2);
        ram.set_consumers(2);
        let page = map::RAM_BASE >> 12;
        for _ in 0..1000 {
            assert!(ram.watch_code(page));
            assert_eq!(ram.write_watched(map::RAM_BASE + 8, &[1]), Some(true));
            let mut out = Vec::new();
            ram.take_code_dirty_for(0, &mut out);
            assert_eq!(out, [page], "consumer 0 takes it every time");
        }
        let mut out = Vec::new();
        ram.take_code_dirty_for(1, &mut out);
        assert_eq!(out, [page], "the parked consumer: once");
    }

    /// The RAM in pieces (hash, page-by-page snapshot) gives the same bytes as
    /// the `vetro-snapshot` functions on the whole RAM: snapshots and logs stay
    /// the same between the host and wasm32 with more than 2 GiB.
    #[test]
    fn ram_a_pezzi_come_la_ram_intera() {
        use vetro_snapshot::{Reader, Snapshot, Writer};
        // More than one RAM_CHUNK piece is not needed: the piece logic is the
        // same, and an odd length exercises the short last piece.
        let size = 3 * 4096 * 64 + 4096 * 3 + 520;
        let ram = Ram::new(size as u64);
        for (i, pa) in [0u64, 4096 * 7 + 13, 4096 * 100, size as u64 - 9].into_iter().enumerate() {
            let data: Vec<u8> = (0..9).map(|k| (i * 31 + k * 7 + 1) as u8).collect();
            assert!(ram.write(map::RAM_BASE + pa, &data));
        }
        let incompressible: Vec<u8> =
            (0..4096u32).map(|k| (k.wrapping_mul(2654435761) >> 13) as u8).collect();
        assert!(ram.write(map::RAM_BASE + 4096 * 50, &incompressible));
        assert_eq!(ram.hash(), vetro_snapshot::hash64(ram.bytes()));
        let mut a = Writer::new();
        ram.save(&mut a);
        let mut b = Writer::new();
        vetro_snapshot::compress(&mut b, ram.bytes());
        assert_eq!(a.as_bytes(), b.as_bytes(), "same format as compress");
        // Restore over a dirty RAM: absent pages go back to zero.
        let mut other = Ram::new(size as u64);
        assert!(other.write(map::RAM_BASE + 4096 * 9, &[0xaa; 100]));
        other.restore(&mut Reader::new(a.as_bytes())).unwrap();
        assert!(other.same_bytes(&ram));
        assert_eq!(other.hash(), ram.hash());
        // A different length is rejected.
        let mut small = Ram::new(4096);
        assert!(small.restore(&mut Reader::new(a.as_bytes())).is_err());
    }

    fn board_with_vtimer_enabled() -> BoardCell {
        let b = BoardCell::new(Board::new(1 << 20, 0));
        {
            let mut bb = b.borrow_mut();
            let bus = &mut bb.virt.bus;
            bus.write(map::GICR_BASE + GICR_WAKER, 4, 0);
            bus.write(map::GICD_BASE + GICD_CTLR, 4, u64::from(GICD_CTLR_ENABLE_GRP1));
            bus.write(map::GICR_BASE + GICR_SGI_BASE + GICR_IGROUPR0, 4, 0xFFFF_FFFF);
            bus.write(map::GICR_BASE + GICR_SGI_BASE + GICR_ISENABLER0, 4, 1 << map::PPI_VTIMER);
        }
        let mut env = Env::new(&b, 0);
        env.write_sysreg(EnvReg::IccPmrEl1, 0xF0);
        env.write_sysreg(EnvReg::IccIgrpen1El1, 1);
        b
    }

    /// The cached IRQ line follows every GIC change: timer expiring
    /// (`update_irqs`), acknowledge (read of ICC_IAR1), EOI (write) and
    /// MMIO accesses. Without the clears the CPU would see the stale level.
    #[test]
    fn linea_irq_in_cache_segue_il_gic() {
        let b = board_with_vtimer_enabled();
        let mut env = Env::new(&b, 0);
        b.borrow_mut().update_irqs();
        assert!(!env.irq_line());
        assert_eq!(b.cores.cached_irq(0), Some(false), "the level stays cached");

        env.write_sysreg(EnvReg::CntvCvalEl0, 100);
        env.write_sysreg(EnvReg::CntvCtlEl0, CTL_ENABLE);
        b.borrow_mut().cntpct = 100;
        b.borrow_mut().update_irqs();
        assert!(env.irq_line(), "the expired timer raises the line");

        assert_eq!(env.read_sysreg(EnvReg::IccIar1El1), u64::from(map::PPI_VTIMER));
        assert!(!env.irq_line(), "after the acknowledge the interrupt is active, no longer pending");

        env.write_sysreg(EnvReg::CntvCtlEl0, 0);
        b.borrow_mut().update_irqs();
        env.write_sysreg(EnvReg::IccEoir1El1, u64::from(map::PPI_VTIMER));
        assert!(!env.irq_line());

        // An MMIO access to the GIC clears the cache: an SGI pending again.
        let mut waits = Vec::new();
        let mut phys = Phys::single(&b, 0, &mut waits);
        phys.write(map::GICR_BASE + GICR_SGI_BASE + GICR_ISENABLER0, &1u32.to_le_bytes()).unwrap();
        phys.write(map::GICR_BASE + GICR_SGI_BASE + GICR_ISPENDR0, &1u32.to_le_bytes()).unwrap();
        assert!(env.irq_line(), "SGI 0 enabled and made pending via MMIO");
    }

    /// The power key pressed by the host: `gpio_input` marks the lines
    /// to update (the `Machine::run` loop calls `update_irqs` before
    /// the next instruction) and INTID 39 reaches the CPU.
    #[test]
    fn tasto_di_spegnimento_dall_host() {
        use vetro_platform::pl061;
        let b = board_with_vtimer_enabled();
        let intid = map::SPI_BASE + map::GPIO_SPI;
        {
            let mut bb = b.borrow_mut();
            let bus = &mut bb.virt.bus;
            bus.write(map::GICD_BASE + GICD_IGROUPR + 4, 4, 0xFFFF_FFFF);
            bus.write(map::GICD_BASE + GICD_ISENABLER + 4, 4, 1 << (intid % 32));
            let m = 1u64 << pl061::POWER_KEY_LINE;
            bus.write(map::GPIO_BASE + pl061::IBE, 1, m);
            bus.write(map::GPIO_BASE + pl061::IE, 1, m);
            bb.update_irqs();
        }
        let mut env = Env::new(&b, 0);
        assert!(!env.irq_line());
        b.borrow_mut().gpio_input(pl061::POWER_KEY_LINE, true);
        assert!(b.borrow().irq_dirty, "the lines must be brought to the GIC");
        b.borrow_mut().update_irqs();
        assert!(env.irq_line());
        assert_eq!(env.read_sysreg(EnvReg::IccIar1El1), u64::from(intid));
    }
}
