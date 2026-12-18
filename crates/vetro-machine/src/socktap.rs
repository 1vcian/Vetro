//! The socket tap (ADR 0092): the bytes the guest's processes move through
//! TLS sockets, taken on every core at the syscall's return, for
//! [`crate::tls_secrets::TlsSecretTracer`].
//!
//! - **Off by default.** Off, each interpreter step pays one test of a
//!   plain `bool` the core already holds; nothing else runs.
//! - **On**, a core that executes an SVC from EL0 for `read`/`write`,
//!   `readv`/`writev`, `recvfrom`/`sendto`, `recvmsg`/`sendmsg`, `close`,
//!   `exit_group` or `execve` remembers it (by the thread's kernel stack,
//!   SP_EL1, as [`crate::hooks`] does); at the thread's return to EL0 it
//!   copies the bytes moved from the process's memory. Only for a socket the
//!   tap already follows (one whose first bytes out were a TLS ClientHello),
//!   or for a write that starts with one. SVC and ERET always run in the
//!   interpreter (the system JIT ends its blocks before an SVC and does not
//!   translate ERET), so the JIT needs no change.
//! - It never writes into the guest: execution is the same with it on or
//!   off (the same instructions, the same state), so a recording made with
//!   it on replays without it.
//! - With the cores in parallel (ADR 0042) every core feeds the same queue;
//!   events carry the shared clock, and the machine's Worker takes them
//!   between two quanta ([`crate::Machine::socket_tap_take`]).

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use vetro_analysis::introspect::PhysMem;
use vetro_analysis::introspect::mem::{Space, ttbr_base};
use vetro_cpu::Cpu;
use vetro_cpu::sys::{ExceptionKind, SysEvent, ec};

use crate::board::Ram;

pub const SYS_CLOSE: u64 = 57;
pub const SYS_READ: u64 = 63;
pub const SYS_WRITE: u64 = 64;
pub const SYS_READV: u64 = 65;
pub const SYS_WRITEV: u64 = 66;
pub const SYS_EXIT_GROUP: u64 = 94;
pub const SYS_SENDTO: u64 = 206;
pub const SYS_RECVFROM: u64 = 207;
pub const SYS_SENDMSG: u64 = 211;
pub const SYS_RECVMSG: u64 = 212;
pub const SYS_EXECVE: u64 = 221;
const MSG_PEEK: u64 = 2;

/// Bytes taken from one syscall at most (a TLS record is at most ~16 KiB;
/// a read of more is cut and the connection says so).
pub const MAX_IO: usize = 1 << 20;
/// Events kept between two takes at most (beyond, counted and dropped).
pub const MAX_QUEUED_BYTES: u64 = 64 << 20;

fn is_out(nr: u64) -> bool {
    matches!(nr, SYS_WRITE | SYS_SENDTO | SYS_WRITEV | SYS_SENDMSG)
}

fn is_io(nr: u64) -> bool {
    is_out(nr) || matches!(nr, SYS_READ | SYS_RECVFROM | SYS_READV | SYS_RECVMSG)
}

/// What the tap saw.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TapEvent {
    /// Bytes through a followed socket (or a ClientHello written to a new one).
    Io {
        /// The machine's clock when the syscall returned.
        clock: u64,
        /// BADDR of TTBR0 (the process's address space).
        ttbr0: u64,
        /// TPIDR_EL1 of the core (to find the thread from outside).
        tpidr_el1: u64,
        fd: u32,
        /// From the process (`write`...) or to it (`read`...).
        out: bool,
        data: Vec<u8>,
        /// The syscall moved more than [`MAX_IO`]: `data` is cut.
        cut: bool,
    },
    /// `close(fd)` of a followed socket.
    Close { clock: u64, ttbr0: u64, fd: u32 },
    /// `exit_group` or `execve`: the address space ends.
    Exit { clock: u64, ttbr0: u64 },
}

