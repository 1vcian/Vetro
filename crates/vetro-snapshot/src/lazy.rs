//! Lazy restore of a snapshot's RAM (ADR 0078): the side file that lets a
//! machine start before the `RAM ` section has arrived, and the loader that
//! fills the RAM piece by piece.
//!
//! The snapshot itself does not change (format 4, [`crate::blocks`]). The side
//! file (`<key>.lazy`, made from the finished `.snap` by [`Index::build`])
//! cuts the `RAM ` section into **pieces**: runs of consecutive entries of the
//! block format, cut only between entries, of about [`PIECE_TARGET`] bytes.
//! For every piece: its byte range in the `.snap` and its SHA-256. For every
//! non-zero page: the piece that writes it (the piece holding its entry; for
//! an encoding-2 entry, "same as block `s`", the piece holding that entry,
//! whose bytes name `s`). And the pieces in the order a restored guest first
//! needs them.
//!
//! Nothing the guest sees depends on the side file being right: a piece's
//! bytes are checked against its SHA-256 before use, the pages it writes are
//! the ones its own (checked) entries name, and a page whose piece does not
//! write it, or a piece writing a page routed elsewhere, is an error. A
//! wrong side file can only stop the machine, never feed it other bytes
//! (given a right SHA-256 for each piece: the side file is published with
//! the snapshot, like its info file, and binds itself to the snapshot's
//! length, configuration hash and checksum).
//!
//! Side file, little endian:
//! ```text
//! "VETROLZY" u32 version (1)
//! u64 snapshot length, u64 configuration hash, u64 content checksum (the snapshot's header)
//! u64 head length (the snapshot's bytes up to and including the `RAM ` section header)
//! u64 RAM bytes
//! u32 pieces, each: u64 offset in the snapshot, u32 length, 32 bytes SHA-256
//! u32 runs, each: u32 first page, u32 pages, u32 piece (pages written by that piece)
//! u32 sources, each: u32 page, u32 copies (encoding-2 sources copied by a page of another piece)
//! u32 order, each: u32 piece (order of first use; the pieces not listed follow in file order)
//! 32 bytes SHA-256 of everything above
//! ```

use std::collections::{HashMap, VecDeque};

use crate::sha256::sha256;
use crate::{BLOCK, Error, HEADER_LEN, MAGIC, Result, lz, lzh};

/// Magic of the side file.
pub const LAZY_MAGIC: [u8; 8] = *b"VETROLZY";
/// Version of the side file.
pub const LAZY_VERSION: u32 = 1;
/// Target size of a piece: a fault costs one piece (at 20 Mbit/s, 64 KiB
/// is 26 ms plus the round trip). The published phones have one entry per
/// page (encodings 0, 1, 2): 9544 pieces for a 608 MiB `RAM ` section, a side
/// file of 1.0 MiB.
pub const PIECE_TARGET: usize = 64 << 10;
const NONE: u32 = u32::MAX;

const RAW: u8 = 0;
const LZ: u8 = 1;
const SAME: u8 = 2;
const FRAME: u8 = 3;
const FRAME_BLOCKS: usize = lzh::FRAME / BLOCK;

/// One piece of the `RAM ` section.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Piece {
    /// Offset in the snapshot file.
    pub at: u64,
    pub len: u32,
    pub sha256: [u8; 32],
}

/// The side file, decoded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Index {
    pub snap_len: u64,
    pub config_hash: u64,
    pub content_hash: u64,
    /// Bytes of the snapshot needed before the machine can start: up to and
    /// including the `RAM ` section's tag and length.
    pub head_len: u64,
    /// RAM bytes.
    pub data_len: u64,
    pub pieces: Vec<Piece>,
    /// For each page, the piece that writes it ([`NONE`]: a zero page).
    route: Vec<u32>,
    /// Pages each piece writes.
    counts: Vec<u32>,
    /// Encoding-2 sources copied by pages of other pieces, and how many times:
    /// a hint for keeping their bytes (never trusted for content).
    sources: Vec<(u32, u32)>,
    /// Pieces in the order of first use.
    pub order: Vec<u32>,
}

