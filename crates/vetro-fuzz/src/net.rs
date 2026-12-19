//! The network stack between the guest and the outside (`vetro-net`), fed
//! by both of its untrusted sides: Ethernet frames from the guest (any app
//! controls its TCP and UDP payloads and connection patterns; a guest with
//! root, as in the Linux demo, controls whole frames) and protocol frames
//! from the gateway (ADR 0048), plus the host's port forwarding (adb).
//!
//! The input is a program of operations ([`Input`]): raw frames, TCP
//! segments and UDP datagrams built with valid checksums (with sequence
//! numbers that follow the stack's own, or chosen), ARP and ICMP, time
//! passing, gateway frames (raw, or answers to the stack's requests), port
//! forwarding calls, and a save and restore of the whole stack. Checked:
//! no panic, and a restored stack saves the bytes it was restored from.

use std::net::Ipv4Addr;

use vetro_net::relay::Frame;
use vetro_net::wire::{self, Arp, Mac, TcpOut};
use vetro_net::{NetConfig, Sinkhole, SinkholeConfig, Stack, Uplink, VirtualTime};
use vetro_snapshot::{Reader, Snapshot, Writer};

use crate::input::{Input, Script};

const GUEST_MAC: Mac = Mac([0x52, 0x54, 0x00, 0x12, 0x34, 0x56]);
const GUEST_IP: Ipv4Addr = Ipv4Addr::new(10, 0, 2, 15);
/// Guest ports the operations use (so that segments meet a connection).
const PORTS: [u16; 4] = [40000, 40001, 40002, 5555];
/// Where the guest sends: the gateway, the DNS, an outside address, a
/// broadcast, another address of the subnet.
const DSTS: [Ipv4Addr; 5] = [
    Ipv4Addr::new(10, 0, 2, 2),
    Ipv4Addr::new(10, 0, 2, 3),
    Ipv4Addr::new(93, 184, 216, 34),
    Ipv4Addr::new(255, 255, 255, 255),
    Ipv4Addr::new(10, 0, 2, 9),
];
/// Destination ports worth reaching (HTTP, TLS, DNS, DHCP, NTP, adb).
const DPORTS: [u16; 6] = [80, 443, 53, 67, 123, 5555];
/// Operations of a program.
const OPS: u8 = 10;
/// Bound on the operations of one input (time per input).
const MAX_OPS: usize = 400;

type NetStack = Stack<Uplink>;

fn stack() -> NetStack {
    Stack::new(NetConfig::default(), Uplink::new(Sinkhole::new(SinkholeConfig::default())))
}

/// What the harness remembers of the conversation.
#[derive(Default)]
struct State {
    now: u64,
    /// Per guest port: the next sequence number the guest sends, the next
    /// one it expects from the other side.
    seq: [u32; PORTS.len()],
    ack: [u32; PORTS.len()],
    /// Connection ids the stack asked the gateway for, and DNS ids.
    gateway_ids: Vec<u32>,
    dns_ids: Vec<u32>,
    /// Connections opened by port forwarding.
    host_ids: Vec<u64>,
}

fn pick<T: Copy>(i: &mut Input<'_>, from: &[T]) -> T {
    from[usize::from(i.u8()) % from.len()]
}

fn eth_ipv4(dst: Ipv4Addr, proto: u8, ident: u16, segment: &[u8]) -> Vec<u8> {
    let ip = wire::build_ipv4(GUEST_IP, dst, proto, ident, segment);
    let mac = if dst.is_broadcast() { Mac::BROADCAST } else { NetConfig::default().gateway_mac };
    wire::build_eth(mac, GUEST_MAC, wire::ETHERTYPE_IPV4, &ip)
}

