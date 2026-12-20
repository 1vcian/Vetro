//! Snapshot of the whole machine (M6, ADR 0015, `docs/specs/snapshot.md`).
//!
//! The file is the `vetro_snapshot` header (magic, format version,
//! configuration hash, checksum) followed by these sections, always in
//! this order:
//!
//! | Section | Content |
//! |---|---|
//! | `MACH` | clock (instructions), cached deadlines, pending WFI, CNTPCT and board line state |
//! | `CPU ` | general registers, SIMD/FP, PSTATE, system registers, exclusive monitor (of the running core) |
//! | `SMP ` | only with several cores (ADR 0042): running core, end of its turn, power state and registers of the others |
//! | `MMU ` | translation registers and TLB entries |
//! | `PLAT` | timer, GIC, PL011, PL031, PL061 and the 32 virtio slots (transport, queues, device, backend) |
//! | `RAM ` | the RAM in pages, zero pages omitted, the others compressed |
//!
//! Left out: the JIT (translated blocks are rebuilt, the result does not
//! change), caches that change nothing observable (recent MMU
//! translations, IRQ line level), external backends (display, disks from
//! a file or over HTTP), which the host reconnects before the restore.

use vetro_jit::Next;
use vetro_platform::map;
use vetro_snapshot::{Error, PullReader, Reader, Snapshot, Writer};

use super::{Devices, Machine, MachineConfig, Pointer};

/// The configuration content that the hash identifies.
fn config_bytes(m: &Machine, cpus: u32) -> Vec<u8> {
    let mut w = Writer::new();
    w.str("vetro-machine");
    let MachineConfig { ram_size, now_secs, seed, cpus: _ } = m.cfg;
    w.u64(ram_size);
    w.u64(now_secs);
    w.u64(seed);
    // One core: the bytes (and the hash) of the single-core machine, so its
    // snapshots stay valid.
    if cpus > 1 {
        w.str("cpus");
        w.u32(cpus);
    }
    let Devices { gpu, keyboard, pointer, net, vsock_cid, snd } = &m.devices;
    // The nested configurations (EDID monitor, network, sinkhole) in their
    // `Debug` form: stable (sorted tables) and complete.
    w.opt(gpu.as_ref(), |w, g| w.str(&format!("{g:?}")));
    w.bool(*keyboard);
    w.opt(*pointer, |w, p| {
        w.u8(match p {
            Pointer::Tablet => 0,
            Pointer::Multitouch => 1,
        })
    });
    w.opt(net.as_ref(), |w, n| w.str(&format!("{n:?}")));
    w.opt(*vsock_cid, Writer::u64);
    // Sound device is reflected in the virtio slot occupancy below; keep
    // config_bytes identical when `snd == false` so existing snapshots match.
    let _ = snd;
    // Every virtio slot: type, offered features, queues. Also covers the
    // devices attached by the host after construction (disks); the disk
    // content is checked by the device itself.
    let b = m.board.borrow();
    for k in 0..map::VIRTIO_SLOTS as u32 {
        let t = b.virt.virtio(k).expect("32 slots");
        match t.device() {
            None => w.u32(0),
            Some(d) => {
                w.u32(d.device_id());
                w.u64(t.offered_features());
                w.seq(d.queue_max_sizes(), |w, &n| w.u16(n));
            }
        }
    }
    w.into_bytes()
}

impl crate::board::RamSource for PullReader<'_> {
    fn take(&mut self, n: usize) -> Result<&[u8], Error> {
        self.raw(n)
    }
}

use vetro_snapshot::Hash64;

impl Machine {
    /// Configuration hash: RAM, initial time, seed, devices and virtio slot
    /// occupancy. A snapshot applies only to a machine with the same
    /// hash.
    pub fn config_hash(&self) -> u64 {
        vetro_snapshot::hash64(&config_bytes(self, self.cfg.cpus))
    }

    /// The configuration hash this machine would have with `cpus` cores and
    /// everything else the same (ADR 0074): how the page finds a
    /// visitor's phone saved with another core count before the Android
    /// machine got a fixed one.
    pub fn config_hash_for_cpus(&self, cpus: u32) -> u64 {
        vetro_snapshot::hash64(&config_bytes(self, cpus.max(1)))
    }

    /// Saves the complete machine state (see the module). Changes
    /// nothing: it can be called between any two [`Machine::run`], and two
    /// saves at the same point give the same bytes.
    pub fn save(&self) -> Vec<u8> {
        self.save_with(vetro_snapshot::Level::Fast)
    }

    /// [`Machine::save`] with the large data compressed at `level` (ADR 0031):
    /// [`Level::Small`](vetro_snapshot::Level::Small) for snapshots that are
    /// downloaded. Restoring accepts either.
    pub fn save_with(&self, level: vetro_snapshot::Level) -> Vec<u8> {
        let ram = self.board.borrow().ram.size() as usize;
        let mut w = Writer::with_capacity((1 << 20) + ram / 32);
        w.set_level(level);
        // The file is written in place: first the room for the header, filled
        // in at the end.
        w.raw(&[0; vetro_snapshot::HEADER_LEN]);
        self.save_head(&mut w);
        let b = self.board.borrow();
        w.section(b"RAM ", |w| w.put(&*b.ram));
        drop(b);
        let mut file = w.into_bytes();
        let (head, payload) = file.split_at_mut(vetro_snapshot::HEADER_LEN);
        head.copy_from_slice(&self.file_header(payload.len() as u64, vetro_snapshot::hash64(payload)));
        file
    }

    /// The same file as [`Machine::save`] without holding it in memory: the
    /// content (everything but the header) goes to `sink` in chunks, in order,
    /// and the header (to be written at the start, [`vetro_snapshot::HEADER_LEN`]
    /// bytes) is the result. Besides the chunks, only the part before the RAM
    /// is in memory (devices and disk copy-on-write: `reserve` is its expected
    /// size, so the buffer does not double while growing). The RAM is
    /// compressed twice: the first time to learn the length, which enters the
    /// hash before everything else. With Android in the browser a snapshot held
    /// whole does not fit in wasm32 memory (ADR 0028).
    pub fn save_stream(
        &self,
        reserve: usize,
        sink: &mut dyn FnMut(&[u8]),
    ) -> [u8; vetro_snapshot::HEADER_LEN] {
        self.save_stream_with(vetro_snapshot::Level::Fast, reserve, sink)
    }

