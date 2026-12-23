//! virtio-blk (virtio v1.2, §5.2) and block backends.
//!
//! One request queue. Each request: a readable 16-byte header
//! (type, reserved, sector), data, a writable status byte at the end.
//! Types handled: IN, OUT, FLUSH, GET_ID; the others answer UNSUPP.
//! Sectors are always 512 bytes, whatever `blk_size` is.
//!
//! Choices:
//! - a request without a complete header or without the status byte: queue
//!   error (DEVICE_NEEDS_RESET), like QEMU's `virtio_error`;
//! - data not a multiple of 512, access past the capacity, write to a
//!   read-only disk, backend error: status IOERR;
//! - the length in the used ring is the one actually written (data + status);
//! - I/O proceeds in 64 KiB chunks, without allocating the whole
//!   request;
//! - [`BlockError::NotReady`] (data not arrived yet, e.g. an image
//!   downloaded in pieces in M5) leaves the request pending: it is retried from
//!   scratch at the next `service`, before popping others. Requests are
//!   idempotent, so repeating them is safe.

use core::any::Any;
use std::collections::{BTreeMap, BTreeSet};

use super::*;

pub const BLK_SECTOR_SIZE: u64 = 512;

pub const T_IN: u32 = 0;
pub const T_OUT: u32 = 1;
pub const T_FLUSH: u32 = 4;
pub const T_GET_ID: u32 = 8;

pub const S_OK: u8 = 0;
pub const S_IOERR: u8 = 1;
pub const S_UNSUPP: u8 = 2;

pub const F_SIZE_MAX: u64 = 1 << 1;
pub const F_SEG_MAX: u64 = 1 << 2;
pub const F_RO: u64 = 1 << 5;
pub const F_BLK_SIZE: u64 = 1 << 6;
pub const F_FLUSH: u64 = 1 << 9;

/// Length of the GET_ID identifier.
pub const ID_BYTES: usize = 20;
/// Maximum chunk for each call to the backend.
const CHUNK: u64 = 64 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BlockError {
    /// Backend I/O error.
    Io,
    /// Sectors past the end of the disk.
    OutOfRange,
    /// Write to a read-only backend.
    ReadOnly,
    /// Data not available yet: retry later.
    NotReady,
    /// No room to hold the write (ADR 0088, amendment): the copy-on-write
    /// layer cannot get the memory for a new cluster. Nothing was written;
    /// the request waits, unacknowledged, like [`NotReady`](Self::NotReady),
    /// and [`BlockBackend::full`] says why, so that the host stops the
    /// machine cleanly instead of retrying.
    Full,
}

/// Disk as seen by the device. `sector` in 512-byte units; the buffers
/// are multiples of 512.
pub trait BlockBackend: Any {
    /// Size in bytes (a multiple of 512).
    fn size(&self) -> u64;
    fn read_only(&self) -> bool {
        false
    }
    fn read_sectors(&mut self, sector: u64, buf: &mut [u8]) -> Result<(), BlockError>;
    fn write_sectors(&mut self, sector: u64, data: &[u8]) -> Result<(), BlockError>;
    fn flush(&mut self) -> Result<(), BlockError>;
    /// Whether a write could not be held ([`BlockError::Full`]) and waits.
    fn full(&self) -> bool {
        false
    }
    /// Called before a write of `len` bytes from `sector` is split into
    /// pieces: a backend that may run out of room refuses the whole write
    /// here ([`BlockError::Full`]), so that no piece of it is applied.
    fn prepare_write(&mut self, _sector: u64, _len: u64) -> Result<(), BlockError> {
        Ok(())
    }
    /// Backend state in snapshots (M6, ADR 0015). Usually none: the
    /// data lives outside (a file, an image over HTTP) and the backend is a
    /// link that the host recreates before the restore. Backends holding their
    /// own data written by the guest (in-memory disk, copy-on-write layer)
    /// save it here.
    fn save_state(&self, _w: &mut vetro_snapshot::Writer) {}
    fn restore_state(&mut self, _r: &mut vetro_snapshot::Reader<'_>) -> vetro_snapshot::Result<()> {
        Ok(())
    }
    /// [`restore_state`](Self::restore_state) from a pulled source (ADR 0088
    /// step 3): the state's `len` bytes are next in `r`, materialised by
    /// default; the copy-on-write layer reads its clusters as they come.
    fn restore_state_pulled(
        &mut self,
        r: &mut vetro_snapshot::PullReader<'_>,
        len: u64,
    ) -> vetro_snapshot::Result<()> {
        r.with_taken(len, |r| self.restore_state(r))
    }
}