/// A cursor over entries, with their offsets.
struct Cur<'a> {
    b: &'a [u8],
    at: usize,
}

impl<'a> Cur<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let end = self.at.checked_add(n).filter(|&e| e <= self.b.len()).ok_or(Error::Truncated)?;
        let s = &self.b[self.at..end];
        self.at = end;
        Ok(s)
    }
    fn u16(&mut self) -> Result<u16> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().expect("2")))
    }
    fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().expect("4")))
    }
    fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().expect("8")))
    }
}

/// One entry of the block format.
enum Entry<'a> {
    /// Blocks and their encoded bytes (raw, `lz` or a `lzh` frame).
    Data { kind: u8, blocks: Vec<usize>, bytes: &'a [u8] },
    /// Block `dest` has the bytes of block `src`.
    Same { dest: usize, src: usize },
}

fn block_len(data_len: usize, i: usize) -> usize {
    BLOCK.min(data_len - i * BLOCK)
}

/// Reads one entry (as [`crate::blocks::decode`] would).
fn entry<'a>(c: &mut Cur<'a>, data_len: usize) -> Result<Entry<'a>> {
    let blocks = data_len.div_ceil(BLOCK);
    let idx = |v: u64| -> Result<usize> {
        if v >= blocks as u64 {
            return Err(Error::invalid(format!("block {v} beyond the RAM")));
        }
        Ok(v as usize)
    };
    let first = idx(c.u64()?)?;
    let kind = c.take(1)?[0];
    Ok(match kind {
        RAW => Entry::Data { kind, blocks: vec![first], bytes: c.take(block_len(data_len, first))? },
        LZ => {
            let n = c.u32()? as usize;
            Entry::Data { kind, blocks: vec![first], bytes: c.take(n)? }
        }
        SAME => {
            let src = idx(c.u64()?)?;
            if src >= first || block_len(data_len, src) != block_len(data_len, first) {
                return Err(Error::invalid(format!("block {first}: copy of block {src}")));
            }
            Entry::Same { dest: first, src }
        }
        FRAME => {
            let k = c.u16()? as usize;
            if k == 0 || k > FRAME_BLOCKS {
                return Err(Error::invalid(format!("frame of {k} blocks")));
            }
            let mut v = vec![first];
            for _ in 1..k {
                let i = idx(c.u64()?)?;
                if i <= *v.last().expect("one") {
                    return Err(Error::invalid(format!("block {i} out of place")));
                }
                v.push(i);
            }
            let n = c.u32()? as usize;
            Entry::Data { kind, blocks: v, bytes: c.take(n)? }
        }
        v => return Err(Error::invalid(format!("block encoding {v}"))),
    })
}

/// Decodes the blocks of a data entry into `out` (concatenated).
fn decode_data(kind: u8, blocks: &[usize], bytes: &[u8], data_len: usize, out: &mut Vec<u8>) -> Result<()> {
    let total: usize = blocks.iter().map(|&i| block_len(data_len, i)).sum();
    out.clear();
    out.resize(total, 0);
    match kind {
        RAW => out.copy_from_slice(bytes),
        LZ => lz::decompress(bytes, out)?,
        _ => lzh::decompress(bytes, out)?,
    }
    Ok(())
}