    /// [`Machine::save_stream`] at `level` (see [`Machine::save_with`]).
    pub fn save_stream_with(
        &self,
        level: vetro_snapshot::Level,
        reserve: usize,
        sink: &mut dyn FnMut(&[u8]),
    ) -> [u8; vetro_snapshot::HEADER_LEN] {
        let _ = reserve;
        // The part before the RAM in two passes (ADR 0088 step 2): counted,
        // then streamed with the counted section lengths, so it is never held
        // whole (after a large install it is most of a GiB: the disks'
        // written clusters and the GPU's contents). The same bytes as one
        // buffered pass; the machine does not change in between.
        let (head_len, lens) = Writer::count(level, |w| self.save_head(w));
        // The RAM without the board's lock (`file_header` takes it).
        let ram = self.board.ram();
        let mut ram_len = 0u64;
        ram.save_chunks(level, &mut |c| ram_len += c.len() as u64);
        let total = head_len + 12 + ram_len;
        let mut h = Hash64::new(total);
        let sent = Writer::stream(
            level,
            lens,
            &mut |c| {
                h.update(c);
                sink(c);
            },
            |w| self.save_head(w),
        );
        assert_eq!(sent, head_len, "the part before the RAM changed between its two passes");
        let mut sec = [0u8; 12];
        sec[..4].copy_from_slice(b"RAM ");
        sec[4..].copy_from_slice(&ram_len.to_le_bytes());
        h.update(&sec);
        sink(&sec);
        let mut again = 0u64;
        ram.save_chunks(level, &mut |c| {
            again += c.len() as u64;
            h.update(c);
            sink(c);
        });
        assert_eq!(again, ram_len, "RAM changed while saving");
        self.file_header(total, h.finish())
    }

