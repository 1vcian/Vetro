//! Reading a snapshot pulled from its source in chunks (ADR 0088, step 3).
//!
//! A [`Reader`] hands out slices of a buffer that holds the whole content, so
//! a restore through it holds the whole part before the RAM at once: after a
//! large install that is more than a gigabyte of compressed disk clusters in
//! the browser's heap, on top of the clusters decompressed from it. A
//! [`PullReader`] reads the same bytes from a source that fills a small
//! window (`pull(buf) -> bytes written`): the large items (disk clusters, GPU
//! contents) are decompressed straight from the window into where they live,
//! and a small part can still be read by the classic code ([`PullReader::take`],
//! [`PullReader::parse`]).
//!
//! [`Input`] is what both readers offer: the restorers on the heavy path
//! are written once against it.

use crate::{BLOCK, Error, Hash64, Reader, Result, blocks};

/// What a restorer reads from: a [`Reader`] over a buffer or a
/// [`PullReader`] over a source. The methods are those of [`Reader`], with
/// the same checks.
pub trait Input {
    /// The next `n` bytes; [`Error::Truncated`] past the end of the current
    /// part (a section, a region).
    fn take(&mut self, n: usize) -> Result<&[u8]>;
    /// Bytes left in the current part.
    fn left(&self) -> usize;

    fn u8(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> Result<u16> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().expect("2 bytes")))
    }
    fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().expect("4 bytes")))
    }
    fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().expect("8 bytes")))
    }
    /// Only 0 or 1.
    fn bool(&mut self) -> Result<bool> {
        match Input::u8(self)? {
            0 => Ok(false),
            1 => Ok(true),
            v => Err(Error::invalid(format!("boolean {v}"))),
        }
    }
    /// A length, at most the bytes left divided by `min_item` (as
    /// [`Reader::len_of`]).
    fn len_of(&mut self, min_item: usize) -> Result<usize> {
        let n = Input::u64(self)?;
        if n > (self.left() / min_item.max(1)) as u64 {
            return Err(Error::Truncated);
        }
        Ok(n as usize)
    }
    /// Bytes preceded by their length, copied.
    fn vec(&mut self) -> Result<Vec<u8>> {
        let n = Input::len_of(self, 1)?;
        Ok(self.take(n)?.to_vec())
    }
    fn string(&mut self) -> Result<String> {
        String::from_utf8(Input::vec(self)?).map_err(|_| Error::invalid("non-UTF-8 string"))
    }
    /// `None` = 0; `Some` = 1 followed by the value (as [`Reader::opt`]).
    fn opt<T>(&mut self, f: impl FnOnce(&mut Self) -> Result<T>) -> Result<Option<T>>
    where
        Self: Sized,
    {
        match Input::u8(self)? {
            0 => Ok(None),
            1 => f(self).map(Some),
            v => Err(Error::invalid(format!("option {v}"))),
        }
    }
    /// A sequence (as [`Reader::seq`]); every element takes at least
    /// `min_item` bytes.
    fn seq<T>(&mut self, min_item: usize, mut f: impl FnMut(&mut Self) -> Result<T>) -> Result<Vec<T>>
    where
        Self: Sized,
    {
        let n = Input::len_of(self, min_item)?;
        let mut v = Vec::with_capacity(n);
        for _ in 0..n {
            v.push(f(self)?);
        }
        Ok(v)
    }
    /// Checks that a saved configuration value is the expected one.
    fn expect_u64(&mut self, what: &str, expected: u64) -> Result<()> {
        let v = Input::u64(self)?;
        if v != expected {
            return Err(Error::invalid(format!("{what}: {v} in the snapshot, {expected} in this machine")));
        }
        Ok(())
    }
    /// Data written with [`compress`](crate::compress) into `out`, which must
    /// have the same length and be zero already.
    fn decompress_into(&mut self, out: &mut [u8]) -> Result<()>
    where
        Self: Sized,
    {
        blocks::decode(&mut AsSource(self), out.len(), &mut blocks::Slice(out), &mut |_| {})
    }
    /// Data written with [`compress`](crate::compress), into a new vector.
    fn decompress(&mut self) -> Result<Vec<u8>>
    where
        Self: Sized,
    {
        let len = self.peek_u64()?;
        // Limit against corrupted files (as `crate::decompress`).
        if len > 1 << 40 {
            return Err(Error::invalid(format!("data of {len} bytes")));
        }
        let mut out = vec![0u8; len as usize];
        self.decompress_into(&mut out)?;
        Ok(out)
    }
    /// The next u64, not consumed.
    fn peek_u64(&mut self) -> Result<u64>;
}