/// Everything the stack has for the guest and the gateway: read, as a guest
/// and a gateway would.
fn drain(s: &mut NetStack, st: &mut State) {
    while let Some(f) = s.pop_frame() {
        let Some((eth, p)) = wire::parse_eth(&f) else { continue };
        if eth.ethertype != wire::ETHERTYPE_IPV4 {
            continue;
        }
        let Some((ip, seg)) = wire::parse_ipv4(p) else { continue };
        if ip.proto != wire::PROTO_TCP {
            continue;
        }
        let Some((t, data)) = wire::parse_tcp(ip.src, ip.dst, seg) else { continue };
        if let Some(k) = PORTS.iter().position(|&p| p == t.dst_port) {
            let mut next = t.seq.wrapping_add(data.len() as u32);
            if t.has(wire::TCP_SYN) || t.has(wire::TCP_FIN) {
                next = next.wrapping_add(1);
            }
            st.ack[k] = next;
        }
    }
    for f in s.upstream_mut().take_outbox() {
        match f {
            Frame::Connect { id, .. } | Frame::ConnectName { id, .. } => st.gateway_ids.push(id),
            Frame::Dns { id, .. } => st.dns_ids.push(id),
            _ => {}
        }
    }
    // The event log grows with the conversation: kept bounded as the
    // machine does when it hands it out.
    if s.events().len() > 256 {
        s.take_events();
    }
}

/// A save and restore of the whole stack: the restored one saves the same bytes.
fn round_trip(s: &mut NetStack) {
    let mut w = Writer::new();
    s.save(&mut w);
    let bytes = w.into_bytes();
    let mut t = stack();
    t.restore(&mut Reader::new(&bytes))
        .unwrap_or_else(|e| panic!("the stack's own save does not restore: {e}"));
    let mut w2 = Writer::new();
    t.save(&mut w2);
    assert!(w2.into_bytes() == bytes, "a restored stack saves other bytes");
    *s = t;
}

