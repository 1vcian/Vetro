//! The translator's fingerprint (ADR 0077): a hash of this crate's sources
//! and of the decoder's crate (`vetro-cpu`), which together decide the bytes
//! a region translates to. A precompiled module records it and is used only
//! by a build with the same one.

use std::path::{Path, PathBuf};

fn files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            files(&p, out);
        } else if p.extension().is_some_and(|x| x == "rs") {
            out.push(p);
        }
    }
}

fn main() {
    let here = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mut eat = |b: &[u8]| {
        for &x in b {
            h ^= x as u64;
            h = h.wrapping_mul(0x100_0000_01b3);
        }
    };
    for (name, dir) in [("jit", here.join("src")), ("cpu", here.join("../vetro-cpu/src"))] {
        println!("cargo:rerun-if-changed={}", dir.display());
        let mut fs = Vec::new();
        files(&dir, &mut fs);
        fs.sort();
        for f in fs {
            let rel = f.strip_prefix(&dir).unwrap_or(&f).to_string_lossy().replace('\\', "/");
            eat(name.as_bytes());
            eat(rel.as_bytes());
            eat(&[0]);
            eat(&std::fs::read(&f).unwrap_or_default());
            println!("cargo:rerun-if-changed={}", f.display());
        }
    }
    println!("cargo:rustc-env=VETRO_JIT_FINGERPRINT={h}");
}