/// An [`Input`] as the block decoder's source.
struct AsSource<'a, I: Input>(&'a mut I);

impl<I: Input> blocks::Source for AsSource<'_, I> {
    fn take(&mut self, n: usize) -> Result<&[u8]> {
        self.0.take(n)
    }
}

impl Input for Reader<'_> {
    fn take(&mut self, n: usize) -> Result<&[u8]> {
        self.raw(n)
    }
    fn left(&self) -> usize {
        self.remaining()
    }
    fn peek_u64(&mut self) -> Result<u64> {
        self.clone().u64()
    }
}

/// The source of a [`PullReader`]: fills the buffer with the next bytes and
/// returns how many (0 = no more).
pub type Pull<'p> = &'p mut dyn FnMut(&mut [u8]) -> usize;

/// Bytes a [`PullReader`] asks its source for at a time, by default.
pub const WINDOW: usize = 1 << 20;

/// A reader of `len` bytes pulled from a source through a window of about
/// [`WINDOW`] bytes (module documentation). A read larger than the window
/// grows it for that read. Every byte pulled can be fed to a [`Hash64`]
/// ([`PullReader::hashing`]): the file's checksum is checked as it arrives.
pub struct PullReader<'p> {
    pull: Pull<'p>,
    buf: Vec<u8>,
    /// Unread bytes of the window: `buf[start..end]`.
    start: usize,
    end: usize,
    /// Bytes the source still has to give.
    unpulled: u64,
    /// Bytes read so far.
    pos: u64,
    /// Where the current part ends (a position).
    limit: u64,
    hash: Option<Hash64>,
}

impl core::fmt::Debug for PullReader<'_> {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("PullReader").field("pos", &self.pos).field("limit", &self.limit).finish()
    }
}

/// A part entered with [`PullReader::enter`], to be closed with
/// [`PullReader::leave`].
#[must_use = "a part is closed with PullReader::leave"]
#[derive(Debug)]
pub struct Part {
    outer: u64,
    tag: [u8; 4],
}

impl<'p> PullReader<'p> {
    /// A reader of the `len` bytes `pull` gives, asking for about `window`
    /// bytes at a time.
    pub fn new(pull: Pull<'p>, len: u64, window: usize) -> Self {
        PullReader {
            pull,
            buf: vec![0; window.max(64)],
            start: 0,
            end: 0,
            unpulled: len,
            pos: 0,
            limit: len,
            hash: None,
        }
    }

    /// Every byte pulled from now on goes into `h` ([`PullReader::into_hash`]).
    pub fn hashing(&mut self, h: Hash64) {
        self.hash = Some(h);
    }

    /// The hash fed by [`PullReader::hashing`].
    pub fn into_hash(self) -> Option<Hash64> {
        self.hash
    }

    /// Bytes read so far.
    pub fn pos(&self) -> u64 {
        self.pos
    }

    /// Bytes left in the current part.
    pub fn remaining(&self) -> u64 {
        self.limit - self.pos
    }

    /// Bytes the reader holds now (its window), for measurements.
    pub fn window_bytes(&self) -> usize {
        self.buf.len()
    }

