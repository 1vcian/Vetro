//! HTTPS in clear from outside the guest (ADR 0092): a TLS 1.3 client in
//! the M3 guest kernel fetches a known page from an HTTPS server on the host,
//! and the machine, with no CA in the guest and nothing loaded into it,
//! gives back the plaintext byte for byte.
//!
//! - The guest client is `vetro-tls-client` (static, stripped, OpenSSL;
//!   `tools/analysis/tls-client/build.sh`), added to the initramfs as a
//!   second cpio archive. It does not verify the certificate: there is no CA
//!   to trust, and the decryption does not depend on it.
//! - The server is `openssl s_server -WWW` on the host (its own key pair,
//!   TLS 1.3), reached through the network gateway played by the test (as
//!   in `relay.rs`): the guest connects to 93.184.215.14:443.
//! - The socket tap (`Machine::set_socket_tap`) copies what the guest's TLS
//!   sockets carry at each syscall's return; between two quanta, as the
//!   browser's Worker does, `TlsSecretTracer` takes those bytes and, when
//!   it sees records it cannot open, searches the client's writable memory
//!   for the secrets; a candidate counts only if it authenticates a record.
//! - Three connections, one per TLS 1.3 cipher suite. For each: every
//!   encrypted record opened; the request equal to the one the client sent;
//!   the response equal to the server's page, and to what the client wrote
//!   to its file (`cksum` in the guest); the four secrets in the key log.
//! - The capture at the virtio-net boundary holds no plaintext; written as
//!   pcapng with the key log in a Decryption Secrets Block, Wireshark
//!   (`tshark` in Docker, `tools/analysis/tls-check.sh`) decrypts it on its
//!   own and finds the same bytes: an independent decryption.
//!
//! Release only. Files in `target/guest-kernel/tls.*`.

use std::collections::{BTreeMap, VecDeque};
use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddrV4, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use vetro_analysis::introspect::Kernel;
use vetro_analysis::net::pcapng::{self, PcapngOptions, SECRETS_TLS_KEY_LOG};
use vetro_analysis::net::{Capture, Direction, NetworkAnalysis};
use vetro_boot_tests::*;
use vetro_machine::tls_secrets::{TlsSecretTracer, plaintext};
use vetro_machine::vetro_net::relay::{MAX_DATA, WINDOW};
use vetro_machine::vetro_net::{Frame, Refusal, Side};
use vetro_machine::{Devices, FrameDir, Input, Machine, MachineConfig, Reply, Stop};

const PHASE_BUDGET: u64 = 6_000_000_000;
const QUANTUM: u64 = 1_000_000;
const SERVER: Ipv4Addr = Ipv4Addr::new(93, 184, 215, 14);
const SUITES: [&str; 3] =
    ["TLS_AES_128_GCM_SHA256", "TLS_AES_256_GCM_SHA384", "TLS_CHACHA20_POLY1305_SHA256"];
const REQUEST: &[u8] = b"GET /page.txt HTTP/1.0\r\nHost: tls.example\r\n\r\n";
/// The header `openssl s_server -WWW` puts before a file that is not HTML.
const RESPONSE_HEADER: &[u8] = b"HTTP/1.0 200 ok\r\nContent-type: text/plain\r\n\r\n";

/// The page the server serves: about 50 KB, several TLS records.
fn page() -> Vec<u8> {
    (0..1500).flat_map(|i| format!("vetro out-of-band TLS, line {i:05}\n").into_bytes()).collect()
}

fn posix_cksum(data: &[u8]) -> (u32, usize) {
    let mut crc = 0u32;
    let mut feed = |b: u8| {
        crc ^= u32::from(b) << 24;
        for _ in 0..8 {
            crc = if crc & 0x8000_0000 != 0 { crc << 1 ^ 0x04c1_1db7 } else { crc << 1 };
        }
    };
    data.iter().for_each(|&b| feed(b));
    let mut n = data.len();
    while n != 0 {
        feed(n as u8);
        n >>= 8;
    }
    (!crc, data.len())
}

