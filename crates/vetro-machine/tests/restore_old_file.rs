//! A file saved before the pulled restore (ADR 0088 step 3) restores the
//! same way, whole or pulled: `tests/data/disk-phone-v4.snap` was written by
//! the code of 8c7ffd0 (snapshot/save-streamed): a machine with a
//! copy-on-write disk holding written clusters (text, noise, zeros, repeats)
//! and RAM with content. Both restores save it again byte for byte.
//!
//! `VETRO_WRITE_FIXTURE=1 cargo test -p vetro-machine --test restore_old_file`
//! writes it again (only when the format changes on purpose).

use vetro_machine::{Devices, Machine, MachineConfig};
use vetro_platform::virtio::{BlockBackend, CowBackend, MemBackend, VirtioBlk, VirtioBlkConfig};

const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/data/disk-phone-v4.snap");
const CLUSTERS: u64 = 64;

fn machine() -> (Machine, u32) {
    let cfg = MachineConfig { ram_size: 1 << 20, ..MachineConfig::default() };
    let m = Machine::with_devices(&cfg, &Devices::none());
    let base: Vec<u8> = (0..CLUSTERS * 4096).map(|i| (i / 4096) as u8 ^ 0x5a).collect();
    let cow = CowBackend::new(MemBackend::from_vec(base).read_only());
    let blk = VirtioBlk::new(Box::new(cow) as Box<dyn BlockBackend>, VirtioBlkConfig::default());
    let slot = m.board.borrow_mut().virt.attach_virtio_next(Box::new(blk)).unwrap();
    (m, slot)
}

fn written() -> Vec<u8> {
    let (m, slot) = machine();
    {
        let mut b = m.board.borrow_mut();
        let blk = b.virt.virtio_mut(slot).unwrap().device_as_mut::<VirtioBlk>().unwrap();
        let cow = blk.backend_as_mut::<CowBackend<MemBackend>>().unwrap();
        let mut x = 0x2545_f491_4f6c_dd1du64;
        for c in (0..CLUSTERS).step_by(3) {
            let data: Vec<u8> = match c % 4 {
                0 => format!("cluster {c} of the phone's data. ").bytes().cycle().take(4096).collect(),
                1 => (0..4096)
                    .map(|_| {
                        x ^= x << 13;
                        x ^= x >> 7;
                        x ^= x << 17;
                        x as u8
                    })
                    .collect(),
                2 => vec![0; 4096],
                _ => vec![7; 4096],
            };
            cow.write_sectors(c * 8, &data).unwrap();
        }
        for p in 0..16u64 {
            let page: Vec<u8> = (0..4096u64).map(|i| (i * p) as u8).collect();
            assert!(b.ram.write(vetro_platform::map::RAM_BASE + p * 8192, &page));
        }
    }
    m.save()
}

#[test]
fn a_file_saved_before_the_pulled_restore_restores() {
    if std::env::var_os("VETRO_WRITE_FIXTURE").is_some() {
        std::fs::write(FIXTURE, written()).unwrap();
    }
    let file = std::fs::read(FIXTURE).expect("the fixture");
    let (mut whole, _) = machine();
    whole.load_state(&file).unwrap();
    assert!(whole.save() == file, "the whole restore saves the file again");
    for piece in [1usize, 4096, 1 << 20] {
        let (mut pulled, _) = machine();
        let mut pos = 0;
        pulled
            .load_state_stream(&[], &mut |buf: &mut [u8]| {
                let k = buf.len().min(piece).min(file.len() - pos);
                buf[..k].copy_from_slice(&file[pos..pos + k]);
                pos += k;
                k
            })
            .unwrap();
        assert!(pulled.save() == file, "pieces of {piece}: the pulled restore saves the file again");
    }
    // Today's save of the same machine is still that file.
    assert!(written() == file, "the format changed: the fixture is no longer today's file");
}