/// The tap's shared state (one per machine, every core feeds it).
#[derive(Default)]
pub struct SockTap {
    on: AtomicBool,
    events: Mutex<Vec<TapEvent>>,
    queued: AtomicU64,
    dropped: AtomicU64,
    /// Sockets followed: (ttbr0, fd).
    followed: Mutex<BTreeSet<(u64, u32)>>,
    /// Syscalls in flight by SP_EL1 (the thread's kernel stack): shared by
    /// the cores, because a thread that sleeps in `read` may return to EL0
    /// on another core.
    pending: Mutex<BTreeMap<u64, Entered>>,
}

impl SockTap {
    pub fn on(&self) -> bool {
        self.on.load(Ordering::Relaxed)
    }

    pub fn set(&self, on: bool) {
        self.on.store(on, Ordering::SeqCst);
        if !on {
            self.followed.lock().unwrap_or_else(|e| e.into_inner()).clear();
            self.pending.lock().unwrap_or_else(|e| e.into_inner()).clear();
            self.take();
        }
    }

    /// The events since the last take, in the order they were queued.
    pub fn take(&self) -> Vec<TapEvent> {
        self.queued.store(0, Ordering::Relaxed);
        std::mem::take(&mut *self.events.lock().unwrap_or_else(|e| e.into_inner()))
    }

    /// Events dropped because the queue was full.
    pub fn dropped(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }

    fn push(&self, e: TapEvent, bytes: usize) {
        if self.queued.fetch_add(bytes as u64, Ordering::Relaxed) > MAX_QUEUED_BYTES {
            self.dropped.fetch_add(1, Ordering::Relaxed);
            return;
        }
        self.events.lock().unwrap_or_else(|e| e.into_inner()).push(e);
    }

    fn followed(&self, key: (u64, u32)) -> bool {
        self.followed.lock().unwrap_or_else(|e| e.into_inner()).contains(&key)
    }
}

/// Physical RAM as `vetro-analysis` reads it.
struct RamMem<'a>(&'a Ram);

impl PhysMem for RamMem<'_> {
    fn read_phys(&self, pa: u64, buf: &mut [u8]) -> bool {
        self.0.read(pa, buf)
    }
}

/// A syscall entered and not yet returned.
#[derive(Clone, Copy, Debug)]
struct Entered {
    nr: u64,
    args: [u64; 6],
}

fn sp_el1(cpu: &Cpu) -> u64 {
    if cpu.sys.el == 1 && cpu.sys.spsel { cpu.sp } else { cpu.sys.sp_el[1] }
}

fn space(cpu: &Cpu) -> Space {
    Space { tcr: cpu.sys.tcr_el1, ttbr0: cpu.sys.ttbr0_el1, ttbr1: cpu.sys.ttbr1_el1 }
}

/// The bytes an `iovec` array points to, up to `total`.
fn gather(sp: &Space, mem: &RamMem<'_>, iov: u64, count: u64, total: usize) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(total);
    for i in 0..count.min(1024) {
        if out.len() >= total {
            break;
        }
        let base = sp.u64(mem, iov + 16 * i)?;
        let len = sp.u64(mem, iov + 16 * i + 8)? as usize;
        let take = len.min(total - out.len());
        let at = out.len();
        out.resize(at + take, 0);
        if !sp.read(mem, base, &mut out[at..]) {
            return None;
        }
    }
    Some(out)
}

fn moved(sp: &Space, mem: &RamMem<'_>, nr: u64, args: &[u64; 6], n: usize) -> Option<Vec<u8>> {
    match nr {
        SYS_WRITE | SYS_SENDTO | SYS_READ | SYS_RECVFROM => {
            let mut b = vec![0u8; n];
            sp.read(mem, args[1], &mut b).then_some(b)
        }
        SYS_WRITEV | SYS_READV => gather(sp, mem, args[1], args[2], n),
        SYS_SENDMSG | SYS_RECVMSG => {
            let iov = sp.u64(mem, args[1] + 16)?;
            let count = sp.u64(mem, args[1] + 24)?;
            gather(sp, mem, iov, count, n)
        }
        _ => None,
    }
}