/// Byte range of `len` bytes from sector `sector`, if it fits in `size`. A
/// position on a disk is always a `u64`: `usize` is 32 bits in WebAssembly and
/// a disk is larger than 4 GiB (ADR 0113).
fn byte_range(size: u64, sector: u64, len: u64) -> Result<core::ops::Range<u64>, BlockError> {
    let start = sector.checked_mul(BLK_SECTOR_SIZE).ok_or(BlockError::OutOfRange)?;
    let end = start.checked_add(len).ok_or(BlockError::OutOfRange)?;
    if end > size || !len.is_multiple_of(BLK_SECTOR_SIZE) {
        return Err(BlockError::OutOfRange);
    }
    Ok(start..end)
}

/// In-memory disk.
#[derive(Clone, Debug, Default)]
pub struct MemBackend {
    data: Vec<u8>,
    read_only: bool,
}

impl MemBackend {
    /// Zeroed disk of `size` bytes (rounded up to 512).
    pub fn new(size: u64) -> Self {
        Self::from_vec(vec![0; size as usize])
    }

    /// Disk with the given contents, padded with zeros up to 512.
    pub fn from_vec(mut data: Vec<u8>) -> Self {
        let pad = data.len().next_multiple_of(BLK_SECTOR_SIZE as usize);
        data.resize(pad, 0);
        Self { data, read_only: false }
    }

    pub fn read_only(mut self) -> Self {
        self.read_only = true;
        self
    }

    pub fn data(&self) -> &[u8] {
        &self.data
    }

    /// [`byte_range`] inside `data`, whose length is a `usize`.
    fn range(&self, sector: u64, len: usize) -> Result<core::ops::Range<usize>, BlockError> {
        let r = byte_range(self.data.len() as u64, sector, len as u64)?;
        Ok(r.start as usize..r.end as usize)
    }
}

impl BlockBackend for MemBackend {
    fn size(&self) -> u64 {
        self.data.len() as u64
    }
    fn read_only(&self) -> bool {
        self.read_only
    }
    fn read_sectors(&mut self, sector: u64, buf: &mut [u8]) -> Result<(), BlockError> {
        let r = self.range(sector, buf.len())?;
        buf.copy_from_slice(&self.data[r]);
        Ok(())
    }
    fn write_sectors(&mut self, sector: u64, data: &[u8]) -> Result<(), BlockError> {
        if self.read_only {
            return Err(BlockError::ReadOnly);
        }
        let r = self.range(sector, data.len())?;
        self.data[r].copy_from_slice(data);
        Ok(())
    }
    fn flush(&mut self) -> Result<(), BlockError> {
        Ok(())
    }
    /// Writable: the whole contents (the guest may have written them), in
    /// compressed blocks. Read-only (the base of a copy-on-write) it is
    /// an image that doesn't change: only its hash, to check that at
    /// restore the same one is attached.
    fn save_state(&self, w: &mut vetro_snapshot::Writer) {
        w.u64(u64::from(self.read_only));
        if self.read_only {
            w.u64(vetro_snapshot::hash64(&self.data));
        } else {
            vetro_snapshot::compress(w, &self.data);
        }
    }
    fn restore_state(&mut self, r: &mut vetro_snapshot::Reader<'_>) -> vetro_snapshot::Result<()> {
        r.expect_u64("read-only flag of the in-memory disk", u64::from(self.read_only))?;
        if self.read_only {
            return r.expect_u64("hash of the in-memory disk", vetro_snapshot::hash64(&self.data));
        }
        self.data.fill(0);
        vetro_snapshot::decompress_into(r, &mut self.data, |_| {})
    }
}

