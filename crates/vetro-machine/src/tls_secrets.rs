//! TLS secrets found from outside the guest (ADR 0092): the encrypted
//! records of each TLS connection, as the app's own socket syscalls carry
//! them ([`crate::socktap`]), and the secrets that open them, searched in
//! the app's memory.
//!
//! - **What it reads.** The tap's events: bytes through a socket whose
//!   first bytes out were a TLS ClientHello, per process (address space)
//!   and fd. The 4-tuple comes from the kernel's `struct sock`
//!   (`Linux::socket_endpoints`), the process name from its command line.
//! - **When it searches.** When encrypted records arrive that the secrets
//!   known cannot open, a search of that process's writable private memory
//!   is queued: the native heap first (`[heap]`, `[anon:scudo:*]`,
//!   `[anon:libc_malloc]`: TLS libraries allocate with `malloc`), then the
//!   other anonymous regions, file data, and last the Java heap and the
//!   stacks; the 8-byte aligned offsets of every region first, then the
//!   other offsets of the anonymous regions. The search advances by a byte
//!   budget per call
//!   ([`TlsSecretTracer::work`]), so the host keeps the phone running and
//!   shows progress; it gives up after [`Limits::bytes_per_search`]. A
//!   connection is searched again only after new records it cannot open.
//! - **What it needs from the guest.** Nothing that depends on the TLS
//!   library or its version: no symbols, no structure offsets. A connection
//!   it cannot open says why ([`Conn::status`]).
//!
//! Nothing writes into the guest, nothing is loaded into it.

use std::collections::{BTreeMap, VecDeque};
use std::net::{Ipv4Addr, SocketAddrV4};

use vetro_analysis::introspect::linux::{VM_MAYSHARE, VM_WRITE, Vma};
use vetro_analysis::introspect::mem::ttbr_base;
use vetro_analysis::introspect::{Linux, PhysMem, Task};
use vetro_analysis::net::tls13::{Party, SearchStats, Tls13Session};
use vetro_analysis::net::{TlsConversation, TlsMessage};

use crate::analysis::ProcessNames;
use crate::socktap::{TapEvent, client_hello};

/// The library label of the conversations it produces.
pub const LIBRARY: &str = "TLS 1.3 (secrets from memory)";

/// Bounds of the work done for each connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// Memory searches per connection.
    pub searches_per_connection: u32,
    /// Bytes of memory read in one search, at most.
    pub bytes_per_search: u64,
    /// Candidates tried in one search, at most: the search's time budget,
    /// counted in work rather than in host time so it does not depend on
    /// the host (about 2 s natively, 5 s in the browser).
    pub candidates_per_search: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Limits { searches_per_connection: 4, bytes_per_search: 128 << 20, candidates_per_search: 160_000 }
    }
}

/// What the searches cost, all connections together.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Totals {
    pub searches: u64,
    /// Searches that ended without the secrets they were looking for.
    pub gave_up: u64,
    /// Bytes of guest memory looked at.
    pub bytes: u64,
    /// Windows tried as secrets.
    pub candidates: u64,
    /// Secrets accepted.
    pub found: u64,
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
    /// Candidates tried and bytes of memory read for it, all searches.
    pub searched: (u64, u64),
    /// Bytes of the socket in each direction (to the server, from it).
    pub bytes: (u64, u64),
    /// Guest clock of the first and last bytes.
    pub clock: (u64, u64),
    /// Records it could not open arrived since its last search started.
    fresh: bool,
    /// The last search ended without what it looked for: bytes it read.
    gave_up: Option<u64>,
    /// A syscall moved more than the tap keeps.
    cut: bool,
    /// The search in progress: (bytes read, bytes to read).
    searching: Option<(u64, u64)>,
    /// The process was gone when its search was to start.
    ended: bool,
}

