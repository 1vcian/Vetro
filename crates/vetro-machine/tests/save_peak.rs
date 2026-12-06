//! A save in the foreground holds a bounded amount of heap whatever the
//! disk's written clusters (ADR 0088, step 2): the part before the RAM is
//! counted, then streamed, never held whole. Before step 2 it was built in
//! one buffer: with 50 000 written clusters (about 200 MiB, poorly
//! compressible) the save's peak grew by about that much. After a Chromium
//! install the phone had 204 086 of them, and the save needed about 1 GiB of
//! spare heap that the browser page did not have (VM job 00151).
//!
//! The process's allocations are counted by a global allocator: the peak
//! above what is held when the save starts must stay under 16 MiB.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

use vetro_machine::{Devices, Machine, MachineConfig};
use vetro_platform::virtio::{BlockBackend, CowBackend, MemBackend, VirtioBlk, VirtioBlkConfig};

struct Counting;

static NOW: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

// SAFETY: forwards to the system allocator; only counts.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        let p = unsafe { System.alloc(l) };
        if !p.is_null() {
            let n = NOW.fetch_add(l.size(), Ordering::SeqCst) + l.size();
            PEAK.fetch_max(n, Ordering::SeqCst);
        }
        p
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        unsafe { System.dealloc(p, l) };
        NOW.fetch_sub(l.size(), Ordering::SeqCst);
    }
}

#[global_allocator]
static A: Counting = Counting;

const CLUSTERS: u64 = 50_000;

#[test]
fn a_save_streams_the_written_clusters() {
    let cfg = MachineConfig { ram_size: 1 << 20, ..MachineConfig::default() };
    let m = Machine::with_devices(&cfg, &Devices::none());
    let base = MemBackend::new(CLUSTERS * 4096).read_only();
    let mut cow = CowBackend::new(base);
    // Clusters that compress poorly (a xorshift stream), as an app's files do.
    let mut x = 0x9e37_79b9_7f4a_7c15u64;
    let mut data = vec![0u8; 4096];
    for c in 0..CLUSTERS {
        for b in data.chunks_mut(8) {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            b.copy_from_slice(&x.to_le_bytes());
        }
        cow.write_sectors(c * 8, &data).unwrap();
    }
    let blk = VirtioBlk::new(Box::new(cow) as Box<dyn BlockBackend>, VirtioBlkConfig::default());
    m.board.borrow_mut().virt.attach_virtio_next(Box::new(blk)).unwrap();

    let held = NOW.load(Ordering::SeqCst);
    PEAK.store(held, Ordering::SeqCst);
    let mut file = 0u64;
    let head = m.save_stream(0, &mut |c| file += c.len() as u64);
    let peak = PEAK.load(Ordering::SeqCst) - held;
    assert!(file > CLUSTERS * 4096, "the clusters are in the file ({file} bytes)");
    assert!(peak < 16 << 20, "the save held {} MiB above the machine (streamed: a few)", peak >> 20);
    // The streamed file is the buffered one.
    let whole = m.save();
    assert_eq!(&whole[..head.len()], &head[..]);
    assert_eq!(whole.len() as u64, head.len() as u64 + file);
}