/// Copy-on-write layer over a backend used read-only (e.g.
/// an image downloaded in pieces): writes end up in in-memory clusters of
/// [`CowBackend::CLUSTER`] bytes, reads prefer the
/// written clusters. A partial write of a cluster copies it first
/// from the base.
///
/// For the persistent overlay (M6, ADR 0017) it also keeps the set of
/// clusters written since the last [`take_dirty`](Self::take_dirty): whoever
/// keeps the clusters in a file (CLI, OPFS in the browser) writes only those.
/// It is host bookkeeping, not guest state: it doesn't go into snapshots,
/// and after a restore it is emptied (whoever persists compares all clusters).
pub struct CowBackend<B: BlockBackend> {
    base: B,
    /// Reference-counted (ADR 0107): a deferred save shares them instead of
    /// copying; a write to one it still holds copies it first.
    clusters: BTreeMap<u64, vetro_snapshot::Shared>,
    dirty: BTreeSet<u64>,
    /// Most clusters it may hold (tests and measurements); `usize::MAX` by default.
    limit: usize,
    /// A write could not get its clusters ([`BlockError::Full`]).
    full: bool,
    /// Clusters of a phone saved while positions were cut to 32 bits (ADR
    /// 0113), under the number they were given then; empty for any other.
    cut: BTreeMap<u64, vetro_snapshot::Shared>,
    /// Cluster ranges the guest never writes, as the host declares them
    /// ([`base_only`](Self::base_only)).
    base_only: Vec<core::ops::Range<u64>>,
}

/// In a saved disk larger than 4 GiB, set in the size: its clusters are under
/// their true numbers, and the `cut` ones follow (ADR 0113).
const TRUE_POSITIONS: u64 = 1 << 63;

impl<B: BlockBackend> CowBackend<B> {
    pub const CLUSTER: u64 = 4096;
    /// Clusters in 4 GiB: where a position cut to 32 bits starts again from 0.
    const WRAP: u64 = (1 << 32) / Self::CLUSTER;
    /// A piece that started below a multiple of 4 GiB went on past `WRAP`, by
    /// less than its own length ([`CHUNK`]).
    const PAST_WRAP: u64 = CHUNK / Self::CLUSTER;

    pub fn new(base: B) -> Self {
        Self {
            base,
            clusters: BTreeMap::new(),
            dirty: BTreeSet::new(),
            limit: usize::MAX,
            full: false,
            cut: BTreeMap::new(),
            base_only: Vec::new(),
        }
    }

    /// Declares that the guest never writes the bytes `[start, end)` of the
    /// disk (the read-only system partitions). Used only for a phone saved
    /// with cut positions: a cluster of it with a number in there belongs to a
    /// position 4, 8 or 12 GiB further on, and these bytes are the base's.
    pub fn base_only(&mut self, start: u64, end: u64) {
        self.base_only.push(start.div_ceil(Self::CLUSTER)..end / Self::CLUSTER);
    }

    /// What a phone saved with cut positions holds for cluster `c` (ADR 0113):
    /// what the code that saved it gave the guest for it, except in the ranges
    /// the guest never writes. Several clusters may share one. For the first
    /// clusters past a multiple of 4 GiB there may be two: from a piece that
    /// crossed it and from one that began after it. Which is newer is not
    /// saved; the first wins, because f2fs writes in long requests and few of
    /// them begin in those 60 KiB.
    fn cut_cluster(&self, c: u64) -> Option<&vetro_snapshot::Shared> {
        if self.cut.is_empty() || self.base_only.iter().any(|r| r.contains(&c)) {
            return None;
        }
        let k = c % Self::WRAP;
        let crossed = if c >= Self::WRAP { self.cut.get(&(Self::WRAP + k)) } else { None };
        crossed.or_else(|| self.cut.get(&k))
    }

    /// Clusters of a phone saved with cut positions that covered bytes the guest
    /// never writes ([`CowBackend::base_only`]): what the guest read of them
    /// before, its own memory may still hold (ADR 0113).
    pub fn covered(&self) -> usize {
        self.cut.keys().filter(|&&k| self.base_only.iter().any(|r| r.contains(&k))).count()
    }

    /// Cluster `c` has just been written, all of it, at its own position: what
    /// the phone was saved with for it is let go, unless another position may
    /// still need it. Those are the ones below `c` the guest can write
    /// (`metadata`, for the first MiB of `/data` past 8 GiB). The ones above
    /// are 4 GiB further into `/data`: f2fs reuses the lowest free segments
    /// (`alloc_mode=reuse`), so it gets there only with 4 GiB of data, more
    /// than the page that saved such a phone could hold (ADR 0113). Without
    /// this a phone that rewrites its files held them twice.
    fn let_go(&mut self, c: u64) {
        if self.cut.is_empty() || c < Self::WRAP {
            return;
        }
        let k = c % Self::WRAP;
        let needed = (k..c)
            .step_by(Self::WRAP as usize)
            .any(|a| !self.clusters.contains_key(&a) && !self.base_only.iter().any(|r| r.contains(&a)));
        if !needed {
            self.cut.remove(&k);
            self.cut.remove(&(Self::WRAP + k));
        }
    }

