//! What plain steps keep between one instruction and the next (ADR 0059):
//! the data pages they have translated and the words they have decoded.

use vetro_cpu::Access;
use vetro_cpu::sys::{AccessReq, AtResult, BusFault, PlainInsn, SysBus, TlbiOp, TranslationRegs};
use vetro_mmu::MmuBus;

use crate::board::Phys;

/// Data pages kept (direct-mapped by virtual page).
const DATA: usize = 16;

/// A data page translated by a plain step.
#[derive(Clone, Copy)]
struct DataPage {
    /// Virtual page (`va >> 12`); `u64::MAX` for none.
    vpage: u64,
    /// Offset of its physical page in RAM.
    offset: usize,
    /// [`vetro_mmu::Mmu::stamp`] after its translation.
    stamp: u64,
    /// The full path allowed a read / a write with the context's privilege.
    read: bool,
    write: bool,
}

const NO_PAGE: DataPage = DataPage { vpage: u64::MAX, offset: 0, stamp: 0, read: false, write: false };

/// The data pages of one core's plain steps, valid for one context: the
/// translation registers and the EL they were translated with. Within it a
/// page is used while the MMU's stamp for it is unchanged: the TLB slot that
/// translates it has not changed (no refill, TLBI or flush), so the full path
/// (`translate`) would give the same physical page and the same permission
/// outcome; and since its 4 KiB are RAM, `read_phys`/`write_phys` would be
/// [`crate::board::Ram`] accesses.
pub(super) struct DataPages {
    ctx: Option<(TranslationRegs, u8)>,
    pages: [DataPage; DATA],
}

impl DataPages {
    pub(super) fn new() -> Self {
        DataPages { ctx: None, pages: [NO_PAGE; DATA] }
    }

    /// Before plain steps run with `regs` at `el`: forgets the pages if they
    /// were translated in another context.
    #[inline]
    pub(super) fn enter(&mut self, regs: TranslationRegs, el: u8) {
        if self.ctx != Some((regs, el)) {
            self.ctx = Some((regs, el));
            self.pages = [NO_PAGE; DATA];
        }
    }

    #[inline]
    fn slot(va: u64) -> usize {
        (va >> 12) as usize & (DATA - 1)
    }
}

/// The bus of a plain step: the MMU's, plus the data pages. A successful
/// data translation with the CPU's privilege records its page (if all RAM);
/// an aligned access of the CPU's privilege to a recorded page whose stamp
/// is unchanged goes straight to RAM (`read_cached`, `write_cached`).
pub(super) struct PlainBus<'a, 'p> {
    pub bus: MmuBus<'a, Phys<'p>>,
    pub pages: &'a mut DataPages,
    /// PSTATE.EL (the context's).
    pub el: u8,
}

impl PlainBus<'_, '_> {
    /// The recorded page of `va` if still valid, with `ok` its permission.
    #[inline]
    fn page(&self, va: u64, ok: impl Fn(&DataPage) -> bool) -> Option<usize> {
        let p = &self.pages.pages[DataPages::slot(va)];
        (p.vpage == va >> 12 && ok(p) && self.bus.mmu.stamp(va) == p.stamp)
            .then_some(p.offset + (va & 0xfff) as usize)
    }

    #[inline]
    fn record(&mut self, va: u64, pa: u64, access: Access) {
        let Some(offset) = self.bus.phys.cell.ram().page_offset(pa) else {
            return;
        };
        let stamp = self.bus.mmu.stamp(va);
        let p = &mut self.pages.pages[DataPages::slot(va)];
        if p.vpage != va >> 12 || p.stamp != stamp || p.offset != offset {
            *p = DataPage { vpage: va >> 12, offset, stamp, read: false, write: false };
        }
        match access {
            Access::Read => p.read = true,
            Access::Write => p.write = true,
            Access::Fetch => {}
        }
    }
}

impl SysBus for PlainBus<'_, '_> {
    #[inline]
    fn translate(&mut self, regs: &TranslationRegs, va: u64, req: AccessReq) -> Result<u64, BusFault> {
        let pa = self.bus.translate(regs, va, req)?;
        if req.access != Access::Fetch && req.el == self.el {
            debug_assert_eq!(self.pages.ctx, Some((*regs, self.el)), "plain steps in another context");
            self.record(va, pa, req.access);
        }
        Ok(pa)
    }

    #[inline]
    fn read_cached(&mut self, va: u64, buf: &mut [u8]) -> bool {
        match self.page(va, |p| p.read) {
            Some(o) => {
                self.bus.phys.cell.ram().read_at(o, buf);
                true
            }
            None => false,
        }
    }

    #[inline]
    fn write_cached(&mut self, va: u64, data: &[u8]) -> bool {
        match self.page(va, |p| p.write) {
            Some(o) => {
                self.bus.phys.cell.ram().write_at(o, data);
                true
            }
            None => false,
        }
    }

    fn read_phys(&mut self, pa: u64, buf: &mut [u8]) -> Result<(), BusFault> {
        self.bus.read_phys(pa, buf)
    }

    fn read_phys_ram(&mut self, pa: u64, buf: &mut [u8]) -> bool {
        self.bus.read_phys_ram(pa, buf)
    }