impl Index {
    /// The side file of a whole snapshot file (format 4), with pieces of about
    /// `target` bytes. The snapshot's checksum is verified.
    pub fn build(file: &[u8], target: usize) -> Result<Index> {
        let (header, payload) = crate::decode_file(file)?;
        // The sections before the RAM: tag and length each.
        let mut c = Cur { b: payload, at: 0 };
        loop {
            let tag = c.take(4)?;
            let len = c.u64()?;
            if tag == b"RAM " {
                if c.at as u64 + len != payload.len() as u64 {
                    return Err(Error::invalid("the RAM section is not the last one"));
                }
                break;
            }
            c.take(usize::try_from(len).map_err(|_| Error::Truncated)?)?;
        }
        let head_len = (HEADER_LEN + c.at) as u64;
        let data_len = c.u64()? as usize;
        let count = c.u64()?;
        let pages = data_len.div_ceil(BLOCK);
        let mut route = vec![NONE; pages];
        let mut pieces: Vec<Piece> = Vec::new();
        let mut srcs: HashMap<u32, u32> = HashMap::new();
        let mut covered = 0u64;
        let mut start = c.at;
        let close = |pieces: &mut Vec<Piece>, from: usize, to: usize| {
            pieces.push(Piece {
                at: (HEADER_LEN + from) as u64,
                len: u32::try_from(to - from).expect("piece below 4 GiB"),
                sha256: sha256(&payload[from..to]),
            });
        };
        let mut piece_of_src = Vec::new();
        while covered < count {
            let p = pieces.len() as u32;
            let mut claim = |i: usize| -> Result<()> {
                if route[i] != NONE {
                    return Err(Error::invalid(format!("block {i} written twice")));
                }
                route[i] = p;
                Ok(())
            };
            match entry(&mut c, data_len)? {
                Entry::Data { blocks, .. } => {
                    for &i in &blocks {
                        claim(i)?;
                    }
                    covered += blocks.len() as u64;
                }
                Entry::Same { dest, src } => {
                    claim(dest)?;
                    piece_of_src.push((src as u32, p));
                    covered += 1;
                }
            }
            if c.at - start >= target {
                close(&mut pieces, start, c.at);
                start = c.at;
            }
        }
        if c.at != payload.len() {
            return Err(Error::invalid("RAM section longer than its content"));
        }
        if c.at > start {
            close(&mut pieces, start, c.at);
        }
        for (src, p) in piece_of_src {
            if route[src as usize] == NONE {
                return Err(Error::invalid(format!("copy of block {src}, which is not written")));
            }
            if route[src as usize] != p {
                *srcs.entry(src).or_default() += 1;
            }
        }
        let mut sources: Vec<(u32, u32)> = srcs.into_iter().collect();
        sources.sort_unstable();
        let counts = counts_of(&route, pieces.len());
        Ok(Index {
            snap_len: file.len() as u64,
            config_hash: header.config_hash,
            content_hash: u64::from_le_bytes(file[28..36].try_into().expect("8 bytes")),
            head_len,
            data_len: data_len as u64,
            pieces,
            route,
            counts,
            sources,
            order: Vec::new(),
        })
    }

    /// Sets the order of first use (pieces; repeats and unknown ones dropped).
    pub fn set_order(&mut self, order: &[u32]) {
        let mut seen = vec![false; self.pieces.len()];
        self.order = order
            .iter()
            .copied()
            .filter(|&p| (p as usize) < seen.len() && !std::mem::replace(&mut seen[p as usize], true))
            .collect();
    }

    /// The pieces in the order to fetch them: the order of first use, then the
    /// rest in file order.
    pub fn fetch_order(&self) -> Vec<u32> {
        let mut seen = vec![false; self.pieces.len()];
        let mut out = Vec::with_capacity(self.pieces.len());
        for &p in &self.order {
            seen[p as usize] = true;
            out.push(p);
        }
        out.extend((0..self.pieces.len() as u32).filter(|&p| !seen[p as usize]));
        out
    }

    /// Pages of the RAM.
    pub fn pages(&self) -> usize {
        self.route.len()
    }

    /// The piece that writes page `page`, or `None` for a zero page.
    pub fn piece_of(&self, page: usize) -> Option<u32> {
        self.route.get(page).copied().filter(|&p| p != NONE)
    }

    /// Pages written by piece `p`.
    pub fn count(&self, p: u32) -> u32 {
        self.counts[p as usize]
    }