impl Conn {
    /// One line: what was decrypted, or why not.
    pub fn status(&self) -> String {
        let (opened, total) = self.session.counts();
        if let Some(why) = self.session.unsupported() {
            return format!("not supported: {why}");
        }
        if self.cut {
            return "not supported: a read or write larger than the tap keeps (1 MiB)".into();
        }
        let suite = self.session.suite.map_or("?", |s| s.name());
        if let Some((done, of)) = self.searching {
            return format!(
                "searching memory for the secrets: {} of {} MiB",
                done >> 20,
                of.max(1 << 20) >> 20
            );
        }
        if total == 0 {
            return format!("handshake ({suite})");
        }
        if self.ended && opened < total {
            return format!(
                "not decrypted: the process ended before its memory was searched; {opened}/{total} records ({suite})"
            );
        }
        if let Some(read) = self.gave_up
            && opened < total
        {
            return format!(
                "secrets not found: {} MiB of memory searched in {} searches; {opened}/{total} records decrypted ({suite})",
                read >> 20,
                self.searches
            );
        }
        if opened < total && self.session.wants_secrets() {
            return format!("waiting for a memory search; {opened}/{total} records decrypted ({suite})");
        }
        format!("decrypted {opened}/{total} records ({suite}, {} searches)", self.searches)
    }

    /// Being searched right now.
    pub fn searching(&self) -> bool {
        self.searching.is_some()
    }

    pub fn conversation(&self) -> TlsConversation {
        self.session.conversation(self.client, self.server, self.party.clone())
    }
}

/// A search in progress: the regions of one process, read in pieces.
struct Job {
    key: (u64, u32),
    mm: u64,
    /// (start, end, aligned offsets only): every region with the aligned
    /// offsets, then the anonymous ones (native heap first) with the others.
    regions: Vec<(u64, u64, bool)>,
    /// Candidates tried so far.
    candidates: u64,
    /// Region and offset inside it.
    at: (usize, u64),
    read: u64,
    total: u64,
    /// The end of the previous piece, so windows across two pieces are seen.
    tail: Vec<u8>,
}

/// Bytes read per piece at most.
const PIECE: u64 = 1 << 20;
/// Overlap between pieces: the longest secret, a multiple of 8 so the
/// aligned offsets of a piece are aligned in memory.
const OVERLAP: usize = 48;

/// The connections and their searches. The caller keeps the kernel profile
/// and gives a [`Linux`] view to [`TlsSecretTracer::feed`] and
/// [`TlsSecretTracer::work`].
#[derive(Default)]
pub struct TlsSecretTracer {
    names: ProcessNames,
    /// Open connections by (ttbr0, fd).
    open: BTreeMap<(u64, u32), Conn>,
    /// Closed connections, in closing order.
    pub closed: Vec<Conn>,
    pub limits: Limits,
    pub totals: Totals,
    /// Tap events dropped (queue full).
    pub dropped: u64,
    queue: VecDeque<(u64, u32)>,
    job: Option<Job>,
    /// Processes by ttbr0.
    procs: BTreeMap<u64, Task>,
}

/// Search order of a region (lower first); `None`: not searched.
fn rank(v: &Vma) -> Option<u8> {
    if v.flags & VM_WRITE == 0 || v.flags & VM_MAYSHARE != 0 {
        return None;
    }
    let n = v.name.as_str();
    Some(
        if n == "[heap]"
            || n.starts_with("[anon:scudo")
            || n.starts_with("[anon:libc_malloc")
            || n.contains("partition_alloc")
        {
            0
        } else if n.contains("dalvik")
            || n.starts_with("[stack")
            || n.contains("gralloc")
            || n.contains("dmabuf")
        {
            3
        } else if v.file == 0 {
            1
        } else {
            2
        },
    )
}