    /// Starts a deferred save (ADR 0046) of the state at this instant: the
    /// sections before the RAM copied as they are (large data uncompressed,
    /// [`Writer::deferred`]), and a write trap over the RAM, so that every page
    /// is given later as it is now while the guest goes on. The plan and the
    /// bytes [`DeferredSave::pump`] gives make, through
    /// [`vetro_snapshot::deferred::Assembler`] (another thread), the same file
    /// as [`Machine::save`] at this instant. `reserve`: expected bytes before
    /// the RAM. Refused while the cores run in parallel (their software TLBs
    /// may write pages directly: stop them first, they can start again right
    /// after). Another deferred save in progress is replaced (and becomes
    /// void).
    pub fn save_deferred(&mut self, reserve: usize) -> Result<DeferredSave, &'static str> {
        self.save_deferred_with(reserve, false)
    }

    /// [`Machine::save_deferred`] whose writer shares what devices give it
    /// as shared (the disks' written clusters, ADR 0107) instead of copying
    /// it: the save holds a reference until it has given those bytes, and a
    /// write to them meanwhile copies them first. The same file.
    pub fn save_deferred_sharing(&mut self, reserve: usize) -> Result<DeferredSave, &'static str> {
        self.save_deferred_with(reserve, true)
    }

    fn save_deferred_with(&mut self, reserve: usize, share: bool) -> Result<DeferredSave, &'static str> {
        if self.is_parallel() {
            return Err("the cores run in parallel: stop them before starting a deferred save");
        }
        let n = reserve.max(1 << 20);
        let mut w = if share { Writer::deferred_sharing(n) } else { Writer::deferred(n) };
        self.save_head(&mut w);
        let ram = self.board.ram_arc().clone();
        let len = ram.size();
        w.external_section(b"RAM ", len);
        let (plan, head) = w.into_plan_raw(self.config_hash(), len);
        let epoch = ram.trap_arm();
        // From now on no direct writes: pages still to copy are not given to
        // the software TLB for writing, and those it holds are forgotten.
        if let Some(j) = self.jit.as_mut() {
            j.flush_writes();
        }
        Ok(DeferredSave { ram, plan, head, page: 0, epoch, done: false })
    }

    /// The file header: magic, version, configuration, length and content
    /// hash.
    fn file_header(&self, len: u64, hash: u64) -> [u8; vetro_snapshot::HEADER_LEN] {
        let mut head = [0u8; vetro_snapshot::HEADER_LEN];
        head.copy_from_slice(
            &vetro_snapshot::encode_file(self.config_hash(), &[])[..vetro_snapshot::HEADER_LEN],
        );
        head[20..28].copy_from_slice(&len.to_le_bytes());
        head[28..36].copy_from_slice(&hash.to_le_bytes());
        head
    }

    /// The sections before the RAM.
    fn save_head(&self, w: &mut Writer) {
        w.section(b"MACH", |w| {
            w.u64(self.steps);
            w.opt_u64(self.timer_deadline);
            w.opt_u64(self.net_deadline);
            w.bool(self.wfi_pending);
            let b = self.board.borrow();
            w.u64(b.cntpct);
            w.bool(b.irq_dirty);
            w.bool(b.virtio_dirty);
            w.bool(b.host_wait);
        });
        // The guest CPU speed and its clock bias (ADR 0051): only when they
        // are not the default, so every snapshot of a machine at speed 1 is
        // the file it always was, and snapshots made before read as speed 1.
        if self.speed != 1 || self.bias != 0 {
            w.section(b"CLK ", |w| {
                w.u64(self.speed);
                w.u64(self.bias as u64);
            });
        }
        // The cores guest time is shared by (ADR 0074): only when
        // some are off (CPU hotplug), so every other snapshot is the file it
        // always was, and snapshots made before read as all cores.
        if self.tcores != self.ncpu {
            w.section(b"TCOR", |w| w.u64(self.tcores));
        }
        w.section(b"CPU ", |w| w.put(&self.cpu));
        if let Some(s) = &self.smp {
            w.section(b"SMP ", |w| s.save(w));
        }
        w.section(b"MMU ", |w| w.put(&self.mmu));
        let b = self.board.borrow();
        w.section(b"PLAT", |w| w.put(&b.virt));
    }

    /// Brings the machine to the state in `bytes` (from [`Machine::save`]).
    ///
    /// The machine must be configured like the saved one (same
    /// [`MachineConfig`], same [`Devices`], same devices attached
    /// afterwards, with their external backends already connected): otherwise
    /// [`Error::Config`]. A snapshot of another format version gives
    /// [`Error::Version`]. The JIT, if active, stays: the blocks translated
    /// from the previous RAM are discarded on their own. After an error that
    /// is not a header error (magic, version, configuration, checksum)
    /// the machine state is undefined: it must be discarded.
    pub fn load_state(&mut self, bytes: &[u8]) -> Result<(), Error> {
        let (header, payload) = vetro_snapshot::decode_file(bytes)?;
        let expected = self.config_hash();
        if header.config_hash != expected {
            return Err(Error::Config { found: header.config_hash, expected });
        }
        let mut r = Reader::new(payload);
        self.load_head(&mut r)?;
        {
            let b = self.board.borrow_mut();
            let mut s = r.section(b"RAM ")?;
            b.ram.restore_from(&mut s)?;
            s.finish()?;
        }
        r.finish()?;
        self.interp = Next::Jit;
        Ok(())
    }

    /// The sections before the RAM.
    fn load_head(&mut self, r: &mut Reader<'_>) -> Result<(), Error> {
        self.load_before_plat(r)?;
        {
            let mut b = self.board.borrow_mut();
            let mut s = r.section(b"PLAT")?;
            b.virt.restore(&mut s)?;
            s.finish()?;
        }
        self.refresh_snd_deadline();
        Ok(())
    }

    /// The sections before `PLAT` (all small: clock, cores, MMU).
    fn load_before_plat(&mut self, r: &mut Reader<'_>) -> Result<(), Error> {
        // Another state: the hot starts kept for the previous one are not its own.
        self.hot_carry.clear();
        self.hot_seed.clear();
        let mut s = r.section(b"MACH")?;
        self.steps = s.u64()?;
        self.timer_deadline = s.opt_u64()?;
        self.net_deadline = s.opt_u64()?;
        self.wfi_pending = s.bool()?;
        {
            let mut b = self.board.borrow_mut();
            b.cntpct = s.u64()?;
            b.irq_dirty = s.bool()?;
            b.virtio_dirty = s.bool()?;
            b.host_wait = s.bool()?;
            b.lines_changed();
        }
        s.finish()?;
        (self.speed, self.bias) = (1, 0);
        if r.peek_tag() == Some(*b"CLK ") {
            let mut s = r.section(b"CLK ")?;
            let speed = s.u64()?;
            if speed == 0 || speed > u64::from(super::MAX_SPEED) {
                return Err(vetro_snapshot::Error::invalid(format!("guest CPU speed {speed}")));
            }
            self.speed = speed;
            self.bias = s.u64()? as i64;
            s.finish()?;
        }
        self.tcores = self.ncpu;
        if r.peek_tag() == Some(*b"TCOR") {
            let mut s = r.section(b"TCOR")?;
            let k = s.u64()?;
            if k == 0 || k > self.ncpu {
                return Err(vetro_snapshot::Error::invalid(format!("guest time shared by {k} cores")));
            }
            self.tcores = k;
            s.finish()?;
        }
        let mut s = r.section(b"CPU ")?;
        self.cpu.restore(&mut s)?;
        s.finish()?;
        super::smp::system_core(&self.cpu)?;
        if let Some(smp) = self.smp.as_mut() {
            let mut s = r.section(b"SMP ")?;
            smp.restore(&mut s)?;
            s.finish()?;
            self.board.borrow_mut().virt.set_current_cpu(smp.cur);
        }
        let mut s = r.section(b"MMU ")?;
        self.mmu.restore(&mut s)?;
        s.finish()?;
        Ok(())
    }

    /// Like [`Machine::load_state`] without the whole file in memory (ADR
    /// 0028, ADR 0088 step 3): `head` is any prefix of the file (possibly
    /// empty), `pull` fills the given buffer with the next bytes of the file
    /// and returns how many (0 = end). Nothing of the file is held whole: the
    /// sections before `PLAT` (small) are materialised, `PLAT` is read through
    /// the devices' pulled restores (a disk's written clusters and the GPU's
    /// contents decompressed straight from a window of about 1 MiB), the RAM
    /// page by page. Magic, version and configuration are checked before the
    /// machine is touched (as in `load_state`); the checksum is verified while
    /// the file arrives, so a damaged file gives [`Error::Checksum`] with the
    /// machine already changed, to be discarded.
    pub fn load_state_stream(
        &mut self,
        head: &[u8],
        pull: &mut dyn FnMut(&mut [u8]) -> usize,
    ) -> Result<(), Error> {
        const H: usize = vetro_snapshot::HEADER_LEN;
        // The file: first `head`, then what `pull` gives.
        let mut at = 0;
        let mut src = |buf: &mut [u8]| -> usize {
            if at < head.len() {
                let k = buf.len().min(head.len() - at);
                buf[..k].copy_from_slice(&head[at..at + k]);
                at += k;
                k
            } else {
                pull(buf).min(buf.len())
            }
        };
        let mut header = [0u8; H];
        let mut got = 0;
        while got < H {
            let k = src(&mut header[got..]);
            if k == 0 {
                break;
            }
            got += k;
        }
        if got < 8 || header[..8] != vetro_snapshot::MAGIC {
            return Err(Error::BadMagic);
        }
        if got < H {
            return Err(Error::Truncated);
        }
        let mut r = Reader::new(&header[8..]);
        let version = r.u32()?;
        if version != vetro_snapshot::FORMAT_VERSION {
            return Err(Error::Version { found: version, expected: vetro_snapshot::FORMAT_VERSION });
        }
        let config_hash = r.u64()?;
        let total = r.u64()?;
        let sum = r.u64()?;
        let expected = self.config_hash();
        if config_hash != expected {
            return Err(Error::Config { found: config_hash, expected });
        }
        let mut pr = PullReader::new(&mut src, total, vetro_snapshot::pull::WINDOW);
        pr.hashing(Hash64::new(total));
        self.load_pulled(&mut pr)?;
        if pr.remaining() != 0 {
            return Err(Error::invalid("bytes after the RAM section"));
        }
        if pr.into_hash().expect("hashing").finish() != sum {
            return Err(Error::Checksum);
        }
        self.interp = Next::Jit;
        Ok(())
    }

    /// The sections of a pulled file (see [`Machine::load_state_stream`]).
    fn load_pulled(&mut self, pr: &mut PullReader<'_>) -> Result<(), Error> {
        // The sections before PLAT, gathered as they are in the file and read
        // by the code that reads them from a whole file.
        let mut before = Vec::new();
        loop {
            match pr.peek_tag()? {
                Some(t) if &t == b"PLAT" => break,
                Some(t) => {
                    let len = pr.section_header(&t)?;
                    before.extend_from_slice(&t);
                    before.extend_from_slice(&len.to_le_bytes());
                    before.extend_from_slice(&pr.take_vec(len)?);
                }
                None => return Err(Error::Truncated),
            }
        }
        let mut r = Reader::new(&before);
        self.load_before_plat(&mut r)?;
        r.finish()?;
        drop(before);
        {
            let mut b = self.board.borrow_mut();
            pr.section(b"PLAT", |pr, _| b.virt.restore_pulled(pr))?;
        }
        self.refresh_snd_deadline();
        let b = self.board.borrow_mut();
        pr.section(b"RAM ", |pr, _| b.ram.restore_from(pr))
    }

    /// Like [`Machine::load_state_stream`] without waiting for the RAM (ADR
    /// 0078): `head` is the snapshot up to and including the `RAM ` section's
    /// header, `index` its side file ([`vetro_snapshot::lazy::Index`]), `fetch`
    /// gives the bytes of one piece of the `RAM ` section (blocking; called by
    /// the core or device whose access needs it). The machine can run at once:
    /// every page arrives, checked against its SHA-256, before anything reads
    /// or writes it ([`crate::board::Ram::lazy_arm`]), so it runs exactly as
    /// after [`Machine::load_state_stream`] of the same file. Checking the
    /// file's own checksum is the host's job, once the whole file has arrived;
    /// here the head and the side file must belong to the same snapshot
    /// (magic, version, configuration, length and checksum fields compared).
    pub fn load_state_lazy(
        &mut self,
        head: &[u8],
        index: vetro_snapshot::lazy::Index,
        fetch: crate::board::LazyFetch,
    ) -> Result<(), Error> {
        const H: usize = vetro_snapshot::HEADER_LEN;
        if head.len() < 8 || head[..8] != vetro_snapshot::MAGIC {
            return Err(Error::BadMagic);
        }
        if head.len() < H + 12 {
            return Err(Error::Truncated);
        }
        let mut r = Reader::new(&head[8..H]);
        let version = r.u32()?;
        if version != vetro_snapshot::FORMAT_VERSION {
            return Err(Error::Version { found: version, expected: vetro_snapshot::FORMAT_VERSION });
        }
        let config_hash = r.u64()?;
        let expected = self.config_hash();
        if config_hash != expected {
            return Err(Error::Config { found: config_hash, expected });
        }
        if !vetro_snapshot::lazy::head_matches(&index, head) {
            return Err(Error::invalid("the side file is not this snapshot's"));
        }
        if index.data_len != self.board.ram().size() {
            return Err(Error::invalid("the side file's RAM is not this machine's"));
        }
        let mut r = Reader::new(&head[H..head.len() - 12]);
        self.load_head(&mut r)?;
        r.finish()?;
        self.board.ram().lazy_arm(index, fetch)?;
        self.interp = Next::Jit;
        Ok(())
    }

    /// A new machine in the state of `bytes`: like
    /// [`Machine::with_devices`] followed by [`Machine::load_state`]. For a
    /// machine with devices attached by the host (disks), build the
    /// machine, attach them, then call `load_state`.
    pub fn restore(cfg: &MachineConfig, devices: &Devices, bytes: &[u8]) -> Result<Machine, Error> {
        let mut m = Machine::with_devices(cfg, devices);
        m.load_state(bytes)?;
        Ok(m)
    }
}