    /// The side file's bytes.
    pub fn encode(&self) -> Vec<u8> {
        let mut o = Vec::new();
        o.extend_from_slice(&LAZY_MAGIC);
        o.extend_from_slice(&LAZY_VERSION.to_le_bytes());
        for v in [self.snap_len, self.config_hash, self.content_hash, self.head_len, self.data_len] {
            o.extend_from_slice(&v.to_le_bytes());
        }
        o.extend_from_slice(&(self.pieces.len() as u32).to_le_bytes());
        for p in &self.pieces {
            o.extend_from_slice(&p.at.to_le_bytes());
            o.extend_from_slice(&p.len.to_le_bytes());
            o.extend_from_slice(&p.sha256);
        }
        let mut runs: Vec<[u32; 3]> = Vec::new();
        for (i, &p) in self.route.iter().enumerate() {
            if p == NONE {
                continue;
            }
            match runs.last_mut() {
                Some(r) if r[2] == p && r[0] + r[1] == i as u32 => r[1] += 1,
                _ => runs.push([i as u32, 1, p]),
            }
        }
        o.extend_from_slice(&(runs.len() as u32).to_le_bytes());
        for r in runs {
            for v in r {
                o.extend_from_slice(&v.to_le_bytes());
            }
        }
        o.extend_from_slice(&(self.sources.len() as u32).to_le_bytes());
        for &(s, n) in &self.sources {
            o.extend_from_slice(&s.to_le_bytes());
            o.extend_from_slice(&n.to_le_bytes());
        }
        o.extend_from_slice(&(self.order.len() as u32).to_le_bytes());
        for &p in &self.order {
            o.extend_from_slice(&p.to_le_bytes());
        }
        let sum = sha256(&o);
        o.extend_from_slice(&sum);
        o
    }

    /// Reads a side file (checks its own SHA-256 and every value).
    pub fn decode(bytes: &[u8]) -> Result<Index> {
        if bytes.len() < 12 + 32 || bytes[..8] != LAZY_MAGIC {
            return Err(Error::BadMagic);
        }
        let (body, sum) = bytes.split_at(bytes.len() - 32);
        if sha256(body) != *sum {
            return Err(Error::Checksum);
        }
        let mut c = Cur { b: body, at: 8 };
        let version = c.u32()?;
        if version != LAZY_VERSION {
            return Err(Error::Version { found: version, expected: LAZY_VERSION });
        }
        let (snap_len, config_hash, content_hash, head_len, data_len) =
            (c.u64()?, c.u64()?, c.u64()?, c.u64()?, c.u64()?);
        if data_len > 1 << 40 || head_len > snap_len {
            return Err(Error::invalid("side file sizes"));
        }
        let n = c.u32()? as usize;
        let mut pieces = Vec::with_capacity(n.min(1 << 20));
        let mut end = head_len + 16;
        for _ in 0..n {
            let at = c.u64()?;
            let len = c.u32()?;
            let sha256: [u8; 32] = c.take(32)?.try_into().expect("32");
            if at != end || len == 0 {
                return Err(Error::invalid("pieces not contiguous"));
            }
            end = at + u64::from(len);
            pieces.push(Piece { at, len, sha256 });
        }
        if end != snap_len {
            return Err(Error::invalid("pieces do not cover the RAM section"));
        }
        let pages = (data_len as usize).div_ceil(BLOCK);
        let mut route = vec![NONE; pages];
        for _ in 0..c.u32()? {
            let (first, k, p) = (c.u32()? as usize, c.u32()? as usize, c.u32()?);
            if p as usize >= n || first.checked_add(k).is_none_or(|e| e > pages) {
                return Err(Error::invalid("page run"));
            }
            for r in &mut route[first..first + k] {
                if *r != NONE {
                    return Err(Error::invalid("page routed twice"));
                }
                *r = p;
            }
        }
        let mut sources = Vec::new();
        for _ in 0..c.u32()? {
            let (s, k) = (c.u32()?, c.u32()?);
            if s as usize >= pages {
                return Err(Error::invalid("source page"));
            }
            sources.push((s, k));
        }
        let mut order = Vec::new();
        for _ in 0..c.u32()? {
            order.push(c.u32()?);
        }
        if c.at != body.len() {
            return Err(Error::invalid("side file longer than its content"));
        }
        let counts = counts_of(&route, n);
        let mut ix = Index {
            snap_len,
            config_hash,
            content_hash,
            head_len,
            data_len,
            pieces,
            route,
            counts,
            sources,
            order: Vec::new(),
        };
        ix.set_order(&order);
        Ok(ix)
    }
}

