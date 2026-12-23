use std::cell::RefCell;
use std::rc::Rc;

use super::*;
use crate::virtio::testdrv::{B, Driver, Transport};

const ALL: u64 = u64::MAX;

fn transport(backend: impl BlockBackend + 'static, cfg: VirtioBlkConfig) -> VirtioMmio {
    VirtioMmio::new(Box::new(VirtioBlk::new(Box::new(backend), cfg)))
}

fn driver(backend: impl BlockBackend + 'static, cfg: VirtioBlkConfig) -> Driver<VirtioMmio> {
    let mut d = Driver::new(transport(backend, cfg));
    d.init(ALL, 16);
    d
}

fn blk(d: &mut Driver<VirtioMmio>) -> &mut VirtioBlk {
    d.t.device_as_mut::<VirtioBlk>().unwrap()
}

fn hdr(kind: u32, sector: u64) -> [u8; 16] {
    let mut h = [0u8; 16];
    h[0..4].copy_from_slice(&kind.to_le_bytes());
    h[8..16].copy_from_slice(&sector.to_le_bytes());
    h
}

/// Publishes a request: header, outgoing data, `in_len` bytes of
/// incoming data and the status byte, each in its own descriptor.
/// Returns the addresses of the incoming data and of the status.
fn submit(
    d: &mut Driver<VirtioMmio>,
    kind: u32,
    sector: u64,
    out: &[u8],
    in_len: u32,
    ind: bool,
) -> (u64, u64) {
    let h = d.buf(&hdr(kind, sector));
    let mut bufs: Vec<B> = vec![(h, 16, false)];
    if !out.is_empty() {
        bufs.push((d.buf(out), out.len() as u32, false));
    }
    let data_in = d.alloc(u64::from(in_len), 8);
    if in_len > 0 {
        bufs.push((data_in, in_len, true));
    }
    let status = d.buf(&[0xFF]);
    bufs.push((status, 1, true));
    if ind {
        d.add_indirect(0, &bufs);
    } else {
        d.add(0, &bufs);
    }
    (data_in, status)
}

/// Completed request: (status, length in the used ring, data read).
fn request(
    d: &mut Driver<VirtioMmio>,
    kind: u32,
    sector: u64,
    out: &[u8],
    in_len: u32,
) -> (u8, u32, Vec<u8>) {
    let (data_in, status) = submit(d, kind, sector, out, in_len, false);
    d.service();
    assert_eq!(d.irq() & INT_VRING, INT_VRING);
    let (_, len) = d.pop_used(0).expect("request not completed");
    (d.mem(status, 1)[0], len, d.mem(data_in, in_len as usize))
}

#[test]
fn configurazione_e_feature() {
    let mut d = driver(MemBackend::new(1 << 20), VirtioBlkConfig::default());
    assert_eq!(d.t.cfg(0, 4) | d.t.cfg(4, 4) << 32, 2048, "capacity");
    assert_eq!(d.t.cfg(0, 8), 2048, "capacity a 64 bit");
    assert_eq!(d.t.cfg(8, 4), 1 << 20, "size_max");
    assert_eq!(d.t.cfg(12, 4), 254, "seg_max");
    assert_eq!(d.t.cfg(20, 4), 512, "blk_size");
    assert_eq!(d.t.cfg(34, 2), 1, "num_queues");
    assert_eq!(d.t.cfg(0x40, 4), 0);
    let want = F_SIZE_MAX | F_SEG_MAX | F_BLK_SIZE | F_FLUSH | F_VERSION_1 | F_INDIRECT_DESC | F_EVENT_IDX;
    assert_eq!(d.features, want);
    assert_eq!(d.t.rd(DEVICE_ID), ID_BLOCK);
    d.t.wr(QUEUE_SEL, 0);
    assert_eq!(d.t.rd(QUEUE_NUM_MAX), 256);
    let d = driver(MemBackend::new(4096).read_only(), VirtioBlkConfig::default());
    assert_ne!(d.features & F_RO, 0);
    let d = driver(MemBackend::new(4096), VirtioBlkConfig { read_only: true, ..Default::default() });
    assert_ne!(d.features & F_RO, 0);
}