    /// At least `n` unread bytes in the window (`n` within the current part).
    fn fill(&mut self, n: usize) -> Result<()> {
        if (n as u64) > self.remaining() {
            return Err(Error::Truncated);
        }
        if self.end - self.start >= n {
            return Ok(());
        }
        if n > self.buf.len() {
            self.buf.resize(n, 0);
        }
        self.buf.copy_within(self.start..self.end, 0);
        self.end -= self.start;
        self.start = 0;
        while self.end < n {
            self.pull_some(self.buf.len())?;
        }
        Ok(())
    }

    /// One call to the source, into the window after `end`, at most up to `upto`.
    fn pull_some(&mut self, upto: usize) -> Result<()> {
        let cap = (upto - self.end).min(usize::try_from(self.unpulled).unwrap_or(usize::MAX));
        if cap == 0 {
            return Err(Error::Truncated);
        }
        let got = (self.pull)(&mut self.buf[self.end..self.end + cap]);
        if got == 0 || got > cap {
            return Err(Error::Truncated);
        }
        if let Some(h) = self.hash.as_mut() {
            h.update(&self.buf[self.end..self.end + got]);
        }
        self.end += got;
        self.unpulled -= got as u64;
        Ok(())
    }

    /// The next `n` bytes, from the window.
    pub fn raw(&mut self, n: usize) -> Result<&[u8]> {
        self.fill(n)?;
        let at = self.start;
        self.start += n;
        self.pos += n as u64;
        Ok(&self.buf[at..at + n])
    }

    /// Skips `n` bytes.
    pub fn skip(&mut self, mut n: u64) -> Result<()> {
        if n > self.remaining() {
            return Err(Error::Truncated);
        }
        while n > 0 {
            let k = n.min(self.buf.len() as u64) as usize;
            self.raw(k)?;
            n -= k as u64;
        }
        Ok(())
    }

    /// The next `n` bytes in a buffer of their own, for the classic
    /// [`Reader`] (a small part of the state).
    pub fn take_vec(&mut self, n: u64) -> Result<Vec<u8>> {
        if n > self.remaining() {
            return Err(Error::Truncated);
        }
        let n = n as usize;
        let mut out = Vec::with_capacity(n);
        while out.len() < n {
            let k = (n - out.len()).min(self.buf.len());
            out.extend_from_slice(self.raw(k)?);
        }
        Ok(out)
    }