fn counts_of(route: &[u32], n: usize) -> Vec<u32> {
    let mut counts = vec![0u32; n];
    for &p in route {
        if p != NONE {
            counts[p as usize] += 1;
        }
    }
    counts
}

/// How a piece's bytes are fetched (blocking: inside a guest memory access).
pub type Fetch<'a> = dyn FnMut(u32, &Piece) -> std::result::Result<Vec<u8>, String> + 'a;

/// Raw pieces kept after a fetch made only for an encoding-2 source, for
/// their own fill.
const KEEP_RAW: usize = 16;

/// Fills the RAM piece by piece from an [`Index`]: which pieces are filled,
/// and the bytes of encoding-2 sources still to be copied by pages of other
/// pieces (as they were in the snapshot: the guest may have changed them
/// since).
pub struct Loader {
    pub index: Index,
    filled: Vec<bool>,
    left: usize,
    /// Source page -> copies still expected (the side file's hint).
    want: HashMap<u32, u32>,
    kept: HashMap<u32, Box<[u8]>>,
    raw: VecDeque<(u32, Vec<u8>)>,
    /// Copies whose source is in a piece not filled yet, by that piece:
    /// (page, source). Written when it is filled, so a copy never costs a
    /// fetch of its own (ADR 0078).
    waiting: HashMap<u32, Vec<(usize, usize)>>,
    /// The piece now holding each waiting copy (for [`Loader::route`]).
    redirect: HashMap<usize, u32>,
    /// Pieces fetched (also again, for a source) and their bytes.
    pub fetched: u64,
    pub fetched_bytes: u64,
    /// A piece whose bytes the caller has checked against its SHA-256
    /// already ([`Loader::trust`]).
    trusted: Option<u32>,
}

impl Loader {
    pub fn new(index: Index) -> Self {
        let left = index.pieces.len();
        let want = index.sources.iter().copied().collect();
        Loader {
            filled: vec![false; index.pieces.len()],
            index,
            left,
            want,
            kept: HashMap::new(),
            raw: VecDeque::new(),
            waiting: HashMap::new(),
            redirect: HashMap::new(),
            fetched: 0,
            fetched_bytes: 0,
            trusted: None,
        }
    }

    /// The next bytes fetched for piece `p` were checked by the caller
    /// against `index.pieces[p].sha256` (a host that hashes what it
    /// downloads off the guest's threads, ADR 0078): their SHA-256 is not
    /// computed again. Their length, and everything the entries say (the
    /// pages they write, their count), still is. `None`: every piece checked
    /// here.
    pub fn trust(&mut self, p: Option<u32>) {
        self.trusted = p;
    }

    /// The piece whose fill writes page `page` now: its own, or for a copy
    /// waiting for its source, the source's piece. `None`: a zero page.
    pub fn route(&self, page: usize) -> Option<u32> {
        self.redirect.get(&page).copied().or_else(|| self.index.piece_of(page))
    }

    /// Pieces not filled yet.
    pub fn left(&self) -> usize {
        self.left
    }

    pub fn is_filled(&self, p: u32) -> bool {
        self.filled[p as usize]
    }

