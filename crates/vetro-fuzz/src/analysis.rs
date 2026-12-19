//! The network inspector's decoders (`vetro_analysis::net`) over frames an
//! app sends and receives: TCP reassembly, HTTP/1.1 (chunked, gzip,
//! deflate), DNS, TLS (the ClientHello's name; TLS 1.3 records with secrets
//! found in the guest, ADR 0092), the body decoders (JSON, form, multipart,
//! protobuf) and the views the page shows (inspector JSON, HAR, timeline).
//!
//! The input is a program: raw frames in either direction, TCP segments of
//! four connections (sequence numbers kept right on both sides, so the
//! payloads reach the decoders), DNS datagrams, time passing, and candidate
//! secrets for the TLS sessions. Checked: no panic.

use std::net::{Ipv4Addr, SocketAddrV4};

use vetro_analysis::net::har::HarOptions;
use vetro_analysis::net::tls13::{Party, Tls13Session};
use vetro_analysis::net::{Direction, Frame, NetworkAnalysis, view};
use vetro_net::wire::{self, Mac, TcpOut};

use crate::input::{Input, Script};

const GUEST_MAC: Mac = Mac([0x52, 0x54, 0x00, 0x12, 0x34, 0x56]);
const GW_MAC: Mac = Mac([0x52, 0x55, 0x0a, 0x00, 0x02, 0x02]);
const GUEST_IP: Ipv4Addr = Ipv4Addr::new(10, 0, 2, 15);
const DNS_IP: Ipv4Addr = Ipv4Addr::new(10, 0, 2, 3);
/// The connections: server address and port.
const SERVERS: [(Ipv4Addr, u16); 4] = [
    (Ipv4Addr::new(93, 184, 216, 34), 80),
    (Ipv4Addr::new(93, 184, 216, 34), 443),
    (Ipv4Addr::new(10, 0, 2, 2), 8080),
    (Ipv4Addr::new(142, 250, 0, 1), 443),
];
const MAX_OPS: usize = 300;

#[derive(Default)]
struct Conn {
    client_seq: u32,
    server_seq: u32,
    tls: Tls13Session,
}

fn frame(at_us: u64, to_guest: bool, src: Ipv4Addr, dst: Ipv4Addr, proto: u8, seg: &[u8]) -> Frame {
    let ip = wire::build_ipv4(src, dst, proto, 0, seg);
    let (d, s) = if to_guest { (GUEST_MAC, GW_MAC) } else { (GW_MAC, GUEST_MAC) };
    Frame {
        at_us,
        dir: if to_guest { Direction::ToGuest } else { Direction::FromGuest },
        data: wire::build_eth(d, s, wire::ETHERTYPE_IPV4, &ip),
    }
}

/// One input.
pub fn run(data: &[u8]) {
    let mut i = Input::new(data);
    let mut frames = Vec::new();
    let mut conns: [Conn; 4] = Default::default();
    for (k, c) in conns.iter_mut().enumerate() {
        c.client_seq = 1000 * k as u32;
        c.server_seq = 0x8000_0000 + 1000 * k as u32;
    }
    let mut now = 0u64;
    for _ in 0..MAX_OPS {
        if i.is_empty() {
            break;
        }
        match i.u8() % 5 {
            0 => {
                let to_guest = i.u8() & 1 != 0;
                let data = i.piece(1600).to_vec();
                frames.push(Frame {
                    at_us: now,
                    dir: if to_guest { Direction::ToGuest } else { Direction::FromGuest },
                    data,
                });
            }
            1 => {
                let k = usize::from(i.u8()) % SERVERS.len();
                let to_guest = i.u8() & 1 != 0;
                let flags = match i.u8() {
                    0 => wire::TCP_ACK | wire::TCP_PSH,
                    f => f,
                };
                let payload = i.piece(1460);
                let (server, port) = SERVERS[k];
                let c = &mut conns[k];
                let (seq, ack) =
                    if to_guest { (c.server_seq, c.client_seq) } else { (c.client_seq, c.server_seq) };
                let (src, sp, dst, dp) = if to_guest {
                    (server, port, GUEST_IP, 40000 + k as u16)
                } else {
                    (GUEST_IP, 40000 + k as u16, server, port)
                };
                let seg = wire::build_tcp(&TcpOut {
                    src,
                    src_port: sp,
                    dst,
                    dst_port: dp,
                    seq,
                    ack,
                    flags,
                    window: 65535,
                    mss: None,
                    payload,
                });
                let mut next = seq.wrapping_add(payload.len() as u32);
                if flags & (wire::TCP_SYN | wire::TCP_FIN) != 0 {
                    next = next.wrapping_add(1);
                }
                if to_guest {
                    c.server_seq = next;
                } else {
                    c.client_seq = next;
                }
                if port == 443 && !payload.is_empty() {
                    c.tls.push(!to_guest, now, payload);
                }
                frames.push(frame(now, to_guest, src, dst, wire::PROTO_TCP, &seg));
            }
            2 => {
                let to_guest = i.u8() & 1 != 0;
                let msg = i.piece(1472);
                let (src, sp, dst, dp) =
                    if to_guest { (DNS_IP, 53, GUEST_IP, 40500) } else { (GUEST_IP, 40500, DNS_IP, 53) };
                let seg = wire::build_udp(src, sp, dst, dp, msg);
                frames.push(frame(now, to_guest, src, dst, wire::PROTO_UDP, &seg));
            }
            3 => now += u64::from(i.u16()) * 1000,
            _ => {
                let secret = i.piece(64);
                for c in &mut conns {
                    if c.tls.wants_secrets() {
                        c.tls.try_secret(secret);
                    }
                }
            }
        }
    }
    let mut a = NetworkAnalysis::from_frames(&frames);
    let convs: Vec<_> = conns
        .iter()
        .enumerate()
        .filter(|(k, _)| SERVERS[*k].1 == 443)
        .map(|(k, c)| {
            let _ = (c.tls.unsupported(), c.tls.alerts(), c.tls.keylog(), c.tls.labels(), c.tls.counts());
            c.tls.conversation(
                SocketAddrV4::new(GUEST_IP, 40000 + k as u16),
                SocketAddrV4::new(SERVERS[k].0, SERVERS[k].1),
                Party::default(),
            )
        })
        .collect();
    a.merge_tls(&convs);
    let _ = view::requests_json(&a);
    for x in &a.http {
        let _ = view::exchange_json(x);
    }
    let _ = a.to_har(&HarOptions { epoch_us: 1_767_225_600_000_000 });
    let _ = vetro_analysis::timeline::network_effects(&a);
}

