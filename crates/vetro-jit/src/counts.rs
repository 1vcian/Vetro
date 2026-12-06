//! Execution counters of the translated base blocks (measurements, M4):
//! with [`SysJitConfig::profile`](crate::SysJitConfig::profile) every base
//! block of a compiled region first adds 1 to a u64 of its own
//! ([`translate::module_counted`]). One counter per distinct base block
//! (address, region parameters, instruction words): a region compiled again
//! after an eviction counts on the same one. The report says, per class of
//! instruction executed by the regions, how its code runs (inline, a runtime
//! fast path, `env.simd`; [`translate::path`]), and lists the hottest base
//! blocks with their words, so that the guest's routines can be named
//! offline by their code bytes. Nothing of the guest's execution changes:
//! the counters live outside the guest's state, `JitState` and the area.

use std::collections::HashMap;

use crate::engine::Engine;
use crate::profile::class;
use crate::translate::{self, Region, SysTarget};

/// Distinct base blocks counted at most (8 MiB of counters).
pub const CAP: usize = 1 << 20;

/// A distinct base block's key: address, region parameters, words.
type BbKey = (u64, Option<SysTarget>, Box<[u32]>);

/// A distinct base block.
struct Bb {
    pc: u64,
    sys: Option<SysTarget>,
    words: Box<[u32]>,
    /// Instructions a run executes (a final SVC is not executed).
    steps: u32,
    /// Per instruction executed: the interned "class | path" (filled lazily).
    keys: Option<Box<[u32]>>,
}

pub struct BbCounts {
    /// The counters, when the regions reach host memory (the browser:
    /// `env.mem` is the module's own memory).
    buf: Option<Box<[u64]>>,
    /// Address of counter 0 in `env.mem`.
    pub addr: u32,
    /// Counts taken out of the counters so far.
    acc: Vec<u64>,
    ids: HashMap<BbKey, u32>,
    bbs: Vec<Bb>,
    /// "class | path" strings and their path.
    names: Vec<(String, &'static str)>,
    name_ids: HashMap<String, u32>,
    /// Base blocks compiled without a counter (all taken).
    pub uncounted: u64,
}

impl BbCounts {
    /// Counters reachable by the regions of `engine`: a host buffer if the
    /// engine reaches host memory, otherwise reserved in its memory after
    /// what it holds now.
    pub fn new<E: Engine>(engine: &mut E) -> Self {
        let buf = vec![0u64; CAP].into_boxed_slice();
        let (buf, addr) = match engine.host_address(buf.as_ptr().cast(), CAP * 8) {
            Some(a) => (Some(buf), a),
            None => {
                let a = engine.memory().len().next_multiple_of(65536);
                engine.reserve(a + CAP * 8);
                (None, a as u32)
            }
        };
        BbCounts {
            buf,
            addr,
            acc: Vec::new(),
            ids: HashMap::new(),
            bbs: Vec::new(),
            names: Vec::new(),
            name_ids: HashMap::new(),
            uncounted: 0,
        }
    }

    /// After an engine reset: the counters in its memory again (they were
    /// taken out first, [`BbCounts::harvest`]).
    pub fn after_reset<E: Engine>(&mut self, engine: &mut E) {
        if self.buf.is_none() {
            let a = self.addr as usize;
            engine.reserve(a + CAP * 8);
            engine.memory()[a..a + CAP * 8].fill(0);
        }
    }

    /// The counter addresses of `r`'s base blocks (0: none left).
    pub fn slots(&mut self, r: &Region) -> Vec<u32> {
        r.bbs
            .iter()
            .map(|b| {
                let key = (b.pc, r.sys, b.words.clone().into_boxed_slice());
                let n = self.bbs.len();
                let id = match self.ids.get(&key) {
                    Some(&id) => id,
                    None if n < CAP => {
                        self.ids.insert(key, n as u32);
                        self.bbs.push(Bb {
                            pc: b.pc,
                            sys: r.sys,
                            words: b.words.clone().into_boxed_slice(),
                            steps: b.max_steps() as u32,
                            keys: None,
                        });
                        n as u32
                    }
                    None => {
                        self.uncounted += 1;
                        return 0;
                    }
                };
                self.addr + 8 * id
            })
            .collect()
    }