    /// Runs the classic reader `f` on the bytes the window holds (up to the
    /// end of the current part or about [`WINDOW`] bytes) and consumes what
    /// it read: for a small piece of state whose length is only known by
    /// reading it. A piece longer than the window is refused.
    pub fn parse<T>(&mut self, f: impl for<'r> FnOnce(&mut Reader<'r>) -> Result<T>) -> Result<T> {
        let want = self.remaining().min(self.buf.len() as u64) as usize;
        if self.end - self.start < want {
            self.buf.copy_within(self.start..self.end, 0);
            self.end -= self.start;
            self.start = 0;
            while self.end < want {
                self.pull_some(want)?;
            }
        }
        let mut r = Reader::new(&self.buf[self.start..self.start + want]);
        let out = f(&mut r);
        let used = r.position();
        if matches!(out, Err(Error::Truncated)) && (want as u64) < self.remaining() {
            return Err(Error::invalid(format!(
                "a piece of state larger than the restore's window ({want} bytes)"
            )));
        }
        let v = out?;
        self.start += used;
        self.pos += used as u64;
        Ok(v)
    }

    /// The tag of the next section, not consumed (None at the end of the part).
    pub fn peek_tag(&mut self) -> Result<Option<[u8; 4]>> {
        if self.remaining() < 4 {
            return Ok(None);
        }
        self.fill(4)?;
        Ok(Some(self.buf[self.start..self.start + 4].try_into().expect("4 bytes")))
    }

    /// The header of the next section, which must have tag `tag`: its
    /// length, checked against the current part. The section's content
    /// follows.
    pub fn section_header(&mut self, tag: &[u8; 4]) -> Result<u64> {
        let found: [u8; 4] = self.raw(4)?.try_into().expect("4 bytes");
        if &found != tag {
            return Err(Error::Section { expected: *tag, found });
        }
        let n = Input::u64(self)?;
        if n > self.remaining() {
            return Err(Error::Truncated);
        }
        Ok(n)
    }

    /// The next `len` bytes become the current part (reads past them are
    /// [`Error::Truncated`]) until [`PullReader::leave`]; `tag` names it in
    /// errors.
    pub fn enter(&mut self, tag: &[u8; 4], len: u64) -> Result<Part> {
        if len > self.remaining() {
            return Err(Error::Truncated);
        }
        let outer = self.limit;
        self.limit = self.pos + len;
        Ok(Part { outer, tag: *tag })
    }

    /// Closes a part: it must have been read whole (as [`Reader::finish`]).
    pub fn leave(&mut self, p: Part) -> Result<()> {
        let left = self.remaining();
        self.limit = p.outer;
        if left != 0 {
            return Err(Error::Trailing { section: p.tag, bytes: left as usize });
        }
        Ok(())
    }

    /// Section `tag`, its content read by `f` (given its length), which must
    /// read it whole.
    pub fn section<T>(&mut self, tag: &[u8; 4], f: impl FnOnce(&mut Self, u64) -> Result<T>) -> Result<T> {
        let len = self.section_header(tag)?;
        let part = self.enter(tag, len)?;
        let v = f(self, len)?;
        self.leave(part)?;
        Ok(v)
    }

    /// The next `len` bytes read whole by the classic reader `f`
    /// (materialised: small states only).
    pub fn with_taken<T>(
        &mut self,
        len: u64,
        f: impl for<'r> FnOnce(&mut Reader<'r>) -> Result<T>,
    ) -> Result<T> {
        let bytes = self.take_vec(len)?;
        let mut r = Reader::new(&bytes);
        let v = f(&mut r)?;
        r.finish()?;
        Ok(v)
    }

    /// A state of `len` bytes restored by its classic [`Snapshot::restore`]
    /// (materialised: small states only).
    pub fn restore_taken<S: crate::Snapshot + ?Sized>(&mut self, len: u64, s: &mut S) -> Result<()> {
        self.with_taken(len, |r| s.restore(r))
    }
}

impl Input for PullReader<'_> {
    fn take(&mut self, n: usize) -> Result<&[u8]> {
        self.raw(n)
    }
    fn left(&self) -> usize {
        usize::try_from(self.remaining()).unwrap_or(usize::MAX)
    }
    fn peek_u64(&mut self) -> Result<u64> {
        self.fill(8)?;
        Ok(u64::from_le_bytes(self.buf[self.start..self.start + 8].try_into().expect("8 bytes")))
    }
}