    pub fn base(&self) -> &B {
        &self.base
    }

    pub fn base_mut(&mut self) -> &mut B {
        &mut self.base
    }

    /// The most clusters it may hold (`usize::MAX`: no limit but memory);
    /// a write past it is [`BlockError::Full`]. For tests and measurements.
    pub fn set_limit(&mut self, clusters: usize) {
        self.limit = clusters;
    }

    /// The clusters of `[pos, pos + len)` a write needs new memory for: not
    /// written yet, or shared with a save in progress (copied first, ADR 0107).
    fn missing(&self, pos: u64, len: u64) -> usize {
        if len == 0 {
            return 0;
        }
        let (first, last) = (pos / Self::CLUSTER, (pos + len - 1) / Self::CLUSTER);
        (first..=last)
            .filter(|c| self.clusters.get(c).is_none_or(|d| std::sync::Arc::strong_count(d) > 1))
            .count()
    }

    /// Room for `n` more clusters: the limit, then the heap, asked for
    /// fallibly and given back (ADR 0088, amendment: out of memory a write
    /// stops the machine cleanly, it does not trap inside the device).
    fn room_for(&mut self, n: usize) -> Result<(), BlockError> {
        let fits = self.dirty_clusters().checked_add(n).is_some_and(|t| t <= self.limit) && {
            let mut probe: Vec<u8> = Vec::new();
            probe.try_reserve_exact(n.saturating_mul(Self::CLUSTER as usize + 64)).is_ok()
        };
        if fits {
            Ok(())
        } else {
            self.full = true;
            Err(BlockError::Full)
        }
    }

    /// A zeroed cluster buffer of `len` bytes, its room asked for fallibly first.
    fn fresh(&mut self, len: usize) -> Result<vetro_snapshot::Shared, BlockError> {
        let mut v: Vec<u8> = Vec::new();
        if v.try_reserve_exact(len + 16).is_err() {
            self.full = true;
            return Err(BlockError::Full);
        }
        drop(v);
        Ok(zeroed(len))
    }

    /// Number of written clusters.
    pub fn dirty_clusters(&self) -> usize {
        self.clusters.len() + self.cut.len()
    }

    /// The clusters written by the guest since the last call, in order.
    pub fn take_dirty(&mut self) -> Vec<u64> {
        core::mem::take(&mut self.dirty).into_iter().collect()
    }

    /// The data of cluster `c`, if it has been written.
    pub fn cluster(&self, c: u64) -> Option<&[u8]> {
        self.clusters.get(&c).map(|d| &d[..])
    }

    /// All the written clusters, in index order.
    pub fn clusters(&self) -> impl Iterator<Item = (u64, &[u8])> {
        self.clusters.iter().map(|(&c, d)| (c, &d[..]))
    }

    /// Sets cluster `c` with the data of a saved overlay (as long as the
    /// cluster in the disk). It doesn't count as a guest write.
    pub fn load_cluster(&mut self, c: u64, data: &[u8]) -> Result<(), BlockError> {
        if c >= self.size().div_ceil(Self::CLUSTER) {
            return Err(BlockError::OutOfRange);
        }
        if data.len() != self.cluster_len(c) {
            return Err(BlockError::Io);
        }
        self.clusters.insert(c, data.into());
        Ok(())
    }

    /// Size of cluster `c` (the last one may be shorter).
    fn cluster_len(&self, c: u64) -> usize {
        (self.base.size() - c * Self::CLUSTER).min(Self::CLUSTER) as usize
    }

    /// Applies `f(cluster, offset in the cluster, start, end)` to every piece
    /// of the range `[pos, pos + len)` split by cluster.
    fn pieces(
        pos: u64,
        len: usize,
        mut f: impl FnMut(u64, usize, usize, usize) -> Result<(), BlockError>,
    ) -> Result<(), BlockError> {
        let mut done = 0usize;
        while done < len {
            let at = pos + done as u64;
            let (c, off) = (at / Self::CLUSTER, (at % Self::CLUSTER) as usize);
            let n = (Self::CLUSTER as usize - off).min(len - done);
            f(c, off, done, done + n)?;
            done += n;
        }
        Ok(())
    }
}

impl<B: BlockBackend> BlockBackend for CowBackend<B> {
    fn size(&self) -> u64 {
        self.base.size()
    }