#[test]
fn scrittura_e_lettura_dirette_e_indirette() {
    let mut d = driver(MemBackend::new(1 << 20), VirtioBlkConfig::default());
    let data: Vec<u8> = (0..1024).map(|i| (i * 7) as u8).collect();
    let (st, len, _) = request(&mut d, T_OUT, 3, &data, 0);
    assert_eq!((st, len), (S_OK, 1));
    let mut disk = vec![0u8; 1024];
    blk(&mut d).backend_mut().read_sectors(3, &mut disk).unwrap();
    assert_eq!(disk, data);

    // Read with an indirect table and data split over two descriptors.
    let h = d.buf(&hdr(T_IN, 3));
    let (a, b) = (d.alloc(600, 8), d.alloc(424, 8));
    let st = d.buf(&[0xFF]);
    let head = d.add_indirect(0, &[(h, 16, false), (a, 600, true), (b, 424, true), (st, 1, true)]);
    d.service();
    assert_eq!(d.irq(), INT_VRING);
    assert_eq!(d.pop_used(0), Some((head, 1025)));
    assert_eq!(d.mem(st, 1), [S_OK]);
    assert_eq!([d.mem(a, 600), d.mem(b, 424)].concat(), data);

    // Header split over two descriptors, status after the data.
    let h = d.buf(&hdr(T_IN, 4));
    let buf = d.alloc(513, 8);
    let head = d.add(0, &[(h, 10, false), (h + 10, 6, false), (buf, 513, true)]);
    d.service();
    assert_eq!(d.pop_used(0), Some((head, 513)));
    assert_eq!(d.mem(buf, 513), [&data[512..], &[S_OK]].concat());
}

#[test]
fn piu_richieste_in_un_servizio() {
    let mut d = Driver::new(transport(MemBackend::new(1 << 16), VirtioBlkConfig::default()));
    d.init(ALL, 32);
    let mut stati = Vec::new();
    for s in 0..10u64 {
        stati.push(submit(&mut d, T_OUT, s, &[s as u8; 512], 0, s % 2 == 0).1);
    }
    d.service();
    assert_eq!(d.irq(), INT_VRING);
    for _ in 0..10 {
        assert_eq!(d.pop_used(0).map(|u| u.1), Some(1));
    }
    assert_eq!(d.pop_used(0), None);
    for (s, st) in stati.into_iter().enumerate() {
        assert_eq!(d.mem(st, 1), [S_OK]);
        let mut b = [0u8; 512];
        blk(&mut d).backend_mut().read_sectors(s as u64, &mut b).unwrap();
        assert_eq!(b, [s as u8; 512]);
    }
}

#[test]
fn richiesta_piu_grande_di_un_pezzo() {
    let mut d = driver(MemBackend::new(1 << 20), VirtioBlkConfig::default());
    let data: Vec<u8> = (0..200 * 1024).map(|i| (i % 251) as u8).collect();
    assert_eq!(request(&mut d, T_OUT, 8, &data, 0).0, S_OK);
    let (st, len, back) = request(&mut d, T_IN, 8, &[], data.len() as u32);
    assert_eq!((st, len), (S_OK, data.len() as u32 + 1));
    assert_eq!(back, data);
}

#[test]
fn get_id_flush_e_tipo_sconosciuto() {
    struct Contaflush(Rc<RefCell<u32>>, MemBackend);
    impl BlockBackend for Contaflush {
        fn size(&self) -> u64 {
            self.1.size()
        }
        fn read_sectors(&mut self, s: u64, b: &mut [u8]) -> Result<(), BlockError> {
            self.1.read_sectors(s, b)
        }
        fn write_sectors(&mut self, s: u64, b: &[u8]) -> Result<(), BlockError> {
            self.1.write_sectors(s, b)
        }
        fn flush(&mut self) -> Result<(), BlockError> {
            *self.0.borrow_mut() += 1;
            Ok(())
        }
    }
    let flushes = Rc::new(RefCell::new(0));
    let cfg = VirtioBlkConfig { serial: b"disco-di-prova".to_vec(), ..Default::default() };
    let mut d = driver(Contaflush(flushes.clone(), MemBackend::new(4096)), cfg);
    let (st, len, id) = request(&mut d, T_GET_ID, 0, &[], 20);
    assert_eq!((st, len), (S_OK, 21));
    assert_eq!(&id, b"disco-di-prova\0\0\0\0\0\0");
    // Buffer shorter than 20 bytes: truncated.
    let (st, len, id) = request(&mut d, T_GET_ID, 0, &[], 5);
    assert_eq!((st, len, id.as_slice()), (S_OK, 6, &b"disco"[..]));
    assert_eq!(request(&mut d, T_FLUSH, 0, &[], 0).0, S_OK);
    assert_eq!(*flushes.borrow(), 1);
    let (st, len, _) = request(&mut d, 11, 0, &[], 0);
    assert_eq!((st, len), (S_UNSUPP, 1));
}