impl TlsSecretTracer {
    pub fn new() -> Self {
        Self::default()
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

    /// A search is in progress or queued.
    pub fn busy(&self) -> bool {
        self.job.is_some() || !self.queue.is_empty()
    }

    fn close(&mut self, key: (u64, u32)) {
        if let Some(c) = self.open.remove(&key) {
            // A search in progress goes on: the process's memory may still
            // hold the secrets.
            self.closed.push(c);
        }
    }

    fn conn_mut(&mut self, key: (u64, u32)) -> Option<&mut Conn> {
        if self.open.contains_key(&key) {
            return self.open.get_mut(&key);
        }
        self.closed.iter_mut().rev().find(|c| (c.ttbr0, c.fd) == key)
    }

    /// The process of an address space.
    fn process<M: PhysMem + ?Sized>(&mut self, lx: &Linux<'_, M>, ttbr0: u64) -> Option<Task> {
        if let Some(t) = self.procs.get(&ttbr0) {
            return Some(t.clone());
        }
        self.procs.clear();
        for t in lx.processes() {
            if t.mm != 0
                && let Some(s) = lx.user_space(t.mm)
            {
                self.procs.insert(ttbr_base(s.ttbr0), t);
            }
        }
        self.procs.get(&ttbr0).cloned()
    }

    /// Takes the tap's events, in order (`dropped`: the tap's count of
    /// events it could not queue).
    pub fn feed<M: PhysMem + ?Sized>(&mut self, events: Vec<TapEvent>, dropped: u64, lx: &Linux<'_, M>) {
        self.dropped = dropped;
        for ev in events {
            match ev {
                TapEvent::Close { ttbr0, fd, .. } => self.close((ttbr0, fd)),
                TapEvent::Exit { ttbr0, .. } => {
                    let keys: Vec<_> =
                        self.open.range((ttbr0, 0)..=(ttbr0, u32::MAX)).map(|(k, _)| *k).collect();
                    for k in keys {
                        self.close(k);
                    }
                    if let Some(t) = self.procs.remove(&ttbr0) {
                        self.names.forget(t.tgid);
                    }
                }
                TapEvent::Io { clock, ttbr0, fd, out, data, cut, .. } => {
                    self.io(lx, (ttbr0, fd), clock, out, &data, cut);
                }
            }
        }
    }

    fn io<M: PhysMem + ?Sized>(
        &mut self,
        lx: &Linux<'_, M>,
        key: (u64, u32),
        clock: u64,
        out: bool,
        data: &[u8],
        cut: bool,
    ) {
        if !self.open.contains_key(&key) {
            if !out || !client_hello(data) {
                return;
            }
            let unknown = SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0);
            let task = self.process(lx, key.0);
            // Endpoints unreadable (no socket layout, not IPv4, already
            // closed): followed anyway, as 0.0.0.0:0.
            let (client, server) =
                task.as_ref().and_then(|t| lx.socket_endpoints(t.addr, key.1)).unwrap_or((unknown, unknown));
            let party = match &task {
                Some(t) => {
                    let p = self.names.party(lx, t);
                    Party {
                        pid: p.pid,
                        tid: p.tid,
                        package: p.package().map(str::to_string),
                        process: p.process,
                        library: LIBRARY.into(),
                    }
                }
                None => Party { library: LIBRARY.into(), ..Party::default() },
            };
            self.open.insert(
                key,
                Conn {
                    ttbr0: key.0,
                    fd: key.1,
                    client,
                    server,
                    party,
                    session: Tls13Session::new(),
                    searches: 0,
                    searched: (0, 0),
                    bytes: (0, 0),
                    clock: (clock, clock),
                    fresh: false,
                    gave_up: None,
                    cut: false,
                    searching: None,
                    ended: false,
                },
            );
        }
        let limit = self.limits.searches_per_connection;
        let Some(c) = self.open.get_mut(&key) else { return };
        c.cut |= cut;
        c.clock.1 = clock;
        if out {
            c.bytes.0 += data.len() as u64;
        } else {
            c.bytes.1 += data.len() as u64;
        }
        if c.session.push(out, clock / 100, data) > 0 && c.session.wants_secrets() {
            c.fresh = true;
            if c.searching.is_none() && c.searches < limit && !self.queue.contains(&key) {
                self.queue.push_back(key);
            }
        }
    }