    fn read_sectors(&mut self, sector: u64, buf: &mut [u8]) -> Result<(), BlockError> {
        let r = byte_range(self.size(), sector, buf.len() as u64)?;
        Self::pieces(r.start, buf.len(), |c, off, a, b| {
            match self.clusters.get(&c).or_else(|| self.cut_cluster(c)) {
                Some(data) => {
                    buf[a..b].copy_from_slice(&data[off..off + (b - a)]);
                    Ok(())
                }
                None => {
                    let at = c * Self::CLUSTER + off as u64;
                    self.base.read_sectors(at / BLK_SECTOR_SIZE, &mut buf[a..b])
                }
            }
        })
    }

    fn write_sectors(&mut self, sector: u64, data: &[u8]) -> Result<(), BlockError> {
        let r = byte_range(self.size(), sector, data.len() as u64)?;
        // The new clusters first, all of them (allocated fallibly, partial
        // ones filled from the base): a write that cannot be held, or whose
        // base is not there yet, changes nothing.
        self.room_for(self.missing(r.start, data.len() as u64))?;
        let mut new: Vec<(u64, vetro_snapshot::Shared)> = Vec::new();
        Self::pieces(r.start, data.len(), |c, _, a, b| {
            if !self.clusters.contains_key(&c) {
                let len = self.cluster_len(c);
                let mut fresh = self.fresh(len)?;
                if b - a < len {
                    let buf = std::sync::Arc::get_mut(&mut fresh).expect("a new cluster is not shared");
                    match self.cut_cluster(c) {
                        Some(d) => buf.copy_from_slice(&d[..len]),
                        None => self.base.read_sectors(c * Self::CLUSTER / BLK_SECTOR_SIZE, buf)?,
                    }
                }
                new.push((c, fresh));
            }
            Ok(())
        })?;
        for (c, data) in new {
            self.clusters.insert(c, data);
            self.let_go(c);
        }
        Self::pieces(r.start, data.len(), |c, off, a, b| {
            let cl = self.clusters.get_mut(&c).expect("cluster allocated above");
            // A cluster a deferred save still holds is copied first (ADR 0107).
            std::sync::Arc::make_mut(cl)[off..off + (b - a)].copy_from_slice(&data[a..b]);
            self.dirty.insert(c);
            Ok(())
        })
    }

    fn full(&self) -> bool {
        self.full
    }

    fn prepare_write(&mut self, sector: u64, len: u64) -> Result<(), BlockError> {
        let Ok(r) = byte_range(self.size(), sector, len) else { return Ok(()) };
        let n = self.missing(r.start, len);
        self.room_for(n)
    }

    fn flush(&mut self) -> Result<(), BlockError> {
        Ok(())
    }

    /// The clusters written by the guest (in order), then the state of the base
    /// (usually none: the base is a link, checked only by
    /// size). For a disk larger than 4 GiB the size carries
    /// [`TRUE_POSITIONS`] and the clusters saved with cut positions follow.
    fn save_state(&self, w: &mut vetro_snapshot::Writer) {
        let put = |w: &mut vetro_snapshot::Writer, m: &BTreeMap<u64, vetro_snapshot::Shared>| {
            w.seq(m, |w, (&c, data)| {
                w.u64(c);
                vetro_snapshot::compress_shared(w, data);
            });
        };
        let far = self.size().div_ceil(Self::CLUSTER) > Self::WRAP;
        w.u64(self.base.size() | if far { TRUE_POSITIONS } else { 0 });
        put(w, &self.clusters);
        if far {
            put(w, &self.cut);
        }
        self.base.save_state(w);
    }

    fn restore_state(&mut self, r: &mut vetro_snapshot::Reader<'_>) -> vetro_snapshot::Result<()> {
        self.restore_clusters(r, false)?;
        self.base.restore_state(r)
    }

    /// Each cluster decompressed from the source straight into its own
    /// buffer: nothing of the compressed clusters is held (ADR 0088 step 3).
    fn restore_state_pulled(
        &mut self,
        r: &mut vetro_snapshot::PullReader<'_>,
        _len: u64,
    ) -> vetro_snapshot::Result<()> {
        self.restore_clusters(r, true)?;
        let rest = r.remaining();
        self.base.restore_state_pulled(r, rest)
    }
}

