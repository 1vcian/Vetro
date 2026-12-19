//! The virtual gateway: dispatches the guest's frames and produces the answers.

use std::collections::{BTreeMap, VecDeque};
use std::net::{Ipv4Addr, SocketAddrV4};

use crate::events::{CloseReason, DhcpMessage, Direction, EventKind, EventLog, NetEvent};
use crate::hostfwd::{FIRST_EPHEMERAL_PORT, HOST_BUFFER, HostConnInfo, HostConnState, HostEnd, HostSide};
use crate::tcp::{Ctx, Segment, State, TcpConn};
use crate::upstream::Upstream;
use crate::wire::{self, Mac, TCP_ACK, TCP_FIN, TCP_RST, TCP_SYN, TcpOut};
use crate::{ConnId, Flow, VirtualTime, dhcp, dns};

pub(crate) mod snapshot;

/// Configuration of the virtual network. The default values are those
/// of QEMU's "user" network.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NetConfig {
    /// MAC of the gateway (and of the virtual DNS).
    pub gateway_mac: Mac,
    pub gateway_ip: Ipv4Addr,
    pub dns_ip: Ipv4Addr,
    /// Address assigned to the guest via DHCP.
    pub guest_ip: Ipv4Addr,
    pub netmask: Ipv4Addr,
    /// Link MTU (without the Ethernet header).
    pub mtu: u16,
    pub lease_secs: u32,
    /// Seed of the initial TCP sequence numbers.
    pub seed: u64,
    /// Discards packets with a wrong IP/TCP/UDP/ICMP checksum. Requires that
    /// virtio-net doesn't offer checksum offload (`VIRTIO_NET_F_CSUM`) or
    /// that the platform completes partial checksums before delivering them.
    pub verify_checksums: bool,
    /// Inactivity after which a UDP flow is closed.
    pub udp_idle_timeout_us: u64,
    /// Maximum wait for the upstream to open a TCP connection.
    pub tcp_connect_timeout_us: u64,
}

impl Default for NetConfig {
    fn default() -> Self {
        NetConfig {
            gateway_mac: Mac([0x52, 0x55, 0x0a, 0x00, 0x02, 0x02]),
            gateway_ip: Ipv4Addr::new(10, 0, 2, 2),
            dns_ip: Ipv4Addr::new(10, 0, 2, 3),
            guest_ip: Ipv4Addr::new(10, 0, 2, 15),
            netmask: Ipv4Addr::new(255, 255, 255, 0),
            mtu: 1500,
            lease_secs: 86_400,
            seed: 0,
            verify_checksums: true,
            udp_idle_timeout_us: 60_000_000,
            tcp_connect_timeout_us: 75_000_000,
        }
    }
}

/// Frame counters, for diagnostics. They don't go into the event log.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Stats {
    pub frames_in: u64,
    pub frames_out: u64,
    /// Truncated or inconsistent frames or packets.
    pub malformed: u64,
    pub bad_checksum: u64,
    /// Destination that is neither the gateway nor an external address.
    pub not_for_us: u64,
    /// IPv6 is not supported (see docs/specs/net.md).
    pub ipv6: u64,
    /// IPv4 fragments: they are not reassembled.
    pub fragments: u64,
    /// Ignored protocols or messages.
    pub ignored: u64,
    /// UDP responses too large for the MTU or for flows already closed.
    pub udp_dropped: u64,
    /// RSTs for segments that don't belong to any connection.
    pub tcp_rst_unknown: u64,
}

struct UdpFlow {
    flow: Flow,
    last_activity: VirtualTime,
    bytes_to_remote: u64,
    bytes_to_guest: u64,
}