    /// Moves the counters' values into the totals and zeroes them.
    pub fn harvest<E: Engine>(&mut self, engine: &mut E) {
        let n = self.bbs.len();
        self.acc.resize(n, 0);
        match &mut self.buf {
            Some(b) => {
                for (a, c) in self.acc.iter_mut().zip(b[..n].iter_mut()) {
                    // The regions write the buffer through `env.mem`.
                    // SAFETY: an aligned u64 of the buffer; no region runs now.
                    let v = unsafe { std::ptr::read_volatile(c) };
                    *a += v;
                    unsafe { std::ptr::write_volatile(c, 0) };
                }
            }
            None => {
                let at = self.addr as usize;
                let m = &mut engine.memory()[at..at + n * 8];
                for (a, c) in self.acc.iter_mut().zip(m.as_chunks_mut::<8>().0) {
                    *a += u64::from_le_bytes(*c);
                    c.fill(0);
                }
            }
        }
    }

    fn intern(&mut self, s: String, path: &'static str) -> u32 {
        if let Some(&k) = self.name_ids.get(&s) {
            return k;
        }
        let k = self.names.len() as u32;
        self.name_ids.insert(s.clone(), k);
        self.names.push((s, path));
        k
    }

    /// The "class | path" keys of base block `id`'s instructions.
    fn keys(&mut self, id: usize) -> Box<[u32]> {
        if let Some(k) = &self.bbs[id].keys {
            return k.clone();
        }
        let b = &self.bbs[id];
        let r = Region::linear(b.pc, b.words.to_vec(), b.sys);
        let bits = translate::insn_paths(&r);
        let insns: Vec<_> = r.bbs.iter().flat_map(|b| b.insns.iter().copied()).collect();
        let keys: Box<[u32]> = bits
            .iter()
            .zip(insns.iter())
            .map(|(&p, i)| {
                let name = translate::path::name(p);
                self.intern(format!("{} | {name}", class(i)), name)
            })
            .collect();
        self.bbs[id].keys = Some(keys.clone());
        keys
    }

    /// Totals so far (after [`BbCounts::harvest`]): instructions by path and
    /// by "class | path", the `n` largest; then the `hot` base blocks that
    /// executed the most instructions (`bb <runs> <steps> <el> <pc> <words>`,
    /// at most 16 words).
    pub fn report(&mut self, n: usize, hot: usize, jit_steps: u64) -> String {
        let mut by_key = vec![0u64; self.names.len()];
        let mut total = 0u64;
        for id in 0..self.bbs.len() {
            let c = self.acc.get(id).copied().unwrap_or(0);
            if c == 0 {
                continue;
            }
            for k in self.keys(id).iter() {
                let k = *k as usize;
                if k >= by_key.len() {
                    by_key.resize(self.names.len(), 0);
                }
                by_key[k] += c;
                total += c;
            }
        }
        let pct = |x: u64| 100.0 * x as f64 / total.max(1) as f64;
        let mut s = format!(
            "translated by path: {total} instructions counted in the regions ({jit_steps} executed by them), \
             {} distinct base blocks, {} not counted\n",
            self.bbs.len(),
            self.uncounted
        );
        let mut by_path: HashMap<&'static str, u64> = HashMap::new();
        for (k, &c) in by_key.iter().enumerate() {
            *by_path.entry(self.names[k].1).or_default() += c;
        }
        let mut v: Vec<_> = by_path.into_iter().collect();
        v.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));
        for (p, c) in v {
            s += &format!("path {c:>14} {:6.2}%  {p}\n", pct(c));
        }
        let mut v: Vec<(usize, u64)> = by_key.iter().copied().enumerate().filter(|x| x.1 > 0).collect();
        v.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        for &(k, c) in v.iter().take(n) {
            s += &format!("class {c:>14} {:6.2}%  {}\n", pct(c), self.names[k].0);
        }
        let mut hotv: Vec<(usize, u64)> = (0..self.bbs.len())
            .map(|id| (id, self.acc.get(id).copied().unwrap_or(0) * self.bbs[id].steps as u64))
            .filter(|x| x.1 > 0)
            .collect();
        hotv.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        for &(id, _) in hotv.iter().take(hot) {
            let b = &self.bbs[id];
            let el = b.sys.map_or(0, |t| t.el);
            s += &format!("bb {} {} {el} {:x}", self.acc[id], b.steps, b.pc);
            for w in b.words.iter().take(16) {
                s += &format!(" {w:08x}");
            }
            s.push('\n');
        }
        s
    }
}