    /// Bytes of kept encoding-2 sources.
    pub fn kept_bytes(&self) -> usize {
        self.kept.values().map(|b| b.len()).sum()
    }

    fn get(&mut self, p: u32, fetch: &mut Fetch<'_>) -> Result<Vec<u8>> {
        if let Some(i) = self.raw.iter().position(|(q, _)| *q == p) {
            return Ok(self.raw.remove(i).expect("there").1);
        }
        let piece = &self.index.pieces[p as usize];
        let b = fetch(p, piece).map_err(|e| Error::invalid(format!("piece {p}: {e}")))?;
        self.fetched += 1;
        self.fetched_bytes += b.len() as u64;
        if b.len() != piece.len as usize || (self.trusted != Some(p) && sha256(&b) != piece.sha256) {
            return Err(Error::invalid(format!("piece {p}: SHA-256 differs")));
        }
        Ok(b)
    }

    /// The snapshot bytes of page `src`, a copy source: kept, or decoded
    /// again from its piece.
    fn source(&mut self, src: usize, fetch: &mut Fetch<'_>) -> Result<Box<[u8]>> {
        if let Some(b) = self.kept.get(&(src as u32)) {
            return Ok(b.clone());
        }
        let q =
            self.index.piece_of(src).ok_or_else(|| Error::invalid(format!("source {src} not written")))?;
        let bytes = self.get(q, fetch)?;
        let mut found = None;
        let dl = self.index.data_len as usize;
        let mut c = Cur { b: &bytes, at: 0 };
        let mut buf = Vec::new();
        while c.at < bytes.len() && found.is_none() {
            if let Entry::Data { kind, blocks, bytes: enc } = entry(&mut c, dl)?
                && let Some(k) = blocks.iter().position(|&i| i == src)
            {
                decode_data(kind, &blocks, enc, dl, &mut buf)?;
                let off: usize = blocks[..k].iter().map(|&i| block_len(dl, i)).sum();
                found = Some(buf[off..off + block_len(dl, src)].into());
            }
        }
        if !self.filled[q as usize] {
            self.raw.push_back((q, bytes));
            if self.raw.len() > KEEP_RAW {
                self.raw.pop_front();
            }
        }
        found.ok_or_else(|| Error::invalid(format!("source {src} not in its piece {q}")))
    }