#[test]
fn errori_di_io() {
    let mut d = driver(MemBackend::new(4096), VirtioBlkConfig::default());
    assert_eq!(request(&mut d, T_IN, 7, &[], 1024).0, S_IOERR, "past the capacity");
    assert_eq!(request(&mut d, T_IN, u64::MAX, &[], 512).0, S_IOERR, "sector overflow");
    assert_eq!(request(&mut d, T_IN, 0, &[], 100).0, S_IOERR, "not a multiple of 512");
    assert_eq!(request(&mut d, T_OUT, 0, &[1; 300], 0).0, S_IOERR);
    let (st, len, _) = request(&mut d, T_IN, 7, &[], 512);
    assert_eq!((st, len), (S_OK, 513), "last sector");
    let mut d = driver(MemBackend::new(4096), VirtioBlkConfig { read_only: true, ..Default::default() });
    assert_eq!(request(&mut d, T_OUT, 0, &[1; 512], 0).0, S_IOERR, "read-only");
    assert_eq!(request(&mut d, T_IN, 0, &[], 512).0, S_OK);
}

#[test]
fn richiesta_malformata_porta_a_needs_reset() {
    let mut d = driver(MemBackend::new(4096), VirtioBlkConfig::default());
    let h = d.buf(&[0; 8]);
    d.add(0, &[(h, 8, false)]);
    d.service();
    assert_ne!(d.t.rd(STATUS) & STATUS_DEVICE_NEEDS_RESET, 0);
    assert_eq!(d.irq(), INT_CONFIG);
    assert!(matches!(d.t.last_error(), Some(QueueError::Malformed(_))));
    // Stopped until the reset.
    submit(&mut d, T_IN, 0, &[], 512, false);
    d.service();
    assert_eq!(d.irq(), 0);
    // The driver resets and starts again.
    d.init(ALL, 16);
    assert_eq!(d.t.rd(STATUS) & STATUS_DEVICE_NEEDS_RESET, 0);
    assert_eq!(d.t.last_error(), None);
    assert_eq!(request(&mut d, T_IN, 0, &[], 512).0, S_OK);

    // Without a status byte.
    let h = d.buf(&hdr(T_IN, 0));
    d.add(0, &[(h, 16, false)]);
    d.service();
    assert!(matches!(d.t.last_error(), Some(QueueError::Malformed(_))));
}

#[test]
fn indirect_non_negoziato_e_un_errore() {
    let mut d = Driver::new(transport(MemBackend::new(4096), Default::default()));
    let f = d.init(ALL & !F_INDIRECT_DESC, 16);
    assert_eq!(f & F_INDIRECT_DESC, 0);
    submit(&mut d, T_IN, 0, &[], 512, true);
    d.service();
    assert_eq!(d.t.last_error(), Some(QueueError::IndirectNotNegotiated));
    assert_ne!(d.t.rd(STATUS) & STATUS_DEVICE_NEEDS_RESET, 0);
}

#[test]
fn event_idx_e_notifiche() {
    let mut d = driver(MemBackend::new(4096), VirtioBlkConfig::default());
    assert_ne!(d.features & F_EVENT_IDX, 0);
    // The device asks for notification at the next index.
    submit(&mut d, T_IN, 0, &[], 512, false);
    d.service();
    assert_eq!(d.avail_event(0), 1);
    assert_eq!(d.irq(), INT_VRING);
    d.pop_used(0).unwrap(); // used_event = 1
    // The driver moves used_event forward: two requests without an interrupt.
    d.set_used_event(0, 3);
    for _ in 0..2 {
        submit(&mut d, T_IN, 0, &[], 512, false);
        d.service();
        assert_eq!(d.irq(), 0);
    }
    submit(&mut d, T_IN, 0, &[], 512, false);
    d.service();
    assert_eq!(d.irq(), INT_VRING, "used.idx passes used_event");
    assert_eq!(d.avail_event(0), 4);
}

#[test]
fn no_interrupt_senza_event_idx() {
    let t = transport(MemBackend::new(4096), Default::default()).without_features(F_EVENT_IDX);
    let mut d = Driver::new(t);
    assert_eq!(d.init(ALL, 16) & F_EVENT_IDX, 0);
    d.set_avail_flags(0, 1);
    submit(&mut d, T_IN, 0, &[], 512, false);
    d.service();
    assert_eq!(d.irq(), 0);
    assert!(d.pop_used(0).is_some(), "the buffer comes back anyway");
    d.set_avail_flags(0, 0);
    submit(&mut d, T_IN, 0, &[], 512, false);
    d.service();
    assert_eq!(d.irq(), INT_VRING);
}

#[test]
fn niente_lavoro_prima_di_driver_ok() {
    let mut d = Driver::new(transport(MemBackend::new(4096), Default::default()));
    d.init(ALL, 16);
    let s = d.t.rd(STATUS);
    d.t.wr(STATUS, s & !STATUS_DRIVER_OK);
    submit(&mut d, T_IN, 0, &[], 512, false);
    d.service();
    assert_eq!(d.pop_used(0), None);
    d.t.wr(STATUS, s);
    d.service();
    assert!(d.pop_used(0).is_some());
}

/// Backend that has no data until the tap is opened.
struct Lento {
    pronto: Rc<RefCell<bool>>,
    disco: MemBackend,
}

