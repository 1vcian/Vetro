//! A snapshot restored from bytes someone else wrote (ADR 0097: a
//! `vetro-phone` file carries the snapshot unchanged, and its SHA-256 list
//! and the snapshot's own checksum are written by whoever wrote the file).
//!
//! Input: one byte choosing the machine (and the size of the pulled
//! pieces), then the snapshot's content (the sections after the header).
//! The harness writes the header the machine expects (magic, version, its
//! configuration hash, length, checksum): a crafted file has all of them
//! right, so the parser is what is tested.
//!
//! Each input is restored twice, pulled (`load_state_stream`, the way the
//! page restores a saved phone) and whole (`load_state`), each into a new
//! machine. Checked, besides "no panic, no allocation beyond the limits":
//!
//! - both ways agree (both refuse, or both restore the same state);
//! - a restored state saves, and that save restores to the same bytes
//!   (`Snapshot`: after `restore`, `save` gives the bytes that were read);
//! - the restored machine runs a few thousand steps.

use vetro_machine::{Devices, Machine, MachineConfig, Pointer};
use vetro_platform::map;
use vetro_platform::virtio::{BlockBackend, CowBackend, GpuConfig, MemBackend, VirtioBlk, VirtioBlkConfig};
use vetro_snapshot::{HEADER_LEN, encode_file};

/// Guest RAM of every machine here (small: built once per input, twice).
const RAM: u64 = 1 << 20;
/// Clusters of the copy-on-write disk.
const CLUSTERS: u64 = 64;
/// Steps a restored machine runs.
const RUN_STEPS: u64 = 4000;

/// The machines an input can be for.
#[derive(Clone, Copy, Debug)]
enum Kind {
    /// The phone's devices (GPU with gfxstream, keyboard, touchscreen,
    /// network, vsock, sound) and a copy-on-write disk, one core.
    Phone,
    /// The same with four cores (the Android machine's, `ANDROID_CORES`).
    PhoneSmp,
    /// No virtio devices but the disk (`tests/data/disk-phone-v4.snap`'s machine).
    Disk,
}

const KINDS: [Kind; 3] = [Kind::Phone, Kind::PhoneSmp, Kind::Disk];

fn machine(kind: Kind) -> Machine {
    let cpus = if matches!(kind, Kind::PhoneSmp) { 4 } else { 1 };
    let cfg = MachineConfig { ram_size: RAM, cpus, ..MachineConfig::default() };
    let devices = match kind {
        Kind::Disk => Devices::none(),
        Kind::Phone | Kind::PhoneSmp => Devices {
            gpu: Some(GpuConfig { width: 64, height: 48, virgl: true, ..GpuConfig::default() }),
            keyboard: true,
            pointer: Some(Pointer::Multitouch),
            net: Some(vetro_machine::NetSetup::default()),
            vsock_cid: Some(3),
            snd: true,
        },
    };
    let m = Machine::with_devices(&cfg, &devices);
    let base: Vec<u8> = (0..CLUSTERS * 4096).map(|i| (i / 4096) as u8 ^ 0x5a).collect();
    let cow = CowBackend::new(MemBackend::from_vec(base).read_only());
    let blk = VirtioBlk::new(Box::new(cow) as Box<dyn BlockBackend>, VirtioBlkConfig::default());
    m.board.borrow_mut().virt.attach_virtio_next(Box::new(blk)).expect("a free slot");
    m
}

/// The machine and pulled-piece size an input's first byte chooses.
fn choose(sel: u8) -> (Kind, usize) {
    let kind = KINDS[usize::from(sel & 3) % KINDS.len()];
    let piece = match (sel >> 2) & 3 {
        0 => 4096,
        1 => 1,
        2 => 61,
        _ => 1 << 20,
    };
    (kind, piece)
}

/// `payload` as the file a machine of `kind` expects (header included).
fn file_for(m: &Machine, payload: &[u8]) -> Vec<u8> {
    encode_file(m.config_hash(), payload)
}