impl<B: BlockBackend> CowBackend<B> {
    /// The written clusters of a snapshot (the part before the base's state).
    /// With `reserve`, the memory for all of them is asked for once and given
    /// back before they are decoded: the allocator then takes them from one
    /// grown region instead of growing the heap 64 KiB at a time (in the
    /// browser each growth of a memory of gigabytes costs about half a
    /// millisecond, M4).
    fn restore_clusters(
        &mut self,
        r: &mut impl vetro_snapshot::Input,
        reserve: bool,
    ) -> vetro_snapshot::Result<()> {
        let (size, found) = (self.base.size(), vetro_snapshot::Input::u64(r)?);
        if found & !TRUE_POSITIONS != size {
            let found = found & !TRUE_POSITIONS;
            return Err(vetro_snapshot::Error::invalid(format!(
                "disk size: {found} in the snapshot, {size} in this machine"
            )));
        }
        self.dirty.clear();
        self.cut.clear();
        self.clusters = self.clusters_from(r, reserve)?;
        if found & TRUE_POSITIONS != 0 {
            self.cut = self.clusters_from(r, reserve)?;
        } else if size.div_ceil(Self::CLUSTER) > Self::WRAP
            && self.clusters.last_key_value().is_none_or(|(&c, _)| c < Self::WRAP + Self::PAST_WRAP)
        {
            // Saved before ADR 0113, with no cluster past the cut: by the
            // browser, whose positions were cut (a native build's were not).
            self.cut = core::mem::take(&mut self.clusters);
        }
        Ok(())
    }

    /// One saved map of clusters.
    fn clusters_from(
        &self,
        r: &mut impl vetro_snapshot::Input,
        reserve: bool,
    ) -> vetro_snapshot::Result<BTreeMap<u64, vetro_snapshot::Shared>> {
        let clusters = self.size().div_ceil(Self::CLUSTER);
        let mut out = BTreeMap::new();
        let n = r.len_of(16)?;
        if reserve {
            // A cluster and its allocator header; at most the disk.
            let bytes = (n.min(clusters as usize)).saturating_mul(Self::CLUSTER as usize + 16);
            let mut v = Vec::<u8>::new();
            if v.try_reserve_exact(bytes).is_ok() {
                core::hint::black_box(v.as_ptr());
            }
        }
        for _ in 0..n {
            let c = r.u64()?;
            if c >= clusters || out.contains_key(&c) {
                return Err(vetro_snapshot::Error::invalid(format!("disk cluster {c}")));
            }
            let mut data = zeroed(self.cluster_len(c));
            r.decompress_into(std::sync::Arc::get_mut(&mut data).expect("a new cluster is not shared"))?;
            out.insert(c, data);
        }
        Ok(out)
    }
}

/// A zeroed cluster, allocated once in its reference-counted block.
fn zeroed(len: usize) -> vetro_snapshot::Shared {
    core::iter::repeat_n(0u8, len).collect()
}

/// virtio-blk parameters.
#[derive(Clone, Debug)]
pub struct VirtioBlkConfig {
    /// Queue size (QEMU: 256).
    pub queue_size: u16,
    /// Maximum data segments per request (QEMU: queue_size - 2).
    pub seg_max: u32,
    /// Maximum bytes per segment.
    pub size_max: u32,
    /// Logical block size announced to the driver.
    pub blk_size: u32,
    /// Forces read-only even if the backend accepts writes.
    pub read_only: bool,
    /// Identifier for GET_ID (at most 20 bytes, padded with zeros).
    pub serial: Vec<u8>,
}

impl Default for VirtioBlkConfig {
    fn default() -> Self {
        Self {
            queue_size: 256,
            seg_max: 254,
            size_max: 1 << 20,
            blk_size: 512,
            read_only: false,
            serial: b"vetro-blk".to_vec(),
        }
    }
}

/// Outcome of handling a request.
enum Outcome {
    /// Bytes written into the driver's buffers (data + status).
    Done(u32),
    /// The backend is not ready: retry.
    Retry,
}

pub struct VirtioBlk {
    backend: Box<dyn BlockBackend>,
    cfg: VirtioBlkConfig,
    queue_sizes: [u16; 1],
    pending: Option<DescChain>,
}

impl VirtioBlk {
    pub fn new(backend: Box<dyn BlockBackend>, cfg: VirtioBlkConfig) -> Self {
        let queue_sizes = [cfg.queue_size];
        Self { backend, cfg, queue_sizes, pending: None }
    }

    pub fn backend(&self) -> &dyn BlockBackend {
        self.backend.as_ref()
    }

