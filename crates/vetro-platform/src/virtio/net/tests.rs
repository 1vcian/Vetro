use super::*;
use crate::virtio::testdrv::{Driver, Transport};

const MAC: [u8; 6] = [0x52, 0x54, 0x00, 0x12, 0x34, 0x56];

fn driver(mrg: bool, wanted: u64) -> Driver<VirtioMmio> {
    let dev = VirtioNet::new(Box::new(QueueNet::default()), MAC).with_mrg_rxbuf(mrg);
    let mut d = Driver::new(VirtioMmio::new(Box::new(dev)));
    d.init(wanted, 16);
    d
}

fn backend(d: &mut Driver<VirtioMmio>) -> &mut QueueNet {
    d.t.device_as_mut::<VirtioNet>().unwrap().backend_as_mut().unwrap()
}

fn frame(len: usize, seed: u8) -> Vec<u8> {
    (0..len).map(|i| (i as u8).wrapping_mul(3).wrapping_add(seed)).collect()
}

/// Publishes `n` receive buffers of `len` bytes; returns the addresses.
fn post_rx(d: &mut Driver<VirtioMmio>, n: usize, len: u32) -> Vec<u64> {
    (0..n)
        .map(|_| {
            let a = d.alloc(u64::from(len), 8);
            d.add(RXQ, &[(a, len, true)]);
            a
        })
        .collect()
}

#[test]
fn configurazione_e_feature() {
    let mut d = driver(true, u64::MAX);
    assert_eq!(d.t.rd(DEVICE_ID), ID_NET);
    let mac: Vec<u8> = (0..6).map(|i| d.t.cfg(i, 1) as u8).collect();
    assert_eq!(mac, MAC);
    assert_eq!(d.t.cfg(6, 2), u64::from(S_LINK_UP));
    assert_eq!(d.features & (F_MAC | F_STATUS | F_MRG_RXBUF), F_MAC | F_STATUS | F_MRG_RXBUF);
    let d = driver(false, u64::MAX);
    assert_eq!(d.features & F_MRG_RXBUF, 0);
    assert_eq!(d.features & 0x3F_FFFF & !(F_MAC | F_STATUS), 0, "no offloads");
}

#[test]
fn trasmissione() {
    let mut d = driver(true, u64::MAX);
    let f = frame(60, 1);
    let h = d.buf(&[0; NET_HDR_LEN]);
    let p = d.buf(&f);
    let head = d.add(TXQ, &[(h, NET_HDR_LEN as u32, false), (p, 60, false)]);
    // Header and data in the same buffer, via an indirect table.
    let g = frame(1514, 9);
    let hp = d.buf(&[vec![0; NET_HDR_LEN], g.clone()].concat());
    let head2 = d.add_indirect(TXQ, &[(hp, 1526, false)]);
    d.service();
    assert_eq!(d.irq(), INT_VRING);
    assert_eq!(d.pop_used(TXQ), Some((head, 0)));
    assert_eq!(d.pop_used(TXQ), Some((head2, 0)));
    assert_eq!(backend(&mut d).tx, vec![f, g]);
}

#[test]
fn trasmissione_senza_intestazione_e_un_errore() {
    let mut d = driver(true, u64::MAX);
    let p = d.buf(&[0; 8]);
    d.add(TXQ, &[(p, 8, false)]);
    d.service();
    assert!(matches!(d.t.last_error(), Some(QueueError::Malformed(_))));
    assert_ne!(d.t.rd(STATUS) & STATUS_DEVICE_NEEDS_RESET, 0);

    // Huge descriptor: refused before reading (and allocating) anything.
    let mut d = driver(true, u64::MAX);
    let p = d.buf(&[0; 16]);
    d.add(TXQ, &[(p, u32::MAX, false)]);
    d.service();
    assert!(matches!(d.t.last_error(), Some(QueueError::Malformed(_))));
    assert!(backend(&mut d).tx.is_empty());
}

#[test]
fn ricezione_senza_mrg_rxbuf() {
    let mut d = driver(false, u64::MAX);
    let bufs = post_rx(&mut d, 2, 1526);
    let f = frame(100, 5);
    backend(&mut d).rx.push_back(f.clone());
    d.service();
    assert_eq!(d.irq(), INT_VRING);
    let (_, len) = d.pop_used(RXQ).unwrap();
    assert_eq!(len, 112);
    let got = d.mem(bufs[0], 112);
    let mut hdr = [0u8; NET_HDR_LEN];
    hdr[10] = 1; // num_buffers = 1
    assert_eq!(&got[..NET_HDR_LEN], &hdr);
    assert_eq!(&got[NET_HDR_LEN..], &f[..]);
    assert_eq!(d.pop_used(RXQ), None);
}

#[test]
fn ricezione_senza_buffer_lascia_i_frame_nel_backend() {
    let mut d = driver(false, u64::MAX);
    backend(&mut d).rx.push_back(frame(60, 0));
    d.service();
    assert_eq!(backend(&mut d).rx.len(), 1, "no buffer: the frame stays");
    post_rx(&mut d, 1, 1526);
    d.service();
    assert_eq!(backend(&mut d).rx.len(), 0);
    assert_eq!(d.pop_used(RXQ).map(|u| u.1), Some(72));
}

