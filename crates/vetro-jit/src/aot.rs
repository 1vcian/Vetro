//! Precompiled hot code (ADR 0077): the regions a JIT had compiled, translated
//! again into ONE WebAssembly module with their keys in a custom section, so a
//! later run can take a region from it instead of translating and compiling
//! it. A cache of translations, never a different translation: a region is
//! taken only by a JIT that would generate exactly these bytes for it — the
//! same translator ([`FINGERPRINT`]), the same settings (the tag of
//! [`SysJit`](crate::SysJit)'s shared code, ADR 0068: memory import, names,
//! yields, parallel), the same key (`pc`, region parameters) and the same
//! instruction words, read from the guest's memory when the region becomes
//! hot, exactly as for a region it compiles itself.
//!
//! The module is an ordinary region module (`translate::module_chained` with
//! [`Chaining::Shared`]: the regions call each other only through the shared
//! table, so their code does not depend on where they are placed), with the
//! custom section [`SECTION`]:
//!
//! ```text
//! "VAOT" u32 version  u64 fingerprint  u32 count
//! count × { u64 tag  u64 pc  u8 flags  u16 n  n × u32 word }   (little endian)
//! ```
//!
//! Region `i` of the section is the module's export `b<i>`.

use std::collections::HashMap;

use crate::translate::{self, Chaining, Region};
use crate::wasm::MemoryImport;

/// Name of the custom section with the regions' keys.
pub const SECTION: &str = "vetro-aot";
/// Format version of [`SECTION`].
pub const VERSION: u32 = 1;
const MAGIC: &[u8; 4] = b"VAOT";

/// Hash of the translator's sources (this crate and the decoder's), from
/// `build.rs`: a module made by another translator is never used.
pub const FINGERPRINT: u64 = parse_u64(env!("VETRO_JIT_FINGERPRINT"));

const fn parse_u64(s: &str) -> u64 {
    let b = s.as_bytes();
    let mut i = 0;
    let mut v: u64 = 0;
    while i < b.len() {
        v = v * 10 + (b[i] - b'0') as u64;
        i += 1;
    }
    v
}

/// A region of a precompiled module: settings tag, key and words.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AotRegion {
    pub tag: u64,
    pub pc: u64,
    pub flags: u8,
    pub words: Vec<u32>,
}

/// The module's bytes for `regions` (with their translations `blocks`, in the
/// same order) and memory import `memory`: the regions' code, then the
/// custom section with their keys.
pub fn module(regions: &[AotRegion], blocks: &[Region], memory: MemoryImport) -> Vec<u8> {
    assert_eq!(regions.len(), blocks.len());
    let mut wasm = translate::module_chained(blocks, memory, false, Some(Chaining::Shared));
    let mut body = Vec::new();
    put_name(&mut body, SECTION);
    body.extend_from_slice(&manifest(regions));
    wasm.push(0);
    leb(&mut wasm, body.len() as u32);
    wasm.extend_from_slice(&body);
    wasm
}

/// The custom section's payload for `regions`.
pub fn manifest(regions: &[AotRegion]) -> Vec<u8> {
    let mut m = Vec::new();
    m.extend_from_slice(MAGIC);
    m.extend_from_slice(&VERSION.to_le_bytes());
    m.extend_from_slice(&FINGERPRINT.to_le_bytes());
    m.extend_from_slice(&(regions.len() as u32).to_le_bytes());
    for r in regions {
        m.extend_from_slice(&r.tag.to_le_bytes());
        m.extend_from_slice(&r.pc.to_le_bytes());
        m.push(r.flags);
        m.extend_from_slice(&(r.words.len() as u16).to_le_bytes());
        for w in &r.words {
            m.extend_from_slice(&w.to_le_bytes());
        }
    }
    m
}

fn leb(out: &mut Vec<u8>, mut v: u32) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            out.push(b);
            return;
        }
        out.push(b | 0x80);
    }
}

fn put_name(out: &mut Vec<u8>, s: &str) {
    leb(out, s.len() as u32);
    out.extend_from_slice(s.as_bytes());
}

/// Why a manifest was not taken.
#[derive(Debug, PartialEq, Eq)]
pub enum Refused {
    /// Not a manifest of this format.
    Format,
    /// Made by another translator: its code may differ from this one's.
    Translator,
}

/// The regions of a precompiled module, by key (ADR 0077): built from its
/// manifest, looked up when a region is about to be translated.
/// Settings tag, `pc`, region parameters, words.
type AotKey = (u64, u64, u8, Box<[u32]>);

#[derive(Debug, Default)]
pub struct AotIndex {
    by_key: HashMap<AotKey, u32>,
    count: u32,
}

