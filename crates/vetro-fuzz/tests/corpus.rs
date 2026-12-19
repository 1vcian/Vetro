//! The regression pass of the fuzz targets (ADR 0100), on every
//! `cargo test --workspace`: each target's seeds and every input saved under
//! `fuzz/regressions/<target>/` (the minimal inputs of the findings, named
//! after them) run without a panic and without an allocation over 1 GiB,
//! each in a bounded time.
//!
//! `VETRO_FUZZ_SEEDS=<dir>` also writes the seeds to `<dir>/<target>/`, the
//! starting corpus of `fuzz/` (`tools/fuzz.sh` does it).

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use vetro_fuzz::TARGETS;

/// libFuzzer's `-malloc_limit_mb=1024` (tools/fuzz.sh) here too: a single
/// allocation over 1 GiB fails, which aborts the test. Natively a huge
/// zeroed allocation succeeds lazily and goes unnoticed; in wasm it ends
/// the visitor's machine, so a saved out-of-memory input must fail here.
struct Limited;

const MALLOC_LIMIT: usize = 1 << 30;

// SAFETY: every call goes to the system allocator unchanged, or fails.
unsafe impl std::alloc::GlobalAlloc for Limited {
    unsafe fn alloc(&self, l: std::alloc::Layout) -> *mut u8 {
        if l.size() > MALLOC_LIMIT {
            return std::ptr::null_mut();
        }
        unsafe { std::alloc::System.alloc(l) }
    }
    unsafe fn alloc_zeroed(&self, l: std::alloc::Layout) -> *mut u8 {
        if l.size() > MALLOC_LIMIT {
            return std::ptr::null_mut();
        }
        unsafe { std::alloc::System.alloc_zeroed(l) }
    }
    unsafe fn dealloc(&self, p: *mut u8, l: std::alloc::Layout) {
        unsafe { std::alloc::System.dealloc(p, l) }
    }
    unsafe fn realloc(&self, p: *mut u8, l: std::alloc::Layout, n: usize) -> *mut u8 {
        if n > MALLOC_LIMIT {
            return std::ptr::null_mut();
        }
        unsafe { std::alloc::System.realloc(p, l, n) }
    }
}

#[global_allocator]
static ALLOC: Limited = Limited;

/// Time one input may take here (debug build): far above what any takes.
const PER_INPUT: Duration = Duration::from_secs(20);

fn regressions(target: &str) -> Vec<PathBuf> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fuzz/regressions").join(target);
    let mut v: Vec<PathBuf> = match std::fs::read_dir(&dir) {
        Ok(d) => d.map(|e| e.unwrap().path()).filter(|p| p.is_file()).collect(),
        Err(_) => Vec::new(),
    };
    v.sort();
    v
}

fn timed(what: &str, f: impl FnOnce()) {
    let t = Instant::now();
    f();
    let took = t.elapsed();
    assert!(took < PER_INPUT, "{what}: {took:?}");
}

#[test]
fn seeds_run_clean() {
    let out = std::env::var_os("VETRO_FUZZ_SEEDS").map(PathBuf::from);
    for t in TARGETS {
        let seeds = (t.seeds)();
        assert!(!seeds.is_empty(), "{}: no seeds", t.name);
        if let Some(out) = &out {
            let dir = out.join(t.name);
            std::fs::create_dir_all(&dir).unwrap();
            for (n, s) in seeds.iter().enumerate() {
                std::fs::write(dir.join(format!("seed-{n:02}")), s).unwrap();
            }
        }
        for (n, s) in seeds.iter().enumerate() {
            timed(&format!("{} seed {n}", t.name), || (t.run)(s));
        }
    }
}

#[test]
fn saved_regressions_run_clean() {
    let mut n = 0;
    for t in TARGETS {
        for p in regressions(t.name) {
            let data = std::fs::read(&p).unwrap();
            timed(&p.display().to_string(), || (t.run)(&data));
            n += 1;
        }
    }
    eprintln!("{n} saved inputs replayed");
}

/// The snapshot seeds restore: the harness reaches the parser's end.
#[test]
fn snapshot_seeds_restore() {
    for (n, s) in vetro_fuzz::snapshot::seeds().iter().enumerate() {
        assert!(vetro_fuzz::snapshot::restores(s), "seed {n} does not restore");
    }
}

/// The virtio seeds get answers: the handshake worked and every device
/// used a chain of its seed.
#[test]
fn virtio_seeds_reach_the_devices() {
    for (n, s) in vetro_fuzz::virtio::seeds().iter().enumerate() {
        let used = vetro_fuzz::virtio::used(s);
        eprintln!("device {n}: used {used:?}");
        assert!(!used.is_empty(), "device {n}: no queue set up");
        assert!(used.iter().any(|&u| u > 0), "device {n}: no chain used ({used:?})");
    }
}

/// Every folder under `fuzz/regressions/` is a target's (a misspelt one
/// would be skipped silently).
#[test]
fn regression_folders_name_targets() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fuzz/regressions");
    let Ok(d) = std::fs::read_dir(&dir) else { return };
    for e in d {
        let p = e.unwrap().path();
        if p.is_dir() {
            let name = p.file_name().unwrap().to_string_lossy().into_owned();
            assert!(TARGETS.iter().any(|t| t.name == name), "{}: not a target", p.display());
        }
    }
}
