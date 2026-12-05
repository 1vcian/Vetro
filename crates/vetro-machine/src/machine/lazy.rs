//! Lazy restore (ADR 0078): tests that a machine restored lazily, its RAM
//! arriving piece by piece while it runs, is the machine restored eagerly
//! from the same snapshot.
//!
//! The code is in `board.rs` (`Ram::lazy_*`, the absent bits in `Store`) and
//! `snapshot.rs` (`Machine::load_state_lazy`); the side file and the loader in
//! `vetro_snapshot::lazy`.

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};

    use vetro_platform::map;
    use vetro_snapshot::Level;
    use vetro_snapshot::lazy::{Index, Piece};

    use super::super::parallel::Core;
    use super::super::{Devices, Machine, MachineConfig, Stop};
    use crate::board::{LazyFetch, LazyStats};

    const R: u64 = map::RAM_BASE;
    const RAM: u64 = 4 << 20;
    /// Iterations of the sweep per core.
    const ITER: u64 = 6000;
    /// Pieces of 16 KiB: many of them, so that the order of arrival matters.
    const TARGET: usize = 16 << 10;

    /// Each core, `ITER` times: a pseudo-random 8-byte load from the shared
    /// area [R + 1 MiB, R + 2 MiB), a 16-byte LDP across the end of that page
    /// into the next, an exclusive add into its own private area (x20) and a
    /// byte copy there; then its result at x21, and the last core to finish
    /// (counter at x22 reaching x23) powers the machine off. Nothing a core
    /// reads is written by another, so the result and the final RAM are the
    /// same with the cores in turns or in parallel, in any interleaving.
    /// Encodings from `tools/a64asm.sh`. x1: the core's seed, x9: `ITER`.
    const SWEEP: [u32; 44] = [
        0xd2a80000, // mov x0, #0x40000000
        0xd28fe5a5, // mov x5, #0x7f2d
        0xf2a992a5, // movk x5, #0x4c95, lsl #16
        0xf2de85a5, // movk x5, #0xf42d, lsl #32
        0xf2eb0a25, // movk x5, #0x5851, lsl #48
        0xd293e9e6, // mov x6, #0x9f4f
        0xf2beece6, // movk x6, #0xf767, lsl #16
        0xf2d029e6, // movk x6, #0x814f, lsl #32
        0xf2e280a6, // movk x6, #0x1405, lsl #48
        0xd2800008, // mov x8, #0x0
        0x9b051821, // loop: madd x1, x1, x5, x6
        0xd36bfc23, // lsr x3, x1, #43
        0x927d4063, // and x3, x3, #0xffff8
        0x91440004, // add x4, x0, #0x100, lsl #12
        0x8b030084, // add x4, x4, x3
        0xf9400087, // ldr x7, [x4]
        0xca070108, // eor x8, x8, x7
        0xb27d208b, // orr x11, x4, #0xff8
        0xa940356c, // ldp x12, x13, [x11]
        0x8b0c0108, // add x8, x8, x12
        0xcacd3508, // eor x8, x8, x13, ror #13
        0xd354fc2e, // lsr x14, x1, #20
        0x927d3dce, // and x14, x14, #0x7fff8
        0x8b0e028e, // add x14, x20, x14
        0xc85f7dcf, // retry: ldxr x15, [x14]
        0x8b0801ef, // add x15, x15, x8
        0xc8107dcf, // stxr w16, x15, [x14]
        0x35ffffb0, // cbnz w16, retry
        0x39400dd1, // ldrb w17, [x14, #0x3]
        0x390015d1, // strb w17, [x14, #0x5]
        0xf1000529, // subs x9, x9, #0x1
        0x54fffd61, // b.ne loop
        0xf90002a8, // str x8, [x21]
        0xc85f7ecf, // cnt: ldxr x15, [x22]
        0x910005ef, // add x15, x15, #0x1
        0xc8107ecf, // stxr w16, x15, [x22]
        0x35ffffb0, // cbnz w16, cnt
        0xeb1701ff, // cmp x15, x23
        0x54000081, // b.ne park
        0xd2800100, // mov x0, #0x8
        0xf2b08000, // movk x0, #0x8400, lsl #16
        0xd4000002, // hvc #0
        0xd503207f, // park: wfi
        0x17ffffff, // b park
    ];
    const RESULT: u64 = R + 0x2000;
    const COUNTER: u64 = R + 0x2100;

    fn cfg(cpus: u32) -> MachineConfig {
        MachineConfig { ram_size: RAM, cpus, ..MachineConfig::default() }
    }

    /// The machine at the start of the sweep on `cpus` cores, with the shared
    /// and private areas filled: random pages, repeated pages (copies of
    /// pages near and far, so the side file has cross-piece sources), zero
    /// pages, text-like pages.
    fn sweeper(cpus: u32) -> Machine {
        let mut m = Machine::with_devices(&cfg(cpus), &Devices::none());
        {
            let b = m.board.borrow_mut();
            for (i, w) in SWEEP.iter().enumerate() {
                assert!(b.ram.write(R + 4 * i as u64, &w.to_le_bytes()));
            }
            let mut x = 0x2545_f491_4f6c_dd1du64;
            for p in 256..1024u64 {
                let mut page = [0u8; 4096];
                match p % 9 {
                    0 | 5 => {}
                    1 | 2 | 6 => {
                        for b in page.iter_mut() {
                            x ^= x << 13;
                            x ^= x >> 7;
                            x ^= x << 17;
                            *b = x as u8;
                        }
                    }
                    3 => page.fill((p % 4) as u8 + 1),
                    _ => {
                        for (i, b) in page.iter_mut().enumerate() {
                            *b = (i / 8 + p as usize) as u8;
                        }
                    }
                }
                assert!(b.ram.write(R + p * 4096, &page));
            }
        }
        let set = |cpu: &mut vetro_cpu::Cpu, core: u64| {
            cpu.pc = R;
            cpu.x[1] = 0x9e37_79b9_7f4a_7c15 ^ (core << 32);
            cpu.x[9] = ITER;
            cpu.x[20] = R + 0x30_0000 + core * 0x8_0000;
            cpu.x[21] = RESULT + core * 8;
            cpu.x[22] = COUNTER;
            cpu.x[23] = u64::from(cpus);
        };
        set(&mut m.cpu, 0);
        if let Some(smp) = m.smp.as_mut() {
            for (k, v) in smp.vcpus.iter_mut().enumerate().skip(1) {
                v.on = true;
                set(&mut v.cpu, k as u64);
            }
        }
        m
    }

    fn word(m: &Machine, pa: u64) -> u64 {
        let mut v = [0u8; 8];
        assert!(m.board.borrow().ram.read(pa, &mut v));
        u64::from_le_bytes(v)
    }

    /// The fetch of a test: pieces read from the file, counted.
    fn fetch_from(file: Arc<Vec<u8>>, count: Arc<AtomicU64>) -> LazyFetch {
        Arc::new(move |_: u32, p: &Piece| {
            count.fetch_add(1, Ordering::SeqCst);
            Ok(file[p.at as usize..p.at as usize + p.len as usize].to_vec())
        })
    }

    /// A new machine restored lazily from `file`.
    fn lazy(cpus: u32, file: &Arc<Vec<u8>>, count: &Arc<AtomicU64>) -> Machine {
        let ix = Index::build(file, TARGET).unwrap();
        assert!(ix.pieces.len() > 5, "pieces: {}", ix.pieces.len());
        let mut m = Machine::with_devices(&cfg(cpus), &Devices::none());
        let head = &file[..ix.head_len as usize];
        m.load_state_lazy(head, ix, fetch_from(file.clone(), count.clone())).unwrap();
        m
    }

    /// The state a run ends in: instruction count, CPU, RAM hash, results.
    fn outcome(m: &Machine, cpus: u32) -> (u64, vetro_cpu::Cpu, u64, Vec<u64>) {
        let results = (0..cpus as u64).map(|k| word(m, RESULT + 8 * k)).collect();
        (m.steps, m.cpu.clone(), m.board.borrow().ram.hash(), results)
    }

    fn to_power_off(m: &mut Machine, quantum: u64, mut between: impl FnMut(&mut Machine)) {
        for _ in 0..100_000 {
            match m.run(quantum) {
                Stop::Budget => between(m),
                Stop::PowerOff => return,
                other => panic!("{other:?} at {} steps", m.steps),
            }
        }
        panic!("no power-off");
    }

    /// The snapshot of the sweep `cut` instructions in, at `level`.
    fn snapshot(cpus: u32, cut: u64, level: Level) -> Arc<Vec<u8>> {
        let mut m = sweeper(cpus);
        while m.steps < cut {
            assert_eq!(m.run(cut - m.steps), Stop::Budget);
        }
        Arc::new(m.save_with(level))
    }

    /// The M10 criterion of ADR 0078: lazily and eagerly restored from the
    /// same snapshot, the machine runs to the same state (instructions, CPU,
    /// RAM, results, the final snapshot), with the pages arriving only on
    /// demand, or also given in the background between quanta in the side
    /// file's order, or in a scrambled order; with the interpreter and with
    /// the JIT; at both compression levels. And it really is lazy: pages are
    /// still absent after the first quantum, and the machine faulted them in.
    #[test]
    fn lazy_restore_runs_as_the_eager_one() {
        for (level, jit) in [(Level::Small, false), (Level::Fast, false), (Level::Small, true)] {
            let file = snapshot(1, 30_000, level);
            let mut eager = Machine::restore(&cfg(1), &Devices::none(), &file).unwrap();
            if jit {
                eager.set_jit(Some(vetro_jit_native::system_jit(2)));
            }
            to_power_off(&mut eager, 5_003, |_| {});
            let want = outcome(&eager, 1);
            let want_file = eager.save();
            for background in [0usize, 1, 3] {
                let what = format!("{level:?}, jit {jit}, background {background}");
                let count = Arc::new(AtomicU64::new(0));
                let mut m = lazy(1, &file, &count);
                if jit {
                    m.set_jit(Some(vetro_jit_native::system_jit(2)));
                }
                let pages = m.board.ram().lazy_left();
                assert!(pages > 500, "{what}: absent pages at the start: {pages}");
                let mut first: Option<LazyStats> = None;
                let mut flip = false;
                to_power_off(&mut m, 5_003, |m| {
                    let ram = m.board.ram();
                    first.get_or_insert(ram.lazy_stats());
                    // In the background, between quanta: the next pieces in
                    // the side file's order, or (background 3) from its end.
                    let mut next = ram.lazy_next(usize::MAX);
                    if background == 3 {
                        flip = !flip;
                        if flip {
                            next.reverse();
                        }
                    }
                    for (p, at, len) in next.into_iter().take(background) {
                        let bytes = file[at as usize..at as usize + len as usize].to_vec();
                        // Odd pieces as from a host that checked them itself.
                        ram.lazy_give(p, bytes, p % 2 == 1).unwrap();
                    }
                });
                let first = first.expect("one quantum at least");
                assert!(first.pages_left > 0 && first.faults > 0, "{what}: lazy after a quantum: {first:?}");
                let stats = m.board.ram().lazy_stats();
                if background == 0 {
                    assert!(stats.pages_left > 0, "{what}: the sweep does not touch every page: {stats:?}");
                    // One or two pieces per wait (a copy whose source's
                    // piece was not there yet fills that one too), each once.
                    let mut t = m.board.ram().lazy_trace();
                    let n = t.len() as u64;
                    assert!(
                        n >= stats.faults && n <= 2 * stats.faults,
                        "{what}: {n} pieces, {} waits",
                        stats.faults
                    );
                    t.sort();
                    t.dedup();
                    assert_eq!(t.len() as u64, n, "{what}: each piece waited for once");
                }
                assert_eq!(outcome(&m, 1), want, "{what}: outcome");
                // `hash` completed the RAM: nothing absent, same file.
                assert_eq!(m.board.ram().lazy_left(), 0, "{what}");
                assert!(m.save() == want_file, "{what}: final snapshot");
                assert!(count.load(Ordering::SeqCst) > 0, "{what}: pieces fetched on demand");
            }
        }
    }

    /// The order of first use (ADR 0078, point 4): a side file whose order
    /// is the trace of an earlier session makes the background download
    /// bring the pieces before they are needed. Accesses to the snapshot's
    /// pages in a scattered order, one piece given in the background
    /// between two accesses: with the order of the first session few
    /// accesses wait (3), in file order many more (27). The bytes read are
    /// the same.
    #[test]
    fn the_order_of_first_use_saves_waits() {
        use crate::board::Ram;
        let file = snapshot(1, 30_000, Level::Fast);
        let eager = Machine::restore(&cfg(1), &Devices::none(), &file).unwrap();
        let ix = Index::build(&file, TARGET).unwrap();
        // Pages written by the snapshot, in a scattered order.
        let mut pages: Vec<usize> = (0..ix.pages()).filter(|&p| ix.piece_of(p).is_some()).collect();
        let mut x = 0x2545_f491_4f6c_dd1du64;
        for i in (1..pages.len()).rev() {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            pages.swap(i, (x % (i as u64 + 1)) as usize);
        }
        let count = Arc::new(AtomicU64::new(0));
        let session = |order: Option<&[u32]>, background: bool| {
            let mut ix = ix.clone();
            if let Some(o) = order {
                ix.set_order(o);
            }
            let ram = Ram::new(RAM);
            ram.lazy_arm(ix, fetch_from(file.clone(), count.clone())).unwrap();
            for &p in &pages {
                let mut got = [0u8; 4096];
                let mut want = [0u8; 4096];
                assert!(ram.read(R + p as u64 * 4096, &mut got));
                assert!(eager.board.borrow().ram.read(R + p as u64 * 4096, &mut want));
                assert!(got == want, "page {p}");
                if background {
                    for (q, at, len) in ram.lazy_next(1) {
                        ram.lazy_give(q, file[at as usize..at as usize + len as usize].to_vec(), false)
                            .unwrap();
                    }
                }
            }
            (ram.lazy_stats().faults, ram.lazy_trace())
        };
        let (_, trace) = session(None, false);
        assert!(trace.len() > 30, "pieces: {}", trace.len());
        let (unordered, _) = session(None, true);
        let (ordered, _) = session(Some(&trace), true);
        assert!(
            ordered * 4 < unordered,
            "waits with the order of first use {ordered}, in file order {unordered}"
        );
    }

    /// A save while pages are absent completes them first: its file is the
    /// eager machine's file at the same instant.
    #[test]
    fn a_save_with_absent_pages_completes_them() {
        let file = snapshot(1, 10_000, Level::Small);
        let mut eager = Machine::restore(&cfg(1), &Devices::none(), &file).unwrap();
        assert_eq!(eager.run(20_000), Stop::Budget);
        let count = Arc::new(AtomicU64::new(0));
        let mut m = lazy(1, &file, &count);
        assert_eq!(m.run(20_000), Stop::Budget);
        assert!(m.board.ram().lazy_left() > 0);
        assert!(m.save() == eager.save(), "save at the same instant");
        assert_eq!(m.board.ram().lazy_left(), 0);
        // And a deferred save (ADR 0046) of a lazily restored machine too.
        let mut m = lazy(1, &file, &count);
        assert_eq!(m.run(20_000), Stop::Budget);
        let mut d = m.save_deferred(1 << 20).unwrap();
        let mut raw = Vec::new();
        while !d.pump(1 << 20, &mut raw).unwrap() {}
        let got = vetro_snapshot::deferred::assemble(d.plan().clone(), &raw, 4096).unwrap();
        assert!(got == eager.save(), "deferred save at the same instant");
    }

    /// A restore over a machine with absent pages (eager or lazy) replaces
    /// them: nothing of the earlier lazy restore remains.
    #[test]
    fn a_restore_replaces_a_lazy_one() {
        let a = snapshot(1, 10_000, Level::Small);
        let b = snapshot(1, 40_000, Level::Small);
        let count = Arc::new(AtomicU64::new(0));
        let mut m = lazy(1, &a, &count);
        assert_eq!(m.run(1000), Stop::Budget);
        m.load_state(&b).unwrap();
        assert_eq!(m.board.ram().lazy_left(), 0);
        assert!(m.save_with(Level::Small) == *b);
        let mut m = lazy(1, &a, &count);
        assert_eq!(m.run(1000), Stop::Budget);
        let ix = Index::build(&b, TARGET).unwrap();
        m.load_state_lazy(&b[..ix.head_len as usize], ix, fetch_from(b.clone(), count.clone())).unwrap();
        assert!(m.save_with(Level::Small) == *b);
    }

    /// The side file and the head must be the same snapshot's, and the
    /// machine the snapshot's machine; a refused lazy restore leaves the
    /// machine as it was.
    #[test]
    fn a_side_file_of_another_snapshot_is_refused() {
        let a = snapshot(1, 10_000, Level::Small);
        let b = snapshot(1, 40_000, Level::Small);
        let ix_b = Index::build(&b, TARGET).unwrap();
        let ix_a = Index::build(&a, TARGET).unwrap();
        let count = Arc::new(AtomicU64::new(0));
        let mut m = Machine::with_devices(&cfg(1), &Devices::none());
        let before = m.save();
        assert!(
            m.load_state_lazy(&a[..ix_a.head_len as usize], ix_b, fetch_from(b.clone(), count.clone()))
                .is_err()
        );
        let mut other = Machine::with_devices(&cfg(2), &Devices::none());
        assert!(matches!(
            other.load_state_lazy(&a[..ix_a.head_len as usize], ix_a, fetch_from(a.clone(), count.clone())),
            Err(vetro_snapshot::Error::Config { .. })
        ));
        assert!(m.save() == before, "untouched");
    }

    /// Every path of a device (the virtio `GuestRam` the devices use), of the
    /// interpreter's plain fetch (`page_offset`/`word`) and of the whole-RAM
    /// readers brings absent pages in; with debug assertions, `Store` refuses
    /// any access to an absent page that did not (the coverage proof: an
    /// uncovered path panics here instead of reading the poison).
    #[test]
    fn every_ram_path_brings_absent_pages_in() {
        use vetro_platform::virtio::GuestRam;
        let file = snapshot(1, 10_000, Level::Small);
        let eager = Machine::restore(&cfg(1), &Devices::none(), &file).unwrap();
        let page_of = |m: &Machine, off: u64| {
            let mut v = vec![0u8; 4096];
            assert!(m.board.borrow().ram.read(R + off, &mut v));
            v
        };
        let count = Arc::new(AtomicU64::new(0));
        let m = lazy(1, &file, &count);
        let ram = m.board.ram_arc().clone();
        // A device reading (GuestRam), writing, a compare-and-exchange, the
        // plain fetch's page: each on an absent page, each gets the bytes.
        let mut dev = crate::board::RamRef(&ram);
        let mut buf = [0u8; 16];
        let off = 0x10_0ff8;
        assert!(ram.lazy_left() > 0);
        GuestRam::read(&dev, R + off, &mut buf).unwrap();
        assert_eq!(
            buf[..],
            page_of(&eager, 0x10_0000)[0xff8..]
                .iter()
                .chain(&page_of(&eager, 0x10_1000)[..8])
                .copied()
                .collect::<Vec<_>>()[..]
        );
        GuestRam::write(&mut dev, R + 0x20_0010, &[1, 2, 3]).unwrap();
        let mut old = [0u8; 8];
        assert!(ram.read(R + 0x28_0000, &mut old));
        assert_eq!(old[..], page_of(&eager, 0x28_0000)[..8]);
        assert_eq!(ram.cmpxchg(R + 0x30_0008, &page_of(&eager, 0x30_0000)[8..16], &[9; 8]), Some(true));
        let o = ram.page_offset(R + 0x38_0000).unwrap();
        assert_eq!(ram.word(o).to_le_bytes()[..], page_of(&eager, 0x38_0000)[..4]);
        // The whole-RAM readers complete it.
        assert!(ram.lazy_left() > 0);
        let _ = ram.hash();
        assert_eq!(ram.lazy_left(), 0);
    }

    /// Without the checks: a raw read of an absent page panics in debug
    /// builds (the guard the coverage proof relies on).
    #[test]
    #[cfg(debug_assertions)]
    #[should_panic(expected = "reached while absent")]
    fn an_uncovered_access_panics() {
        let file = snapshot(1, 10_000, Level::Small);
        let count = Arc::new(AtomicU64::new(0));
        let m = lazy(1, &file, &count);
        let ram = m.board.ram_arc().clone();
        let o = (0x10_0000..0x40_0000).step_by(4096).find(|&o| ram.is_absent_for_test(o)).unwrap();
        let _ = ram.word(o);
    }

    /// Two cores in parallel on host threads (interpreter, then the JIT),
    /// restored lazily: their pages arrive while both run, the fetch called
    /// from either core's thread. The results and the RAM are those of the eager restore
    /// run in parallel and in turns (the sweep's outcome does not depend on
    /// the interleaving). With two cores faulting at once, one waits for the
    /// other's fill (one lock); the fetch never runs twice for a piece.
    #[test]
    fn lazy_restore_with_cores_in_parallel() {
        let file = snapshot(2, 20_000, Level::Small);
        let mut turns = Machine::restore(&cfg(2), &Devices::none(), &file).unwrap();
        to_power_off(&mut turns, 4_001, |_| {});
        let hash = turns.board.borrow().ram.hash();
        let want = (hash, (0..2).map(|k| word(&turns, RESULT + 8 * k)).collect::<Vec<_>>());
        for jit in [false, true] {
            let fetched = Arc::new(Mutex::new(Vec::new()));
            let f2 = fetched.clone();
            let ix = Index::build(&file, TARGET).unwrap();
            let pieces = ix.pieces.len();
            let mut m = Machine::with_devices(&cfg(2), &Devices::none());
            let file2 = file.clone();
            let fetch: LazyFetch = Arc::new(move |i: u32, p: &Piece| {
                f2.lock().unwrap().push((i, std::thread::current().id()));
                // A slow network: the other core runs (or waits) meanwhile.
                std::thread::sleep(std::time::Duration::from_micros(200));
                Ok(file2[p.at as usize..p.at as usize + p.len as usize].to_vec())
            });
            m.load_state_lazy(&file[..ix.head_len as usize], ix, fetch).unwrap();
            let stop = run_parallel(&mut m, jit);
            assert_eq!(stop, Stop::PowerOff, "jit {jit}");
            let hash = m.board.borrow().ram.hash();
            let got = (hash, (0..2).map(|k| word(&m, RESULT + 8 * k)).collect::<Vec<_>>());
            assert_eq!(got, want, "jit {jit}: RAM and results");
            let f = fetched.lock().unwrap();
            let mut ids: Vec<u32> = f.iter().map(|x| x.0).collect();
            ids.sort();
            ids.dedup();
            assert_eq!(ids.len(), f.len(), "jit {jit}: a piece fetched twice");
            assert_eq!(f.len(), pieces, "jit {jit}: every piece once (hash completes)");
            let threads: std::collections::HashSet<_> = f.iter().map(|x| x.1).collect();
            assert!(threads.len() >= 2, "jit {jit}: faults on both cores' threads");
        }
    }

    /// A fault's fetch does not hold the lazy restore's lock: while one
    /// thread waits for its piece (a slow network), the host gives other
    /// pieces and other threads' faults are served; a second thread needing
    /// the same piece waits for that fetch instead of fetching it again.
    /// (Before: the lock was held through the fetch, and the machine's
    /// Worker giving an arrived piece stopped for as long as a core's fetch
    /// lasted.)
    #[test]
    fn a_fetch_does_not_hold_the_lock() {
        use crate::board::Ram;
        use std::sync::mpsc;
        use std::time::Duration;
        let file = snapshot(1, 30_000, Level::Fast);
        let ix = Index::build(&file, TARGET).unwrap();
        let held = ix.piece_of(256).expect("page 256 is written");
        let other = (0..ix.pieces.len() as u32).find(|&p| p != held).unwrap();
        let page_of = |p: u32| (0..ix.pages()).find(|&i| ix.piece_of(i) == Some(p)).unwrap();
        let other_page = page_of(other);
        let third = (0..ix.pieces.len() as u32).find(|&p| p != held && p != other).unwrap();
        let third_page = page_of(third);
        let (release, gate) = mpsc::channel::<()>();
        let gate = Mutex::new(gate);
        let fetched = Arc::new(Mutex::new(Vec::new()));
        let f2 = fetched.clone();
        let file2 = file.clone();
        let fetch: LazyFetch = Arc::new(move |i: u32, p: &Piece| {
            f2.lock().unwrap().push(i);
            if i == held {
                // The network is slow for this piece until the test says so.
                gate.lock().unwrap().recv_timeout(Duration::from_secs(30)).ok();
            }
            Ok(file2[p.at as usize..p.at as usize + p.len as usize].to_vec())
        });
        let ram = Arc::new(Ram::new(RAM));
        ram.lazy_arm(ix.clone(), fetch).unwrap();
        let read = |ram: &Ram, page: usize| {
            let mut b = [0u8; 8];
            assert!(ram.read(R + page as u64 * 4096, &mut b));
        };
        std::thread::scope(|s| {
            let r1 = ram.clone();
            let a = s.spawn(move || read(&r1, 256));
            let r2 = ram.clone();
            // Same piece from a second thread: waits for the first fetch.
            let b = s.spawn(move || read(&r2, 256));
            while !fetched.lock().unwrap().contains(&held) {
                std::thread::yield_now();
            }
            // Meanwhile: the host gives a piece, another access faults one in.
            let (done, finished) = mpsc::channel();
            let r3 = ram.clone();
            let at = ix.pieces[other as usize].at as usize;
            let bytes = file[at..at + ix.pieces[other as usize].len as usize].to_vec();
            s.spawn(move || {
                r3.lazy_give(other, bytes, false).unwrap();
                read(&r3, third_page);
                done.send(()).unwrap();
            });
            let served = finished.recv_timeout(Duration::from_secs(10));
            release.send(()).unwrap();
            assert!(served.is_ok(), "a give and a fault waited for another thread's fetch");
            a.join().unwrap();
            b.join().unwrap();
        });
        assert!(!ram.is_absent_for_test(other_page * 4096));
        let f = fetched.lock().unwrap();
        assert_eq!(
            f.iter().filter(|&&p| p == held).count(),
            1,
            "the piece both threads needed fetched once: {f:?}"
        );
    }

    /// A core waiting for a piece another thread is fetching is woken by the
    /// piece being given (here by the host, while that fetch is still
    /// blocked), not before: until the give it has not returned; right after
    /// it, it returns with the snapshot's bytes; the fetch it waited behind
    /// is the only fetch of that piece.
    #[test]
    fn a_waiting_core_wakes_when_its_piece_is_in() {
        use crate::board::Ram;
        use std::sync::atomic::AtomicBool;
        use std::sync::mpsc;
        use std::time::Duration;
        let file = snapshot(1, 30_000, Level::Fast);
        let eager = Machine::restore(&cfg(1), &Devices::none(), &file).unwrap();
        let ix = Index::build(&file, TARGET).unwrap();
        let page = 256usize;
        let p = ix.piece_of(page).unwrap();
        let (release, gate) = mpsc::channel::<()>();
        let gate = Mutex::new(gate);
        let fetches = Arc::new(AtomicU64::new(0));
        let f2 = fetches.clone();
        let file2 = file.clone();
        let fetch: LazyFetch = Arc::new(move |i: u32, pc: &Piece| {
            if i == p {
                f2.fetch_add(1, Ordering::SeqCst);
                gate.lock().unwrap().recv_timeout(Duration::from_secs(30)).ok();
            }
            Ok(file2[pc.at as usize..pc.at as usize + pc.len as usize].to_vec())
        });
        let ram = Arc::new(Ram::new(RAM));
        ram.lazy_arm(ix.clone(), fetch).unwrap();
        let mut want = [0u8; 4096];
        assert!(eager.board.borrow().ram.read(R + page as u64 * 4096, &mut want));
        std::thread::scope(|s| {
            // A: faults first, its fetch blocked by the gate.
            let ra = ram.clone();
            let a = s.spawn(move || {
                let mut b = [0u8; 4096];
                assert!(ra.read(R + page as u64 * 4096, &mut b));
                b
            });
            while fetches.load(Ordering::SeqCst) == 0 {
                std::thread::yield_now();
            }
            // B: the same page: waits for A's fetch.
            let rb = ram.clone();
            let back = Arc::new(AtomicBool::new(false));
            let back2 = back.clone();
            let b = s.spawn(move || {
                let mut b = [0u8; 4096];
                assert!(rb.read(R + page as u64 * 4096, &mut b));
                back2.store(true, Ordering::SeqCst);
                b
            });
            std::thread::sleep(Duration::from_millis(300));
            assert!(!back.load(Ordering::SeqCst), "B returned before its piece was in");
            assert!(ram.is_absent_for_test(page * 4096), "the page present before its piece was given");
            // The host gives the piece (as checked): B wakes, A's fetch still blocked.
            let at = ix.pieces[p as usize].at as usize;
            ram.lazy_give(p, file[at..at + ix.pieces[p as usize].len as usize].to_vec(), true).unwrap();
            let t = std::time::Instant::now();
            while !back.load(Ordering::SeqCst) {
                assert!(t.elapsed() < Duration::from_secs(10), "B not woken by the give");
                std::thread::yield_now();
            }
            assert!(b.join().unwrap() == want, "B's bytes");
            release.send(()).unwrap();
            assert!(a.join().unwrap() == want, "A's bytes");
        });
        assert_eq!(fetches.load(Ordering::SeqCst), 1, "the piece fetched once");
    }

    /// No thread ever reads a byte of a page before its piece has been given
    /// whole and checked: readers on several threads sweep every snapshot
    /// page (each read compared with the eager restore's bytes; absent pages
    /// hold a poison pattern in debug builds, so a read before the fill
    /// differs) while a host thread gives the pieces, first damaged and
    /// unchecked (refused, nothing written: its pages stay absent), then
    /// right. Repeated with the readers ahead of and behind the giver.
    #[test]
    fn no_byte_of_a_piece_before_it_is_given_and_checked() {
        use crate::board::Ram;
        use std::sync::atomic::AtomicBool;
        let file = snapshot(1, 30_000, Level::Fast);
        let eager = Machine::restore(&cfg(1), &Devices::none(), &file).unwrap();
        let ix = Index::build(&file, TARGET).unwrap();
        let pages: Vec<usize> = (0..ix.pages()).filter(|&i| ix.piece_of(i).is_some()).collect();
        let want: Vec<[u8; 4096]> = pages
            .iter()
            .map(|&i| {
                let mut b = [0u8; 4096];
                assert!(eager.board.borrow().ram.read(R + i as u64 * 4096, &mut b));
                b
            })
            .collect();
        // The snapshot pages of each piece (as indices into `pages`).
        let mut of_piece: Vec<Vec<usize>> = vec![Vec::new(); ix.pieces.len()];
        for (j, &i) in pages.iter().enumerate() {
            of_piece[ix.piece_of(i).unwrap() as usize].push(j);
        }
        for round in 0..3 {
            let count = Arc::new(AtomicU64::new(0));
            let ram = Arc::new(Ram::new(RAM));
            ram.lazy_arm(ix.clone(), fetch_from(file.clone(), count.clone())).unwrap();
            let stop = Arc::new(AtomicBool::new(false));
            // The piece the host is giving now: the readers hammer those of
            // its pages that look present (one seen present before its bytes
            // are written would show the poison); in the last round one
            // reader sweeps everything instead (its own faults).
            let current = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            std::thread::scope(|s| {
                for k in 0..3usize {
                    let ram = ram.clone();
                    let stop = stop.clone();
                    let current = current.clone();
                    let (pages, want, of_piece) = (&pages, &want, &of_piece);
                    s.spawn(move || {
                        let mut n = 0usize;
                        while !stop.load(Ordering::SeqCst) || n < pages.len() {
                            let j = if k == 0 && round == 2 {
                                (n * 7 + round * 7) % pages.len()
                            } else {
                                let c = &of_piece[current.load(Ordering::SeqCst)];
                                if c.is_empty() {
                                    n += 1;
                                    continue;
                                }
                                let j = c[(n + k) % c.len()];
                                // Only pages that look present (no fault: a
                                // fault waits for the give's lock).
                                if ram.is_absent_for_test(pages[j] * 4096) {
                                    n += 1;
                                    continue;
                                }
                                j
                            };
                            let mut b = [0u8; 4096];
                            assert!(ram.read(R + pages[j] as u64 * 4096, &mut b));
                            assert!(b == want[j], "page {}: bytes before its piece was in", pages[j]);
                            n += 1;
                        }
                    });
                }
                for (p, piece) in ix.pieces.iter().enumerate() {
                    current.store(p, Ordering::SeqCst);
                    let at = piece.at as usize;
                    let good = file[at..at + piece.len as usize].to_vec();
                    let mut bad = good.clone();
                    let mid = bad.len() / 2;
                    bad[mid] ^= 0x10;
                    if ram.lazy_give(p as u32, bad, false).is_ok() {
                        // Filled by a reader's fault meanwhile: nothing to refuse.
                        assert!(!(0..ix.pages()).any(|i| ix.piece_of(i) == Some(p as u32) && ram.is_absent_for_test(i * 4096)));
                    }
                    ram.lazy_give(p as u32, good, round == 1).unwrap();
                }
                stop.store(true, Ordering::SeqCst);
            });
            assert_eq!(ram.lazy_left(), 0, "round {round}");
            assert_eq!(ram.hash(), eager.board.borrow().ram.hash(), "round {round}");
        }
    }

    /// A piece the host has checked itself (`lazy_give` with `checked`) is
    /// written without its SHA-256 being computed again; its length and its
    /// entries are still checked, and an unchecked damaged piece is refused.
    #[test]
    fn a_piece_checked_by_the_host() {
        use crate::board::Ram;
        let file = snapshot(1, 30_000, Level::Fast);
        let eager = Machine::restore(&cfg(1), &Devices::none(), &file).unwrap();
        let ix = Index::build(&file, TARGET).unwrap();
        let count = Arc::new(AtomicU64::new(0));
        let ram = Ram::new(RAM);
        ram.lazy_arm(ix.clone(), fetch_from(file.clone(), count.clone())).unwrap();
        let sums = ram.lazy_sums();
        assert_eq!(sums.len(), ix.pieces.len());
        for (p, piece) in ix.pieces.iter().enumerate() {
            let at = piece.at as usize;
            let good = file[at..at + piece.len as usize].to_vec();
            assert_eq!(crate::board::sha256_for_test(&good), sums[p]);
            let mut bad = good.clone();
            let mid = bad.len() / 2;
            bad[mid] ^= 0x40;
            assert!(ram.lazy_give(p as u32, bad, false).unwrap_err().contains("SHA-256"));
            assert!(ram.lazy_give(p as u32, good[..good.len() - 1].to_vec(), true).is_err(), "short piece");
            assert!(ram.lazy_give(p as u32, good, true).unwrap() > 0);
        }
        assert_eq!(ram.lazy_left(), 0);
        assert_eq!(count.load(Ordering::SeqCst), 0, "nothing fetched");
        assert_eq!(ram.hash(), eager.board.borrow().ram.hash());
    }

    fn run_parallel(m: &mut Machine, jit: bool) -> Stop {
        if jit {
            m.set_jit(Some(vetro_jit_native::system_jit(2)));
        }
        let cores = m.start_parallel().expect("parallel");
        std::thread::scope(|s| {
            let handles: Vec<_> = cores
                .into_iter()
                .map(|mut c| {
                    s.spawn(move || {
                        c.set_jit(jit.then(|| vetro_jit_native::system_jit(2)));
                        while !c.stopped() {
                            match c.run(1 << 12) {
                                Stop::Budget | Stop::Idle => {}
                                _ => break,
                            }
                        }
                        c.drop_jit();
                        c
                    })
                })
                .collect();
            // Bounded: a machine that went astray (a wrong page) must fail
            // the test, not hang it.
            let mut stop = Stop::Budget;
            for _ in 0..200_000 {
                match m.run(1 << 12) {
                    Stop::Budget | Stop::Idle => {}
                    other => {
                        stop = other;
                        break;
                    }
                }
            }
            m.request_stop();
            let cores: Vec<Core> = handles.into_iter().map(|h| h.join().expect("core thread")).collect();
            m.stop_parallel(cores);
            stop
        })
    }
}
