//! A restore holds the written disk clusters it restores and a small window,
//! never the compressed part of the snapshot before the RAM (ADR 0088,
//! step 3). Before step 3 the browser copied that whole part into the
//! module's heap (`head`, about 1 GiB after a Chromium install) and decoded
//! it from there: the restore's peak was the clusters plus their compressed
//! copy, 3.77 GiB of the 4 GiB a wasm32 module can have (VM job 00166).
//!
//! The process's allocations are counted by a global allocator: the peak
//! above what is held before the restore (the file, as the host holds it,
//! and the fresh machine) must stay under the clusters themselves plus
//! 16 MiB.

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

fn machine(cfg: &MachineConfig) -> Machine {
    let m = Machine::with_devices(cfg, &Devices::none());
    let base = MemBackend::new(CLUSTERS * 4096).read_only();
    let blk =
        VirtioBlk::new(Box::new(CowBackend::new(base)) as Box<dyn BlockBackend>, VirtioBlkConfig::default());
    m.board.borrow_mut().virt.attach_virtio_next(Box::new(blk)).unwrap();
    m
}

#[test]
fn a_restore_pulls_the_written_clusters() {
    let cfg = MachineConfig { ram_size: 1 << 20, ..MachineConfig::default() };
    let file = {
        let m = machine(&cfg);
        {
            let mut b = m.board.borrow_mut();
            let blk = b.virt.virtio_mut(31).unwrap().device_as_mut::<VirtioBlk>().unwrap();
            let cow = blk.backend_as_mut::<CowBackend<MemBackend>>().unwrap();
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
        }
        m.save()
    };
    assert!(file.len() as u64 > CLUSTERS * 4096, "the clusters are in the file");

    let mut n = machine(&cfg);
    let held = NOW.load(Ordering::SeqCst);
    PEAK.store(held, Ordering::SeqCst);
    let mut pos = 0;
    n.load_state_stream(&[], &mut |buf: &mut [u8]| {
        let k = buf.len().min(file.len() - pos);
        buf[..k].copy_from_slice(&file[pos..pos + k]);
        pos += k;
        k
    })
    .unwrap();
    let peak = PEAK.load(Ordering::SeqCst) - held;
    let kept = NOW.load(Ordering::SeqCst) - held;
    let clusters = (CLUSTERS * 4096) as usize;
    eprintln!("restore: peak {} MiB above the machine, {} MiB kept", peak >> 20, kept >> 20);
    assert!(kept >= clusters, "the clusters are restored ({} MiB kept)", kept >> 20);
    assert!(
        peak < clusters + (16 << 20),
        "the restore held {} MiB above the machine: more than the clusters ({} MiB) and 16 MiB",
        peak >> 20,
        clusters >> 20
    );
    // The same machine as the whole-file restore: both save the same bytes.
    assert!(n.save() == file, "the pulled restore saves another file");
    let mut w = machine(&cfg);
    w.load_state(&file).unwrap();
    assert!(w.save() == file, "the whole restore saves another file");
}