/// A TLS ClientHello record at the start of a stream.
pub fn client_hello(data: &[u8]) -> bool {
    data.len() >= 6 && data[0] == 22 && data[1] == 3 && data[5] == 1
}

impl SockTap {
    /// After an interpreter step that changed the exception level (the
    /// caller checks that, and that the tap is on): an SVC from EL0, or a
    /// return to EL0.
    pub(crate) fn after(&self, old_el: u8, ev: &SysEvent, cpu: &Cpu, ram: &Ram, clock: u64) {
        let tap = self;
        let svc = matches!(ev, SysEvent::Exception { kind: ExceptionKind::Sync, esr, from_el: 0 }
            if esr >> 26 == ec::SVC);
        if svc {
            let nr = cpu.x[8];
            let args = [cpu.x[0], cpu.x[1], cpu.x[2], cpu.x[3], cpu.x[4], cpu.x[5]];
            let ttbr0 = ttbr_base(cpu.sys.ttbr0_el1);
            match nr {
                SYS_CLOSE => {
                    let key = (ttbr0, args[0] as u32);
                    let mut f = tap.followed.lock().unwrap_or_else(|e| e.into_inner());
                    if f.remove(&key) {
                        drop(f);
                        tap.push(TapEvent::Close { clock, ttbr0, fd: key.1 }, 0);
                    }
                }
                SYS_EXIT_GROUP | SYS_EXECVE => {
                    let mut f = tap.followed.lock().unwrap_or_else(|e| e.into_inner());
                    let had = f.iter().any(|k| k.0 == ttbr0);
                    f.retain(|k| k.0 != ttbr0);
                    drop(f);
                    if had {
                        tap.push(TapEvent::Exit { clock, ttbr0 }, 0);
                    }
                }
                // `recv(..., MSG_PEEK)` leaves the bytes in the socket: the
                // next read returns them again (Chromium peeks one byte to
                // check that an idle socket is still open).
                SYS_RECVFROM if args[3] & MSG_PEEK != 0 => {}
                SYS_RECVMSG if args[2] & MSG_PEEK != 0 => {}
                _ if is_io(nr) => {
                    let mut p = tap.pending.lock().unwrap_or_else(|e| e.into_inner());
                    // Threads that died inside a syscall: never more than a few.
                    if p.len() > 4096 {
                        p.clear();
                    }
                    p.insert(sp_el1(cpu), Entered { nr, args });
                }
                _ => {}
            }
            return;
        }
        if old_el != 1 || cpu.sys.el != 0 {
            return;
        }
        let Some(e) = tap.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&sp_el1(cpu)) else {
            return;
        };
        let ret = cpu.x[0] as i64;
        if ret <= 0 {
            return;
        }
        let ttbr0 = ttbr_base(cpu.sys.ttbr0_el1);
        let fd = e.args[0] as u32;
        let key = (ttbr0, fd);
        let out = is_out(e.nr);
        let followed = tap.followed(key);
        if !followed && !out {
            return;
        }
        let (sp, mem) = (space(cpu), RamMem(ram));
        if !followed {
            match moved(&sp, &mem, e.nr, &e.args, (ret as usize).min(6)) {
                Some(head) if client_hello(&head) => {
                    tap.followed.lock().unwrap_or_else(|e| e.into_inner()).insert(key);
                }
                _ => return,
            }
        }
        let n = (ret as usize).min(MAX_IO);
        let Some(data) = moved(&sp, &mem, e.nr, &e.args, n) else { return };
        let len = data.len();
        let ev = TapEvent::Io {
            clock,
            ttbr0,
            tpidr_el1: cpu.sys.tpidr_el1,
            fd,
            out,
            data,
            cut: ret as usize > MAX_IO,
        };
        tap.push(ev, len);
    }
}