    /// Fills piece `p` (nothing if it is filled already): its bytes from
    /// `fetch` (checked), every page it writes given to `put` (page index,
    /// bytes). Returns the pages written.
    pub fn fill(
        &mut self,
        p: u32,
        fetch: &mut Fetch<'_>,
        put: &mut dyn FnMut(usize, &[u8]),
    ) -> Result<usize> {
        if self.filled[p as usize] {
            return Ok(0);
        }
        let bytes = self.get(p, fetch)?;
        let dl = self.index.data_len as usize;
        let mut c = Cur { b: &bytes, at: 0 };
        let mut buf = Vec::new();
        // This piece's decoded pages (for copies of them inside it).
        let mut mine: HashMap<usize, Box<[u8]>> = HashMap::new();
        let mut same = Vec::new();
        let mut n = 0usize;
        while c.at < bytes.len() {
            match entry(&mut c, dl)? {
                Entry::Data { kind, blocks, bytes: enc } => {
                    decode_data(kind, &blocks, enc, dl, &mut buf)?;
                    let mut at = 0;
                    for &i in &blocks {
                        if self.index.route[i] != p {
                            return Err(Error::invalid(format!(
                                "piece {p} writes page {i}, routed elsewhere"
                            )));
                        }
                        let l = block_len(dl, i);
                        let data = &buf[at..at + l];
                        put(i, data);
                        n += 1;
                        if self.want.contains_key(&(i as u32)) {
                            self.kept.insert(i as u32, data.into());
                        }
                        mine.insert(i, data.into());
                        at += l;
                    }
                }
                Entry::Same { dest, src } => same.push((dest, src)),
            }
        }
        for (dest, src) in same {
            if self.index.route[dest] != p {
                return Err(Error::invalid(format!("piece {p} writes page {dest}, routed elsewhere")));
            }
            n += 1;
            if let Some(d) = mine.get(&src) {
                put(dest, d);
                continue;
            }
            let q = self
                .index
                .piece_of(src)
                .ok_or_else(|| Error::invalid(format!("copy of page {src}, not written")))?;
            if q == p {
                return Err(Error::invalid(format!("piece {p}: copy of page {src} before it")));
            }
            let data = if !self.kept.contains_key(&(src as u32)) && !self.filled[q as usize] {
                // The source's piece is not here yet: the copy is written
                // when it is (an access to the page before then fills it).
                self.waiting.entry(q).or_default().push((dest, src));
                self.redirect.insert(dest, q);
                None
            } else {
                Some(self.source(src, fetch)?)
            };
            if let Some(k) = self.want.get_mut(&(src as u32)) {
                *k = k.saturating_sub(1);
                if *k == 0 {
                    self.want.remove(&(src as u32));
                    self.kept.remove(&(src as u32));
                }
            }
            if let Some(d) = data {
                put(dest, &d);
            }
        }
        // The copies that waited for this piece's pages.
        for (dest, src) in self.waiting.remove(&p).unwrap_or_default() {
            let d = mine.get(&src).ok_or_else(|| Error::invalid(format!("piece {p} lacks page {src}")))?;
            put(dest, d);
            self.redirect.remove(&dest);
        }
        if n != self.index.counts[p as usize] as usize {
            return Err(Error::invalid(format!(
                "piece {p} wrote {n} pages, the side file says {}",
                self.index.counts[p as usize]
            )));
        }
        self.filled[p as usize] = true;
        self.left -= 1;
        Ok(n)
    }
}