/// A deferred save in progress ([`Machine::save_deferred`], ADR 0046).
pub struct DeferredSave {
    ram: std::sync::Arc<crate::board::Ram>,
    plan: vetro_snapshot::deferred::Plan,
    /// The part before the RAM (its bytes, and what a sharing save shares).
    head: vetro_snapshot::deferred::Raw,
    /// Next RAM page to give.
    page: usize,
    epoch: u64,
    done: bool,
}

impl DeferredSave {
    /// The plan for [`vetro_snapshot::deferred::Assembler`].
    pub fn plan(&self) -> &vetro_snapshot::deferred::Plan {
        &self.plan
    }

    /// Bytes of the raw stream given so far.
    pub fn given(&self) -> u64 {
        if self.head.given() < self.head.len() {
            self.head.given()
        } else {
            self.head.len() + (self.page as u64 * vetro_snapshot::BLOCK as u64).min(self.ram.size())
        }
    }

    /// Bytes of guest pages kept for this save (written by the guest before
    /// the save took them).
    pub fn kept_bytes(&self) -> usize {
        self.ram.trap_kept_bytes()
    }

    /// Appends to `out` the next bytes of the raw stream (about `max`, at
    /// least one page); true once everything has been given (the trap is
    /// off). An error if the machine was restored since the save started:
    /// the save is void.
    pub fn pump(&mut self, max: usize, out: &mut Vec<u8>) -> Result<bool, Error> {
        const PAGE: usize = vetro_snapshot::BLOCK;
        if self.done {
            return Ok(true);
        }
        let start = out.len();
        let head_done = |h: &vetro_snapshot::deferred::Raw| h.given() >= h.len();
        if !head_done(&self.head) {
            self.head.give(max, out);
        }
        let room = max.saturating_sub(out.len() - start);
        if head_done(&self.head) && (room > 0 || out.len() == start) {
            let pages = self.ram.pages();
            let to = (self.page + (room / PAGE).max(1)).min(pages);
            self.ram
                .trap_take(self.epoch, self.page, to, out)
                .ok_or_else(|| Error::invalid("deferred save: the machine was restored meanwhile"))?;
            self.page = to;
            if to == pages {
                self.done = true;
                self.ram.trap_disarm();
            }
        }
        Ok(self.done)
    }
}

