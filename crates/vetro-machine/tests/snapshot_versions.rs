//! Snapshots of other format versions, truncated and corrupted: each is
//! refused with a clear error, through every way a file is restored (whole,
//! pulled in pieces, lazily from its head), and none makes Vetro panic.
//!
//! The format version is 4 (`vetro_snapshot::FORMAT_VERSION`); other
//! versions are refused, not migrated (`docs/specs/snapshot.md`).
//!
//! Fixtures (`tests/data/snapshot-v*.snap`) are synthesised, not saved from a
//! phone: today's header and content of a small machine (1 MiB of RAM with
//! two written pages, no devices) with the version field of versions 1, 2
//! and 3 (older) and 5 (newer). The loader reads the version right after the
//! magic, before anything else, so this is what an older file looks like to
//! it. `VETRO_WRITE_FIXTURE=1 cargo test -p vetro-machine --test
//! snapshot_versions` writes them again.
//!
//! Truncated and corrupted files are made here from a version-4 file of the
//! same small machine, from a two-core one, and from
//! `tests/data/disk-phone-v4.snap` (a machine with a copy-on-write disk,
//! see `restore_old_file.rs`).

use std::panic::{AssertUnwindSafe, catch_unwind};

use vetro_machine::{Devices, Machine, MachineConfig};
use vetro_platform::map;
use vetro_platform::virtio::{BlockBackend, CowBackend, MemBackend, VirtioBlk, VirtioBlkConfig};
use vetro_snapshot::{Error, FORMAT_VERSION, HEADER_LEN, MAGIC};

const DATA: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/data");

/// The versions of the fixtures.
const OTHER_VERSIONS: [u32; 4] = [1, 2, 3, 5];

fn small(cpus: u32) -> Machine {
    let cfg = MachineConfig { ram_size: 1 << 20, cpus, ..MachineConfig::default() };
    Machine::with_devices(&cfg, &Devices::none())
}

/// A version-4 file of the small machine.
fn small_file(cpus: u32) -> Vec<u8> {
    let m = small(cpus);
    {
        let b = m.board.borrow();
        let text: Vec<u8> = b"a small synthesised machine. ".iter().copied().cycle().take(4096).collect();
        assert!(b.ram.write(map::RAM_BASE + 0x1000, &text));
        let noise: Vec<u8> = (0..512u32).map(|i| (i.wrapping_mul(2_654_435_761) >> 24) as u8).collect();
        assert!(b.ram.write(map::RAM_BASE + 0x8_0000, &noise));
    }
    m.save()
}

/// `file` with another version in its header.
fn with_version(file: &[u8], v: u32) -> Vec<u8> {
    let mut f = file.to_vec();
    f[8..12].copy_from_slice(&v.to_le_bytes());
    f
}

/// The machine of `disk-phone-v4.snap` (as in `restore_old_file.rs`).
fn disk_machine() -> Machine {
    let cfg = MachineConfig { ram_size: 1 << 20, ..MachineConfig::default() };
    let m = Machine::with_devices(&cfg, &Devices::none());
    let base: Vec<u8> = (0..64 * 4096u64).map(|i| (i / 4096) as u8 ^ 0x5a).collect();
    let cow = CowBackend::new(MemBackend::from_vec(base).read_only());
    let blk = VirtioBlk::new(Box::new(cow) as Box<dyn BlockBackend>, VirtioBlkConfig::default());
    m.board.borrow_mut().virt.attach_virtio_next(Box::new(blk)).unwrap();
    m
}

/// The ways a file is restored.
#[derive(Clone, Copy, Debug)]
enum Way {
    /// `load_state`: the whole file.
    Whole,
    /// `load_state_stream` with pieces of this many bytes.
    Pulled(usize),
}

fn restore(m: &mut Machine, file: &[u8], way: Way) -> Result<(), Error> {
    match way {
        Way::Whole => m.load_state(file),
        Way::Pulled(piece) => {
            let mut pos = 0;
            m.load_state_stream(&[], &mut |buf: &mut [u8]| {
                let k = buf.len().min(piece).min(file.len() - pos);
                buf[..k].copy_from_slice(&file[pos..pos + k]);
                pos += k;
                k
            })
        }
    }
}

const WAYS: [Way; 3] = [Way::Whole, Way::Pulled(1), Way::Pulled(4096)];

#[test]
fn fixtures_are_the_synthesised_files() {
    let base = small_file(1);
    for v in OTHER_VERSIONS {
        let path = format!("{DATA}/snapshot-v{v}.snap");
        if std::env::var_os("VETRO_WRITE_FIXTURE").is_some() {
            std::fs::write(&path, with_version(&base, v)).unwrap();
        }
        let f = std::fs::read(&path).expect("the fixture");
        assert_eq!(f[..8], MAGIC, "{path}");
        assert_eq!(u32::from_le_bytes(f[8..12].try_into().unwrap()), v, "{path}");
        // Only the version differs from today's file of the same machine.
        assert!(with_version(&f, FORMAT_VERSION) == base, "{path}: not today's file with version {v}");
    }
}

