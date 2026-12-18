//! TLS secrets found from outside the guest (ADR 0092): the encrypted
//! records of each TLS connection, as the app's own socket syscalls carry
//! them, and the secrets that open them, searched in the app's memory.
//!
//! - **What it watches.** The EL0 syscalls that move bytes on a socket
//!   (`write`, `sendto`, `writev`, `sendmsg` and their reads), on return,
//!   with the byte count the kernel reports. A socket becomes a connection
//!   when its first bytes out are a TLS ClientHello; the 4-tuple comes from
//!   the kernel's `struct sock` (`Linux::socket_endpoints`).
//! - **When it searches.** When an encrypted record arrives that the
//!   secrets known cannot open, the process's writable memory is searched
//!   ([`Tls13Session::search`]): every random-looking window is tried, and
//!   only one that authenticates a captured record is kept. A few searches
//!   per connection at most ([`Limits`]).
//! - **What it needs from the guest.** Nothing that depends on the TLS
//!   library or its version: no symbols, no structure offsets. A
//!   connection it cannot open says why ([`Conn::status`]).
//!
//! Nothing writes into the guest, nothing is loaded into it: the guest
//! runs exactly as without the tracer (the search runs while the machine is
//! stopped between two instructions, and costs host time only).

use std::collections::BTreeMap;
use std::net::SocketAddrV4;
use std::rc::Rc;

use vetro_analysis::introspect::linux::{VM_MAYSHARE, VM_WRITE};
use vetro_analysis::introspect::mem::ttbr_base;
use vetro_analysis::introspect::{Kernel, Linux, PhysMem};
use vetro_analysis::net::tls13::{Party, SearchStats, Tls13Session};
use vetro_analysis::net::{TlsConversation, TlsMessage};

use crate::analysis::ProcessNames;
use crate::hooks::{Event, GuestView, Tracer};

/// The library label of the conversations it produces.
pub const LIBRARY: &str = "TLS 1.3 (secrets from memory)";

/// Bounds of the work done for each connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// Memory searches per connection.
    pub searches_per_connection: u32,
    /// Bytes of memory read in one search.
    pub bytes_per_search: u64,
    /// Bytes taken from one syscall.
    pub bytes_per_syscall: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Limits { searches_per_connection: 8, bytes_per_search: 256 << 20, bytes_per_syscall: 1 << 20 }
    }
}

/// What the searches cost, all connections together.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Totals {
    pub searches: u64,
    /// Bytes of guest memory looked at.
    pub bytes: u64,
    /// Windows tried as secrets.
    pub candidates: u64,
    /// Secrets accepted.
    pub found: u64,
    /// Host time spent searching (not deterministic; 0 on wasm32).
    pub host_us: u64,
}

/// A TLS connection of a guest process.
pub struct Conn {
    pub ttbr0: u64,
    pub fd: u32,
    pub client: SocketAddrV4,
    pub server: SocketAddrV4,
    pub party: Party,
    pub session: Tls13Session,
    pub searches: u32,
    /// Bytes of the socket in each direction (to the server, from it).
    pub bytes: (u64, u64),
}

impl Conn {
    /// One line: what was decrypted, or why not.
    pub fn status(&self) -> String {
        let (opened, total) = self.session.counts();
        if let Some(why) = self.session.unsupported() {
            return format!("not supported: {why}");
        }
        let suite = self.session.suite.map_or("?", |s| s.name());
        if total == 0 {
            return format!("handshake ({suite})");
        }
        if opened == 0 {
            return format!(
                "secrets not found ({} searches, {total} records closed, {suite})",
                self.searches
            );
        }
        format!("decrypted {opened}/{total} records ({suite}, {} searches)", self.searches)
    }

    pub fn conversation(&self) -> TlsConversation {
        self.session.conversation(self.client, self.server, self.party.clone())
    }
}

pub struct TlsSecretTracer {
    pub kernel: Rc<Kernel>,
    names: ProcessNames,
    /// Open connections by (ttbr0, fd).
    open: BTreeMap<(u64, u32), Conn>,
    /// Closed connections, in closing order.
    pub closed: Vec<Conn>,
    pub limits: Limits,
    pub totals: Totals,
}

const SYS_CLOSE: u64 = 57;
const SYS_READ: u64 = 63;
const SYS_WRITE: u64 = 64;
const SYS_READV: u64 = 65;
const SYS_WRITEV: u64 = 66;
const SYS_EXIT_GROUP: u64 = 94;
const SYS_SENDTO: u64 = 206;
const SYS_RECVFROM: u64 = 207;
const SYS_SENDMSG: u64 = 211;
const SYS_RECVMSG: u64 = 212;
const SYS_EXECVE: u64 = 221;