/// Seeds: an HTTP exchange (JSON, chunked and gzip bodies, a form, a
/// multipart upload), DNS, and the RFC 8448 TLS 1.3 connection with its
/// handshake secret (`crates/vetro-analysis/src/net/testdata`).
pub fn seeds() -> Vec<Vec<u8>> {
    let tcp = |s: &mut Script, k: u8, to_guest: bool, flags: u8, p: &[u8]| {
        s.u8(1).u8(k).u8(to_guest as u8).u8(flags).piece(p);
    };
    let mut out = Vec::new();
    let mut s = Script::default();
    s.u8(2).u8(0).piece(&vetro_net::dns::build_query(1, "example.com", 1));
    s.u8(3).u16(3);
    tcp(&mut s, 0, false, wire::TCP_SYN, b"");
    tcp(&mut s, 0, true, wire::TCP_SYN | wire::TCP_ACK, b"");
    tcp(&mut s, 0, false, 0, b"POST /api?q=1 HTTP/1.1\r\nHost: example.com\r\nContent-Type: application/json\r\nContent-Length: 13\r\n\r\n{\"a\":[1,2.5]}");
    s.u8(3).u16(20);
    tcp(&mut s, 0, true, 0, b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{\"b\":\r\n3\r\nnull\r\n1\r\n}\r\n0\r\n\r\n");
    tcp(&mut s, 0, false, 0, b"POST /f HTTP/1.1\r\nHost: example.com\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 11\r\n\r\na=1&b=%20x");
    tcp(&mut s, 0, false, 0, b"POST /u HTTP/1.1\r\nHost: example.com\r\nContent-Type: multipart/form-data; boundary=XX\r\nContent-Length: 64\r\n\r\n--XX\r\nContent-Disposition: form-data; name=\"f\"\r\n\r\nvalue\r\n--XX--\r\n");
    let mut gz =
        b"HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Type: text/plain\r\nContent-Length: ".to_vec();
    let body: &[u8] = &[
        0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 0xcb, 0x48, 0xcd, 0xc9, 0xc9, 0x07, 0, 0x86, 0xa6, 0x10, 0x36, 5,
        0, 0, 0,
    ];
    gz.extend(format!("{}\r\n\r\n", body.len()).bytes());
    gz.extend(body);
    tcp(&mut s, 0, true, 0, &gz);
    tcp(&mut s, 0, false, wire::TCP_FIN | wire::TCP_ACK, b"");
    out.push(s.0);
    // TLS 1.3 (RFC 8448 section 3) on connection 1, with its secret.
    let text = include_str!("../../vetro-analysis/src/net/testdata/rfc8448-1rtt.txt");
    let hex = |name: &str| -> Vec<u8> {
        let line =
            text.lines().find_map(|l| l.strip_prefix(name).and_then(|r| r.strip_prefix(' '))).expect(name);
        (0..line.len()).step_by(2).map(|i| u8::from_str_radix(&line[i..i + 2], 16).expect("hex")).collect()
    };
    let mut s = Script::default();
    for (to_server, name) in [
        (true, "client_hello_record"),
        (false, "server_hello_record"),
        (false, "server_handshake_record"),
        (true, "client_finished_record"),
        (false, "server_ticket_record"),
        (true, "client_app_record"),
        (false, "server_app_record"),
        (true, "client_alert_record"),
        (false, "server_alert_record"),
    ] {
        tcp(&mut s, 1, !to_server, 0, &hex(name));
        if name == "server_hello_record" {
            s.u8(4).piece(&hex("handshake_secret"));
        }
    }
    out.push(s.0);
    out
}