impl BlockBackend for Lento {
    fn size(&self) -> u64 {
        self.disco.size()
    }
    fn read_sectors(&mut self, s: u64, b: &mut [u8]) -> Result<(), BlockError> {
        if !*self.pronto.borrow() {
            return Err(BlockError::NotReady);
        }
        self.disco.read_sectors(s, b)
    }
    fn write_sectors(&mut self, s: u64, b: &[u8]) -> Result<(), BlockError> {
        self.disco.write_sectors(s, b)
    }
    fn flush(&mut self) -> Result<(), BlockError> {
        Ok(())
    }
}

#[test]
fn backend_non_pronto_sospende_la_richiesta() {
    let pronto = Rc::new(RefCell::new(false));
    let disco = MemBackend::from_vec(vec![0xAB; 1024]);
    let mut d = driver(Lento { pronto: pronto.clone(), disco }, VirtioBlkConfig::default());
    let (a, _) = submit(&mut d, T_IN, 1, &[], 512, false);
    let (_, st2) = submit(&mut d, T_OUT, 0, &[1; 512], 0, false);
    d.service();
    assert_eq!(d.pop_used(0), None);
    assert_eq!(d.irq(), 0);
    assert!(blk(&mut d).has_pending());
    d.service();
    assert_eq!(d.pop_used(0), None, "the second request waits for the first");
    *pronto.borrow_mut() = true;
    d.service();
    assert_eq!(d.irq(), INT_VRING);
    assert_eq!(d.pop_used(0).map(|u| u.1), Some(513));
    assert_eq!(d.pop_used(0).map(|u| u.1), Some(1));
    assert_eq!(d.mem(a, 512), vec![0xAB; 512]);
    assert_eq!(d.mem(st2, 1), [S_OK]);
    assert!(!blk(&mut d).has_pending());
}

#[test]
fn reset_dimentica_la_richiesta_sospesa() {
    let pronto = Rc::new(RefCell::new(false));
    let mut d = driver(Lento { pronto: pronto.clone(), disco: MemBackend::new(1024) }, Default::default());
    submit(&mut d, T_IN, 0, &[], 512, false);
    d.service();
    assert!(blk(&mut d).has_pending());
    d.t.wr(STATUS, 0);
    assert!(!blk(&mut d).has_pending());
}

#[test]
fn mem_backend_limiti() {
    let mut m = MemBackend::from_vec(vec![1; 700]);
    assert_eq!(m.size(), 1024);
    assert_eq!(m.read_sectors(2, &mut [0; 512]), Err(BlockError::OutOfRange));
    assert_eq!(m.read_sectors(1, &mut [0; 100]), Err(BlockError::OutOfRange));
    let mut s = [0; 512];
    m.read_sectors(1, &mut s).unwrap();
    assert_eq!(&s[..188], &[1; 188][..]);
    assert_eq!(&s[188..], &[0; 324][..]);
    let mut ro = MemBackend::new(512).read_only();
    assert_eq!(ro.write_sectors(0, &[0; 512]), Err(BlockError::ReadOnly));
}

#[test]
fn copy_on_write_sopra_la_base() {
    // Base of 3 and a half clusters, read-only; every sector is worth its number.
    let base: Vec<u8> = (0..14336u32).map(|i| (i / 512) as u8).collect();
    let mut cow = CowBackend::new(MemBackend::from_vec(base.clone()).read_only());
    assert_eq!(cow.size(), 14336);
    assert!(!BlockBackend::read_only(&cow));
    // Partial write straddling two clusters (sectors 7 and 8).
    cow.write_sectors(7, &[0xEE; 1024]).unwrap();
    assert_eq!(cow.dirty_clusters(), 2);
    let mut all = vec![0u8; 14336];
    cow.read_sectors(0, &mut all).unwrap();
    let mut expect = base.clone();
    expect[7 * 512..9 * 512].fill(0xEE);
    assert_eq!(all, expect);
    assert_eq!(cow.base().data(), &base[..], "the base doesn't change");
    // Short last cluster (sectors 24..28) partially written.
    cow.write_sectors(27, &[0x11; 512]).unwrap();
    cow.read_sectors(24, &mut all[..2048]).unwrap();
    assert_eq!(&all[..1536], &base[24 * 512..27 * 512]);
    assert_eq!(&all[1536..2048], &[0x11; 512][..]);
    assert_eq!(cow.write_sectors(28, &[0; 512]), Err(BlockError::OutOfRange));

    // A fully written cluster doesn't read the base.
    struct Illeggibile;
    impl BlockBackend for Illeggibile {
        fn size(&self) -> u64 {
            8192
        }
        fn read_sectors(&mut self, _: u64, _: &mut [u8]) -> Result<(), BlockError> {
            Err(BlockError::Io)
        }
        fn write_sectors(&mut self, _: u64, _: &[u8]) -> Result<(), BlockError> {
            Err(BlockError::ReadOnly)
        }
        fn flush(&mut self) -> Result<(), BlockError> {
            Ok(())
        }
    }
    let mut cow = CowBackend::new(Illeggibile);
    cow.write_sectors(8, &[5; 4096]).unwrap();
    assert_eq!(cow.write_sectors(0, &[5; 512]), Err(BlockError::Io));
    let mut b = [0; 512];
    cow.read_sectors(15, &mut b).unwrap();
    assert_eq!(b, [5; 512]);
}