impl TlsSecretTracer {
    pub fn new(kernel: Kernel) -> Self {
        TlsSecretTracer {
            kernel: Rc::new(kernel),
            names: ProcessNames::default(),
            open: BTreeMap::new(),
            closed: Vec::new(),
            limits: Limits::default(),
            totals: Totals::default(),
        }
    }

    /// Every connection seen, closed ones first.
    pub fn connections(&self) -> impl Iterator<Item = &Conn> {
        self.closed.iter().chain(self.open.values())
    }

    /// The decrypted conversations, for the inspector and the HAR.
    pub fn conversations(&self) -> Vec<TlsConversation> {
        self.connections().map(Conn::conversation).filter(|c| !c.messages.is_empty()).collect()
    }

    /// The key log of every connection (for a pcapng Decryption Secrets
    /// Block or `SSLKEYLOGFILE`).
    pub fn keylog(&self) -> String {
        self.connections().map(|c| c.session.keylog()).collect()
    }

    fn close(&mut self, key: (u64, u32)) {
        if let Some(c) = self.open.remove(&key) {
            self.closed.push(c);
        }
    }

    fn close_process(&mut self, ttbr0: u64) {
        let keys: Vec<_> = self.open.range((ttbr0, 0)..=(ttbr0, u32::MAX)).map(|(k, _)| *k).collect();
        for k in keys {
            self.close(k);
        }
    }
}

/// The bytes of an `iovec` array, up to `total`.
fn gather<M: PhysMem + ?Sized>(lx: &Linux<'_, M>, iov: u64, count: u64, total: usize) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(total);
    for i in 0..count.min(1024) {
        if out.len() >= total {
            break;
        }
        let base = lx.space.u64(lx.mem, iov + 16 * i)?;
        let len = lx.space.u64(lx.mem, iov + 16 * i + 8)? as usize;
        let take = len.min(total - out.len());
        let at = out.len();
        out.resize(at + take, 0);
        if !lx.space.read(lx.mem, base, &mut out[at..]) {
            return None;
        }
    }
    Some(out)
}

/// The bytes a socket syscall moved: (to the server side of the fd, data).
fn moved<M: PhysMem + ?Sized>(
    lx: &Linux<'_, M>,
    nr: u64,
    args: &[u64; 6],
    n: usize,
) -> Option<(bool, Vec<u8>)> {
    let out = matches!(nr, SYS_WRITE | SYS_SENDTO | SYS_WRITEV | SYS_SENDMSG);
    let data = match nr {
        SYS_WRITE | SYS_SENDTO | SYS_READ | SYS_RECVFROM => {
            let mut b = vec![0u8; n];
            lx.space.read(lx.mem, args[1], &mut b).then_some(b)?
        }
        SYS_WRITEV | SYS_READV => gather(lx, args[1], args[2], n)?,
        SYS_SENDMSG | SYS_RECVMSG => {
            let iov = lx.space.u64(lx.mem, args[1] + 16)?;
            let count = lx.space.u64(lx.mem, args[1] + 24)?;
            gather(lx, iov, count, n)?
        }
        _ => return None,
    };
    Some((out, data))
}

/// A ClientHello record at the start of a stream.
fn client_hello(data: &[u8]) -> bool {
    data.len() >= 6 && data[0] == 22 && data[1] == 3 && data[5] == 1
}

/// Searches the writable private memory of `mm` (heap and anonymous
/// regions first).
fn search<M: PhysMem + ?Sized>(lx: &Linux<'_, M>, mm: u64, s: &mut Tls13Session, limit: u64) -> SearchStats {
    let mut st = SearchStats::default();
    let Some(space) = lx.user_space(mm) else { return st };
    let mut vmas: Vec<_> =
        lx.vmas(mm).into_iter().filter(|v| v.flags & VM_WRITE != 0 && v.flags & VM_MAYSHARE == 0).collect();
    vmas.sort_by_key(|v| (v.name != "[heap]", v.file != 0, v.name == "[stack]", v.start));
    let mut budget = limit;
    for v in vmas {
        if budget == 0 || !s.wants_secrets() {
            break;
        }
        let len = (v.end - v.start).min(budget);
        budget -= len;
        let mut buf = vec![0u8; len as usize];
        for (i, page) in buf.chunks_mut(4096).enumerate() {
            // A page not mapped (never touched) stays zero.
            let _ = space.read(lx.mem, v.start + 4096 * i as u64, page);
        }
        s.search(&buf, &mut st);
    }
    st
}

#[cfg(not(target_arch = "wasm32"))]
fn clock() -> Option<std::time::Instant> {
    Some(std::time::Instant::now())
}