    pub fn backend_mut(&mut self) -> &mut dyn BlockBackend {
        self.backend.as_mut()
    }

    /// Typed access to the backend.
    pub fn backend_as_mut<T: BlockBackend>(&mut self) -> Option<&mut T> {
        let b: &mut dyn Any = self.backend.as_mut();
        b.downcast_mut()
    }

    pub fn is_read_only(&self) -> bool {
        self.cfg.read_only || self.backend.read_only()
    }

    /// Capacity in 512-byte sectors.
    pub fn capacity(&self) -> u64 {
        self.backend.size() / BLK_SECTOR_SIZE
    }

    /// A request is waiting for the backend.
    /// A request waits because its write could not be held
    /// ([`BlockError::Full`]): the host stops the machine (ADR 0088, amendment).
    pub fn storage_full(&self) -> bool {
        self.has_pending() && self.backend.full()
    }

    pub fn has_pending(&self) -> bool {
        self.pending.is_some()
    }

    fn config_bytes(&self) -> [u8; 36] {
        let mut c = [0u8; 36];
        c[0..8].copy_from_slice(&self.capacity().to_le_bytes());
        c[8..12].copy_from_slice(&self.cfg.size_max.to_le_bytes());
        c[12..16].copy_from_slice(&self.cfg.seg_max.to_le_bytes());
        // geometry (16..20) e topology (24..32) a zero, writeback (32) a 0.
        c[20..24].copy_from_slice(&self.cfg.blk_size.to_le_bytes());
        c[34..36].copy_from_slice(&1u16.to_le_bytes()); // num_queues
        c
    }

    fn handle(&mut self, c: &DescChain, ram: &mut dyn GuestRam) -> Result<Outcome, QueueError> {
        let mut hdr = [0u8; 16];
        if c.read(ram, 0, &mut hdr)? < hdr.len() {
            return Err(QueueError::Malformed(super::queue::malformed::BLK_HEADER));
        }
        let Some(status_at) = c.writable_len().checked_sub(1) else {
            return Err(QueueError::Malformed(super::queue::malformed::BLK_STATUS));
        };
        let kind = u32::from_le_bytes(hdr[0..4].try_into().unwrap());
        let sector = u64::from_le_bytes(hdr[8..16].try_into().unwrap());
        let (status, written) = match kind {
            T_IN => match self.transfer(c, ram, sector, status_at, false)? {
                Some(Ok(())) => (S_OK, status_at),
                Some(Err(_)) => (S_IOERR, 0),
                None => return Ok(Outcome::Retry),
            },
            T_OUT => {
                let len = c.readable_len() - 16;
                match self.transfer(c, ram, sector, len, true)? {
                    Some(Ok(())) => (S_OK, 0),
                    Some(Err(_)) => (S_IOERR, 0),
                    None => return Ok(Outcome::Retry),
                }
            }
            T_FLUSH => match self.backend.flush() {
                Ok(()) => (S_OK, 0),
                Err(BlockError::NotReady) => return Ok(Outcome::Retry),
                Err(_) => (S_IOERR, 0),
            },
            T_GET_ID => {
                let mut id = [0u8; ID_BYTES];
                let n = self.cfg.serial.len().min(ID_BYTES);
                id[..n].copy_from_slice(&self.cfg.serial[..n]);
                let len = (status_at as usize).min(ID_BYTES);
                c.write(ram, 0, &id[..len])?;
                (S_OK, len as u64)
            }
            _ => (S_UNSUPP, 0),
        };
        c.write(ram, status_at, &[status])?;
        Ok(Outcome::Done(written as u32 + 1))
    }