/// A `newc` cpio archive (what the kernel unpacks before the gzip one).
fn cpio(entries: &[(&str, u32, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut add = |ino: u32, name: &str, mode: u32, data: &[u8]| {
        let nlink = if mode & 0o040000 != 0 { 2 } else { 1 };
        out.extend(
            format!(
                "070701{ino:08X}{mode:08X}{:08X}{:08X}{nlink:08X}{:08X}{:08X}{:08X}{:08X}{:08X}{:08X}{:08X}{:08X}",
                0,
                0,
                0,
                data.len(),
                0,
                0,
                0,
                0,
                name.len() + 1,
                0
            )
            .as_bytes(),
        );
        out.extend(name.as_bytes());
        out.push(0);
        out.resize(out.len().next_multiple_of(4), 0);
        out.extend(data);
        out.resize(out.len().next_multiple_of(4), 0);
    };
    for (i, (name, mode, data)) in entries.iter().enumerate() {
        add(0x7e57_0001 + i as u32, name, *mode, data);
    }
    add(0, "TRAILER!!!", 0, &[]);
    out
}

/// `openssl s_server -WWW` in a temporary directory with the page.
struct Server {
    child: Child,
    port: u16,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn openssl_ok() -> bool {
    Command::new("openssl").arg("version").output().is_ok_and(|o| o.status.success())
}

fn start_server(dir: &Path) -> Server {
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(dir.join("page.txt"), page()).unwrap();
    let st = Command::new("openssl")
        .args([
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-nodes",
            "-keyout",
            "key.pem",
            "-out",
            "cert.pem",
            "-subj",
            "/CN=tls.example",
            "-days",
            "2",
        ])
        .current_dir(dir)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("openssl req");
    assert!(st.success(), "server certificate");
    let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let log = std::fs::File::create(dir.join("server.log")).unwrap();
    let child = Command::new("openssl")
        .args(["s_server", "-accept", &format!("127.0.0.1:{port}"), "-cert", "cert.pem", "-key", "key.pem"])
        .args(["-tls1_3", "-WWW"])
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(log.try_clone().unwrap())
        .stderr(log)
        .spawn()
        .expect("openssl s_server");
    let s = Server { child, port };
    let t = Instant::now();
    while TcpStream::connect(("127.0.0.1", port)).is_err() {
        assert!(t.elapsed() < Duration::from_secs(20), "s_server does not listen");
        std::thread::sleep(Duration::from_millis(50));
    }
    s
}

/// A connection the test's gateway forwards to the host server.
struct Link {
    stream: TcpStream,
    to_guest: VecDeque<u8>,
    in_flight: u32,
    eof: bool,
    shut_sent: bool,
}

/// The network gateway (ADR 0048) played by the test: 93.184.215.14:443 is
/// the host's `s_server`, everything else is refused.
struct Gateway {
    port: u16,
    links: BTreeMap<u32, Link>,
    connects: usize,
}

impl Gateway {
    fn serve(&mut self, frames: Vec<Vec<u8>>) -> Vec<Frame> {
        let mut out = Vec::new();
        for bytes in frames {
            let (side, f) = Frame::decode(&bytes).expect("a valid frame from the machine");
            assert_eq!(side, Side::Machine);
            match f {
                Frame::Connect { id, dst } => {
                    if dst != SocketAddrV4::new(SERVER, 443) {
                        out.push(Frame::Refused { id, reason: Refusal::Port });
                        continue;
                    }
                    let stream = TcpStream::connect(("127.0.0.1", self.port)).expect("to s_server");
                    stream.set_nonblocking(true).unwrap();
                    stream.set_nodelay(true).unwrap();
                    self.connects += 1;
                    self.links.insert(
                        id,
                        Link {
                            stream,
                            to_guest: VecDeque::new(),
                            in_flight: 0,
                            eof: false,
                            shut_sent: false,
                        },
                    );
                    out.push(Frame::Connected { id });
                }
                Frame::Data { id, data } => {
                    let l = self.links.get_mut(&id).expect("data on an open connection");
                    let mut off = 0;
                    while off < data.len() {
                        match l.stream.write(&data[off..]) {
                            Ok(n) => off += n,
                            Err(e) if e.kind() == ErrorKind::WouldBlock => {
                                std::thread::sleep(Duration::from_millis(1))
                            }
                            Err(e) => panic!("write to s_server: {e}"),
                        }
                    }
                    out.push(Frame::Ack { id, n: data.len() as u32 });
                }
                Frame::Ack { id, n } => {
                    if let Some(l) = self.links.get_mut(&id) {
                        l.in_flight -= n;
                    }
                }
                Frame::Shutdown { id } => {
                    if let Some(l) = self.links.get_mut(&id) {
                        let _ = l.stream.shutdown(Shutdown::Write);
                    }
                }
                Frame::Close { id, .. } => {
                    self.links.remove(&id);
                }
                Frame::Dns { id, msg, answer: false } => {
                    // No names in this test.
                    let q = vetro_machine::vetro_net::dns::parse_query(&msg).expect("a DNS query");
                    let msg = vetro_machine::vetro_net::dns::build_response(
                        &q,
                        vetro_machine::vetro_net::dns::RCODE_NXDOMAIN,
                        &[],
                        60,
                    );
                    out.push(Frame::Dns { id, msg, answer: true });
                }
                f => panic!("unexpected frame from the machine: {f:?}"),
            }
        }
        let mut buf = [0u8; 16384];
        for (&id, l) in &mut self.links {
            while !l.eof {
                match l.stream.read(&mut buf) {
                    Ok(0) => l.eof = true,
                    Ok(n) => l.to_guest.extend(&buf[..n]),
                    Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                    Err(_) => l.eof = true,
                }
            }
            while !l.to_guest.is_empty() && l.in_flight < WINDOW {
                let n = l.to_guest.len().min(MAX_DATA).min((WINDOW - l.in_flight) as usize);
                l.in_flight += n as u32;
                out.push(Frame::Data { id, data: l.to_guest.drain(..n).collect() });
            }
            if l.eof && l.to_guest.is_empty() && !l.shut_sent {
                l.shut_sent = true;
                out.push(Frame::Shutdown { id });
            }
        }
        out
    }
}

struct Run {
    m: Machine,
    gw: Gateway,
    log: Vec<u8>,
    kernel: Kernel,
    tracer: TlsSecretTracer,
    /// Host time in the tracer (feeding and searching).
    tracer_time: Duration,
}

impl Run {
    fn pump(&mut self) {
        let frames = self.m.relay_take();
        for f in self.gw.serve(frames) {
            assert_eq!(self.m.input(Input::Relay(f.encode_from(Side::Gateway))), Reply::Done, "{f:?}");
        }
        // Between two quanta, as the browser's Worker does: the tap's events,
        // then the search to its end.
        let t = Instant::now();
        let (events, dropped) = self.m.socket_tap_take();
        let (tracer, kernel) = (&mut self.tracer, &self.kernel);
        self.m.linux(kernel, |lx| {
            tracer.feed(events, dropped, lx);
            while tracer.work(lx, 64 << 20) {}
        });
        self.tracer_time += t.elapsed();
    }

    fn until(&mut self, needle: &str, from: usize) -> usize {
        let limit = self.m.steps + PHASE_BUDGET;
        loop {
            if let Some(i) = self.log[from.min(self.log.len())..]
                .windows(needle.len())
                .position(|w| w == needle.as_bytes())
            {
                return from + i + needle.len();
            }
            assert!(self.m.steps < limit, "{needle:?} did not arrive:\n{}", self.tail());
            let stop = self.m.run(QUANTUM);
            self.log.extend(self.m.console_output());
            self.pump();
            assert!(matches!(stop, Stop::Budget), "{stop:?} while waiting for {needle:?}:\n{}", self.tail());
        }
    }

    fn command(&mut self, cmd: &str, from: usize) -> (usize, String) {
        self.m.console_input(format!("{cmd}\n").as_bytes());
        let at = self.until(SHELL_PROMPT, from);
        (at, normalize(&String::from_utf8_lossy(&self.log[from..at])))
    }

    fn tail(&self) -> String {
        let log = normalize(&String::from_utf8_lossy(&self.log));
        let v: Vec<&str> = log.lines().rev().take(40).collect();
        v.into_iter().rev().collect::<Vec<_>>().join("\n")
    }
}

fn value<'a>(out: &'a str, key: &str) -> &'a str {
    out.lines()
        .find_map(|l| l.find(key).map(|i| &l[i + key.len()..]))
        .unwrap_or_else(|| panic!("missing {key:?} in the output:\n{out}"))
        .trim()
}

fn kernel_profile() -> Kernel {
    let dir = repo_root().join("target/guest-kernel");
    let map = std::fs::read_to_string(dir.join("System.map")).expect("System.map");
    let btf = std::fs::read(dir.join("vmlinux.btf")).expect("vmlinux.btf (tools/guest-kernel/build.sh)");
    Kernel::load(None, Some(&map), Some(&btf)).expect("kernel profile")
}

/// Wireshark's own decryption of the pcapng: per TCP stream, the bytes
/// from the client and from the server.
/// What tshark found: per stream its YAML follow, the requests, the
/// response codes, and the lines about responses per stream and how each
/// stream ends (for a diagnosis).
type Wireshark = (Vec<Follow>, Vec<String>, Vec<String>, Vec<String>);

/// One TCP stream as `tshark -z follow,tls,yaml` prints it: the peers with
/// their ports, and each packet's peer and decrypted bytes (base64).
#[derive(Default)]
struct Follow {
    ports: BTreeMap<u32, u16>,
    chunks: Vec<(u32, Vec<u8>)>,
    lines: Vec<String>,
}

impl Follow {
    fn parse(lines: Vec<String>) -> Follow {
        let mut f = Follow { lines, ..Follow::default() };
        let (mut in_peers, mut peer, mut data): (bool, Option<u32>, Option<String>) = (false, None, None);
        let flush = |f: &mut Follow, peer: Option<u32>, data: &mut Option<String>| {
            if let (Some(p), Some(b)) = (peer, data.take()) {
                f.chunks.push((p, base64(&b)));
            }
        };
        for l in f.lines.clone() {
            let t = l.trim();
            let t = t.strip_prefix("- ").unwrap_or(t);
            if data.is_some() {
                if !t.is_empty() && t.bytes().all(|c| c.is_ascii_alphanumeric() || b"+/=".contains(&c)) {
                    data.as_mut().unwrap().push_str(t);
                    continue;
                }
                flush(&mut f, peer, &mut data);
            }
            if t == "peers:" {
                in_peers = true;
            } else if t == "packets:" {
                in_peers = false;
            } else if let Some(v) = t.strip_prefix("peer: ") {
                peer = v.trim().parse().ok();
            } else if let Some(v) = t.strip_prefix("port: ") {
                if in_peers && let (Some(p), Ok(port)) = (peer, v.trim().parse()) {
                    f.ports.insert(p, port);
                }
            } else if let Some(v) = t.strip_prefix("data: !!binary") {
                let v = v.trim().trim_start_matches('|').trim().trim_matches('"');
                data = Some(v.to_string());
            }
        }
        flush(&mut f, peer, &mut data);
        f
    }

    /// The bytes sent by the peer whose port is (or is not) `port`.
    fn side(&self, port: u16, from_it: bool) -> Vec<u8> {
        self.chunks
            .iter()
            .filter(|(p, _)| (self.ports.get(p) == Some(&port)) == from_it)
            .flat_map(|(_, d)| d.clone())
            .collect()
    }
}

fn base64(s: &str) -> Vec<u8> {
    let val = |c: u8| match c {
        b'A'..=b'Z' => c - b'A',
        b'a'..=b'z' => c - b'a' + 26,
        b'0'..=b'9' => c - b'0' + 52,
        b'+' => 62,
        _ => 63,
    };
    let s: Vec<u8> = s.bytes().filter(|&c| c != b'=').collect();
    let mut out = Vec::new();
    for c in s.chunks(4) {
        let v: Vec<u32> = c.iter().map(|&b| u32::from(val(b))).collect();
        let n = v.iter().fold(0u32, |a, &x| a << 6 | x) << (6 * (4 - v.len()));
        out.extend(&n.to_be_bytes()[1..1 + v.len() * 3 / 4]);
    }
    out
}

/// Where two byte strings first differ, for a failure message.
fn first_difference(ours: &[u8], theirs: &[u8]) -> String {
    let at = ours.iter().zip(theirs).position(|(a, b)| a != b).unwrap_or(ours.len().min(theirs.len()));
    let show = |b: &[u8]| {
        String::from_utf8_lossy(&b[at.min(b.len())..(at + 48).min(b.len())]).escape_debug().to_string()
    };
    format!(
        "ours {} bytes, tshark {} bytes, first difference at offset {at}: ours {:?}, tshark {:?}",
        ours.len(),
        theirs.len(),
        show(ours),
        show(theirs)
    )
}

fn wireshark(pcap: &Path, streams: usize) -> Option<Wireshark> {
    let docker = Command::new("docker").args(["info", "--format", "{{.ServerVersion}}"]).output();
    if !docker.is_ok_and(|o| o.status.success()) {
        skip_or_fail("VETRO_REQUIRE_ANALYSIS_TOOLS", "Docker not available: tshark does not run");
        return None;
    }
    let out = Command::new(repo_root().join("tools/analysis/tls-check.sh"))
        .arg(pcap)
        .output()
        .expect("tools/analysis/tls-check.sh");
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    assert!(out.status.success(), "tls-check.sh:\n{text}\n{}", String::from_utf8_lossy(&out.stderr));
    let mut lines = vec![Vec::new(); streams];
    let (mut reqs, mut codes, mut notes) = (Vec::new(), Vec::new(), Vec::new());
    for l in text.lines() {
        if let Some(r) = l.strip_prefix("TSHARK-REQUEST ") {
            reqs.push(r.to_string());
        } else if let Some(r) = l.strip_prefix("TSHARK-RESPONSE ") {
            codes.push(r.to_string());
        } else if l.starts_with("TSHARK-RESPONSE-STREAM ") || l.starts_with("TSHARK-END ") {
            notes.push(l.to_string());
        } else if let Some(r) = l.strip_prefix("FOLLOW ")
            && let Some((s, rest)) = r.split_once(' ')
            && let Ok(s) = s.parse::<usize>()
            && s < streams
        {
            lines[s].push(rest.to_string());
        }
    }
    Some((lines.into_iter().map(Follow::parse).collect(), reqs, codes, notes))
}

#[test]
fn https_plaintext_from_outside_with_secrets_found_in_memory() {
    if cfg!(debug_assertions) {
        return skip_or_fail("VETRO_REQUIRE_GUEST_KERNEL", "network under Vetro only in release");
    }
    let Some((image, initrd)) = guest_kernel() else {
        return skip_or_fail(
            "VETRO_REQUIRE_GUEST_KERNEL",
            "target/guest-kernel missing: run tools/guest-kernel/build.sh",
        );
    };
    let client = repo_root().join("target/tls-client/vetro-tls-client");
    if !client.is_file() {
        return skip_or_fail(
            "VETRO_REQUIRE_GUEST_KERNEL",
            "target/tls-client missing: run tools/analysis/tls-client/build.sh",
        );
    }
    if !openssl_ok() {
        return skip_or_fail("VETRO_REQUIRE_GUEST_KERNEL", "openssl (s_server) not on the host");
    }
    // VETRO_TLS_RUNS: the session that many times (a check that it is
    // stable, e.g. of the capture's timing).
    let runs: usize = std::env::var("VETRO_TLS_RUNS").ok().and_then(|v| v.parse().ok()).unwrap_or(1);
    for run in 0..runs {
        eprintln!("TLS session {} of {runs}", run + 1);
        session(&image, &initrd, &client);
    }
}

/// Sessions where tshark's HTTP dissector reported fewer than three
/// responses (their pcapng is kept).
static SHORT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// One session: boot, the three suites, the checks, Wireshark.
fn session(image: &Path, initrd: &Path, client: &Path) {
    let dir = repo_root().join("target/guest-kernel");
    let server = start_server(&PathBuf::from(&dir).join("tls-server"));

    // The client in a second archive, unpacked before the main one.
    let client = std::fs::read(client).unwrap();
    let mut rd = cpio(&[("bin", 0o040755, &[]), ("bin/vetro-tls-client", 0o100755, &client)]);
    rd.extend(std::fs::read(initrd).unwrap());
    let image = std::fs::read(image).unwrap();

    let mut m = Machine::with_devices(&MachineConfig::default(), &Devices::default());
    assert!(m.net_tap(true), "capture on virtio-net");
    m.load_linux(&image, Some(&rd), "console=ttyAMA0 vetro.noautotest").expect("loading the kernel");
    assert_eq!(m.input(Input::Relay(Frame::Down.encode_from(Side::Gateway))), Reply::Done);
    assert_eq!(m.input(Input::Relay(Frame::Online(true).encode_from(Side::Gateway))), Reply::Done);
    m.set_socket_tap(true);
    let mut r = Run {
        m,
        gw: Gateway { port: server.port, links: BTreeMap::new(), connects: 0 },
        log: Vec::new(),
        kernel: kernel_profile(),
        tracer: TlsSecretTracer::new(),
        tracer_time: Duration::ZERO,
    };
    let at = r.until(SHELL_PROMPT, 0);
    let (mut at, out) = r.command("udhcpc -i eth0 -n -q", at);
    assert!(out.contains("udhcpc: bound eth0 10.0.2.15"), "{out}");

    let mut guest_cksum = Vec::new();
    for (i, suite) in SUITES.iter().enumerate() {
        let t = Instant::now();
        let (a, out) = r.command(
            &format!(
                "vetro-tls-client {SERVER} 443 page.txt {suite} /tmp/r{i} && echo \"C\"K=$(cksum < /tmp/r{i})"
            ),
            at,
        );
        at = a;
        let line = value(&out, "VETRO-TLS ");
        assert!(line.starts_with(suite), "negotiated suite:\n{out}");
        let ck: Vec<&str> = value(&out, "CK=").split(' ').collect();
        guest_cksum.push((ck[0].parse::<u32>().unwrap(), ck[1].parse::<usize>().unwrap()));
        eprintln!("{suite}: {line}, {:.1} s on the host", t.elapsed().as_secs_f64());
    }
    let (_, _) = r.command("sleep 1", at);
    assert_eq!(r.gw.connects, 3);
    // The capture is taken once every connection has closed at the gateway
    // (both FINs went through virtio-net): s_server's HTTP/1.0 response has
    // no length and ends with the close, so a capture without the close
    // leaves tshark a response it cannot complete (a flaky count of decoded
    // responses, run 50354424206).
    let limit = r.m.steps + PHASE_BUDGET;
    while !r.gw.links.is_empty() {
        assert!(r.m.steps < limit, "connections still open at the gateway: {}", r.gw.links.len());
        r.m.run(QUANTUM);
        r.log.extend(r.m.console_output());
        r.pump();
    }

    let tracer = &r.tracer;
    let conns: Vec<_> = tracer.connections().collect();
    for c in &conns {
        eprintln!(
            "{} -> {} {} pid {}: {} (bytes {:?})",
            c.client,
            c.server,
            c.party.process,
            c.party.pid,
            c.status(),
            c.bytes
        );
    }
    let t = tracer.totals;
    eprintln!(
        "memory searches: {} searches ({} gave up), {} MiB looked at, {} candidates, {} secrets, {} ms on the host in the tracer ({:.2} us per candidate), {} tap events dropped",
        t.searches,
        t.gave_up,
        t.bytes >> 20,
        t.candidates,
        t.found,
        r.tracer_time.as_millis(),
        r.tracer_time.as_micros() as f64 / t.candidates.max(1) as f64,
        tracer.dropped
    );
    assert_eq!(conns.len(), 3, "one connection per suite");
    let expected: Vec<u8> = [RESPONSE_HEADER, &page()].concat();
    let mut convs = Vec::new();
    let mut client_ports = Vec::new();
    for ((c, suite), ck) in conns.iter().zip(SUITES).zip(&guest_cksum) {
        assert_eq!(c.server, SocketAddrV4::new(SERVER, 443));
        assert!(c.party.process.contains("vetro-tls-client"), "{}", c.party.process);
        assert_eq!(c.session.suite.map(|s| s.name()), Some(suite));
        let (opened, total) = c.session.counts();
        assert_eq!(opened, total, "{suite}: every encrypted record opened ({})", c.status());
        assert!(total >= 6, "{suite}: {total} records");
        let conv = c.conversation();
        let (req, resp) = (plaintext(&conv, true), plaintext(&conv, false));
        assert!(req == REQUEST, "{suite}: request {:?}", String::from_utf8_lossy(&req));
        assert_eq!(posix_cksum(&resp), *ck, "{suite}: what the client received");
        assert!(resp == expected, "{suite}: response ({} bytes) differs from the page", resp.len());
        let keylog = c.session.keylog();
        assert_eq!(keylog.lines().count(), 4, "{suite}: the four secrets\n{keylog}");
        assert_eq!(conv.host.as_deref(), Some("tls.example"));
        convs.push((req, resp));
        client_ports.push(c.client.port());
    }
    let keylog = tracer.keylog();

    // The wire carries no plaintext.
    let mut cap = Capture::new();
    for f in r.m.net_tap_take() {
        let dir = if f.dir == FrameDir::FromGuest { Direction::FromGuest } else { Direction::ToGuest };
        cap.push(f.at.0, dir, f.data);
    }
    let needle = b"out-of-band TLS, line";
    assert!(
        !cap.frames().iter().any(|f| f.data.windows(needle.len()).any(|w| w == needle)),
        "plaintext on the wire"
    );
    // The capture itself (what a user opens in Wireshark): frames in time
    // order, and for each connection every byte its socket moved, once, with
    // no hole, and both FINs.
    assert!(cap.frames().windows(2).all(|w| w[0].at_us <= w[1].at_us), "frames out of time order");
    let wire = NetworkAnalysis::from_frames(cap.frames());
    for c in &conns {
        let f = wire
            .flows
            .tcp
            .iter()
            .find(|f| f.client == c.client && f.server == c.server)
            .unwrap_or_else(|| panic!("{} -> {} not in the capture", c.client, c.server));
        assert_eq!(
            (f.client_data.bytes.len() as u64, f.server_data.bytes.len() as u64),
            c.bytes,
            "{} -> {}: bytes in the capture against bytes through the socket",
            c.client,
            c.server
        );
        assert_eq!((f.client_data.missing, f.server_data.missing), (0, 0), "holes in the capture");
        assert!(f.client_data.fin && f.server_data.fin, "both FINs in the capture");
    }
    let pcap = pcapng::write_with_secrets(cap.frames(), &PcapngOptions::default(), &keylog);
    let back = pcapng::read(&pcap).expect("readable pcapng");
    assert_eq!(back.secrets, [(SECRETS_TLS_KEY_LOG, keylog.as_bytes().to_vec())]);
    let pcap_path = dir.join("tls.pcapng");
    std::fs::write(&pcap_path, &pcap).unwrap();
    std::fs::write(dir.join("tls.keys"), &keylog).unwrap();
    drop(server);

    // Wireshark, with nothing but the pcapng.
    if let Some((follow, reqs, codes, notes)) = wireshark(&pcap_path, 3) {
        assert_eq!(reqs, vec!["GET /page.txt"; 3], "requests tshark decrypted");
        // A short count of responses was the symptom of tshark stopping a
        // stream after its first 16 KiB record (runs 50354424206,
        // 50382124445, 50400936410): tls-check.sh now lets tshark reassemble
        // out-of-order TCP segments, which follows those streams to the end.
        // Before the assertion, a short count keeps its pcapng and says how
        // each stream ends.
        eprintln!("tshark: {} responses ({codes:?}); {}", codes.len(), notes.join("; "));
        if codes.len() != 3 {
            let n = SHORT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let keep = dir.join(format!("tls-short-{n}.pcapng"));
            std::fs::copy(&pcap_path, &keep).unwrap();
            eprintln!(
                "TLS-SHORT-COUNT: tshark decoded {} responses of 3, pcapng kept in {}",
                codes.len(),
                keep.display()
            );
        }
        assert_eq!(codes, vec!["200"; 3], "responses tshark decrypted: {}", notes.join("; "));
        for (i, ((f, (req, resp)), port)) in follow.iter().zip(&convs).zip(&client_ports).enumerate() {
            let (c, s) = (f.side(*port, true), f.side(*port, false));
            let context = || {
                let head: Vec<&str> = f.lines.iter().take(30).map(String::as_str).collect();
                format!(
                    "peers {:?}, {} chunks; tshark's follow begins:\n{}",
                    f.ports,
                    f.chunks.len(),
                    head.join("\n")
                )
            };
            assert!(
                c == *req,
                "stream {i}: tshark's request differs: {}\n{}",
                first_difference(req, &c),
                context()
            );
            assert!(
                s == *resp,
                "stream {i}: tshark's response differs: {}\n{}",
                first_difference(resp, &s),
                context()
            );
        }
    }
}

/// The YAML follow parser on the layout tshark prints (peers, then packets
/// with the peer and the data as a base64 block), and base64 itself.
#[test]
fn tshark_yaml_follow_is_read_by_peer() {
    assert_eq!(base64("R0VUIC8="), b"GET /");
    assert_eq!(base64("aGk="), b"hi");
    assert_eq!(base64("YWJj"), b"abc");
    let yaml = "# Follow: tls,yaml
# Filter: tcp.stream eq 0
peers:
  - peer: 0
    host: 10.0.2.15
    port: 40000
  - peer: 1
    host: 93.184.215.14
    port: 443
packets:
  - packet: 12
    peer: 0
    index: 0
    timestamp: 1.000000000
    data: !!binary |
      R0VUIC9w
      YWdl
  - packet: 15
    peer: 1
    index: 0
    timestamp: 1.100000000
    data: !!binary |
      SFRUUA==
";
    let f = Follow::parse(yaml.lines().map(str::to_string).collect());
    assert_eq!(f.ports.get(&0), Some(&40000));
    assert_eq!(f.side(40000, true), b"GET /page");
    assert_eq!(f.side(40000, false), b"HTTP");
    assert!(first_difference(b"abcd", b"abXd").contains("offset 2"));
}