/// The host-side network stack, with its upstream.
///
/// Typical use from the platform: [`Stack::receive`] for every frame the
/// guest transmits, [`Stack::poll`] when [`Stack::next_deadline`] expires or
/// when the upstream has new data, and [`Stack::pop_frame`] to deliver
/// the produced frames to the guest.
pub struct Stack<U: Upstream> {
    config: NetConfig,
    upstream: U,
    log: EventLog,
    stats: Stats,
    guest_mac: Option<Mac>,
    out: VecDeque<Vec<u8>>,
    tcp: BTreeMap<ConnId, TcpConn>,
    tcp_index: BTreeMap<Flow, ConnId>,
    udp: BTreeMap<ConnId, UdpFlow>,
    udp_index: BTreeMap<Flow, ConnId>,
    next_id: ConnId,
    ip_ident: u16,
    /// Connections opened by the host to the guest (port forwarding).
    host: HostSide,
}

/// SplitMix64: mixing function to derive the ISNs from the seed.
fn splitmix64(mut z: u64) -> u64 {
    z = z.wrapping_add(0x9e37_79b9_7f4a_7c15);
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

impl<U: Upstream> Stack<U> {
    pub fn new(config: NetConfig, upstream: U) -> Self {
        Stack {
            config,
            upstream,
            log: EventLog::default(),
            stats: Stats::default(),
            guest_mac: None,
            out: VecDeque::new(),
            tcp: BTreeMap::new(),
            tcp_index: BTreeMap::new(),
            udp: BTreeMap::new(),
            udp_index: BTreeMap::new(),
            next_id: 1,
            ip_ident: 0,
            host: HostSide { conns: BTreeMap::new(), next_port: FIRST_EPHEMERAL_PORT },
        }
    }

    pub fn config(&self) -> &NetConfig {
        &self.config
    }

    pub fn upstream(&self) -> &U {
        &self.upstream
    }

    pub fn upstream_mut(&mut self) -> &mut U {
        &mut self.upstream
    }

    pub fn stats(&self) -> &Stats {
        &self.stats
    }

    /// MAC of the guest, learned from the first frame received.
    pub fn guest_mac(&self) -> Option<Mac> {
        self.guest_mac
    }

    /// Event log since the start (or since the last `take_events`).
    pub fn events(&self) -> &[NetEvent] {
        &self.log.events
    }

    /// Empties and returns the event log.
    pub fn take_events(&mut self) -> Vec<NetEvent> {
        std::mem::take(&mut self.log.events)
    }

    /// TCP connections still alive (including TIME-WAIT).
    pub fn tcp_connections(&self) -> usize {
        self.tcp.len()
    }

    /// UDP flows still alive.
    pub fn udp_flows(&self) -> usize {
        self.udp.len()
    }

    /// Next frame for the guest.
    pub fn pop_frame(&mut self) -> Option<Vec<u8>> {
        self.out.pop_front()
    }

    /// Frames waiting to be delivered to the guest.
    pub fn pending_frames(&self) -> usize {
        self.out.len()
    }

    /// First instant at which an internal timer expires (retransmissions,
    /// TIME-WAIT, upstream waits, inactive UDP flows). The platform
    /// must call `poll` by that instant; `None` if there are no timers.
    pub fn next_deadline(&self) -> Option<VirtualTime> {
        let tcp = self.tcp.values().filter_map(TcpConn::next_deadline);
        let udp = self.udp.values().map(|f| f.last_activity.after(self.config.udp_idle_timeout_us));
        tcp.chain(udp).min()
    }

    /// Frame transmitted by the guest. Also runs a round of [`Stack::poll`].
    pub fn receive(&mut self, now: VirtualTime, frame: &[u8]) {
        self.stats.frames_in += 1;
        self.handle_frame(now, frame);
        self.poll(now);
    }

    /// Advances timers and exchanges with the upstream up to `now`.
    pub fn poll(&mut self, now: VirtualTime) {
        // Connections requested by the host: the SYN leaves now.
        let opens: Vec<(ConnId, Flow)> = self
            .host
            .conns
            .iter_mut()
            .filter(|(_, h)| h.pending_open)
            .map(|(id, h)| {
                h.pending_open = false;
                (*id, h.flow)
            })
            .collect();
        for (id, flow) in opens {
            let conn = TcpConn::new_active(
                id,
                flow,
                self.iss_for(id),
                self.local_mss(),
                now,
                self.config.tcp_connect_timeout_us,
            );
            self.log.push(now, EventKind::TcpConnect { id, flow });
            self.tcp_index.insert(flow, id);
            self.tcp.insert(id, conn);
            self.with_conn(now, id, |c, ctx| c.start_active(ctx));
        }

        // TCP, in id order: the order of the produced frames is deterministic.
        let ids: Vec<ConnId> = self.tcp.keys().copied().collect();
        for id in ids {
            let abort = self.host.conns.get_mut(&id).is_some_and(|h| std::mem::take(&mut h.abort));
            self.with_conn(now, id, |conn, ctx| {
                if abort {
                    conn.abort(ctx);
                } else {
                    conn.on_timer(ctx);
                    conn.process(ctx);
                }
            });
        }

        // UDP responses.
        while let Some((id, data)) = self.upstream.udp_recv(now) {
            self.udp_to_guest(now, id, &data);
        }

        // Expired UDP flows.
        let timeout = self.config.udp_idle_timeout_us;
        let expired: Vec<ConnId> = self
            .udp
            .iter()
            .filter(|(_, f)| now >= f.last_activity.after(timeout))
            .map(|(id, _)| *id)
            .collect();
        for id in expired {
            if let Some(f) = self.udp.remove(&id) {
                self.udp_index.remove(&f.flow);
                self.log.push(
                    now,
                    EventKind::UdpClosed {
                        id,
                        reason: CloseReason::Idle,
                        bytes_to_remote: f.bytes_to_remote,
                        bytes_to_guest: f.bytes_to_guest,
                    },
                );
                self.upstream.udp_close(now, id);
            }
        }
    }

    // -----------------------------------------------------------------------
    // Output
    // -----------------------------------------------------------------------

    fn send_eth(&mut self, dst: Mac, ethertype: u16, payload: &[u8]) {
        self.stats.frames_out += 1;
        self.out.push_back(wire::build_eth(dst, self.config.gateway_mac, ethertype, payload));
    }

    fn guest_dst_mac(&self) -> Mac {
        self.guest_mac.unwrap_or(Mac::BROADCAST)
    }

    fn send_ipv4(&mut self, src: Ipv4Addr, dst: Ipv4Addr, proto: u8, payload: &[u8]) {
        self.send_ipv4_to(self.guest_dst_mac(), src, dst, proto, payload);
    }

    fn send_ipv4_to(&mut self, mac: Mac, src: Ipv4Addr, dst: Ipv4Addr, proto: u8, payload: &[u8]) {
        self.ip_ident = self.ip_ident.wrapping_add(1);
        let packet = wire::build_ipv4(src, dst, proto, self.ip_ident, payload);
        self.send_eth(mac, wire::ETHERTYPE_IPV4, &packet);
    }

    fn emit_segments(&mut self, flow: Flow, segs: Vec<Segment>) {
        for s in segs {
            let tcp = wire::build_tcp(&TcpOut {
                src: *flow.remote.ip(),
                src_port: flow.remote.port(),
                dst: *flow.guest.ip(),
                dst_port: flow.guest.port(),
                seq: s.seq,
                ack: s.ack,
                flags: s.flags,
                window: s.window,
                mss: s.mss,
                payload: &s.payload,
            });
            self.send_ipv4(*flow.remote.ip(), *flow.guest.ip(), wire::PROTO_TCP, &tcp);
        }
    }

    fn reap_tcp(&mut self, id: ConnId) {
        if self.tcp.get(&id).is_some_and(TcpConn::is_closed)
            && let Some(conn) = self.tcp.remove(&id)
        {
            self.tcp_index.remove(&conn.flow);
            if let Some(h) = self.host.conns.get_mut(&id) {
                if h.released {
                    self.host.conns.remove(&id);
                } else {
                    h.closed = Some(conn.close_reason.unwrap_or(CloseReason::Normal));
                }
            }
        }
    }

    /// Runs `f` on connection `id` with the right upstream (the
    /// stack's, or the host side for connections opened by the host), then
    /// sends the produced segments and removes the connection if it is closed.
    fn with_conn(
        &mut self,
        now: VirtualTime,
        id: ConnId,
        f: impl FnOnce(&mut TcpConn, &mut Ctx<'_, dyn Upstream + '_>),
    ) {
        let mut segs = Vec::new();
        let Some(conn) = self.tcp.get_mut(&id) else { return };
        let up: &mut dyn Upstream = if self.host.owns(id) { &mut self.host } else { &mut self.upstream };
        let mut ctx = Ctx { now, up, log: &mut self.log, out: &mut segs };
        f(conn, &mut ctx);
        let flow = conn.flow;
        self.emit_segments(flow, segs);
        self.reap_tcp(id);
    }

    fn iss_for(&self, id: ConnId) -> u32 {
        splitmix64(self.config.seed ^ id.wrapping_mul(0x2545_f491_4f6c_dd1d)) as u32
    }

    fn local_mss(&self) -> u16 {
        self.config.mtu - (wire::IPV4_HEADER_LEN + wire::TCP_HEADER_LEN) as u16
    }

    // -----------------------------------------------------------------------
    // Port forwarding: connections from the host to the guest (hostfwd.rs)
    // -----------------------------------------------------------------------

    /// Opens a TCP connection from the host to the guest's `guest_port`
    /// (at the address `NetConfig::guest_ip`), like QEMU's `hostfwd`: the
    /// guest sees it arrive from the gateway (10.0.2.2) from an ephemeral port
    /// (49152, 49153, … in order). The SYN leaves at the next
    /// [`Stack::poll`]. `None` only if the ephemeral ports are all taken.
    pub fn host_connect(&mut self, guest_port: u16) -> Option<ConnId> {
        let guest = SocketAddrV4::new(self.config.guest_ip, guest_port);
        let span = u32::from(u16::MAX - FIRST_EPHEMERAL_PORT) + 1;
        for _ in 0..span {
            let port = self.host.next_port;
            self.host.next_port = if port == u16::MAX { FIRST_EPHEMERAL_PORT } else { port + 1 };
            let flow = Flow { guest, remote: SocketAddrV4::new(self.config.gateway_ip, port) };
            let taken = self.tcp_index.contains_key(&flow)
                || self.host.conns.values().any(|h| h.flow == flow && h.closed.is_none());
            if taken {
                continue;
            }
            let id = self.next_id;
            self.next_id += 1;
            self.host.conns.insert(
                id,
                HostEnd {
                    flow,
                    pending_open: true,
                    to_guest: VecDeque::new(),
                    from_guest: VecDeque::new(),
                    shutdown: false,
                    abort: false,
                    guest_fin: false,
                    closed: None,
                    released: false,
                },
            );
            return Some(id);
        }
        None
    }

    /// Queues bytes for the guest; returns how many it accepted
    /// (at most [`HOST_BUFFER`] queued: the rest must be offered again after a
    /// `poll`). 0 if the connection is closed or unknown, or if the host has
    /// already closed its direction.
    pub fn host_send(&mut self, id: ConnId, data: &[u8]) -> usize {
        let Some(h) = self.host.conns.get_mut(&id) else { return 0 };
        if h.closed.is_some() || h.shutdown || h.abort {
            return 0;
        }
        let n = data.len().min(HOST_BUFFER - h.to_guest.len());
        h.to_guest.extend(&data[..n]);
        n
    }

    /// Reads bytes arrived from the guest; 0 if there are none (the end of
    /// the stream is [`HostConnInfo::guest_eof`]). Freeing space reopens the
    /// guest's window at the next `poll`.
    pub fn host_recv(&mut self, id: ConnId, buf: &mut [u8]) -> usize {
        let Some(h) = self.host.conns.get_mut(&id) else { return 0 };
        let n = buf.len().min(h.from_guest.len());
        for (d, s) in buf.iter_mut().zip(h.from_guest.drain(..n)) {
            *d = s;
        }
        n
    }

    /// Closes the host→guest direction: FIN after the bytes already queued.
    pub fn host_shutdown(&mut self, id: ConnId) {
        if let Some(h) = self.host.conns.get_mut(&id) {
            h.shutdown = true;
        }
    }

    /// Aborts the connection: RST to the guest at the next `poll` (if the SYN
    /// hasn't left yet, it ends without packets).
    pub fn host_abort(&mut self, id: ConnId) {
        let Some(h) = self.host.conns.get_mut(&id) else { return };
        if h.closed.is_some() {
            return;
        }
        if h.pending_open {
            h.pending_open = false;
            h.closed = Some(CloseReason::RemoteReset);
        } else {
            h.abort = true;
        }
    }

    /// A host connection's TCP state as text, for diagnostics (ADR 0106);
    /// `None` if unknown or without its TCP connection any more.
    pub fn host_conn_debug(&self, id: ConnId) -> Option<String> {
        let h = self.host.conns.get(&id)?;
        let tcp = self.tcp.get(&id).map_or_else(|| "no tcp".to_string(), TcpConn::debug_text);
        Some(format!(
            "{tcp}; host: to_guest={}B from_guest={}B shutdown={} abort={} guest_fin={} closed={:?}",
            h.to_guest.len(),
            h.from_guest.len(),
            h.shutdown as u8,
            h.abort as u8,
            h.guest_fin as u8,
            h.closed
        ))
    }

    /// State of a host connection; `None` if unknown or already
    /// released.
    pub fn host_conn(&self, id: ConnId) -> Option<HostConnInfo> {
        let h = self.host.conns.get(&id)?;
        let state = match (h.closed, self.tcp.get(&id)) {
            (Some(r), _) => HostConnState::Closed(r),
            (None, Some(c)) if c.is_synchronized() => HostConnState::Open,
            _ => HostConnState::Connecting,
        };
        let open = h.closed.is_none() && !h.shutdown && !h.abort;
        Some(HostConnInfo {
            state,
            flow: h.flow,
            readable: h.from_guest.len(),
            writable: if open { HOST_BUFFER - h.to_guest.len() } else { 0 },
            guest_eof: h.guest_fin && h.from_guest.is_empty(),
            unsent: h.to_guest.len(),
        })
    }

    /// Host connections still registered (including closed but not
    /// released ones), in id order.
    pub fn host_conns(&self) -> impl Iterator<Item = ConnId> + '_ {
        self.host.conns.keys().copied()
    }

    /// Forgets a host connection. If it is still alive it aborts it
    /// (RST at the next `poll`) and it disappears as soon as it is closed.
    pub fn host_release(&mut self, id: ConnId) {
        let Some(h) = self.host.conns.get_mut(&id) else { return };
        if h.closed.is_some() {
            self.host.conns.remove(&id);
            return;
        }
        h.released = true;
        h.from_guest.clear();
        self.host_abort(id);
        if self.host.conns.get(&id).is_some_and(|h| h.closed.is_some()) {
            self.host.conns.remove(&id);
        }
    }

    // -----------------------------------------------------------------------
    // Input
    // -----------------------------------------------------------------------

    fn is_gateway_addr(&self, ip: Ipv4Addr) -> bool {
        ip == self.config.gateway_ip || ip == self.config.dns_ip
    }

    fn in_subnet(&self, ip: Ipv4Addr) -> bool {
        let m = u32::from(self.config.netmask);
        u32::from(ip) & m == u32::from(self.config.gateway_ip) & m
    }

    fn handle_frame(&mut self, now: VirtualTime, frame: &[u8]) {
        let Some((eth, payload)) = wire::parse_eth(frame) else {
            self.stats.malformed += 1;
            return;
        };
        if eth.dst != self.config.gateway_mac && !eth.dst.is_broadcast() {
            self.stats.not_for_us += 1;
            return;
        }
        if !eth.src.is_multicast() && eth.src != Mac::ZERO {
            self.guest_mac = Some(eth.src);
        }
        match eth.ethertype {
            wire::ETHERTYPE_ARP => self.handle_arp(payload),
            wire::ETHERTYPE_IPV4 => self.handle_ipv4(now, payload),
            wire::ETHERTYPE_IPV6 => self.stats.ipv6 += 1,
            _ => self.stats.ignored += 1,
        }
    }

    fn handle_arp(&mut self, payload: &[u8]) {
        let Some(arp) = wire::parse_arp(payload) else {
            self.stats.malformed += 1;
            return;
        };
        // Answer only for our addresses: never for the guest's,
        // otherwise its conflict check (ARP probe) would fail.
        if arp.op != wire::ARP_REQUEST || !self.is_gateway_addr(arp.target_ip) {
            self.stats.ignored += 1;
            return;
        }
        let reply = wire::build_arp(&wire::Arp {
            op: wire::ARP_REPLY,
            sender_mac: self.config.gateway_mac,
            sender_ip: arp.target_ip,
            target_mac: arp.sender_mac,
            target_ip: arp.sender_ip,
        });
        self.send_eth(arp.sender_mac, wire::ETHERTYPE_ARP, &reply);
    }

    fn handle_ipv4(&mut self, now: VirtualTime, packet: &[u8]) {
        let Some((ip, payload)) = wire::parse_ipv4(packet) else {
            self.stats.malformed += 1;
            return;
        };
        if self.config.verify_checksums && !ip.checksum_ok {
            self.stats.bad_checksum += 1;
            return;
        }
        if ip.fragment {
            self.stats.fragments += 1;
            return;
        }
        // DHCP arrives as broadcast (or to the gateway) from a still null source.
        if ip.proto == wire::PROTO_UDP
            && (ip.dst == Ipv4Addr::BROADCAST || ip.dst == self.config.gateway_ip)
            && let Some((udp, data)) = wire::parse_udp(ip.src, ip.dst, payload)
            && udp.dst_port == dhcp::SERVER_PORT
        {
            if self.config.verify_checksums && !udp.checksum_ok {
                self.stats.bad_checksum += 1;
                return;
            }
            self.handle_dhcp(now, data);
            return;
        }
        let external = !self.in_subnet(ip.dst) && !ip.dst.is_broadcast() && !ip.dst.is_multicast();
        if !external && !self.is_gateway_addr(ip.dst) {
            self.stats.not_for_us += 1;
            return;
        }
        match ip.proto {
            wire::PROTO_ICMP => self.handle_icmp(now, &ip, payload),
            wire::PROTO_UDP => self.handle_udp(now, &ip, packet, payload),
            wire::PROTO_TCP => self.handle_tcp(now, &ip, payload),
            _ => self.stats.ignored += 1,
        }
    }

    fn handle_icmp(&mut self, now: VirtualTime, ip: &wire::Ipv4Header, msg: &[u8]) {
        if msg.len() < 8 {
            self.stats.malformed += 1;
            return;
        }
        if self.config.verify_checksums && wire::checksum(msg) != 0 {
            self.stats.bad_checksum += 1;
            return;
        }
        if msg[0] != wire::ICMP_ECHO_REQUEST || msg[1] != 0 {
            self.stats.ignored += 1;
            return;
        }
        let answered = self.is_gateway_addr(ip.dst) || self.upstream.ping(now, ip.dst);
        self.log.push(now, EventKind::IcmpEcho { dst: ip.dst, answered });
        if answered {
            let reply =
                wire::build_icmp(wire::ICMP_ECHO_REPLY, 0, [msg[4], msg[5], msg[6], msg[7]], &msg[8..]);
            self.send_ipv4(ip.dst, ip.src, wire::PROTO_ICMP, &reply);
        }
    }

    fn handle_dhcp(&mut self, now: VirtualTime, data: &[u8]) {
        let Some(req) = dhcp::parse(data) else {
            self.stats.malformed += 1;
            return;
        };
        if req.chaddr != Mac::ZERO && !req.chaddr.is_multicast() {
            self.guest_mac = Some(req.chaddr);
        }
        let c = &self.config;
        let lease = dhcp::Lease {
            server: c.gateway_ip,
            client: c.guest_ip,
            netmask: c.netmask,
            router: c.gateway_ip,
            dns: c.dns_ip,
            lease_secs: c.lease_secs,
        };
        let client_event = match req.message_type {
            Some(dhcp::RELEASE) => Some(DhcpMessage::Release),
            Some(dhcp::DECLINE) => Some(DhcpMessage::Decline),
            _ => None,
        };
        if let Some(message) = client_event {
            let ip = req.requested_ip.unwrap_or(req.ciaddr);
            self.log.push(now, EventKind::Dhcp { message, mac: req.chaddr, ip, hostname: req.hostname });
            return;
        }
        let Some(reply) = dhcp::respond(&req, &lease) else {
            self.stats.ignored += 1;
            return;
        };
        let message = match reply.message_type {
            dhcp::OFFER => DhcpMessage::Offer,
            dhcp::ACK => DhcpMessage::Ack,
            _ => DhcpMessage::Nak,
        };
        self.log.push(
            now,
            EventKind::Dhcp { message, mac: req.chaddr, ip: reply.yiaddr, hostname: req.hostname },
        );
        let server = self.config.gateway_ip;
        let udp = wire::build_udp(server, dhcp::SERVER_PORT, reply.dst_ip, dhcp::CLIENT_PORT, &reply.packet);
        self.send_ipv4_to(reply.dst_mac, server, reply.dst_ip, wire::PROTO_UDP, &udp);
    }

    fn dns_endpoint(&self) -> SocketAddrV4 {
        SocketAddrV4::new(self.config.dns_ip, 53)
    }

    fn handle_udp(&mut self, now: VirtualTime, ip: &wire::Ipv4Header, packet: &[u8], segment: &[u8]) {
        let Some((udp, data)) = wire::parse_udp(ip.src, ip.dst, segment) else {
            self.stats.malformed += 1;
            return;
        };
        if self.config.verify_checksums && !udp.checksum_ok {
            self.stats.bad_checksum += 1;
            return;
        }
        let flow = Flow {
            guest: SocketAddrV4::new(ip.src, udp.src_port),
            remote: SocketAddrV4::new(ip.dst, udp.dst_port),
        };
        if self.is_gateway_addr(ip.dst) && flow.remote != self.dns_endpoint() {
            // No UDP service here: ICMP port unreachable with the original IP
            // header and the first 8 bytes (RFC 792).
            let ihl = usize::from(packet[0] & 0x0f) * 4;
            let quoted = &packet[..(ihl + 8).min(packet.len())];
            let msg =
                wire::build_icmp(wire::ICMP_DEST_UNREACHABLE, wire::ICMP_PORT_UNREACHABLE, [0; 4], quoted);
            self.send_ipv4(ip.dst, ip.src, wire::PROTO_ICMP, &msg);
            return;
        }
        let id = match self.udp_index.get(&flow) {
            Some(&id) => id,
            None => {
                let id = self.next_id;
                self.next_id += 1;
                self.udp_index.insert(flow, id);
                self.udp
                    .insert(id, UdpFlow { flow, last_activity: now, bytes_to_remote: 0, bytes_to_guest: 0 });
                self.log.push(now, EventKind::UdpOpen { id, flow });
                id
            }
        };
        if let Some(f) = self.udp.get_mut(&id) {
            f.last_activity = now;
            f.bytes_to_remote += data.len() as u64;
        }
        self.log.push(now, EventKind::UdpData { id, dir: Direction::ToRemote, len: data.len() });
        if flow.remote == self.dns_endpoint()
            && let Some(q) = dns::parse_query(data)
        {
            self.log.push(now, EventKind::DnsQuery { id, txid: q.id, name: q.name, qtype: q.qtype });
        }
        self.upstream.udp_send(now, id, flow, data);
    }

    fn udp_to_guest(&mut self, now: VirtualTime, id: ConnId, data: &[u8]) {
        let max = usize::from(self.config.mtu) - wire::IPV4_HEADER_LEN - wire::UDP_HEADER_LEN;
        let dns_endpoint = self.dns_endpoint();
        let Some(f) = self.udp.get_mut(&id) else {
            self.stats.udp_dropped += 1;
            return;
        };
        if data.len() > max {
            self.stats.udp_dropped += 1;
            return;
        }
        f.last_activity = now;
        f.bytes_to_guest += data.len() as u64;
        let flow = f.flow;
        self.log.push(now, EventKind::UdpData { id, dir: Direction::ToGuest, len: data.len() });
        if flow.remote == dns_endpoint
            && let Some(r) = dns::parse_response(data)
        {
            self.log.push(
                now,
                EventKind::DnsAnswer {
                    id,
                    txid: r.id,
                    name: r.name,
                    qtype: r.qtype,
                    rcode: r.rcode,
                    addrs: r.addrs,
                },
            );
        }
        let udp =
            wire::build_udp(*flow.remote.ip(), flow.remote.port(), *flow.guest.ip(), flow.guest.port(), data);
        self.send_ipv4(*flow.remote.ip(), *flow.guest.ip(), wire::PROTO_UDP, &udp);
    }

    fn handle_tcp(&mut self, now: VirtualTime, ip: &wire::Ipv4Header, segment: &[u8]) {
        let Some((h, payload)) = wire::parse_tcp(ip.src, ip.dst, segment) else {
            self.stats.malformed += 1;
            return;
        };
        if self.config.verify_checksums && !h.checksum_ok {
            self.stats.bad_checksum += 1;
            return;
        }
        let flow = Flow {
            guest: SocketAddrV4::new(ip.src, h.src_port),
            remote: SocketAddrV4::new(ip.dst, h.dst_port),
        };
        let is_new_syn = h.has(TCP_SYN) && !h.has(TCP_ACK) && !h.has(TCP_RST);

        if let Some(&id) = self.tcp_index.get(&flow) {
            self.with_conn(now, id, |conn, ctx| {
                if conn.state == State::TimeWait && is_new_syn {
                    // Reopening of the same four-tuple: the old one is closed.
                    conn.end_time_wait(ctx);
                } else {
                    conn.input(ctx, &h, payload);
                    conn.process(ctx);
                }
            });
            if self.tcp_index.contains_key(&flow) || !is_new_syn {
                return;
            }
        }

        if is_new_syn {
            let id = self.next_id;
            self.next_id += 1;
            let iss = self.iss_for(id);
            let local_mss = self.local_mss();
            let mut conn =
                TcpConn::new(id, flow, &h, iss, local_mss, now, self.config.tcp_connect_timeout_us);
            self.log.push(now, EventKind::TcpOpen { id, flow });
            self.upstream.tcp_open(now, id, flow);
            let mut segs = Vec::new();
            let mut ctx = Ctx { now, up: &mut self.upstream, log: &mut self.log, out: &mut segs };
            conn.process(&mut ctx);
            self.emit_segments(flow, segs);
            if !conn.is_closed() {
                self.tcp_index.insert(flow, id);
                self.tcp.insert(id, conn);
            }
            return;
        }

        if h.has(TCP_RST) {
            return;
        }
        // No connection: RST (RFC 9293 3.10.7.1).
        self.stats.tcp_rst_unknown += 1;
        let (seq, ack, flags) = if h.has(TCP_ACK) {
            (h.ack, 0, TCP_RST)
        } else {
            let len = payload.len() as u32 + u32::from(h.has(TCP_SYN)) + u32::from(h.has(TCP_FIN));
            (0, h.seq.wrapping_add(len), TCP_RST | TCP_ACK)
        };
        self.emit_segments(
            flow,
            vec![Segment { seq, ack, flags, window: 0, mss: None, payload: Vec::new() }],
        );
    }
}
