//! The regression pass of the fuzz targets (ADR 0100), on every
//! `cargo test --workspace`: each target's seeds and every input saved under
//! `fuzz/regressions/<target>/` (the minimal inputs of the findings, named
//! after them) run without a panic, each in a bounded time.
//!
//! `VETRO_FUZZ_SEEDS=<dir>` also writes the seeds to `<dir>/<target>/`, the
//! starting corpus of `fuzz/` (`tools/fuzz.sh` does it).

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use vetro_fuzz::TARGETS;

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