#[cfg(target_arch = "wasm32")]
fn clock() -> Option<std::time::Instant> {
    None
}

impl Tracer for TlsSecretTracer {
    fn event(&mut self, ev: &Event<'_>, g: &GuestView<'_>) {
        match ev {
            Event::SyscallEnter(e) if e.nr == SYS_CLOSE => {
                self.close((ttbr_base(e.ttbr0), e.args[0] as u32));
            }
            Event::SyscallEnter(e) if matches!(e.nr, SYS_EXIT_GROUP | SYS_EXECVE) => {
                let ttbr0 = ttbr_base(e.ttbr0);
                self.close_process(ttbr0);
                let kernel = self.kernel.clone();
                let regs = g.cpu_regs();
                let lx = Linux::new(g, &kernel, &regs);
                if let Some(t) = lx.current(g.cpu.sys.tpidr_el1).and_then(|a| lx.task(a)) {
                    self.names.forget(t.tgid);
                }
            }
            Event::SyscallExit { entry: e, ret, .. }
                if matches!(
                    e.nr,
                    SYS_READ
                        | SYS_WRITE
                        | SYS_READV
                        | SYS_WRITEV
                        | SYS_SENDTO
                        | SYS_RECVFROM
                        | SYS_SENDMSG
                        | SYS_RECVMSG
                ) =>
            {
                let n = *ret as i64;
                if n <= 0 {
                    return;
                }
                let n = (n as usize).min(self.limits.bytes_per_syscall);
                let (ttbr0, fd) = (ttbr_base(e.ttbr0), e.args[0] as u32);
                let key = (ttbr0, fd);
                let known = self.open.contains_key(&key);
                // A new connection only from a socket whose first bytes out
                // are a ClientHello.
                if !known && !matches!(e.nr, SYS_WRITE | SYS_SENDTO | SYS_WRITEV | SYS_SENDMSG) {
                    return;
                }
                let kernel = self.kernel.clone();
                let regs = g.cpu_regs();
                let lx = Linux::new(g, &kernel, &regs);
                if !known {
                    let Some((_, data)) = moved(&lx, e.nr, &e.args, n.min(6)) else { return };
                    if !client_hello(&data) {
                        return;
                    }
                    let Some(task) = lx.current(g.cpu.sys.tpidr_el1).and_then(|a| lx.task(a)) else { return };
                    // Endpoints unreadable (no socket layout in the kernel
                    // profile, not IPv4): the connection is still followed,
                    // with 0.0.0.0:0 saying "unknown".
                    let unknown = SocketAddrV4::new(std::net::Ipv4Addr::UNSPECIFIED, 0);
                    let (client, server) = lx.socket_endpoints(task.addr, fd).unwrap_or((unknown, unknown));
                    let p = self.names.party(&lx, &task);
                    let party = Party {
                        pid: p.pid,
                        tid: p.tid,
                        package: p.package().map(str::to_string),
                        process: p.process,
                        library: LIBRARY.into(),
                    };
                    self.open.insert(
                        key,
                        Conn {
                            ttbr0,
                            fd,
                            client,
                            server,
                            party,
                            session: Tls13Session::new(),
                            searches: 0,
                            bytes: (0, 0),
                        },
                    );
                }
                let Some((to_server, data)) = moved(&lx, e.nr, &e.args, n) else { return };
                let at_us = g.steps / 100;
                let limits = self.limits;
                let Some(c) = self.open.get_mut(&key) else { return };
                if to_server {
                    c.bytes.0 += data.len() as u64;
                } else {
                    c.bytes.1 += data.len() as u64;
                }
                let closed = c.session.push(to_server, at_us, &data);
                if closed == 0 || !c.session.wants_secrets() || c.searches >= limits.searches_per_connection {
                    return;
                }
                let Some(task) = lx.current(g.cpu.sys.tpidr_el1).and_then(|a| lx.task(a)) else { return };
                c.searches += 1;
                let t0 = clock();
                let st = search(&lx, task.mm, &mut c.session, limits.bytes_per_search);
                let tot = &mut self.totals;
                tot.searches += 1;
                tot.bytes += st.bytes;
                tot.candidates += st.candidates;
                tot.found += u64::from(st.found);
                if let Some(t0) = t0 {
                    tot.host_us += t0.elapsed().as_micros() as u64;
                }
            }
            _ => {}
        }
    }
}

/// The plaintext of a conversation in one direction, concatenated.
pub fn plaintext(c: &TlsConversation, to_server: bool) -> Vec<u8> {
    c.messages
        .iter()
        .filter(|m: &&TlsMessage| m.to_server == to_server)
        .flat_map(|m| m.data.clone())
        .collect()
}