#[test]
fn frame_troppo_grande_senza_mrg_si_scarta() {
    let mut d = driver(false, u64::MAX);
    let bufs = post_rx(&mut d, 1, 100);
    backend(&mut d).rx.extend([frame(200, 0), frame(50, 7)]);
    d.service();
    assert_eq!(d.t.device_as::<VirtioNet>().unwrap().rx_dropped(), 1);
    // The buffer stayed with the driver and received the next frame.
    assert_eq!(d.pop_used(RXQ).map(|u| u.1), Some(62));
    assert_eq!(d.mem(bufs[0] + NET_HDR_LEN as u64, 50), frame(50, 7));
}

#[test]
fn ricezione_con_mrg_rxbuf_su_piu_buffer() {
    let mut d = driver(true, u64::MAX);
    assert_ne!(d.features & F_MRG_RXBUF, 0);
    let bufs = post_rx(&mut d, 4, 64);
    let f = frame(150, 3);
    backend(&mut d).rx.push_back(f.clone());
    d.service();
    assert_eq!(d.irq(), INT_VRING);
    let lens: Vec<u32> = (0..3).map(|_| d.pop_used(RXQ).unwrap().1).collect();
    assert_eq!(lens, [64, 64, 34]);
    assert_eq!(d.pop_used(RXQ), None, "the fourth buffer stays free");
    let all = [d.mem(bufs[0], 64), d.mem(bufs[1], 64), d.mem(bufs[2], 34)].concat();
    assert_eq!(u16::from_le_bytes([all[10], all[11]]), 3, "num_buffers");
    assert_eq!(&all[NET_HDR_LEN..], &f[..]);
}

#[test]
fn mrg_rxbuf_aspetta_buffer_sufficienti() {
    let mut d = driver(true, u64::MAX);
    post_rx(&mut d, 1, 64);
    let f = frame(100, 1);
    backend(&mut d).rx.push_back(f.clone());
    d.service();
    assert_eq!(d.pop_used(RXQ), None);
    assert_eq!(d.irq(), 0);
    let bufs = post_rx(&mut d, 1, 64);
    d.service();
    assert_eq!(d.pop_used(RXQ).map(|u| u.1), Some(64));
    assert_eq!(d.pop_used(RXQ).map(|u| u.1), Some(48));
    assert_eq!(d.mem(bufs[0], 48), f[52..].to_vec());
}

#[test]
fn link_giu_e_su() {
    let mut d = driver(true, u64::MAX);
    post_rx(&mut d, 2, 1526);
    let gen0 = d.t.rd(CONFIG_GENERATION);
    d.t.device_as_mut::<VirtioNet>().unwrap().set_link_up(false);
    backend(&mut d).rx.push_back(frame(60, 0));
    d.service();
    assert_eq!(d.irq(), INT_CONFIG);
    assert_eq!(d.t.cfg(6, 2), 0);
    assert_eq!(d.t.rd(CONFIG_GENERATION), gen0.wrapping_add(1));
    assert_eq!(backend(&mut d).rx.len(), 1, "link down: no receiving");
    // With the link down transmission is discarded but the buffer comes back.
    let p = d.buf(&[0; 72]);
    d.add(TXQ, &[(p, 72, false)]);
    d.service();
    assert_eq!(d.pop_used(TXQ).map(|u| u.1), Some(0));
    assert!(backend(&mut d).tx.is_empty());
    d.t.device_as_mut::<VirtioNet>().unwrap().set_link_up(true);
    d.service();
    assert_eq!(d.irq(), INT_CONFIG | INT_VRING);
    assert_eq!(d.t.cfg(6, 2), u64::from(S_LINK_UP));
    assert_eq!(d.pop_used(RXQ).map(|u| u.1), Some(72));
}

/// A device saved with a malformed-request error restores the same message
/// (one of `malformed::ALL`, not a string kept from the file), and a snapshot naming any other message is
/// refused: the restore kept the file's string for ever, as long as the
/// file said (found by fuzzing, ADR 0100).
#[test]
fn a_restored_error_message_is_one_of_the_devices_own() {
    use vetro_snapshot::{Reader, Snapshot, Writer};
    let mut d = driver(true, u64::MAX);
    let p = d.buf(&[0; 8]);
    d.add(TXQ, &[(p, 8, false)]);
    d.service();
    let mut w = Writer::new();
    d.t.save(&mut w);
    let saved = w.into_bytes();
    let fresh = || VirtioMmio::new(Box::new(VirtioNet::new(Box::new(QueueNet::default()), MAC)));
    let mut t = fresh();
    t.restore(&mut Reader::new(&saved)).unwrap();
    match t.last_error() {
        Some(QueueError::Malformed(m)) => {
            assert_eq!(m.to_string(), crate::virtio::queue::malformed::NET_HEADER)
        }
        e => panic!("{e:?}"),
    }
    // The same file with another message of the same length.
    let msg = crate::virtio::queue::malformed::NET_HEADER.as_bytes();
    let at = saved.windows(msg.len()).position(|x| x == msg).expect("the message in the file");
    let mut other = saved.clone();
    other[at] = b'X';
    let e = fresh().restore(&mut Reader::new(&other)).unwrap_err();
    assert!(e.to_string().contains("queue error message"), "{e}");
}