/// Restores `file` pulled in pieces of `piece` bytes.
fn pulled(m: &mut Machine, file: &[u8], piece: usize) -> Result<(), vetro_snapshot::Error> {
    let mut pos = 0;
    m.load_state_stream(&[], &mut |buf: &mut [u8]| {
        let k = buf.len().min(piece).min(file.len() - pos);
        buf[..k].copy_from_slice(&file[pos..pos + k]);
        pos += k;
        k
    })
}

/// One input.
pub fn run(data: &[u8]) {
    let Some((&sel, payload)) = data.split_first() else { return };
    let (kind, piece) = choose(sel);
    let mut a = machine(kind);
    let file = file_for(&a, payload);
    let by_pull = pulled(&mut a, &file, piece);
    let mut b = machine(kind);
    let whole = b.load_state(&file);
    match (&by_pull, &whole) {
        (Ok(()), Ok(())) => {}
        (Err(_), Err(_)) => return,
        _ => panic!("pulled and whole restores disagree: pulled {by_pull:?}, whole {whole:?}"),
    }
    let saved = a.save();
    assert!(saved == b.save(), "pulled and whole restores give different states");
    let mut c = machine(kind);
    c.load_state(&saved).unwrap_or_else(|e| panic!("a restored state's own save does not restore: {e}"));
    assert!(c.save() == saved, "a restored state's save does not restore to the same bytes");
    a.run(RUN_STEPS);
}

/// Whether an input restores (the seeds' control: a harness that refuses
/// everything tests nothing).
pub fn restores(data: &[u8]) -> bool {
    let Some((&sel, payload)) = data.split_first() else { return false };
    let (kind, _) = choose(sel);
    let mut m = machine(kind);
    let file = file_for(&m, payload);
    m.load_state(&file).is_ok()
}

/// A machine of `kind` with something in its RAM, its disk, its console
/// and its input queues.
fn lived_in(kind: Kind) -> Machine {
    let mut m = machine(kind);
    {
        let b = m.board.borrow();
        let text: Vec<u8> = b"a phone's memory. ".iter().copied().cycle().take(4096).collect();
        assert!(b.ram.write(map::RAM_BASE + 0x2000, &text));
        let noise: Vec<u8> = (0..1024u32).map(|i| (i.wrapping_mul(2_654_435_761) >> 24) as u8).collect();
        assert!(b.ram.write(map::RAM_BASE + 0x4_0000, &noise));
    }
    {
        let mut b = m.board.borrow_mut();
        let slot =
            (0..32).rev().find(|&s| b.virt.virtio(s).and_then(|d| d.device_as::<VirtioBlk>()).is_some());
        let blk = b.virt.virtio_mut(slot.expect("the disk")).unwrap().device_as_mut::<VirtioBlk>().unwrap();
        let cow = blk.backend_as_mut::<CowBackend<MemBackend>>().unwrap();
        cow.write_sectors(8, &[0x11; 4096]).unwrap();
        cow.write_sectors(5 * 8, &b"cluster five ".repeat(316)[..4096]).unwrap();
    }
    m.console_input(b"root\n");
    let slots = m.slots();
    m.device(slots.keyboard, |k: &mut vetro_platform::virtio::VirtioInput| k.key(30, true));
    m.device(slots.pointer, |t: &mut vetro_platform::virtio::VirtioInput| t.touch(0, Some((100, 200))));
    m
}

/// Seeds: each machine's save, fresh and lived in, and the fixture of a
/// machine with a written disk (`crates/vetro-machine/tests/data`).
pub fn seeds() -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    for (i, kind) in KINDS.into_iter().enumerate() {
        for m in [machine(kind), lived_in(kind)] {
            let file = m.save();
            let mut s = vec![i as u8];
            s.extend_from_slice(&file[HEADER_LEN..]);
            out.push(s);
        }
    }
    let fixture = concat!(env!("CARGO_MANIFEST_DIR"), "/../vetro-machine/tests/data/disk-phone-v4.snap");
    if let Ok(f) = std::fs::read(fixture) {
        let mut s = vec![2u8];
        s.extend_from_slice(&f[HEADER_LEN..]);
        out.push(s);
    }
    out
}