impl AotIndex {
    /// Parses a manifest ([`SECTION`]'s payload).
    pub fn parse(m: &[u8]) -> Result<AotIndex, Refused> {
        let mut r = Reader { b: m, at: 0 };
        if r.take(4).ok_or(Refused::Format)? != MAGIC || r.u32().ok_or(Refused::Format)? != VERSION {
            return Err(Refused::Format);
        }
        if r.u64().ok_or(Refused::Format)? != FINGERPRINT {
            return Err(Refused::Translator);
        }
        let count = r.u32().ok_or(Refused::Format)?;
        let mut by_key = HashMap::with_capacity(count as usize);
        for i in 0..count {
            let tag = r.u64().ok_or(Refused::Format)?;
            let pc = r.u64().ok_or(Refused::Format)?;
            let fl = r.take(1).ok_or(Refused::Format)?[0];
            let n = u16::from_le_bytes(r.take(2).ok_or(Refused::Format)?.try_into().unwrap()) as usize;
            let raw = r.take(4 * n).ok_or(Refused::Format)?;
            let words: Box<[u32]> = raw.as_chunks::<4>().0.iter().map(|c| u32::from_le_bytes(*c)).collect();
            // A key twice: the first is the one at its index.
            by_key.entry((tag, pc, fl, words)).or_insert(i);
        }
        if r.at != m.len() {
            return Err(Refused::Format);
        }
        Ok(AotIndex { by_key, count })
    }

    /// The index (export `b<index>`) of the region with these settings, key
    /// and words, if the module has it.
    pub fn lookup(&self, tag: u64, pc: u64, fl: u8, words: &[u32]) -> Option<u32> {
        // The lookups are on the cold path (a region becoming hot).
        self.by_key.get(&(tag, pc, fl, Box::from(words))).copied()
    }

    /// Regions in the module.
    pub fn count(&self) -> u32 {
        self.count
    }

    /// Distinct keys.
    pub fn len(&self) -> usize {
        self.by_key.len()
    }

    pub fn is_empty(&self) -> bool {
        self.by_key.is_empty()
    }
}

struct Reader<'a> {
    b: &'a [u8],
    at: usize,
}

impl Reader<'_> {
    fn take(&mut self, n: usize) -> Option<&[u8]> {
        let s = self.b.get(self.at..self.at.checked_add(n)?)?;
        self.at += n;
        Some(s)
    }
    fn u32(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(self.take(4)?.try_into().ok()?))
    }
    fn u64(&mut self) -> Option<u64> {
        Some(u64::from_le_bytes(self.take(8)?.try_into().ok()?))
    }
}

/// The custom section `name`'s payload in a module's bytes (for the tests and
/// the native engine; in the browser `WebAssembly.Module.customSections`).
pub fn custom_section<'a>(wasm: &'a [u8], name: &str) -> Option<&'a [u8]> {
    let mut at = 8;
    let read_leb = |at: &mut usize| -> Option<u32> {
        let mut v = 0u32;
        let mut shift = 0;
        loop {
            let b = *wasm.get(*at)?;
            *at += 1;
            v |= ((b & 0x7f) as u32) << shift;
            if b & 0x80 == 0 {
                return Some(v);
            }
            shift += 7;
            if shift > 28 {
                return None;
            }
        }
    };
    while at < wasm.len() {
        let id = wasm[at];
        at += 1;
        let size = read_leb(&mut at)? as usize;
        let end = at.checked_add(size)?;
        if id == 0 {
            let mut p = at;
            let n = read_leb(&mut p)? as usize;
            if wasm.get(p..p + n)? == name.as_bytes() {
                return wasm.get(p + n..end);
            }
        }
        at = end;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_manifest_round_trips_and_refuses_another_translator() {
        let rs = vec![
            AotRegion { tag: 5, pc: 0x1000, flags: 1, words: vec![0x10, 0xd503201f] },
            AotRegion { tag: 6, pc: 0x2000, flags: 0, words: vec![] },
        ];
        let m = manifest(&rs);
        let ix = AotIndex::parse(&m).unwrap();
        assert_eq!(ix.count(), 2);
        assert_eq!(ix.lookup(5, 0x1000, 1, &[0x10, 0xd503201f]), Some(0));
        assert_eq!(ix.lookup(6, 0x2000, 0, &[]), Some(1));
        // Other settings, flags or words: not this code.
        assert_eq!(ix.lookup(6, 0x1000, 1, &[0x10, 0xd503201f]), None);
        assert_eq!(ix.lookup(5, 0x1000, 0, &[0x10, 0xd503201f]), None);
        assert_eq!(ix.lookup(5, 0x1000, 1, &[0x10]), None);
        let mut other = m.clone();
        other[8] ^= 1;
        assert_eq!(AotIndex::parse(&other).unwrap_err(), Refused::Translator);
        assert_eq!(AotIndex::parse(&m[..m.len() - 1]).unwrap_err(), Refused::Format);
        assert_eq!(AotIndex::parse(b"nope").unwrap_err(), Refused::Format);
    }

    #[test]
    fn the_section_is_found_in_the_module() {
        let rs = vec![AotRegion { tag: 1, pc: 0x40, flags: 1, words: vec![0xd503201f] }];
        let blocks = vec![Region::linear(0x40, vec![0xd503201f, 0xd65f03c0], None)];
        let wasm = module(&rs, &blocks, MemoryImport { min: 1, shared_max: None });
        wasmparser::Validator::new_with_features(wasmparser::WasmFeatures::all())
            .validate_all(&wasm)
            .unwrap();
        assert_eq!(custom_section(&wasm, SECTION), Some(&manifest(&rs)[..]));
        assert_eq!(custom_section(&wasm, "other"), None);
    }
}