    fn write_phys(&mut self, pa: u64, data: &[u8]) -> Result<(), BusFault> {
        self.bus.write_phys(pa, data)
    }

    fn at(&mut self, regs: &TranslationRegs, va: u64, access: Access, el: u8) -> AtResult {
        self.bus.at(regs, va, access, el)
    }

    fn tlbi(&mut self, op: TlbiOp, xt: u64) {
        self.bus.tlbi(op, xt);
    }

    fn tlb_flush_all(&mut self) {
        self.bus.tlb_flush_all();
    }

    fn cmpxchg_phys(&mut self, pa: u64, old: &[u8], new: &[u8]) -> Result<bool, BusFault> {
        self.bus.cmpxchg_phys(pa, old, new)
    }
}

/// Decoded words kept (direct-mapped by PC).
const INSNS: usize = 4096;

/// The words plain steps have decoded, each with its decoding
/// ([`PlainInsn::decode`]): a pure function of the word, so an entry is
/// used whenever the word fetched at its PC is the same, whatever happened
/// in between; nothing to invalidate (code written meanwhile is a different
/// word, decoded again).
pub(super) struct Decoded {
    entries: Box<[(u32, Option<PlainInsn>)]>,
}

impl Decoded {
    pub(super) fn new() -> Self {
        Decoded { entries: vec![(0, None); INSNS].into_boxed_slice() }
    }

    /// The decoding of `raw` fetched at `pc`; `None` if it is not plain.
    #[inline]
    pub(super) fn get(&mut self, pc: u64, raw: u32) -> Option<PlainInsn> {
        let e = &mut self.entries[(pc >> 2) as usize & (INSNS - 1)];
        if e.0 == raw && e.1.is_some() {
            return e.1;
        }
        let d = PlainInsn::decode(raw)?;
        *e = (raw, Some(d));
        Some(d)
    }
}

#[cfg(test)]
mod tests {
    use vetro_cpu::Access;
    use vetro_cpu::sys::PlainInsn;
    use vetro_cpu::sys::{AccessReq, SysBus};
    use vetro_mmu::MmuBus;
    use vetro_platform::map;

    use super::{DataPages, Decoded, PlainBus};
    use crate::board::Phys;
    use crate::machine::{Machine, MachineConfig};

    /// Only RAM pages are recorded: a device page translated for a read
    /// or a write is never served from the cache (every access to it goes to
    /// the device), a RAM page is, for the access its translation allowed.
    #[test]
    fn data_pages_hold_ram_only() {
        let mut m = Machine::new(&MachineConfig { ram_size: 1 << 20, ..MachineConfig::default() });
        let regs = m.cpu.translation_regs();
        let mut pages = DataPages::new();
        pages.enter(regs, 1);
        let mut waits = Vec::new();
        let mut phys = Phys::single(&m.board, 0, &mut waits);
        let mut bus = PlainBus { bus: MmuBus::new(&mut m.mmu, &mut phys), pages: &mut pages, el: 1 };
        let req = |access| AccessReq { access, el: 1, aligned: true };
        let mut w = [0u8; 4];
        for (va, access) in [(map::GICD_BASE, Access::Read), (map::UART_BASE, Access::Write)] {
            assert_eq!(bus.translate(&regs, va, req(access)), Ok(va));
            assert!(!bus.read_cached(va, &mut w) && !bus.write_cached(va, &w), "{va:#x}");
        }
        let ram = map::RAM_BASE + 0x3000;
        assert!(!bus.read_cached(ram, &mut w));
        assert_eq!(bus.translate(&regs, ram + 8, req(Access::Read)), Ok(ram + 8));
        assert!(!bus.write_cached(ram, &[1, 2, 3, 4]), "translated for reads only");
        assert_eq!(bus.translate(&regs, ram, req(Access::Write)), Ok(ram));
        assert!(bus.write_cached(ram + 4, &[1, 2, 3, 4]));
        assert!(bus.read_cached(ram + 4, &mut w));
        assert_eq!(w, [1, 2, 3, 4]);
        // Another privilege (LDTR/STTR at EL1) records nothing.
        let other = map::RAM_BASE + 0x5000;
        assert!(
            bus.translate(&regs, other, AccessReq { access: Access::Read, el: 0, aligned: true }).is_ok()
        );
        assert!(!bus.read_cached(other, &mut w));
    }

    /// The decoded words are those of the word fetched now: a word rewritten
    /// at the same PC is decoded again.
    #[test]
    fn decoded_words_follow_the_word() {
        let mut d = Decoded::new();
        let (add1, add2) = (0x910005ad, 0x910009ad); // add x13, x13, #1 / #2
        assert_eq!(d.get(0x4000_0000, add1), PlainInsn::decode(add1));
        assert_eq!(d.get(0x4000_0000, add2), PlainInsn::decode(add2));
        assert_ne!(PlainInsn::decode(add1), PlainInsn::decode(add2));
        assert_eq!(d.get(0x4000_0000, 0xd518c000), None, "msr VBAR_EL1, x0: not plain");
        assert_eq!(d.get(0x4000_0000, add2), PlainInsn::decode(add2));
    }
}