impl Drop for DeferredSave {
    /// An unfinished save stops trapping writes (unless a restore already
    /// voided it, or another save took its place).
    fn drop(&mut self) {
        if !self.done && self.ram.trap_epoch() == self.epoch {
            self.ram.trap_disarm();
        }
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::super::Stop;
    use super::super::tests::{DATA, Gate, USED, blk_machine};
    use super::*;
    use vetro_platform::virtio::VirtioBlk;

    pub(in crate::machine) const R: u64 = map::RAM_BASE;

    /// Bare-metal probe (encodings from `tools/a64asm.sh`): vectors, GICv3,
    /// virtual timer every 2000 ticks with an interrupt that writes `.` to the
    /// UART and accumulates in memory a sum of the interrupted points (ELR, x2:
    /// one instruction more or less changes it forever), a loop that
    /// increments a word with LDXR/STXR (the exclusive monitor is often armed) and every 4096
    /// iterations an SVC (which writes `s`) and a WFI (which jumps to the timer deadline).
    pub(in crate::machine) const MAIN: [u32; 35] = [
        0xd2a80000, // mov x0, #0x40000000
        0x91200001, // add x1, x0, #0x800
        0xd518c001, // msr VBAR_EL1, x1
        0xd2a10143, // mov x3, #0x80a0000
        0xb900147f, // str wzr, [x3, #0x14]
        0xd2a10004, // mov x4, #0x8000000
        0x52800045, // mov w5, #0x2
        0xb9000085, // str w5, [x4]
        0x91404066, // add x6, x3, #0x10, lsl #12
        0x12800005, // mov w5, #-0x1
        0xb90080c5, // str w5, [x6, #0x80]
        0x52a10005, // mov w5, #0x8000000
        0xb90100c5, // str w5, [x6, #0x100]
        0xd2801e05, // mov x5, #0xf0
        0xd5184605, // msr ICC_PMR_EL1, x5
        0xd2800025, // mov x5, #0x1
        0xd518cce5, // msr ICC_IGRPEN1_EL1, x5
        0xd280fa05, // mov x5, #0x7d0
        0xd51be305, // msr CNTV_TVAL_EL0, x5
        0xd2800025, // mov x5, #0x1
        0xd51be325, // msr CNTV_CTL_EL0, x5
        0xd50342ff, // msr DAIFClr, #0x2
        0xd2a12009, // mov x9, #0x9000000
        0x9140100a, // add x10, x0, #0x4, lsl #12
        0xd2800002, // mov x2, #0x0
        0x91000442, // loop: add x2, x2, #0x1
        0xc85f7d4b, // retry: ldxr x11, [x10]
        0x9100056b, // add x11, x11, #0x1
        0xc80c7d4b, // stxr w12, x11, [x10]
        0x35ffffac, // cbnz w12, retry
        0xf2402c5f, // tst x2, #0xfff
        0x54ffff41, // b.ne loop
        0xd4000001, // svc #0
        0xd503207f, // wfi
        0x17fffff7, // b loop
    ];
    /// Synchronous exception at EL1 with SP_EL1 (VBAR + 0x200): the SVC.
    pub(in crate::machine) const SVC: [u32; 4] = [
        0x52800e6d, // mov w13, #0x73
        0xb900012d, // str w13, [x9]
        0x91000694, // add x20, x20, #0x1
        0xd69f03e0, // eret
    ];
    /// IRQ at EL1 with SP_EL1 (VBAR + 0x280): the timer.
    pub(in crate::machine) const IRQ: [u32; 12] = [
        0xd538cc0e, // mrs x14, ICC_IAR1_EL1
        0xd280fa0f, // mov x15, #0x7d0
        0xd51be30f, // msr CNTV_TVAL_EL0, x15
        0x528005cd, // mov w13, #0x2e
        0xb900012d, // str w13, [x9]
        0xf9400550, // ldr x16, [x10, #0x8]
        0xd5384031, // mrs x17, ELR_EL1
        0xcad01e30, // eor x16, x17, x16, ror #7
        0x8b020210, // add x16, x16, x2
        0xf9000550, // str x16, [x10, #0x8]
        0xd518cc2e, // msr ICC_EOIR1_EL1, x14
        0xd69f03e0, // eret
    ];
    pub(in crate::machine) const IRQ_AT: u64 = R + 0x800 + 0x280;

    pub(in crate::machine) fn cfg() -> MachineConfig {
        MachineConfig { ram_size: 1 << 20, ..MachineConfig::default() }
    }

    fn probe() -> Machine {
        let mut m = Machine::with_devices(&cfg(), &Devices::none());
        {
            let b = m.board.borrow_mut();
            for (base, code) in [(R, &MAIN[..]), (R + 0xa00, &SVC[..]), (IRQ_AT, &IRQ[..])] {
                for (i, w) in code.iter().enumerate() {
                    assert!(b.ram.write(base + 4 * i as u64, &w.to_le_bytes()));
                }
            }
        }
        m.cpu.pc = R;
        m
    }

    /// Runs up to at least `end` instructions in quanta of `q`, accumulating
    /// the console.
    fn run_to(m: &mut Machine, end: u64, q: u64, out: &mut Vec<u8>) {
        while m.steps < end {
            let s = m.run(q.min(end - m.steps));
            out.extend(m.console_output());
            assert_eq!(s, Stop::Budget);
        }
    }

    /// Advances one instruction at a time until `pred` holds (at most `limit`).
    fn step_until(m: &mut Machine, out: &mut Vec<u8>, limit: u64, pred: impl Fn(&Machine) -> bool) {
        for _ in 0..limit {
            if pred(m) {
                return;
            }
            m.run(1);
            out.extend(m.console_output());
        }
        panic!("condition not reached");
    }

    const END: u64 = 300_000;

    /// The uninterrupted execution: console and final state.
    fn reference() -> (Vec<u8>, Vec<u8>, Machine) {
        let mut m = probe();
        let mut out = Vec::new();
        run_to(&mut m, END, 7_919, &mut out);
        let state = m.save();
        (out, state, m)
    }

    /// Saves in `m` (already advanced, with console `out`), restores into a
    /// new machine and continues up to `END`: same console, same
    /// instructions, same RAM and same state of everything (identical final
    /// snapshot) as the uninterrupted execution.
    fn check_cut(m: &Machine, mut out: Vec<u8>, reference: &(Vec<u8>, Vec<u8>, Machine), what: &str) {
        let snap = m.save();
        assert_eq!(snap, m.save(), "{what}: two saves at the same point give different bytes");
        let mut n = Machine::restore(&cfg(), &Devices::none(), &snap).unwrap();
        assert_eq!(n.save(), snap, "{what}: the restore does not reproduce the snapshot");
        out.extend(n.console_output());
        run_to(&mut n, END, 3_001, &mut out);
        let (ref_out, ref_state, ref_m) = reference;
        assert_eq!(n.steps, ref_m.steps, "{what}: instructions");
        assert_eq!(n.cpu, ref_m.cpu, "{what}: CPU");
        assert!(n.board.borrow().ram.same_bytes(&ref_m.board.borrow().ram), "{what}: RAM");
        assert!(out == *ref_out, "{what}: console");
        assert!(n.save() == *ref_state, "{what}: final state");
    }

    /// The M6 criterion on the bare-metal probe: interruptions at many points
    /// (even in the middle of an interrupt handler, with the exclusive monitor
    /// armed, with an active interrupt and IRQs masked, right after an
    /// SVC or a WFI) give the same execution.
    #[test]
    fn salva_e_ripristina_in_molti_punti() {
        let r = reference();
        let out = String::from_utf8_lossy(&r.0).into_owned();
        assert!(out.matches('.').count() > 50 && out.contains('s'), "the probe runs: {out:?}");

        let mut k = 0x9e37_79b9_7f4a_7c15u64;
        let mut cuts = vec![0, 1, 2, 25, 26, 27, 100];
        for _ in 0..12 {
            k = k.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            cuts.push(k % END);
        }
        cuts.sort();
        for &c in &cuts {
            let mut m = probe();
            let mut out = Vec::new();
            run_to(&mut m, c, 5_000, &mut out);
            check_cut(&m, out, &r, &format!("cut at {c}"));
        }

        // Edge cases found one instruction at a time.
        type Pred = fn(&Machine) -> bool;
        let cases: [(&str, u64, Pred); 5] = [
            ("exclusive monitor armed", 10_000, |m| m.cpu.monitor.is_some()),
            ("inside the interrupt handler", 20_000, |m| (IRQ_AT..IRQ_AT + 40).contains(&m.cpu.pc)),
            ("active interrupt with IRQs masked", 30_000, |m| {
                m.cpu.pc == IRQ_AT + 8 && m.board.borrow().virt.gic().irq_state(27).is_some_and(|s| s.2)
            }),
            ("right after the SVC", 40_000, |m| m.cpu.pc == R + 0xa00),
            ("after a WFI", 50_000, |m| m.cpu.pc == R + 4 * 34),
        ];
        for (what, from, pred) in cases {
            let mut m = probe();
            let mut out = Vec::new();
            run_to(&mut m, from, 5_000, &mut out);
            step_until(&mut m, &mut out, 20_000, pred);
            check_cut(&m, out, &r, what);
        }
    }

    /// The chunked save (`save_stream`, for the browser) gives the same file
    /// as `save`: header plus the chunks in the given order, also with dirty
    /// RAM beyond one chunk's MiB and with chunks that split the hash words.
    #[test]
    fn salvataggio_a_pezzi_uguale_al_file() {
        let mut m = probe();
        run_to(&mut m, 77_777, 5_000, &mut Vec::new());
        assert_eq!(m.save_stream(0, &mut |_| {}).as_slice(), &m.save()[..vetro_snapshot::HEADER_LEN]);
        // A machine with more RAM and scattered incompressible pages: several 1 MiB chunks.
        let m = Machine::with_devices(&MachineConfig { ram_size: 8 << 20, ..cfg() }, &Devices::none());
        let mut k = 12345u32;
        for p in 0..400u64 {
            let page: Vec<u8> = (0..4096)
                .map(|_| {
                    k ^= k << 13;
                    k ^= k >> 17;
                    k ^= k << 5;
                    k as u8
                })
                .collect();
            assert!(
                m.board
                    .borrow_mut()
                    .ram
                    .write(vetro_platform::map::RAM_BASE + 0x8_0000 + p * 4096 * 3, &page)
            );
        }
        let file = m.save();
        for reserve in [0, 1 << 22] {
            let mut body = Vec::new();
            let mut pieces = 0;
            let head = m.save_stream(reserve, &mut |c| {
                pieces += 1;
                body.extend_from_slice(c)
            });
            assert!(pieces > 3, "{pieces} pieces");
            assert_eq!(head.as_slice(), &file[..vetro_snapshot::HEADER_LEN]);
            assert!(body == file[vetro_snapshot::HEADER_LEN..], "chunked content differs");
        }
        // The chunked hash with pieces of any length.
        let data: Vec<u8> = (0..1000u32).map(|i| (i * 7 + 3) as u8).collect();
        for cut in [0, 1, 3, 7, 8, 9, 500, 999] {
            let mut h = Hash64::new(data.len() as u64);
            for part in
                [&data[..cut], &data[cut..cut.max(cut + 5).min(1000)], &data[cut.max(cut + 5).min(1000)..]]
            {
                h.update(part);
            }
            assert_eq!(h.finish(), vetro_snapshot::hash64(&data), "cut at {cut}");
        }
    }

    /// The chunked restore (`load_state_stream`, for the browser) gives the
    /// same state as `load_state`, with chunks of any size; damaged files are
    /// rejected (magic, version, configuration with the machine intact;
    /// checksum at the end).
    #[test]
    fn ripristino_a_pezzi_uguale() {
        let mut m = probe();
        run_to(&mut m, 123_457, 10_000, &mut Vec::new());
        let snap = m.save();
        // Where the RAM content starts: after the sections and the `RAM ` header.
        let mut at = vetro_snapshot::HEADER_LEN;
        while &snap[at..at + 4] != b"RAM " {
            at += 12 + u64::from_le_bytes(snap[at + 4..at + 12].try_into().unwrap()) as usize;
        }
        let head = &snap[..at + 12];
        for piece in [1usize, 7, 4096, 1 << 20] {
            let mut n = probe();
            run_to(&mut n, 250_000, 10_000, &mut Vec::new());
            let mut pos = head.len();
            n.load_state_stream(head, &mut |buf: &mut [u8]| {
                let k = buf.len().min(piece).min(snap.len() - pos);
                buf[..k].copy_from_slice(&snap[pos..pos + k]);
                pos += k;
                k
            })
            .unwrap();
            assert!(n.save() == snap, "chunks of {piece}: different state");
        }
        let mut n = probe();
        let before = n.save();
        let mut bad = head.to_vec();
        bad[0] ^= 1;
        assert!(matches!(n.load_state_stream(&bad, &mut |_| 0), Err(Error::BadMagic)));
        let mut bad = head.to_vec();
        bad[12] ^= 1;
        assert!(matches!(n.load_state_stream(&bad, &mut |_| 0), Err(Error::Config { .. })));
        assert!(n.save() == before, "machine intact after a header rejection");
        // One RAM byte changed: wrong checksum.
        let mut pos = head.len();
        let r = n.load_state_stream(head, &mut |buf: &mut [u8]| {
            let k = buf.len().min(snap.len() - pos);
            buf[..k].copy_from_slice(&snap[pos..pos + k]);
            if pos + k == snap.len() {
                buf[k - 1] ^= 0x40;
            }
            pos += k;
            k
        });
        assert!(r.is_err(), "damaged RAM accepted");
        // Truncated file.
        let mut pos = head.len();
        let r = probe().load_state_stream(head, &mut |buf: &mut [u8]| {
            let k = buf.len().min(snap.len() - 10 - pos);
            buf[..k].copy_from_slice(&snap[pos..pos + k]);
            pos += k;
            k
        });
        assert!(matches!(r, Err(Error::Truncated)), "{r:?}");
    }

    /// The small level (ADR 0031, the prebuilt Android snapshot): smaller than
    /// the fast one on RAM with text, repeated and incompressible pages; the
    /// same file whole and chunked; restored whole or in chunks it gives the
    /// same machine as the fast snapshot, and the probe continues exactly as
    /// without the cut. A restored machine saves at the fast level again.
    #[test]
    fn small_level_restores_the_same_state() {
        use vetro_snapshot::Level;
        let r = reference();
        let mut m = probe();
        let mut out = Vec::new();
        run_to(&mut m, 66_666, 5_000, &mut out);
        // Pages for the larger machine below: text, a repeated page, noise.
        let mut k = 777u32;
        let noise: Vec<u8> = (0..4096)
            .map(|_| {
                k ^= k << 13;
                k ^= k >> 17;
                k ^= k << 5;
                k as u8
            })
            .collect();
        let text: Vec<u8> = b"page cache of a guest file. ".iter().cycle().take(4096).copied().collect();
        let fast = m.save();
        let small = m.save_with(Level::Small);
        let mut body = Vec::new();
        let head = m.save_stream_with(Level::Small, 0, &mut |c| body.extend_from_slice(c));
        assert_eq!(head.as_slice(), &small[..vetro_snapshot::HEADER_LEN]);
        assert!(body == small[vetro_snapshot::HEADER_LEN..], "chunked small file differs");
        let n = Machine::restore(&cfg(), &Devices::none(), &small).unwrap();
        assert!(n.save() == fast, "restored from small: different state");
        let mut at = vetro_snapshot::HEADER_LEN;
        while &small[at..at + 4] != b"RAM " {
            at += 12 + u64::from_le_bytes(small[at + 4..at + 12].try_into().unwrap()) as usize;
        }
        for piece in [1usize, 4096] {
            let mut n = probe();
            let mut pos = at + 12;
            n.load_state_stream(&small[..at + 12], &mut |buf: &mut [u8]| {
                let k = buf.len().min(piece).min(small.len() - pos);
                buf[..k].copy_from_slice(&small[pos..pos + k]);
                pos += k;
                k
            })
            .unwrap();
            assert!(n.save() == fast, "small in chunks of {piece}: different state");
        }
        let mut n = Machine::restore(&cfg(), &Devices::none(), &small).unwrap();
        out.extend(n.console_output());
        run_to(&mut n, END, 3_001, &mut out);
        assert_eq!(n.steps, r.2.steps, "instructions");
        assert!(out == r.0, "console");
        assert!(n.save() == r.1, "final state");
        // Larger RAM with many kinds of pages: the small level wins clearly.
        let m = Machine::with_devices(&MachineConfig { ram_size: 8 << 20, ..cfg() }, &Devices::none());
        for p in 0..600u64 {
            let page = match p % 3 {
                0 => &text,
                1 => &noise,
                _ => &text[..],
            };
            let mut page = page.to_vec();
            page[0] = (p % 5) as u8;
            assert!(
                m.board.borrow_mut().ram.write(vetro_platform::map::RAM_BASE + 0x8_0000 + p * 4096, &page)
            );
        }
        let (fast, small) = (m.save(), m.save_with(Level::Small));
        assert!(small.len() * 10 < fast.len() * 9, "small {} vs fast {}", small.len(), fast.len());
        let n = Machine::restore(&cfg_8m(), &Devices::none(), &small).unwrap();
        assert!(n.save() == fast);
    }

    fn cfg_8m() -> MachineConfig {
        MachineConfig { ram_size: 8 << 20, ..cfg() }
    }

    /// What a lazy restore relies on (it arms the RAM instead of reading
    /// it): `load_head` reads every section before `RAM ` and nothing of
    /// it, then stops, and it works on a head that ends right after the
    /// `RAM ` section's header.
    #[test]
    fn load_head_stops_at_the_ram_section() {
        let mut m = probe();
        run_to(&mut m, 123_457, 10_000, &mut Vec::new());
        let snap = m.save();
        let payload = &snap[vetro_snapshot::HEADER_LEN..];
        let mut at = 0;
        while &payload[at..at + 4] != b"RAM " {
            at += 12 + u64::from_le_bytes(payload[at + 4..at + 12].try_into().unwrap()) as usize;
        }
        let mut n = probe();
        let mut r = Reader::new(payload);
        n.load_head(&mut r).unwrap();
        assert_eq!(r.position(), at, "everything before the RAM section, nothing of it");
        assert_eq!(r.peek_tag(), Some(*b"RAM "));
        let mut n = probe();
        let mut r = Reader::new(&payload[..at + 12]);
        n.load_head(&mut r).unwrap();
        assert_eq!(r.remaining(), 12, "a head ending after the RAM header");
        assert_eq!(r.section(b"RAM ").err(), Some(Error::Truncated), "the RAM's content is not there");
    }

    /// Restoring into a machine that has already run (different state
    /// everywhere, including RAM and console) gives the same
    /// execution.
    #[test]
    fn ripristino_sopra_una_macchina_usata() {
        let r = reference();
        let mut m = probe();
        let mut out = Vec::new();
        run_to(&mut m, 123_457, 10_000, &mut out);
        let snap = m.save();
        let mut used = probe();
        run_to(&mut used, 250_000, 10_000, &mut Vec::new());
        used.console_input(b"xyz");
        used.load_state(&snap).unwrap();
        assert_eq!(used.save(), snap);
        run_to(&mut used, END, 10_000, &mut out);
        assert!(out == r.0);
        assert!(used.save() == r.1);
    }

    /// A snapshot of another format version, of another configuration, or
    /// damaged is rejected with a clear error, and the machine does not
    /// change.
    #[test]
    fn snapshot_incompatibili_rifiutati() {
        let mut m = probe();
        run_to(&mut m, 1_000, 1_000, &mut Vec::new());
        let snap = m.save();

        let mut old = snap.clone();
        old[8..12].copy_from_slice(&(vetro_snapshot::FORMAT_VERSION + 1).to_le_bytes());
        let mut fresh = probe();
        let before = fresh.save();
        let e = fresh.load_state(&old).unwrap_err();
        assert_eq!(
            e,
            Error::Version {
                found: vetro_snapshot::FORMAT_VERSION + 1,
                expected: vetro_snapshot::FORMAT_VERSION
            }
        );
        assert!(e.to_string().contains("format version"), "{e}");
        assert_eq!(fresh.save(), before, "rejected without touching the machine");

        let other = MachineConfig { ram_size: 2 << 20, ..cfg() };
        let e = Machine::restore(&other, &Devices::none(), &snap).err().unwrap();
        assert!(matches!(e, Error::Config { .. }), "{e:?}");
        assert!(e.to_string().contains("configured differently"), "{e}");
        let e = Machine::restore(&cfg(), &Devices::default(), &snap).err().unwrap();
        assert!(matches!(e, Error::Config { .. }), "different devices: {e:?}");

        let mut bad = snap.clone();
        let last = bad.len() - 1;
        bad[last] ^= 0x40;
        assert_eq!(Machine::restore(&cfg(), &Devices::none(), &bad).err(), Some(Error::Checksum));
        assert_eq!(
            Machine::restore(&cfg(), &Devices::none(), b"not a snapshot").err(),
            Some(Error::BadMagic)
        );
    }

    /// Snapshot with a pending virtio-blk request (disk not ready,
    /// `Stop::Blocked`): the in-flight request, the stopped time and the
    /// service still to redo go into the snapshot. Restored on a
    /// reconnected disk, the request completes as if uninterrupted.
    #[test]
    fn richiesta_virtio_blk_in_volo() {
        let (mut ready, _) = blk_machine(true);
        assert_eq!(ready.run(1000), Stop::Budget);

        let (mut m, slot) = blk_machine(false);
        assert_eq!(m.run(1000), Stop::Blocked);
        let snap = m.save();
        let (mut n, slot2) = blk_machine(false);
        assert_eq!(slot, slot2);
        n.load_state(&snap).unwrap();
        assert!(n.blocked(), "restored stopped on the request");
        assert_eq!(n.steps, 1);
        assert_eq!(n.run(1000), Stop::Blocked, "without data it stays stopped");
        let b = n.board.borrow();
        assert!(b.virt.virtio(slot).unwrap().device_as::<VirtioBlk>().unwrap().has_pending());
        drop(b);
        n.device::<VirtioBlk, _>(Some(slot), |b| b.backend_as_mut::<Gate>().unwrap().open = true).unwrap();
        assert_eq!(n.run(999), Stop::Budget);
        assert_eq!(n.steps, ready.steps);
        assert_eq!(n.cpu, ready.cpu);
        let ram = |m: &Machine, pa: u64, len: usize| {
            let mut v = vec![0; len];
            assert!(m.board.borrow().ram.read(pa, &mut v));
            v
        };
        assert_eq!(ram(&n, USED, 16), ram(&ready, USED, 16));
        assert_eq!(ram(&n, DATA, 512), ram(&ready, DATA, 512));

        // Pulled from no head at all (ADR 0088 step 3): the pending request
        // (read from the window) and the rest, the same machine.
        let (mut p, _) = blk_machine(false);
        let mut pos = 0;
        p.load_state_stream(&[], &mut |buf: &mut [u8]| {
            let k = buf.len().min(5).min(snap.len() - pos);
            buf[..k].copy_from_slice(&snap[pos..pos + k]);
            pos += k;
            k
        })
        .unwrap();
        assert!(p.blocked(), "restored stopped on the request");
        assert!(p.save() == snap, "the pulled restore saves the same file");
    }

    /// A machine with more RAM than the probe, pages of noise, repeats and
    /// text, and the probe's code.
    fn big_probe() -> Machine {
        let mut m = Machine::with_devices(&MachineConfig { ram_size: 4 << 20, ..cfg() }, &Devices::none());
        {
            let b = m.board.borrow_mut();
            for (base, code) in [(R, &MAIN[..]), (R + 0xa00, &SVC[..]), (IRQ_AT, &IRQ[..])] {
                for (i, w) in code.iter().enumerate() {
                    assert!(b.ram.write(base + 4 * i as u64, &w.to_le_bytes()));
                }
            }
            let mut k = 99u32;
            for p in 16..1000u64 {
                let page: Vec<u8> = match p % 5 {
                    0 => vec![0; 4096],
                    1 => b"page cache ".iter().cycle().take(4096).copied().collect(),
                    2 => vec![p as u8; 4096],
                    _ => (0..4096)
                        .map(|_| {
                            k ^= k << 13;
                            k ^= k >> 17;
                            k ^= k << 5;
                            k as u8
                        })
                        .collect(),
                };
                assert!(b.ram.write(R + p * 4096, &page));
            }
        }
        m.cpu.pc = R;
        m
    }

    /// Writes by "devices" while a deferred save runs: pages behind and ahead
    /// of the save, a compare-and-exchange, a write across two pages.
    fn scribble(m: &Machine, round: u64) {
        let b = m.board.borrow();
        for p in [20u64, 500, 999, 3 + round * 37 % 1000, 1000 - round % 900] {
            assert!(b.ram.write(R + p * 4096 + round % 4000, &[round as u8 ^ 0x5a; 64]));
        }
        assert!(b.ram.write(R + 700 * 4096 - 3, &[7; 6]));
        let mut old = [0u8; 8];
        assert!(b.ram.read(R + 800 * 4096, &mut old));
        assert_eq!(b.ram.cmpxchg(R + 800 * 4096, &old, &round.to_le_bytes()), Some(true));
    }

    /// ADR 0046: a deferred save gives, while the guest and the devices keep
    /// writing the RAM, the very file `save` gives at the instant it started;
    /// the machine runs exactly as without it.
    #[test]
    fn deferred_save_is_the_file_of_its_instant() {
        use vetro_snapshot::deferred::assemble;
        for piece in [4096usize, 37_000, 1 << 20] {
            let mut m = big_probe();
            let mut twin = big_probe();
            run_to(&mut m, 50_000, 5_000, &mut Vec::new());
            run_to(&mut twin, 50_000, 5_000, &mut Vec::new());
            let expect = m.save();
            let mut s = m.save_deferred(0).unwrap();
            let plan = s.plan().clone();
            let mut raw = Vec::new();
            let mut round = 0;
            loop {
                let end = m.steps + 3_000;
                run_to(&mut m, end, 1_000, &mut Vec::new());
                run_to(&mut twin, end, 1_000, &mut Vec::new());
                scribble(&m, round);
                scribble(&twin, round);
                round += 1;
                if s.pump(piece, &mut raw).unwrap() {
                    break;
                }
            }
            assert!(round > 3, "{piece}: the save spans several slices ({round})");
            assert_eq!(s.given(), plan.raw_len, "{piece}: everything given");
            assert_eq!(s.kept_bytes(), 0, "{piece}: kept pages handed over");
            let ram = m.board.ram_arc().clone();
            assert!((0..1024).all(|p| !ram.write_trapped((R >> 12) + p)), "{piece}: trap off");
            let file = assemble(plan, &raw, 65_536).unwrap();
            assert!(file == expect, "{piece}: deferred file differs from the save of its instant");
            assert!(m.save() == twin.save(), "{piece}: the machine ran as without the save");
        }
    }

    /// ADR 0107: a deferred save that shares the disk's written clusters
    /// gives the file of its instant while the disk is written behind it
    /// (a shared cluster rewritten, a new one, a partial one), exactly as
    /// the copying save does; the disk keeps the new bytes.
    #[test]
    fn a_sharing_deferred_save_keeps_the_clusters_of_its_instant() {
        use vetro_platform::virtio::{BlockBackend, CowBackend, MemBackend};
        use vetro_snapshot::deferred::assemble;
        type Cow = CowBackend<MemBackend>;
        for share in [false, true] {
            let (mut m, slot) = super::super::tests::blk_machine_backend(
                Box::new(CowBackend::new(MemBackend::new(64 << 10))),
                1,
            );
            let disk = |m: &Machine, f: &mut dyn FnMut(&mut Cow)| {
                let mut b = m.board.borrow_mut();
                let blk = b.virt.virtio_mut(slot).and_then(|t| t.device_as_mut::<VirtioBlk>()).unwrap();
                f(blk.backend_as_mut::<Cow>().unwrap());
            };
            disk(&m, &mut |d| {
                for c in [1u64, 3, 5] {
                    d.write_sectors(c * 8, &[c as u8; 4096]).unwrap();
                }
            });
            let expect = m.save();
            let mut s = if share { m.save_deferred_sharing(0) } else { m.save_deferred(0) }.unwrap();
            let plan = s.plan().clone();
            disk(&m, &mut |d| {
                d.write_sectors(3 * 8, &[0xee; 4096]).unwrap();
                d.write_sectors(10 * 8, &[0x10; 4096]).unwrap();
                d.write_sectors(5 * 8 + 1, &[0x55; 512]).unwrap();
            });
            let mut raw = Vec::new();
            while !s.pump(5000, &mut raw).unwrap() {}
            let file = assemble(plan, &raw, 65_536).unwrap();
            assert!(file == expect, "share {share}: the file of the save's instant");
            disk(&m, &mut |d| {
                assert_eq!(
                    d.cluster(3).unwrap(),
                    &[0xee; 4096][..],
                    "share {share}: the disk has the new bytes"
                );
                assert_eq!(&d.cluster(5).unwrap()[..512], &[5; 512][..]);
                assert_eq!(&d.cluster(5).unwrap()[512..1024], &[0x55; 512][..]);
                assert_eq!(d.dirty_clusters(), 4);
            });
            assert!(m.save() != expect, "share {share}: the machine moved on");
        }
    }

    /// A restore voids a deferred save in progress; dropping an unfinished
    /// save turns the trap off; a new save replaces the old one.
    #[test]
    fn deferred_save_voided_by_restore() {
        let mut m = big_probe();
        run_to(&mut m, 10_000, 5_000, &mut Vec::new());
        let snap = m.save();
        let ram = m.board.ram_arc().clone();
        let mut s = m.save_deferred(0).unwrap();
        assert!(ram.write_trapped(R >> 12));
        let mut raw = Vec::new();
        assert!(!s.pump(8192, &mut raw).unwrap());
        m.load_state(&snap).unwrap();
        assert!(!ram.write_trapped((R >> 12) + 500), "restore turns the trap off");
        assert!(s.pump(1 << 20, &mut raw).is_err(), "void after a restore");
        drop(s);
        let s = m.save_deferred(0).unwrap();
        let mut t = m.save_deferred(0).unwrap();
        drop(s);
        assert!(ram.write_trapped((R >> 12) + 500), "the old save does not end the new one's trap");
        assert!(!t.pump(1 << 16, &mut raw).unwrap());
        drop(t);
        assert!(!ram.write_trapped((R >> 12) + 500), "dropped: trap off");
    }
}