    /// Transfers `len` bytes between disk (from sector `sector`) and chain:
    /// writable data from offset 0 for IN, readable from offset 16 for
    /// OUT. `None` = backend not ready; `Some(Err)` = IOERR error.
    fn transfer(
        &mut self,
        c: &DescChain,
        ram: &mut dyn GuestRam,
        sector: u64,
        len: u64,
        out: bool,
    ) -> Result<Option<Result<(), BlockError>>, QueueError> {
        if out && self.is_read_only() {
            return Ok(Some(Err(BlockError::ReadOnly)));
        }
        if !len.is_multiple_of(BLK_SECTOR_SIZE) {
            return Ok(Some(Err(BlockError::OutOfRange)));
        }
        let end = sector.checked_add(len / BLK_SECTOR_SIZE);
        if end.is_none_or(|e| e > self.capacity()) {
            return Ok(Some(Err(BlockError::OutOfRange)));
        }
        if out {
            match self.backend.prepare_write(sector, len) {
                Ok(()) => {}
                Err(BlockError::NotReady | BlockError::Full) => return Ok(None),
                Err(e) => return Ok(Some(Err(e))),
            }
        }
        let mut buf = vec![0u8; len.min(CHUNK) as usize];
        let mut done = 0u64;
        while done < len {
            let n = (len - done).min(CHUNK) as usize;
            let chunk = &mut buf[..n];
            let s = sector + done / BLK_SECTOR_SIZE;
            let r = if out {
                c.read(ram, 16 + done, chunk)?;
                self.backend.write_sectors(s, chunk)
            } else {
                let r = self.backend.read_sectors(s, chunk);
                if r.is_ok() {
                    c.write(ram, done, chunk)?;
                }
                r
            };
            match r {
                Ok(()) => {}
                // Full: the request waits unacknowledged and the host,
                // asking `full`, stops the machine (ADR 0088, amendment).
                Err(BlockError::NotReady | BlockError::Full) => return Ok(None),
                Err(e) => return Ok(Some(Err(e))),
            }
            done += n as u64;
        }
        Ok(Some(Ok(())))
    }
}

impl VirtioDevice for VirtioBlk {
    fn device_id(&self) -> u32 {
        ID_BLOCK
    }

    fn features(&self) -> u64 {
        let ro = if self.is_read_only() { F_RO } else { 0 };
        F_SIZE_MAX | F_SEG_MAX | F_BLK_SIZE | F_FLUSH | ro
    }

    fn queue_max_sizes(&self) -> &[u16] {
        &self.queue_sizes
    }

    fn read_config(&self, offset: u64, data: &mut [u8]) {
        read_config_bytes(&self.config_bytes(), offset, data);
    }

    fn reset(&mut self) {
        self.pending = None;
    }

    fn service(&mut self, ctx: &mut ServiceCtx<'_>) -> Result<(), QueueError> {
        let (q, ram) = (&mut ctx.queues[0], &mut *ctx.ram);
        loop {
            let chain = match self.pending.take() {
                Some(c) => c,
                None => match q.pop(ram)? {
                    Some(c) => c,
                    None => return Ok(()),
                },
            };
            match self.handle(&chain, ram)? {
                Outcome::Done(len) => q.push_used(ram, chain.head, len)?,
                Outcome::Retry => {
                    self.pending = Some(chain);
                    return Ok(());
                }
            }
        }
    }

    /// The pending request (if the backend was not ready) and the backend
    /// state. The configuration (capacity, queue, read-only) is
    /// checked: the disk attached at restore must be the same.
    fn save_state(&self, w: &mut vetro_snapshot::Writer) {
        w.u64(self.capacity());
        w.u64(u64::from(self.is_read_only()));
        w.bytes(&self.cfg.serial);
        w.opt(self.pending.as_ref(), |w, c| c.save(w));
        self.backend.save_state(w);
    }

    fn restore_state(&mut self, r: &mut vetro_snapshot::Reader<'_>) -> vetro_snapshot::Result<()> {
        r.expect_u64("disk sectors", self.capacity())?;
        r.expect_u64("disk read-only flag", u64::from(self.is_read_only()))?;
        if r.bytes()? != self.cfg.serial.as_slice() {
            return Err(vetro_snapshot::Error::invalid("different disk identifier"));
        }
        self.pending = r.opt(DescChain::restore)?;
        self.backend.restore_state(r)
    }

    /// The device's fields from the window, the backend's state pulled.
    fn restore_state_pulled(
        &mut self,
        r: &mut vetro_snapshot::PullReader<'_>,
        _len: u64,
    ) -> vetro_snapshot::Result<()> {
        let (capacity, ro, serial) = (self.capacity(), self.is_read_only(), self.cfg.serial.clone());
        self.pending = r.parse(|r| {
            r.expect_u64("disk sectors", capacity)?;
            r.expect_u64("disk read-only flag", u64::from(ro))?;
            if r.bytes()? != serial.as_slice() {
                return Err(vetro_snapshot::Error::invalid("different disk identifier"));
            }
            r.opt(DescChain::restore)
        })?;
        let rest = r.remaining();
        self.backend.restore_state_pulled(r, rest)
    }
}

#[cfg(test)]
mod tests;