/// Persistent overlay (ADR 0017): the clusters written by the guest since the last
/// `take_dirty`, the clusters loaded from an overlay don't count as written,
/// and after restoring a snapshot the set is empty.
#[test]
fn copy_on_write_cluster_scritti_e_caricati() {
    let base = || MemBackend::from_vec(vec![0x5A; 3 * 4096 + 1024]).read_only();
    let mut cow = CowBackend::new(base());
    cow.write_sectors(1, &[1; 512]).unwrap();
    cow.write_sectors(7, &[2; 1024]).unwrap();
    assert_eq!(cow.take_dirty(), [0, 1]);
    assert!(cow.take_dirty().is_empty());
    cow.write_sectors(0, &[3; 512]).unwrap();
    assert_eq!(cow.take_dirty(), [0]);
    let mut c0 = vec![0x5A; 4096];
    c0[..512].fill(3);
    c0[512..1024].fill(1);
    c0[3584..].fill(2);
    assert_eq!(cow.cluster(0), Some(&c0[..]));
    assert_eq!(cow.cluster(2), None);

    let mut other = CowBackend::new(base());
    other.load_cluster(3, &[9; 1024]).unwrap();
    assert_eq!(other.load_cluster(3, &[9; 4096]), Err(BlockError::Io), "the last cluster is short");
    assert_eq!(other.load_cluster(4, &[9; 4096]), Err(BlockError::OutOfRange));
    assert!(other.take_dirty().is_empty(), "loaded, not written by the guest");
    let mut s = [0u8; 512];
    other.read_sectors(25, &mut s).unwrap();
    assert_eq!(s, [9; 512]);
    assert_eq!(other.clusters().map(|(c, d)| (c, d.len())).collect::<Vec<_>>(), [(3, 1024)]);

    let mut w = vetro_snapshot::Writer::new();
    cow.save_state(&mut w);
    other.write_sectors(0, &[4; 512]).unwrap();
    let bytes = w.into_bytes();
    other.restore_state(&mut vetro_snapshot::Reader::new(&bytes)).unwrap();
    assert!(other.take_dirty().is_empty(), "after the restore everything is compared");
    assert_eq!(other.clusters().map(|(c, _)| c).collect::<Vec<_>>(), [0, 1]);

    // Pulled (ADR 0088 step 3), with a window smaller than a cluster: the
    // same clusters, the base's state checked the same way.
    let mut pulled = CowBackend::new(base());
    pulled.write_sectors(16, &[4; 512]).unwrap();
    vetro_snapshot::pull::read_pulled(&bytes, 100, 64, |r| {
        let n = r.remaining();
        pulled.restore_state_pulled(r, n)
    })
    .unwrap();
    assert!(pulled.take_dirty().is_empty());
    let same: Vec<_> = pulled.clusters().map(|(c, d)| (c, d.to_vec())).collect();
    let want: Vec<_> = other.clusters().map(|(c, d)| (c, d.to_vec())).collect();
    assert_eq!(same, want);
    let mut w2 = vetro_snapshot::Writer::new();
    pulled.save_state(&mut w2);
    assert_eq!(w2.into_bytes(), bytes, "the pulled restore saves the same bytes");
    // A different base is refused on the pulled path too.
    let mut wrong = CowBackend::new(MemBackend::from_vec(vec![0x5B; 3 * 4096 + 1024]).read_only());
    let e = vetro_snapshot::pull::read_pulled(&bytes, 4096, 1 << 20, |r| {
        let n = r.remaining();
        wrong.restore_state_pulled(r, n)
    });
    assert!(e.is_err(), "{e:?}");
}

#[test]
fn disco_cow_dietro_virtio_blk() {
    let base = MemBackend::from_vec(vec![0x5A; 8192]).read_only();
    let mut d = driver(CowBackend::new(base), VirtioBlkConfig::default());
    assert_eq!(d.features & F_RO, 0);
    assert_eq!(request(&mut d, T_OUT, 1, &[0xC3; 512], 0).0, S_OK);
    let (st, _, data) = request(&mut d, T_IN, 0, &[], 1536);
    assert_eq!(st, S_OK);
    assert_eq!(&data[..512], &[0x5A; 512][..]);
    assert_eq!(&data[512..1024], &[0xC3; 512][..]);
    assert_eq!(&data[1024..], &[0x5A; 512][..]);
}