/// Files of versions 1, 2, 3 and 5 are refused with `Error::Version` and a
/// message that names both versions and says to take the snapshot again,
/// whole, pulled and lazily; the machine is not touched.
#[test]
fn other_versions_are_refused_with_a_clear_error() {
    let today = small_file(1);
    let index = vetro_snapshot::lazy::Index::build(&today, 1 << 16).expect("side file");
    let head_len = index.head_len as usize;
    for v in OTHER_VERSIONS {
        let file = std::fs::read(format!("{DATA}/snapshot-v{v}.snap")).expect("the fixture");
        let want = Error::Version { found: v, expected: FORMAT_VERSION };
        for way in WAYS {
            let mut m = small(1);
            let before = m.save();
            let e = restore(&mut m, &file, way).unwrap_err();
            assert_eq!(e, want, "version {v}, {way:?}");
            let msg = e.to_string();
            assert!(
                msg.contains(&format!("format version {v}"))
                    && msg.contains(&format!("only reads version {FORMAT_VERSION}"))
                    && msg.contains("taken again"),
                "version {v}: {msg}"
            );
            assert!(m.save() == before, "version {v}, {way:?}: the machine changed");
        }
        assert_eq!(
            Machine::restore(
                &MachineConfig { ram_size: 1 << 20, ..MachineConfig::default() },
                &Devices::none(),
                &file
            )
            .err(),
            Some(want.clone())
        );
        // Lazily: the head of the file with the side file of today's file.
        let mut m = small(1);
        let before = m.save();
        let fetch: vetro_machine::LazyFetch = std::sync::Arc::new(|_, _| Err("not reached".into()));
        let e = m.load_state_lazy(&file[..head_len], index.clone(), fetch).unwrap_err();
        assert_eq!(e, want, "version {v}, lazily");
        assert!(m.save() == before, "version {v}, lazily: the machine changed");
    }
    // Version 0 and the largest version, too.
    for v in [0, u32::MAX] {
        let e = small(1).load_state(&with_version(&today, v)).unwrap_err();
        assert_eq!(e, Error::Version { found: v, expected: FORMAT_VERSION });
    }
}

/// Runs `f` and turns a panic into a description.
fn no_panic<T>(what: &str, f: impl FnOnce() -> T) -> Result<T, String> {
    catch_unwind(AssertUnwindSafe(f)).map_err(|p| {
        let msg = p
            .downcast_ref::<String>()
            .cloned()
            .or_else(|| p.downcast_ref::<&str>().map(|s| s.to_string()))
            .unwrap_or_default();
        format!("{what}: panicked: {msg}")
    })
}