fn step(s: &mut NetStack, st: &mut State, i: &mut Input<'_>) {
    let now = VirtualTime::from_micros(st.now);
    match i.u8() % OPS {
        // A raw frame from the guest.
        0 => {
            let f = i.piece(1600);
            s.receive(now, f);
        }
        // A TCP segment from the guest, checksums right.
        1 => {
            let k = usize::from(i.u8()) % PORTS.len();
            let dst = pick(i, &DSTS);
            let dport = if i.u8() & 1 == 0 { pick(i, &DPORTS) } else { i.u16() };
            let flags = i.u8();
            let mode = i.u8();
            let (seq, ack) = if mode & 1 == 0 { (st.seq[k], st.ack[k]) } else { (i.u32(), i.u32()) };
            let window = i.u16();
            let mss = (mode & 2 != 0).then(|| i.u16());
            let payload = i.piece(1460);
            let seg = wire::build_tcp(&TcpOut {
                src: GUEST_IP,
                src_port: PORTS[k],
                dst,
                dst_port: dport,
                seq,
                ack,
                flags,
                window,
                mss,
                payload,
            });
            let mut next = seq.wrapping_add(payload.len() as u32);
            if flags & (wire::TCP_SYN | wire::TCP_FIN) != 0 {
                next = next.wrapping_add(1);
            }
            st.seq[k] = next;
            s.receive(now, &eth_ipv4(dst, wire::PROTO_TCP, i.u16(), &seg));
        }
        // A UDP datagram from the guest (DNS, DHCP, anything).
        2 => {
            let sport = if i.u8() & 1 == 0 { 68 } else { i.u16() };
            let dst = pick(i, &DSTS);
            let dport = if i.u8() & 1 == 0 { pick(i, &DPORTS) } else { i.u16() };
            let payload = i.piece(1472);
            let src = if dport == 67 { Ipv4Addr::UNSPECIFIED } else { GUEST_IP };
            let seg = wire::build_udp(src, sport, dst, dport, payload);
            let ip = wire::build_ipv4(src, dst, wire::PROTO_UDP, i.u16(), &seg);
            let mac = if dst.is_broadcast() { Mac::BROADCAST } else { NetConfig::default().gateway_mac };
            s.receive(now, &wire::build_eth(mac, GUEST_MAC, wire::ETHERTYPE_IPV4, &ip));
        }
        // ARP and ICMP.
        3 => {
            if i.u8() & 1 == 0 {
                let a = Arp {
                    op: u16::from(i.u8() % 3),
                    sender_mac: GUEST_MAC,
                    sender_ip: GUEST_IP,
                    target_mac: Mac::ZERO,
                    target_ip: pick(i, &DSTS),
                };
                s.receive(
                    now,
                    &wire::build_eth(Mac::BROADCAST, GUEST_MAC, wire::ETHERTYPE_ARP, &wire::build_arp(&a)),
                );
            } else {
                let dst = pick(i, &DSTS);
                let icmp = wire::build_icmp(i.u8(), i.u8(), i.u32().to_be_bytes(), i.piece(512));
                s.receive(now, &eth_ipv4(dst, wire::PROTO_ICMP, i.u16(), &icmp));
            }
        }
        // Time passes (up to about 65 s, or to the stack's next deadline).
        4 => {
            let ms = u64::from(i.u16());
            st.now += if ms == 0 {
                s.next_deadline().map_or(1, |d| d.as_micros().saturating_sub(st.now))
            } else {
                ms * 1000
            };
            s.poll(VirtualTime::from_micros(st.now));
        }
        // A raw frame from the gateway (or the host: ONLINE, DOWN).
        5 => {
            if let Some((_, f)) = Frame::decode(i.piece(17 * 1024)) {
                s.upstream_mut().input(f);
            }
        }
        // The gateway answers one of the stack's requests.
        6 => {
            let id = if st.gateway_ids.is_empty() { i.u32() } else { pick(i, &st.gateway_ids.clone()) };
            let f = match i.u8() % 8 {
                0 => Frame::Connected { id },
                1 => Frame::Data { id, data: i.piece(16 * 1024).to_vec() },
                2 => Frame::Shutdown { id },
                3 => Frame::Close { id, reset: i.u8() & 1 != 0 },
                4 => Frame::Ack { id, n: i.u32() },
                5 => Frame::Refused {
                    id,
                    reason: vetro_net::Refusal::from_code(1 + i.u8() % 7).expect("1..=7"),
                },
                6 => {
                    let id = if st.dns_ids.is_empty() { i.u32() } else { pick(i, &st.dns_ids.clone()) };
                    Frame::Dns { id, msg: i.piece(4096).to_vec(), answer: true }
                }
                _ => Frame::Online(i.u8() & 1 != 0),
            };
            s.upstream_mut().input(f);
        }
        // Port forwarding (adb's connection to the guest).
        7 => match i.u8() % 6 {
            0 => {
                let port = if i.u8() & 1 == 0 { 5555 } else { i.u16() };
                if let Some(id) = s.host_connect(port) {
                    st.host_ids.push(id);
                }
            }
            op => {
                let id =
                    if st.host_ids.is_empty() { u64::from(i.u8()) } else { pick(i, &st.host_ids.clone()) };
                match op {
                    1 => {
                        s.host_send(id, i.piece(70_000));
                    }
                    2 => {
                        let mut buf = vec![0; usize::from(i.u16())];
                        s.host_recv(id, &mut buf);
                    }
                    3 => s.host_shutdown(id),
                    4 => s.host_abort(id),
                    _ => s.host_release(id),
                }
            }
        },
        // The stack polled at the same time (what the machine does after a frame).
        8 => s.poll(now),
        // Saved and restored (a snapshot taken mid-conversation).
        _ => round_trip(s),
    }
    drain(s, st);
}

/// One input.
pub fn run(data: &[u8]) {
    let mut s = stack();
    let mut st = State::default();
    let mut i = Input::new(data);
    for _ in 0..MAX_OPS {
        if i.is_empty() {
            break;
        }
        step(&mut s, &mut st, &mut i);
    }
    round_trip(&mut s);
}