/// ADR 0088 (amendment): a write the copy-on-write layer cannot hold (here
/// its cluster limit; in the browser the module's memory) is refused whole:
/// no cluster is added, nothing already written changes, the request stays
/// in the queue unacknowledged (no used entry, no interrupt, no status), and
/// the device says why (`storage_full`), so that the host stops the machine
/// instead of retrying. A write inside clusters already held still works.
#[test]
fn a_write_the_overlay_cannot_hold_stops_unacknowledged() {
    let base = MemBackend::from_vec(vec![0x5A; 4 * 4096]).read_only();
    let mut cow = CowBackend::new(base);
    cow.set_limit(1);
    let mut d = driver(cow, VirtioBlkConfig::default());
    // Cluster 0 fits.
    assert_eq!(request(&mut d, T_OUT, 0, &[0xC3; 512], 0).0, S_OK);
    // A write over clusters 0 and 1 needs a second one: refused whole.
    let (_, status) = submit(&mut d, T_OUT, 7, &[0xEE; 1024], 0, false);
    d.service();
    assert_eq!(d.pop_used(0), None, "not acknowledged");
    assert_eq!(d.irq() & INT_VRING, 0, "no interrupt");
    assert_eq!(d.mem(status, 1), [0xFF], "no status written");
    assert!(blk(&mut d).has_pending());
    assert!(blk(&mut d).storage_full(), "the device says why");
    let cow = blk(&mut d).backend_as_mut::<CowBackend<MemBackend>>().unwrap();
    assert_eq!(cow.clusters().map(|(c, _)| c).collect::<Vec<_>>(), [0], "no cluster added");
    let mut c0 = vec![0x5A; 4096];
    c0[..512].fill(0xC3);
    assert_eq!(cow.cluster(0), Some(&c0[..]), "the half inside cluster 0 was not applied");
    // The same allocation path refuses a direct write too, before any piece.
    assert_eq!(cow.write_sectors(8, &[1; 512]), Err(BlockError::Full));
    assert_eq!(cow.write_sectors(1, &[2; 512]), Ok(()), "inside a held cluster it still works");
}

/// ADR 0107: a cluster a sharing deferred save still holds is copied before
/// a write, the save keeps the old bytes, and that copy counts as new room:
/// past the limit the write is the clean `Full`, not a trap; once the save
/// has let the cluster go the same write needs nothing.
#[test]
fn a_cluster_a_save_holds_is_copied_before_a_write() {
    let base = MemBackend::from_vec(vec![0x5A; 4 * 4096]).read_only();
    let mut cow = CowBackend::new(base);
    cow.write_sectors(0, &[1; 4096]).unwrap();
    let mut w = vetro_snapshot::Writer::deferred_sharing(0);
    cow.save_state(&mut w);
    let (_, mut raw) = w.into_plan_raw(0, 0);
    cow.set_limit(1);
    assert_eq!(cow.write_sectors(0, &[2; 512]), Err(BlockError::Full), "the copy needs room");
    cow.set_limit(usize::MAX);
    cow.write_sectors(0, &[2; 512]).unwrap();
    let mut given = Vec::new();
    raw.give(usize::MAX, &mut given);
    assert!(given.windows(4096).any(|x| x == [1; 4096]), "the save kept the bytes of its instant");
    assert_eq!(&cow.cluster(0).unwrap()[..512], &[2; 512][..]);
    assert_eq!(&cow.cluster(0).unwrap()[512..], &[1; 3584][..]);
    cow.set_limit(1);
    assert_eq!(cow.write_sectors(1, &[3; 512]), Ok(()), "let go: no copy, no room needed");
}

/// A disk of any size without its bytes: every cluster is filled with
/// `mark(c)`, read-only.
struct Marked(u64);

fn mark(c: u64) -> u8 {
    (c ^ (c >> 20) ^ 0x80) as u8
}

impl BlockBackend for Marked {
    fn size(&self) -> u64 {
        self.0
    }
    fn read_sectors(&mut self, s: u64, b: &mut [u8]) -> Result<(), BlockError> {
        for (i, x) in b.chunks_mut(512).enumerate() {
            x.fill(mark((s + i as u64) / 8));
        }
        Ok(())
    }
    fn write_sectors(&mut self, _: u64, _: &[u8]) -> Result<(), BlockError> {
        Err(BlockError::ReadOnly)
    }
    fn flush(&mut self) -> Result<(), BlockError> {
        Ok(())
    }
}

/// Clusters in 4 GiB.
const W: u64 = 1 << 20;