/// `f` on a [`PullReader`] over `bytes`, given in pieces of at most `piece`
/// bytes through a window of `window` bytes; `f` must read them all (as
/// [`Reader::finish`]). For tests and tools: the same reads as from a pulled
/// file.
pub fn read_pulled<T>(
    bytes: &[u8],
    piece: usize,
    window: usize,
    f: impl FnOnce(&mut PullReader<'_>) -> Result<T>,
) -> Result<T> {
    let mut at = 0;
    let mut src = |buf: &mut [u8]| {
        let k = buf.len().min(piece.max(1)).min(bytes.len() - at);
        buf[..k].copy_from_slice(&bytes[at..at + k]);
        at += k;
        k
    };
    let mut pr = PullReader::new(&mut src, bytes.len() as u64, window);
    let v = f(&mut pr)?;
    match pr.remaining() {
        0 => Ok(v),
        n => Err(Error::Trailing { section: *b"    ", bytes: n as usize }),
    }
}

// The window must hold at least one whole block entry header; a block's
// data larger than the window grows it for that read.
const _: () = assert!(WINDOW >= 2 * BLOCK);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Level, Writer, compress, decompress};

    fn noise(n: usize, seed: u64) -> Vec<u8> {
        let mut x = seed | 1;
        (0..n)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                (x >> 24) as u8
            })
            .collect()
    }

    /// Something like a device chain: nested sections, small fields, large
    /// compressed data (text, noise, zeros, repeated blocks).
    fn write(w: &mut Writer, big: &[u8], small: &[u8]) {
        w.section(b"HEAD", |w| {
            w.u32(7);
            w.str("vetro");
        });
        w.section(b"PLAT", |w| {
            w.u64(3);
            w.section(b"VDEV", |w| {
                w.bool(true);
                w.seq([1u64, 2, 3], |w, x| w.u64(x));
                compress(w, big);
                w.u16(0xbeef);
                compress(w, small);
            });
            w.u8(9);
        });
        w.section(b"RAM ", |w| compress(w, small));
    }

    fn data() -> (Vec<u8>, Vec<u8>) {
        let mut big = Vec::new();
        for i in 0..200usize {
            match i % 5 {
                0 => big.extend(vec![0u8; BLOCK]),
                1 => big.extend(noise(BLOCK, i as u64)),
                2 => big.extend(format!("cluster {i} of an app. ").bytes().cycle().take(BLOCK)),
                3 => big.extend(noise(BLOCK, 7)),
                _ => big.extend(noise(BLOCK, 3).iter().map(|b| b & 3)),
            }
        }
        big.extend(noise(777, 1));
        (big, noise(3 * BLOCK, 99))
    }

    /// The three ways a Writer writes (buffered, counted then streamed, at
    /// both levels) give files a PullReader reads to the same values as a
    /// Reader, with windows from smaller than one compressed block up, and
    /// with sources that give a few bytes at a time.
    #[test]
    fn pulled_reads_what_reader_reads() {
        let (big, small) = data();
        let mut files = Vec::new();
        for level in [Level::Fast, Level::Small] {
            let mut w = Writer::new();
            w.set_level(level);
            write(&mut w, &big, &small);
            let buffered = w.into_bytes();
            let (n, lens) = Writer::count(level, |w| write(w, &big, &small));
            let mut streamed = Vec::new();
            Writer::stream(level, lens, &mut |c| streamed.extend_from_slice(c), |w| write(w, &big, &small));
            assert_eq!(n, streamed.len() as u64);
            assert!(streamed == buffered, "{level:?}: streamed and buffered differ");
            files.push(buffered);
        }
        let mut d = Writer::deferred(0);
        write(&mut d, &big, &small);
        let (plan, raw) = d.into_plan(0, 0);
        let deferred = crate::deferred::assemble(plan, &raw, 4096).unwrap();
        assert!(deferred[deferred.len() - files[0].len()..] == files[0][..], "deferred and buffered differ");

        for file in &files {
            // What a Reader reads.
            let mut r = Reader::new(file);
            let mut h = r.section(b"HEAD").unwrap();
            let want_head = (h.u32().unwrap(), h.string().unwrap());
            let mut p = r.section(b"PLAT").unwrap();
            assert_eq!(p.u64().unwrap(), 3);
            let mut v = p.section(b"VDEV").unwrap();
            assert!(v.bool().unwrap());
            assert_eq!(v.seq(8, |r| r.u64()).unwrap(), [1, 2, 3]);
            assert!(decompress(&mut v).unwrap() == big);

            for window in [64usize, 1000, BLOCK + 1, 1 << 20] {
                for piece in [1usize, 13, 4096, usize::MAX] {
                    if piece == 1 && window > 1000 {
                        continue;
                    }
                    let mut at = 0;
                    let mut src = |buf: &mut [u8]| {
                        let k = buf.len().min(piece).min(file.len() - at);
                        buf[..k].copy_from_slice(&file[at..at + k]);
                        at += k;
                        k
                    };
                    let mut pr = PullReader::new(&mut src, file.len() as u64, window);
                    pr.hashing(Hash64::new(file.len() as u64));
                    let what = format!("window {window}, pieces of {piece}");
                    let head = pr
                        .section(b"HEAD", |pr, len| {
                            let b = pr.take_vec(len)?;
                            let mut r = Reader::new(&b);
                            Ok((r.u32()?, r.string()?))
                        })
                        .unwrap();
                    assert_eq!(head, want_head, "{what}");
                    assert_eq!(pr.peek_tag().unwrap(), Some(*b"PLAT"));
                    pr.section(b"PLAT", |pr, _| {
                        assert_eq!(Input::u64(pr)?, 3);
                        pr.section(b"VDEV", |pr, _| {
                            let (flag, seq) = pr.parse(|r| Ok((r.bool()?, r.seq(8, |r| r.u64())?)))?;
                            assert!(flag);
                            assert_eq!(seq, [1, 2, 3]);
                            let mut out = vec![0u8; big.len()];
                            assert_eq!(pr.peek_u64()?, big.len() as u64);
                            pr.decompress_into(&mut out)?;
                            assert!(out == big, "{what}: big data");
                            assert_eq!(Input::u16(pr)?, 0xbeef);
                            assert!(pr.decompress()? == small, "{what}: small data");
                            Ok(())
                        })?;
                        assert_eq!(Input::u8(pr)?, 9);
                        Ok(())
                    })
                    .unwrap();
                    let len = pr.section_header(b"RAM ").unwrap();
                    pr.skip(len).unwrap();
                    assert_eq!(pr.remaining(), 0);
                    // A frame of the small level is the largest single read.
                    let most = window.max(64).max(crate::lzh::FRAME + 4096);
                    assert!(pr.window_bytes() <= most, "{what}: window of {}", pr.window_bytes());
                    let h = pr.into_hash().unwrap();
                    assert_eq!(h.finish(), crate::hash64(file), "{what}: hash of the pulled bytes");
                }
            }
        }
    }

    /// Reads past a part, a part not read whole, a source that ends early,
    /// a wrong tag, a piece longer than the window: errors, never a panic.
    #[test]
    fn pulled_errors() {
        let (big, small) = data();
        let mut w = Writer::new();
        write(&mut w, &big, &small);
        let file = w.into_bytes();
        let run = |len: usize, window: usize, f: &dyn Fn(&mut PullReader) -> Result<()>| {
            let mut at = 0;
            let mut src = |buf: &mut [u8]| {
                let k = buf.len().min(len - at);
                buf[..k].copy_from_slice(&file[at..at + k]);
                at += k;
                k
            };
            let mut pr = PullReader::new(&mut src, file.len() as u64, window);
            f(&mut pr)
        };
        assert_eq!(
            run(file.len(), 1 << 20, &|pr| pr.section_header(b"XXXX").map(|_| ())),
            Err(Error::Section { expected: *b"XXXX", found: *b"HEAD" })
        );
        assert_eq!(
            run(file.len(), 1 << 20, &|pr| pr.section(b"HEAD", |pr, _| Input::u32(pr).map(|_| ()))),
            Err(Error::Trailing { section: *b"HEAD", bytes: 13 })
        );
        assert_eq!(
            run(file.len(), 1 << 20, &|pr| pr.section(b"HEAD", |pr, len| pr.skip(len + 1))),
            Err(Error::Truncated)
        );
        // The source ends before the length it promised.
        assert_eq!(run(100, 64, &|pr| pr.skip(file.len() as u64)), Err(Error::Truncated));
        // A piece of state that does not fit in the window.
        let e = run(file.len(), 64, &|pr| {
            pr.section(b"HEAD", |pr, _| pr.skip(17))?;
            pr.section(b"PLAT", |pr, _| {
                pr.skip(8)?;
                pr.section(b"VDEV", |pr, _| pr.parse(|r| r.raw(500).map(|_| ())))
            })
        });
        assert!(matches!(e, Err(Error::Invalid(_))), "{e:?}");
    }
}