/// Seeds: a DHCP lease, ARP, ping, a DNS query, an HTTP request over a whole
/// TCP connection with the sinkhole, the same online through the gateway,
/// and adb's forwarded connection.
pub fn seeds() -> Vec<Vec<u8>> {
    let tcp = |s: &mut Script, k: u8, dst: u8, dport: u8, flags: u8, payload: &[u8]| {
        s.u8(1).u8(k).u8(dst).u8(0).u8(dport).u8(flags).u8(0).u16(64240).piece(payload).u16(1);
    };
    let wait = |s: &mut Script, ms: u16| {
        s.u8(4).u16(ms);
    };
    let mut out = Vec::new();
    // DHCP discover, ARP for the gateway, ping.
    let mut s = Script::default();
    let discover = vetro_net::dhcp::build(
        1,
        0x1234_5678,
        0x8000,
        Ipv4Addr::UNSPECIFIED,
        Ipv4Addr::UNSPECIFIED,
        GUEST_MAC,
        &[(53, vec![1]), (55, vec![1, 3, 6, 15])],
    );
    s.u8(2).u8(0).u8(3).u8(0).u8(3).piece(&discover).u16(1);
    s.u8(3).u8(0).u8(1).u8(0);
    s.u8(3).u8(1).u8(0).u8(8).u8(0).u32(0x0001_0001).piece(b"ping").u16(2);
    wait(&mut s, 10);
    out.push(s.0);
    // DNS, then HTTP with the sinkhole: SYN, ACK, request, FIN.
    let mut s = Script::default();
    let q = vetro_net::dns::build_query(7, "example.com", 1);
    s.u8(2).u8(1).u16(40500).u8(1).u8(0).u8(2).piece(&q).u16(3);
    tcp(&mut s, 0, 2, 0, wire::TCP_SYN, b"");
    tcp(&mut s, 0, 2, 0, wire::TCP_ACK, b"");
    tcp(&mut s, 0, 2, 0, wire::TCP_ACK | wire::TCP_PSH, b"GET / HTTP/1.1\r\nHost: example.com\r\n\r\n");
    wait(&mut s, 50);
    tcp(&mut s, 0, 2, 0, wire::TCP_ACK | wire::TCP_FIN, b"");
    wait(&mut s, 0);
    out.push(s.0);
    // Online: the same through the gateway, which connects and answers.
    let mut s = Script::default();
    s.u8(5).piece(&Frame::Online(true).encode_from(vetro_net::Side::Gateway));
    tcp(&mut s, 1, 2, 1, wire::TCP_SYN, b"");
    s.u8(6).u8(0).u8(0);
    tcp(&mut s, 1, 2, 1, wire::TCP_ACK, b"");
    tcp(&mut s, 1, 2, 1, wire::TCP_ACK | wire::TCP_PSH, b"\x16\x03\x01\x00\x05hello");
    s.u8(6).u8(0).u8(4).u32(5);
    s.u8(6).u8(0).u8(1).piece(b"\x16\x03\x03\x00\x02hi");
    s.u8(6).u8(0).u8(2);
    wait(&mut s, 20);
    s.u8(9);
    tcp(&mut s, 1, 2, 1, wire::TCP_ACK | wire::TCP_FIN, b"");
    wait(&mut s, 0);
    out.push(s.0);
    // adb: the host connects to the guest's port 5555, the guest accepts.
    let mut s = Script::default();
    s.u8(7).u8(0).u8(0);
    s.u8(7).u8(1).u8(0).piece(b"CNXN\x00\x00\x00\x01");
    s.u8(1).u8(3).u8(0).u8(0).u8(5).u8(wire::TCP_SYN | wire::TCP_ACK).u8(0).u16(64240).piece(b"").u16(4);
    s.u8(1).u8(3).u8(0).u8(0).u8(5).u8(wire::TCP_ACK | wire::TCP_PSH).u8(0).u16(64240).piece(b"OKAY").u16(5);
    s.u8(7).u8(2).u8(0).u16(64);
    wait(&mut s, 5);
    s.u8(7).u8(3).u8(0);
    out.push(s.0);
    out
}