    /// Advances the memory search by about `budget` bytes. True if work
    /// remains (call again, before or after the next events).
    pub fn work<M: PhysMem + ?Sized>(&mut self, lx: &Linux<'_, M>, budget: u64) -> bool {
        let mut left = budget;
        while left > 0 {
            if self.job.is_none() && !self.start(lx) {
                return false;
            }
            let Some(job) = self.job.as_mut() else { return false };
            let (Some(space), Some(&(start, end, aligned))) =
                (lx.user_space(job.mm), job.regions.get(job.at.0))
            else {
                self.finish(false);
                continue;
            };
            let from = start + job.at.1;
            // Whole pages, so every piece starts at a multiple of 8.
            let want = left.max(4096).next_multiple_of(4096);
            let len = (end - from).min(PIECE).min(want);
            if len == 0 || job.read >= job.total {
                self.finish(false);
                continue;
            }
            let mut buf = std::mem::take(&mut job.tail);
            let skip = buf.len();
            buf.resize(skip + len as usize, 0);
            let mut mapped = 0u64;
            for (i, page) in buf[skip..].chunks_mut(4096).enumerate() {
                // A page not mapped (reserved, never touched) stays zero and
                // does not count against the search's limit.
                if space.read(lx.mem, from + 4096 * i as u64, page) {
                    mapped += page.len() as u64;
                }
            }
            job.read += mapped;
            job.at.1 += len;
            left = left.saturating_sub(len);
            if start + job.at.1 >= end {
                job.at = (job.at.0 + 1, 0);
            } else {
                job.tail = buf[buf.len().saturating_sub(OVERLAP)..].to_vec();
            }
            let (key, read, total, ended) = (job.key, job.read, job.total, job.at.0 >= job.regions.len());
            let mut st = SearchStats::default();
            let mut satisfied = false;
            if let Some(c) = self.conn_mut(key) {
                // `buf` starts at a multiple of 8 in memory: aligned offsets
                // in it are aligned addresses.
                c.session.search_offsets(&buf, &mut st, aligned);
                c.searching = Some((read, total));
                c.searched.0 += st.candidates;
                c.searched.1 += mapped;
                satisfied = !c.session.wants_secrets();
            }
            self.totals.bytes += mapped;
            self.totals.candidates += st.candidates;
            self.totals.found += u64::from(st.found);
            let tried = self.job.as_mut().map_or(0, |j| {
                j.candidates += st.candidates;
                j.candidates
            });
            if satisfied {
                self.finish(true);
            } else if read >= total || ended || tried >= self.limits.candidates_per_search {
                self.finish(false);
            }
        }
        self.busy()
    }

    /// Starts the next queued search.
    fn start<M: PhysMem + ?Sized>(&mut self, lx: &Linux<'_, M>) -> bool {
        loop {
            // Apps first (a process with a package: uid >= 10000); the
            // system's own connections only when no app waits.
            let app = self.queue.iter().position(|k| {
                self.open
                    .get(k)
                    .or_else(|| self.closed.iter().rev().find(|c| (c.ttbr0, c.fd) == *k))
                    .is_some_and(|c| c.party.package.is_some())
            });
            let Some(key) = (match app {
                Some(i) => self.queue.remove(i),
                None => self.queue.pop_front(),
            }) else {
                break;
            };
            let limit = self.limits.bytes_per_search;
            let Some(task) = self.process(lx, key.0) else {
                if let Some(c) = self.conn_mut(key) {
                    c.ended = true;
                }
                continue;
            };
            let mut vmas: Vec<(u8, Vma)> =
                lx.vmas(task.mm).into_iter().filter_map(|v| Some((rank(&v)?, v))).collect();
            vmas.sort_by_key(|(r, v)| (*r, v.start));
            let regions: Vec<(u64, u64, bool)> = vmas
                .iter()
                .map(|(_, v)| (v.start, v.end, true))
                .chain(vmas.iter().filter(|(r, _)| *r <= 1).map(|(_, v)| (v.start, v.end, false)))
                .collect();
            let total = regions.iter().map(|(a, b, _)| b - a).sum::<u64>().min(limit);
            let Some(c) = self.conn_mut(key) else { continue };
            if !c.session.wants_secrets() {
                continue;
            }
            c.searches += 1;
            c.fresh = false;
            c.gave_up = None;
            c.searching = Some((0, total));
            self.totals.searches += 1;
            self.job = Some(Job {
                key,
                mm: task.mm,
                regions,
                candidates: 0,
                at: (0, 0),
                read: 0,
                total,
                tail: Vec::new(),
            });
            return true;
        }
        false
    }

    fn finish(&mut self, found: bool) {
        let Some(job) = self.job.take() else { return };
        let limit = self.limits.searches_per_connection;
        if !found {
            self.totals.gave_up += 1;
        }
        let mut again = false;
        if let Some(c) = self.conn_mut(job.key) {
            c.searching = None;
            if !found {
                c.gave_up = Some(job.read);
            }
            // Records it still cannot open arrived during the search.
            again = c.fresh && c.session.wants_secrets() && c.searches < limit;
        }
        if again && !self.queue.contains(&job.key) {
            self.queue.push_back(job.key);
        }
    }

    /// The search in progress: (client, server, bytes read, bytes to read).
    pub fn searching(&self) -> Option<(SocketAddrV4, SocketAddrV4, u64, u64)> {
        let job = self.job.as_ref()?;
        let c = self
            .open
            .get(&job.key)
            .or_else(|| self.closed.iter().rev().find(|c| (c.ttbr0, c.fd) == job.key))?;
        Some((c.client, c.server, job.read, job.total))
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