/// A file to damage: its name, its bytes and the machine it restores into.
type Sample = (&'static str, Vec<u8>, fn() -> Machine);

/// The files truncated and corrupted below.
fn files() -> Vec<Sample> {
    vec![
        ("small machine", small_file(1), || small(1)),
        ("two cores", small_file(2), || small(2)),
        (
            "disk-phone-v4.snap",
            std::fs::read(format!("{DATA}/disk-phone-v4.snap")).expect("fixture"),
            disk_machine,
        ),
    ]
}

/// Every prefix of a file (every length up to the end of the first 2 KiB,
/// then one length in 61) is refused, whole and pulled, with an error and
/// no panic. The whole restore checks the length before reading anything:
/// `Truncated` (or `BadMagic` before the magic is complete); the pulled one
/// may have read further, then fails the same way.
#[test]
fn truncated_files_are_refused_without_a_panic() {
    let mut panics = Vec::new();
    for (name, file, make) in files() {
        // The file itself restores (the test's control).
        make().load_state(&file).unwrap_or_else(|e| panic!("{name}: {e}"));
        let lens = (0..file.len().min(2048)).chain((2048..file.len()).step_by(61));
        for len in lens {
            let cut = &file[..len];
            for way in [Way::Whole, Way::Pulled(4096)] {
                let what = format!("{name} cut at {len} of {}, {way:?}", file.len());
                match no_panic(&what, || restore(&mut make(), cut, way)) {
                    Err(p) => panics.push(p),
                    Ok(Ok(())) => panic!("{what}: restored"),
                    Ok(Err(e)) => {
                        assert!(!e.to_string().is_empty());
                        if matches!(way, Way::Whole) {
                            let want = if len < 8 { Error::BadMagic } else { Error::Truncated };
                            assert_eq!(e, want, "{what}");
                        }
                    }
                }
            }
        }
    }
    assert!(panics.is_empty(), "{} panics:\n{}", panics.len(), panics.join("\n"));
}

/// Corrupted files: bytes changed at every position of the header and of
/// the first KiB, then one position in 97 (each changed two ways: one bit
/// flipped, the byte set to 0xff).
///
/// - Whole restore: the checksum stops a changed content before it is
///   parsed (`Checksum`); a changed header gives `BadMagic`, `Version`,
///   `Config`, `Truncated` or `Checksum`.
/// - Pulled restore: the content is parsed while it arrives and the checksum
///   is checked at the end, so the parser itself meets the damage: it must
///   give an error, never a panic and never success.
/// - Whole restore with the checksum recomputed (a file damaged before its
///   checksum was computed): the parser meets the damage; it may give an
///   error or a different valid state, never a panic.
#[test]
fn corrupted_files_are_refused_without_a_panic() {
    let mut panics = Vec::new();
    let mut parsed_ok = 0;
    let mut parsed_err = 0;
    for (name, file, make) in files() {
        let positions = (0..file.len().min(1024)).chain((1024..file.len()).step_by(97));
        for pos in positions {
            for (how, change) in [("bit 4 flipped", 0x10u8), ("set to 0xff", 0)] {
                let mut bad = file.clone();
                bad[pos] = if change != 0 { bad[pos] ^ change } else { 0xff };
                if bad == file {
                    continue;
                }
                let what = format!("{name}, byte {pos} of {} {how}", file.len());
                for way in [Way::Whole, Way::Pulled(4096)] {
                    match no_panic(&format!("{what}, {way:?}"), || restore(&mut make(), &bad, way)) {
                        Err(p) => panics.push(p),
                        Ok(Ok(())) => panic!("{what}, {way:?}: restored"),
                        Ok(Err(e)) => {
                            assert!(!e.to_string().is_empty());
                            if matches!(way, Way::Whole) {
                                let ok = match pos {
                                    0..8 => e == Error::BadMagic,
                                    8..12 => matches!(e, Error::Version { .. }),
                                    12..20 => matches!(e, Error::Config { .. }),
                                    20..28 => e == Error::Truncated,
                                    _ => e == Error::Checksum,
                                };
                                assert!(ok, "{what}, whole: {e:?}");
                            }
                        }
                    }
                }
                if pos >= HEADER_LEN {
                    let (h, payload) = vetro_snapshot::decode_file(&file).unwrap();
                    let mut p = payload.to_vec();
                    p[pos - HEADER_LEN] = bad[pos];
                    let resummed = vetro_snapshot::encode_file(h.config_hash, &p);
                    match no_panic(&format!("{what}, checksum recomputed"), || make().load_state(&resummed)) {
                        Err(p) => panics.push(p),
                        Ok(Ok(())) => parsed_ok += 1,
                        Ok(Err(e)) => {
                            assert!(!e.to_string().is_empty());
                            parsed_err += 1;
                        }
                    }
                }
            }
        }
    }
    eprintln!("checksum recomputed: {parsed_err} refused, {parsed_ok} restored to another valid state");
    assert!(panics.is_empty(), "{} panics:\n{}", panics.len(), panics.join("\n"));
}

/// A core restored in user mode is refused (found by fuzzing, ADR 0100,
/// `fuzz/regressions/snapshot/core-in-user-mode.bin`): the machine steps
/// only system-mode cores, and before the fix such a file restored and the
/// first step failed `step_system`'s check (in a release build, it ran a
/// state no machine can have). Every byte of the `CPU ` section that is 1
/// (the mode's code among them) is set to 0, the checksum made right again:
/// whatever restores also runs, and the user-mode file is refused, on one
/// core and on four (the other cores are in `SMP `).
#[test]
fn a_core_restored_in_user_mode_is_refused() {
    for cpus in [1, 4] {
        let file = small_file(cpus);
        let (h, payload) = vetro_snapshot::decode_file(&file).unwrap();
        let mut refused = 0;
        for tag in [*b"CPU ", *b"SMP "] {
            let Some(at) = payload.windows(4).position(|w| w == tag) else { continue };
            let len = u64::from_le_bytes(payload[at + 4..at + 12].try_into().unwrap()) as usize;
            for pos in at + 12..at + 12 + len {
                if payload[pos] != 1 {
                    continue;
                }
                let mut p = payload.to_vec();
                p[pos] = 0;
                let f = vetro_snapshot::encode_file(h.config_hash, &p);
                let mut m = small(cpus);
                match m.load_state(&f) {
                    Ok(()) => {
                        no_panic(&format!("{cpus} cores, {} byte {pos} cleared", tag_name(&tag)), || {
                            m.run(100)
                        })
                        .unwrap_or_else(|e| panic!("{e}"));
                    }
                    Err(e) if e.to_string().contains("not in system mode") => refused += 1,
                    Err(_) => {}
                }
            }
        }
        assert_eq!(refused, cpus as usize, "{cpus} cores: each core's mode refused once");
    }
}

fn tag_name(t: &[u8; 4]) -> String {
    String::from_utf8_lossy(t).into_owned()
}