/// True if `head` (the first bytes of a snapshot) is the head `index` was made
/// for: same magic, length, configuration hash, checksum and `RAM ` section
/// header.
pub fn head_matches(index: &Index, head: &[u8]) -> bool {
    head.len() as u64 == index.head_len
        && head.len() >= HEADER_LEN + 12
        && head[..8] == MAGIC
        && head[20..28] == (index.snap_len - HEADER_LEN as u64).to_le_bytes()
        && head[12..20] == index.config_hash.to_le_bytes()
        && head[28..36] == index.content_hash.to_le_bytes()
        && head[head.len() - 12..head.len() - 8] == *b"RAM "
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Level, Writer, encode_file};

    /// A snapshot-like file: a head section and a RAM section of `ram` at `level`.
    fn file_of(ram: &[u8], level: Level) -> Vec<u8> {
        let mut w = Writer::new();
        w.set_level(level);
        w.section(b"HEAD", |w| w.bytes(b"devices"));
        w.section(b"RAM ", |w| crate::compress(w, ram));
        encode_file(0x1234, &w.into_bytes())
    }

    /// RAM with zero pages, repeated pages (near and far), random pages and
    /// a short last page.
    fn ram() -> Vec<u8> {
        let pages = 700;
        let mut r = vec![0u8; pages * BLOCK - 100];
        let mut x = 0x9e37_79b9_7f4a_7c15u64;
        for p in 0..pages {
            let page = &mut r[p * BLOCK..((p + 1) * BLOCK).min(pages * BLOCK - 100)];
            match p % 7 {
                0 => {}
                1 | 2 => {
                    for b in page.iter_mut() {
                        x = x.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1442695040888963407);
                        *b = (x >> 59) as u8;
                    }
                }
                3 => page.fill((p % 3) as u8 + 1),
                _ => {
                    for (i, b) in page.iter_mut().enumerate() {
                        *b = (i / 16 + p) as u8;
                    }
                }
            }
        }
        r
    }

    fn fill_all(ix: &Index, file: &[u8], order: &[u32]) -> (Vec<u8>, Loader) {
        let mut out = vec![0xebu8; ix.data_len as usize];
        let mut seen = vec![false; ix.pages()];
        for (i, s) in seen.iter_mut().enumerate() {
            if ix.piece_of(i).is_none() {
                *s = true;
                out[i * BLOCK..((i + 1) * BLOCK).min(ix.data_len as usize)].fill(0);
            }
        }
        let mut l = Loader::new(ix.clone());
        let mut fetch = |_: u32, p: &Piece| Ok(file[p.at as usize..p.at as usize + p.len as usize].to_vec());
        for &p in order {
            l.fill(p, &mut fetch, &mut |i, d| {
                assert!(!std::mem::replace(&mut seen[i], true), "page {i} written twice");
                out[i * BLOCK..i * BLOCK + d.len()].copy_from_slice(d);
            })
            .unwrap();
        }
        assert!(seen.iter().all(|&s| s), "every page written");
        assert_eq!(l.left(), 0);
        (out, l)
    }

    #[test]
    fn pieces_in_any_order_give_the_ram() {
        let r = ram();
        for level in [Level::Fast, Level::Small] {
            let file = file_of(&r, level);
            for target in [1, 5000, PIECE_TARGET] {
                let ix = Index::build(&file, target).unwrap();
                assert_eq!(Index::decode(&ix.encode()).unwrap(), ix, "{level:?} {target}: round trip");
                assert!(head_matches(&ix, &file[..ix.head_len as usize]));
                let n = ix.pieces.len() as u32;
                let fwd: Vec<u32> = (0..n).collect();
                let back: Vec<u32> = (0..n).rev().collect();
                let mut mixed: Vec<u32> = (0..n).collect();
                mixed.sort_by_key(|&p| (p * 7919) % n.max(1));
                for order in [fwd, back, mixed] {
                    let (out, l) = fill_all(&ix, &file, &order);
                    assert!(out == r, "{level:?} {target}: RAM");
                    assert_eq!(l.kept_bytes(), 0, "kept sources released");
                    // Copies across pieces cost no fetch of their own: each
                    // piece is fetched once, in any order.
                    assert_eq!(l.fetched, u64::from(n), "{level:?} {target}: fetches");
                }
            }
        }
    }

    #[test]
    fn damaged_pieces_and_side_files_are_refused() {
        let r = ram();
        let file = file_of(&r, Level::Small);
        let ix = Index::build(&file, 5000).unwrap();
        // A damaged piece: refused before any page is written.
        let mut l = Loader::new(ix.clone());
        let mut bad = |_: u32, p: &Piece| {
            let mut b = file[p.at as usize..p.at as usize + p.len as usize].to_vec();
            b[3] ^= 1;
            Ok(b)
        };
        let mut wrote = 0;
        assert!(l.fill(0, &mut bad, &mut |_, _| wrote += 1).is_err());
        assert_eq!(wrote, 0);
        // A damaged side file.
        let mut e = ix.encode();
        e[40] ^= 1;
        assert_eq!(Index::decode(&e), Err(Error::Checksum));
        // A side file whose routing lies (with a valid own checksum): the
        // piece's own entries contradict it.
        let mut lie = ix.clone();
        let (a, b) = (
            (0..lie.pages()).find(|&i| lie.route[i] == 0).unwrap(),
            (0..lie.pages()).find(|&i| lie.route[i] == 1).unwrap(),
        );
        lie.route.swap(a, b);
        let mut l = Loader::new(lie);
        let mut fetch = |_: u32, p: &Piece| Ok(file[p.at as usize..p.at as usize + p.len as usize].to_vec());
        assert!(l.fill(0, &mut fetch, &mut |_, _| {}).is_err());
        // Another snapshot's head.
        let other = file_of(&r[..r.len() - 4096], Level::Small);
        assert!(!head_matches(&ix, &other[..ix.head_len as usize]));
    }
}