fn first_byte(cow: &mut CowBackend<Marked>, c: u64) -> u8 {
    let mut b = [0u8; 4096];
    cow.read_sectors(c * 8, &mut b).unwrap();
    assert!(b.iter().all(|&x| x == b[0]), "cluster {c}");
    b[0]
}

/// A disk as the code before ADR 0113 saved it: the size, the clusters.
fn saved_before(size: u64, clusters: &[(u64, u8)]) -> Vec<u8> {
    let mut w = vetro_snapshot::Writer::new();
    w.u64(size);
    w.seq(clusters, |w, &(c, v)| {
        w.u64(c);
        vetro_snapshot::compress(w, &[v; 4096]);
    });
    w.into_bytes()
}

/// ADR 0113: positions on a disk larger than 4 GiB. On a 64-bit host this
/// was always right; `tests/web/far-disk.mjs` runs it in WebAssembly, where
/// a `usize` position started again from 0 every 4 GiB.
#[test]
fn positions_past_4_gib_are_their_own() {
    let mut cow = CowBackend::new(Marked(16 << 30));
    for k in 0..4 {
        cow.write_sectors((k * W + 5) * 8, &[k as u8 + 1; 4096]).unwrap();
    }
    // Across 8 GiB.
    cow.write_sectors((2 * W - 2) * 8, &[9; 4 * 4096]).unwrap();
    for k in 0..4 {
        assert_eq!(first_byte(&mut cow, k * W + 5), k as u8 + 1);
    }
    assert_eq!([2 * W - 2, 2 * W - 1, 2 * W, 2 * W + 1].map(|c| first_byte(&mut cow, c)), [9; 4]);
    for c in [0, 1, W, W + 1, 2 * W + 2, 3 * W] {
        assert_eq!(first_byte(&mut cow, c), mark(c), "cluster {c} was not written");
    }
    let mut w = vetro_snapshot::Writer::new();
    cow.save_state(&mut w);
    let bytes = w.into_bytes();
    let mut back = CowBackend::new(Marked(16 << 30));
    back.restore_state(&mut vetro_snapshot::Reader::new(&bytes)).unwrap();
    assert_eq!(first_byte(&mut back, 3 * W + 5), 4);
    assert_eq!(first_byte(&mut back, 2 * W), 9);
    assert!(back.cut.is_empty());
}

/// ADR 0113: a phone the browser saved with positions cut to 32 bits reads
/// as it did, except in the system partitions, which are the image's again;
/// what it writes from now on is at its own position, and saving it again
/// keeps both.
#[test]
fn a_phone_saved_with_cut_positions() {
    let size = 16 << 30;
    // 100: written at 8 GiB + 100 clusters. 300: the same, over a system
    // cluster. W + 1: the end of a piece that began below 8 GiB.
    let old = saved_before(size, &[(3, 9), (4, 8), (100, 1), (300, 2), (W - 1, 3), (W + 1, 4), (W + 3, 5)]);
    let mut cow = CowBackend::new(Marked(size));
    cow.base_only(200 * 4096, 400 * 4096);
    cow.restore_state(&mut vetro_snapshot::Reader::new(&old)).unwrap();
    let check = |cow: &mut CowBackend<Marked>| {
        assert_eq!(first_byte(cow, 2 * W + 100), 1);
        assert_eq!(first_byte(cow, 2 * W + 300), 2);
        assert_eq!(first_byte(cow, 300), mark(300), "the system's bytes are the image's");
        assert_eq!(first_byte(cow, 2 * W - 1), 3);
        assert_eq!(first_byte(cow, 2 * W + 1), 4, "written past the cut, read before it: found again");
        assert_eq!(first_byte(cow, 2 * W + 3), 5, "both: the piece that crossed");
        assert_eq!(first_byte(cow, 2 * W + 4), 8, "only the piece that began after");
        assert_eq!(first_byte(cow, 1), mark(1));
        assert_eq!(first_byte(cow, 2 * W + 2), mark(2 * W + 2));
    };
    check(&mut cow);
    // A write no longer reaches the other positions; a partial one keeps the rest.
    cow.write_sectors((3 * W + 100) * 8, &[7; 4096]).unwrap();
    cow.write_sectors((2 * W + 300) * 8, &[8; 512]).unwrap();
    let mut b = [0u8; 4096];
    cow.read_sectors((2 * W + 300) * 8, &mut b).unwrap();
    assert!(b[..512].iter().all(|&x| x == 8) && b[512..].iter().all(|&x| x == 2));
    cow.write_sectors((2 * W + 300) * 8, &[2; 512]).unwrap();
    assert_eq!(first_byte(&mut cow, 3 * W + 100), 7);
    check(&mut cow);

    let mut w = vetro_snapshot::Writer::new();
    cow.save_state(&mut w);
    let bytes = w.into_bytes();
    let mut again = CowBackend::new(Marked(size));
    again.base_only(200 * 4096, 400 * 4096);
    again.restore_state(&mut vetro_snapshot::Reader::new(&bytes)).unwrap();
    assert_eq!(first_byte(&mut again, 3 * W + 100), 7);
    check(&mut again);
    let mut pulled = CowBackend::new(Marked(size));
    pulled.base_only(200 * 4096, 400 * 4096);
    vetro_snapshot::pull::read_pulled(&bytes, 100, 64, |r| {
        let n = r.remaining();
        pulled.restore_state_pulled(r, n)
    })
    .unwrap();
    assert_eq!(first_byte(&mut pulled, 3 * W + 100), 7);
    check(&mut pulled);
}

/// ADR 0113: a phone saved with cut positions that rewrites its files does not
/// hold them twice: what it was saved with goes, unless a lower position the
/// guest writes may still need it.
#[test]
fn rewritten_clusters_of_an_old_phone_are_held_once() {
    let size = 16 << 30;
    let old = saved_before(size, &[(100, 1), (300, 2), (301, 3), (W + 1, 4)]);
    let mut cow = CowBackend::new(Marked(size));
    // The system: all but the clusters 90..110 (`metadata`) below 7 GiB.
    cow.base_only(0, 90 * 4096);
    cow.base_only(110 * 4096, 7 << 30);
    cow.restore_state(&mut vetro_snapshot::Reader::new(&old)).unwrap();
    assert_eq!((cow.dirty_clusters(), cow.covered()), (4, 3), "100 is in `metadata`");
    // Half a cluster: filled from what is let go.
    cow.write_sectors((2 * W + 300) * 8, &[8; 2048]).unwrap();
    assert_eq!(cow.dirty_clusters(), 4, "held once");
    let mut b = [0u8; 4096];
    cow.read_sectors((2 * W + 300) * 8, &mut b).unwrap();
    assert!(b[..2048].iter().all(|&x| x == 8) && b[2048..].iter().all(|&x| x == 2));
    cow.write_sectors((2 * W + 1) * 8, &[9; 4096]).unwrap();
    assert_eq!((cow.dirty_clusters(), first_byte(&mut cow, 2 * W + 1)), (4, 9));
    // `metadata` may still need this one, and the other way round.
    cow.write_sectors((2 * W + 100) * 8, &[7; 4096]).unwrap();
    assert_eq!((cow.dirty_clusters(), first_byte(&mut cow, 100)), (5, 1));
    let mut cow = CowBackend::new(Marked(size));
    cow.base_only(110 * 4096, 7 << 30);
    cow.restore_state(&mut vetro_snapshot::Reader::new(&old)).unwrap();
    cow.write_sectors(100 * 8, &[7; 4096]).unwrap();
    assert_eq!((cow.dirty_clusters(), first_byte(&mut cow, 2 * W + 100)), (5, 1));
    // The limit counts what the phone was saved with, as `dirty_clusters` does.
    cow.set_limit(cow.dirty_clusters());
    assert_eq!(cow.write_sectors((2 * W + 700) * 8, &[1; 4096]), Err(BlockError::Full));
    cow.set_limit(usize::MAX);
    // With both rewritten nothing needs it.
    cow.write_sectors((2 * W + 100) * 8, &[6; 4096]).unwrap();
    assert_eq!((cow.dirty_clusters(), first_byte(&mut cow, 2 * W + 301)), (5, 3));
}

/// ADR 0113: what is not a phone with cut positions stays as it was: a
/// native build's file (a cluster past the cut), and a disk of up to 4 GiB,
/// whose saved bytes do not change.
#[test]
fn files_without_cut_positions_are_read_as_before() {
    let size = 16 << 30;
    let mut cow = CowBackend::new(Marked(size));
    let native = saved_before(size, &[(100, 1), (2 * W + 300, 2)]);
    cow.restore_state(&mut vetro_snapshot::Reader::new(&native)).unwrap();
    assert!(cow.cut.is_empty());
    assert_eq!(first_byte(&mut cow, 2 * W + 100), mark(2 * W + 100));
    assert_eq!(first_byte(&mut cow, 2 * W + 300), 2);

    let mut small = CowBackend::new(Marked(4 << 30));
    let old = saved_before(4 << 30, &[(100, 1), (W - 1, 2)]);
    small.restore_state(&mut vetro_snapshot::Reader::new(&old)).unwrap();
    assert!(small.cut.is_empty());
    let mut w = vetro_snapshot::Writer::new();
    small.save_state(&mut w);
    assert_eq!(w.into_bytes(), old);
    let mut other = CowBackend::new(Marked(8 << 30));
    let e = other.restore_state(&mut vetro_snapshot::Reader::new(&old)).unwrap_err();
    assert!(e.to_string().contains("disk size"), "{e}");
}
